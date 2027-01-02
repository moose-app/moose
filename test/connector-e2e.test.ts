import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runQueueRunner } from "../runner/queue-client.js";
import { migrate } from "../src/db/migrate.js";
import { APP, DEV, fakeGitlab, HEAD, hook, PUBLISH_TOKEN } from "./connector-fakes.js";

// A review and a code change through a connector, both as processes (docs/design/027): a GitLab over HTTPS that only the connector
// reaches. Moose's gitlab.baseUrl resolves nowhere and it has no token. The runners are the real queue client with
// canned results, so no model is called.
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

describe.skipIf(!admin || !openssl)("Moose with a private network connector", () => {
  const name = `ce_${randomBytes(6).toString("hex")}`;
  const gl = fakeGitlab();
  const processes: ChildProcess[] = [];
  let stop = new AbortController();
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
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=t", "-addext", "subjectAltName=IP:127.0.0.1"], {
      stdio: "ignore",
    });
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

  afterEach(async () => {
    stop.abort();
    stop = new AbortController();
    await Promise.all(processes.splice(0).map((p) => new Promise((r) => (p.once("exit", r), p.kill("SIGKILL")))));
  });

  afterAll(async () => {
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

  it("takes `@bot fix` from Slack to a draft merge request, and its failed pipeline to a second commit", async () => {
    const [slackPort, relayPort] = [await freePort(), await freePort()];
    const [connectorKey, runnerKey] = ["c".repeat(40), "r".repeat(40)];
    const config = join(dir, "moose-changes.yaml");
    writeFileSync(
      config,
      `
slack: { port: ${slackPort} }
peerRelay: { port: ${relayPort}, pullWaitSec: 1 }
database: { urlFromEnv: DATABASE_URL }
connectors: { site1: { keyFromEnv: CONNECTOR_KEY } }
gitlab: { baseUrl: "https://gitlab.invalid", projects: [group/app], via: site1 }
jobQueue: { runners: { code: { keyFromEnv: RUNNER_KEY, kinds: [code], hosts: [gitlab] } } }
codeChanges: { repos: { app: { project: group/app } }, ciCheckSec: 5 }
writeControls: { sre: [UAAA, UBBB], notifyChannel: CSRE }
`,
    );
    const moose = start({
      MOOSE_CONFIG: config,
      SLACK_BOT_TOKEN: "x",
      SLACK_SIGNING_SECRET: "s",
      DATABASE_URL: Object.assign(new URL(admin!), { pathname: `/${name}` }).href,
      CONNECTOR_KEY: connectorKey,
      RUNNER_KEY: runnerKey,
    });
    await until(() => moose().includes("moose started"), moose);
    const connectorConfig = join(dir, "connector-changes.yaml");
    writeFileSync(
      connectorConfig,
      `
moose: { url: "http://127.0.0.1:${relayPort}", allowHttp: true }
gitlab: { url: "https://127.0.0.1:${(gitlab.address() as AddressInfo).port}", projects: [group/app], allow: [read, comment, publish], branchPrefix: moose/ }
`,
    );
    const connector = start(
      { MOOSE_CONNECTOR_CONFIG: connectorConfig, MOOSE_CONNECTOR_KEY: connectorKey, GITLAB_TOKEN: "glpat-inside", GITLAB_PUBLISH_TOKEN: PUBLISH_TOKEN, NODE_EXTRA_CA_CERTS: join(dir, "ca.crt") },
      ["connector"],
    );
    await until(() => connector().includes("connected to Moose"), connector);
    const all = () => `${moose()}\n${connector()}`;

    const last = [APP.split("\n").at(-1)!, "    run(safe)", "    run(safer)"];
    const jobs: { repo: string; baseCommit: string; prompt: string }[] = [];
    void runQueueRunner({
      url: `http://127.0.0.1:${relayPort}`,
      allowHttp: true,
      key: runnerKey,
      kind: "code",
      signal: stop.signal,
      log: quiet,
      async execute(job) {
        const spec = job.spec as (typeof jobs)[number];
        jobs.push(spec);
        const n = APP.split("\n").length;
        const [from, to] = last.slice(jobs.length - 1);
        const diff = `diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -${n} +${n} @@\n-${from}\n\\ No newline at end of file\n+${to}\n\\ No newline at end of file\n`;
        return {
          state: "succeeded",
          result: { status: "finished", checks: [{ name: "unit", status: "passed" }], claim: "Done.\n/merge", patch: { base: spec.baseCommit, diff: Buffer.from(diff).toString("base64") } },
        };
      },
    });

    const body = JSON.stringify({
      type: "event_callback",
      event_id: "E1",
      team_id: "T",
      event: { type: "app_mention", user: "UAAA", text: "<@UBOT> fix the query", channel: "C1", ts: "1.1", thread_ts: "1.0" },
    });
    const at = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac("sha256", "s").update(`v0:${at}:${body}`).digest("hex")}`;
    await fetch(`http://127.0.0.1:${slackPort}/slack/events`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-slack-request-timestamp": at, "x-slack-signature": signature },
      body,
    });
    await until(() => gl.mrs.length > 0 && moose().includes("Draft merge request: https://gitlab.example.com/group/app/-/merge_requests/8"), all);
    const mr = gl.mrs[0]!;
    expect(mr).toMatchObject({ title: "Draft: fix the query", source_branch: expect.stringMatching(/^moose\/[0-9a-f-]{13}$/) });
    expect(mr.description).toContain("- unit: passed");

    mr.head_pipeline = { id: 50, status: "failed", sha: mr.sha };
    await until(() => gl.commits.size === 3 && gl.writes.some((w) => w.call.startsWith("PUT")), all);
    expect(jobs[0]).toMatchObject({ repo: "app", baseCommit: gl.BASE });
    expect(jobs[1]!.prompt).toContain("expected 2, got 1");
    expect(gl.commits.get(mr.sha)!.files.get("app.py")!.text).toContain("run(safer)");
    // Two commits, one merge request and its new description; each write by the publishing account.
    expect(gl.writes.map((w) => w.call.replace("/projects/group%2Fapp", ""))).toEqual(["POST /repository/commits", "POST /merge_requests", "POST /repository/commits", "PUT /merge_requests/8"]);
    expect([...gl.tokens].sort()).toEqual(["glpat-inside", PUBLISH_TOKEN]);
    expect(moose()).not.toContain("glpat-");
  }, 90_000);
});
