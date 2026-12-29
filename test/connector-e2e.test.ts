import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runQueueRunner } from "../runner/queue-client.js";
import { migrate } from "../src/db/migrate.js";
import { DEV, fakeGitlab, HEAD, hook } from "./connector-fakes.js";

// A review through a connector, both as processes (docs/design/027): a GitLab over HTTPS that only the connector
// reaches. Moose's gitlab.baseUrl resolves nowhere and it has no token. The review runner is the real queue client
// with a canned result, so no model is called.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const openssl = spawnSync("openssl", ["version"]).status === 0;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createHttpServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

async function until(what: () => boolean, say: () => string) {
  for (let i = 0; i < 600; i++) {
    if (what()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out: ${say().slice(-6000)}`);
}

describe.skipIf(!admin || !openssl)("a review through a private network connector", () => {
  const name = `ce_${randomBytes(6).toString("hex")}`;
  const gl = fakeGitlab();
  const processes: ChildProcess[] = [];
  const stop = new AbortController();
  const dir = mkdtempSync(join(tmpdir(), "connector-"));
  let gitlab: Server;

  async function sql(text: string) {
    const c = new pg.Client({ connectionString: admin! });
    await c.connect();
    try {
      await c.query(text);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    await sql(`CREATE DATABASE ${name}`);
    await migrate({ url: Object.assign(new URL(admin!), { pathname: `/${name}` }).href, log: quiet });
    const [key, cert] = [join(dir, "tls.key"), join(dir, "ca.crt")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=t", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
    gitlab = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", async () => {
        const r = gl.handle(req.method!, new URL(req.url!, "https://gitlab.test"), req.headers["private-token"] as string | undefined, body);
        res.writeHead(r.status, Object.fromEntries(r.headers)).end(await r.text());
      });
    });
    await new Promise<void>((r) => gitlab.listen(0, "127.0.0.1", r));
  });

  afterAll(async () => {
    stop.abort();
    for (const p of processes) p.kill("SIGKILL");
    gitlab?.close();
    await sql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });

  /** `node src/index.ts [command]`, with nothing of this environment but PATH. */
  function start(env: Record<string, string>, command: string[] = []) {
    const child = spawn(process.execPath, ["--import", "tsx", "--import", "./test/fixtures/slack-stub.mjs", "src/index.ts", ...command], { env: { PATH: process.env.PATH, ...env } });
    processes.push(child);
    let out = "";
    child.stdout!.on("data", (d) => (out += d));
    child.stderr!.on("data", (d) => (out += d));
    return () => out;
  }

  it("takes `@bot review` from the relayed webhook to inline comments and a summary", async () => {
    const [slackPort, apiPort, relayPort, webhookPort, directPort] = [await freePort(), await freePort(), await freePort(), await freePort(), await freePort()];
    const [connectorKey, runnerKey, tasksKey, webhookSecret] = ["c".repeat(40), "r".repeat(40), "t".repeat(40), "s".repeat(40)];
    const config = join(dir, "moose.yaml");
    writeFileSync(
      config,
      `
slack: { port: ${slackPort} }
o2Gateway: { port: ${apiPort} }
peerRelay: { port: ${relayPort}, pullWaitSec: 1 }
database: { urlFromEnv: DATABASE_URL }
connectors: { site1: { keyFromEnv: CONNECTOR_KEY } }
gitlab: { baseUrl: "https://gitlab.invalid", projects: [group/app], via: site1, port: ${directPort} }
review: { mode: manual, projects: [group/app] }
jobQueue: { runners: { review: { keyFromEnv: RUNNER_KEY, kinds: [review], hosts: [gitlab] } } }
writeControls: { sre: [UAAA, UBBB], notifyChannel: CSRE }
tasksApi: { callers: { console: { keyFromEnv: KEY_T } } }
`,
    );
    const moose = start({
      MOOSE_CONFIG: config,
      SLACK_BOT_TOKEN: "x",
      SLACK_SIGNING_SECRET: "s",
      DATABASE_URL: Object.assign(new URL(admin!), { pathname: `/${name}` }).href,
      CONNECTOR_KEY: connectorKey,
      RUNNER_KEY: runnerKey,
      KEY_T: tasksKey,
    });
    await until(() => moose().includes("moose started"), moose);

    const connectorConfig = join(dir, "connector.yaml");
    writeFileSync(
      connectorConfig,
      `
moose: { url: "http://127.0.0.1:${relayPort}", allowHttp: true }
gitlab:
  url: https://127.0.0.1:${(gitlab.address() as AddressInfo).port}
  projects: [group/app]
  allow: [read, comment]
  webhook: { port: ${webhookPort} }
`,
    );
    const connector = start(
      { MOOSE_CONNECTOR_CONFIG: connectorConfig, MOOSE_CONNECTOR_KEY: connectorKey, GITLAB_TOKEN: "glpat-inside", GITLAB_WEBHOOK_SECRET: webhookSecret, NODE_EXTRA_CA_CERTS: join(dir, "ca.crt") },
      ["connector"],
    );
    await until(() => connector().includes("connected to Moose"), connector);

    const n = gl.note(DEV, "@moose review");
    // Young, so that reconciliation leaves it to the webhook.
    n.created_at = new Date().toISOString();
    const relayed = await fetch(`http://127.0.0.1:${webhookPort}/gitlab/webhook`, { method: "POST", headers: { "x-gitlab-token": webhookSecret }, body: JSON.stringify(hook(n, DEV)) });
    expect(relayed.status).toBe(200);
    const all = () => `${moose()}\n${connector()}`;
    await until(() => gl.posted.some((p) => p.body.startsWith("Reviewing `aaaaaaaa`")), all);

    const jobs: unknown[] = [];
    void runQueueRunner({
      url: `http://127.0.0.1:${relayPort}`,
      allowHttp: true,
      key: runnerKey,
      kind: "review",
      signal: stop.signal,
      log: quiet,
      async execute(job) {
        jobs.push(job.spec);
        const finding = { relevant_file: "app.py", issue_header: "SQL injection", issue_content: "The query joins user input.", start_line: 3, end_line: 4, confidence: 9 };
        return { state: "succeeded", result: { schema_version: "1.0", status: "ok", reviewed_commit: HEAD, review: { key_issues_to_review: [finding] }, warnings: [] } };
      },
    });
    // Posted when the run is queued, and edited to hold the result.
    const summary = () => gl.discussions.flatMap((d) => d.notes).find((n) => n.body.startsWith("**Code review**"))?.body;
    await until(() => gl.posted.some((p) => p.body.startsWith("Done")) && summary()?.includes("New comments") === true && gl.posted.some((p) => p.position), all);

    expect(jobs).toEqual([expect.objectContaining({ project: "group/app", iid: 7, headSha: HEAD })]);
    const inline = gl.posted.find((p) => p.position)!;
    expect(inline.position).toMatchObject({ new_path: "app.py", new_line: 3 });
    expect(inline.body).toContain("SQL injection");
    expect(summary()).toContain("New comments: 1");
    // Each once, and every request with the connector's token.
    expect(gl.posted).toHaveLength(4);
    expect([...gl.tokens]).toEqual(["glpat-inside"]);
    const metrics = await (await fetch(`http://127.0.0.1:${apiPort}/metrics`)).text();
    expect(metrics).toContain('moose_gitlab_events_total{via="webhook"} 1');
    expect(metrics).toContain('moose_connector_up{connector="site1"} 1');
    // No direct webhook without a secret.
    await expect(fetch(`http://127.0.0.1:${directPort}/gitlab/webhook`, { method: "POST" })).rejects.toThrow();
  }, 90_000);
});
