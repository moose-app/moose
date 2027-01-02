import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebClient } from "@slack/web-api";
import pg from "pg";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { migrate } from "../src/db/migrate.js";
import { startServer, type Shutdown } from "../src/server.js";
import { loadSkillPacks } from "../src/skillpacks/index.js";
import { fakeJira, TOKEN } from "./fixtures/fake-jira.js";

// `actions.create_ticket` as the server builds it: an alert post, an agent run, an issue in Jira. Against a real
// PostgreSQL, as test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const BASE = "https://o2.example.com";

const listen = (s: Server) => new Promise<number>((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port)));
const freePort = async () => {
  const s = createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
};

const EVENT = "alert.posted:C2:1796549775.000001";

/** Runs the pack's check, proposes a ticket, then answers. */
const llm = () =>
  createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += String(d)));
    req.on("end", () => {
      const turn = (JSON.parse(raw) as { messages: { role: string }[] }).messages.filter((m) => m.role === "tool").length;
      const done = turn > 1;
      const [name, args] = turn ? ["propose_ticket", { summary: "The rule is at fault", description: "It fires on nothing." }] : ["run_skill_command", { pack: "q", argv: ["replay", "check"] }];
      const delta = done
        ? { role: "assistant", content: "proposed" }
        : { role: "assistant", tool_calls: [{ index: 0, id: `c${turn}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
      const chunk = (choices: object[], more = {}) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices, ...more })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        chunk([{ index: 0, delta, finish_reason: null }]) +
          chunk([{ index: 0, delta: {}, finish_reason: done ? "stop" : "tool_calls" }], { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) +
          "data: [DONE]\n\n",
      );
    });
  });

/** The execution sandbox: every command passes its check of the event. */
const executor = () =>
  createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += String(d)));
    req.on("end", () => {
      const ran = raw && {
        id: (JSON.parse(raw) as { id: string }).id,
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 1,
        stdout: JSON.stringify({ check: "passed", event: EVENT }),
        stderr: "",
        truncated: { stdout: false, stderr: false },
        egress: [],
      };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(ran || { exec: { available: true } }));
    });
  });

describe.skipIf(!admin)("create_ticket in the server", { timeout: 60_000 }, () => {
  const name = `ts_${randomBytes(6).toString("hex")}`;
  const url = Object.assign(new URL(admin ?? "postgres://x"), { pathname: `/${name}` }).href;
  const apiCall = WebClient.prototype.apiCall;
  const gateway = llm();
  const sandbox = executor();
  let jira: Awaited<ReturnType<typeof fakeJira>>;
  let dir: string;
  let shutdown: Shutdown | undefined;
  const adminSql = async (text: string) => {
    const c = new pg.Client({ connectionString: admin! });
    await c.connect();
    await c.query(text).finally(() => c.end());
  };
  const sql = async (text: string) => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    return c
      .query(text)
      .then((r) => r.rows)
      .finally(() => c.end());
  };

  beforeAll(async () => {
    await adminSql(`CREATE DATABASE ${name}`);
    await migrate({ url, log: { info: () => {} } });
    jira = await fakeJira("cloud");
    dir = await mkdtemp(path.join(tmpdir(), "moose-ticket-"));
    await mkdir(path.join(dir, "q"));
    await writeFile(path.join(dir, "q", "SKILL.md"), "---\nname: q\ndescription: d\nsandbox: { tools: [replay] }\n---\nPropose a ticket.\n");
    await new Promise<void>((r) => sandbox.listen(path.join(dir, "exec.sock"), r));
    WebClient.prototype.apiCall = async (method) =>
      ({
        ok: true,
        user_id: "UBOT",
        bot_id: "BBOT",
        team_id: "T1",
        ts: "2.000001",
        channel: { id: "C2", name: "alerts", is_channel: true },
        ...(method === "conversations.replies" && { messages: [{ ts: "1796549775.000001", text: "alert" }] }),
      }) as never;
  });
  afterAll(async () => {
    await shutdown?.("SIGTERM");
    WebClient.prototype.apiCall = apiCall;
    gateway.close();
    sandbox.close();
    await jira?.close();
    if (dir) await rm(dir, { recursive: true });
    await adminSql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });

  it("files the ticket that an agent proposes on an alert after its required check, and counts the proposal", async () => {
    const digest = (await loadSkillPacks({ dir, packs: ["q"], refs: {}, maxFileBytes: 1 << 20 })).index.get("q")!.digest;
    const [port, api, llmPort] = [await freePort(), await freePort(), await listen(gateway)];
    const cfg = loadConfig(
      { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "s", MOOSE_CONFIG: "c", DATABASE_URL: url, LLM_API_KEY: "k", JIRA_EMAIL: "bot@example.com", JIRA_API_TOKEN: TOKEN },
      () => `
slack: { port: ${port} }
o2Gateway: { port: ${api} }
database: { urlFromEnv: DATABASE_URL }
inbox: { triage: true }
llm: { baseUrl: "http://127.0.0.1:${llmPort}/v1", model: m }
jira: { baseUrl: "${jira.settings.baseUrl}", projects: [OPS] }
skillPacks: { dir: "${dir}", packs: [q] }
sandbox: { backend: local, socket: "${path.join(dir, "exec.sock")}", dataFiles: true }
mcp: { servers: [{ name: o2, url: "http://o2.example.com/mcp", allowTools: [SearchSQL] }] }
triage: { platforms: [{ baseUrl: "${BASE}", orgs: { default: o2 } }] }
agents:
  one:
    description: d
    packs: [q]
    on: [{ event: alert.posted, channels: [C2] }]
    workspace: command
    actions: { create_ticket: { mode: auto, project: OPS, labels: [alert-rule], requires: [{ pack: q, digest: "${String(digest)}", argv: [replay, check] }] } }
`,
    );
    shutdown = await startServer({ cfg, log: pino({ level: "silent" }) });
    const body = JSON.stringify({
      type: "event_callback",
      team_id: "T1",
      event_id: "Ev1",
      event: {
        type: "message_metadata_posted",
        channel_id: "C2",
        message_ts: "1796549775.000001",
        metadata: {
          event_type: "o2_alert",
          event_payload: {
            v: 1,
            org: "default",
            alert_id: "a1",
            alert_name: "DiskFull",
            group_key: "g",
            group_labels: {},
            firing_started_at: 1796549774980630,
            status: "firing",
            priority: 3,
            refire_count: 0,
            base_url: BASE,
          },
        },
      },
    });
    const at = String(Math.floor(Date.now() / 1000));
    const sent = await fetch(`http://127.0.0.1:${port}/slack/events`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-slack-request-timestamp": at, "x-slack-signature": `v0=${createHmac("sha256", "s").update(`v0:${at}:${body}`).digest("hex")}` },
      body,
    });
    expect(sent.status).toBe(200);
    // The ticket worker looks every 15 s.
    await expect.poll(async () => (await sql("SELECT state FROM actions"))[0]?.state, { timeout: 45_000, interval: 250 }).toBe("succeeded");
    expect(jira.issues).toHaveLength(1);
    expect(jira.issues[0]!.fields).toMatchObject({ project: { key: "OPS" }, summary: "The rule is at fault", labels: ["alert-rule", expect.stringMatching(/^moose-ref-/)] });
    expect(await (await fetch(`http://127.0.0.1:${api}/metrics`)).text()).toContain('moose_actions_total{type="create_ticket",mode="auto",outcome="proposed"} 1');
  });
});
