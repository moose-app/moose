import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { migrate } from "../src/db/migrate.js";

// The wiring of src/server.ts: the bot as a process, against a real PostgreSQL, with fakes for what it calls.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => {
        // macOS gives some ports that the bot, which listens on every address, cannot have: ask for it by number.
        const named = createServer().once("error", () => resolve(freePort()));
        named.listen(port, () => named.close(() => resolve(port)));
      });
    });
  });

async function until(what: () => boolean, say: () => string) {
  for (let i = 0; i < 600; i++) {
    if (what()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out: ${say().slice(-4000)}`);
}

describe.skipIf(!admin)("the bot's write controls", () => {
  const name = `wcs_${randomBytes(6).toString("hex")}`;
  const url = Object.assign(new URL(admin ?? "postgres://x"), { pathname: `/${name}` }).href;
  const key = "k".repeat(32);
  const tasksKey = "t".repeat(32);
  /** What reached Onyx, Jira, Slack's response_url and the model. */
  const seen: string[] = [];
  /** What triage's runs submit; without it they only talk. */
  let triageAnswer: object | undefined;
  let fake: Server;
  const bots: ChildProcess[] = [];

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
    await migrate({ url, log: quiet });
    const draft = { ticket: true, type: "task", project: "SRE", summary: "Onboard the cluster", description: "## Goal\nOnboard it.", label: "", search: "cluster" };
    fake = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.push(`${req.method} ${req.url!.split("?")[0]} ${req.url === "/respond" ? body : ""}`);
        if (req.url!.startsWith("/v1/")) {
          const chunk = (delta: object, finish: string | null) =>
            `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`;
          const submits = triageAnswer &&
            body.includes('"submit_output"') && {
              role: "assistant",
              tool_calls: [{ index: 0, id: "s", type: "function", function: { name: "submit_output", arguments: JSON.stringify(triageAnswer) } }],
            };
          if (submits) return void res.writeHead(200, { "content-type": "text/event-stream" }).end(`${chunk(submits, null)}${chunk({}, "tool_calls")}data: [DONE]\n\n`);
          return void res.writeHead(200, { "content-type": "text/event-stream" }).end(`${chunk({ role: "assistant", content: JSON.stringify(draft) }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ issues: [], id: "7", key: "SRE-7" }));
      });
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  });

  afterAll(async () => {
    for (const b of bots) b.kill("SIGKILL");
    fake?.close();
    await sql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });

  async function start(llm: boolean, more = "") {
    const [slackPort, apiPort] = [await freePort(), await freePort()];
    const at = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    const config = join(mkdtempSync(join(tmpdir(), "wc-")), "config.yaml");
    writeFileSync(
      config,
      `
slack: { port: ${slackPort} }
${llm ? `llm: { baseUrl: "${at}/v1", model: m }` : ""}
onyx: { baseUrl: "${at}" }
jira: { baseUrl: "${at}", flavor: datacenter }
o2Gateway: { enabled: true, port: ${apiPort} }
database: { urlFromEnv: DATABASE_URL }
writeControls:
  sre: [UAAA, UBBB]
  notifyChannel: CSRE
  apiKeys: { UBBB: { keyFromEnv: KEY_B } }
tasksApi: { callers: { console: { keyFromEnv: KEY_T } } }
${more}`,
    );
    const bot = spawn(process.execPath, ["--import", "tsx", "--import", "./test/fixtures/slack-stub.mjs", "src/index.ts"], {
      env: {
        PATH: process.env.PATH,
        MOOSE_CONFIG: config,
        SLACK_BOT_TOKEN: "x",
        SLACK_SIGNING_SECRET: "s",
        JIRA_API_TOKEN: "j",
        O2_AGENT_API_KEY: "o",
        KEY_B: key,
        KEY_T: tasksKey,
        DATABASE_URL: url,
        SESSION_LOG_KEY: "a key for the session log alone, long enough",
      },
    });
    bots.push(bot);
    let out = "";
    bot.stdout!.on("data", (d) => (out += d));
    bot.stderr!.on("data", (d) => (out += d));
    await until(
      () => out.includes("moose started"),
      () => out,
    );

    const slack = async (body: string, type: string) => {
      const t = Math.floor(Date.now() / 1000);
      const sig = `v0=${createHmac("sha256", "s").update(`v0:${t}:${body}`).digest("hex")}`;
      await fetch(`http://127.0.0.1:${slackPort}/slack/events`, { method: "POST", headers: { "content-type": type, "x-slack-request-timestamp": String(t), "x-slack-signature": sig }, body });
    };
    let n = 0;
    return {
      out: () => out,
      tasks: async () => (await fetch(`http://127.0.0.1:${apiPort}/api/v1/tasks`, { headers: { authorization: `Bearer ${tasksKey}` } })).status,
      metrics: async () => (await fetch(`http://127.0.0.1:${apiPort}/metrics`)).text(),
      mention: (text: string, thread = "1.0", channel = "C1") =>
        slack(
          JSON.stringify({
            type: "event_callback",
            event_id: `E${apiPort}-${++n}`,
            team_id: "T",
            event: { type: "app_mention", user: "UAAA", text: `<@UBOT> ${text}`, channel, ts: `1.${n}`, thread_ts: thread },
          }),
          "application/json",
        ),
      alert: () =>
        slack(
          JSON.stringify({
            type: "event_callback",
            event_id: `E${apiPort}-${++n}`,
            team_id: "T",
            event: {
              type: "message_metadata_posted",
              channel_id: "C1",
              message_ts: "2.0",
              metadata: {
                event_type: "o2_alert",
                event_payload: {
                  v: 1,
                  org: "default",
                  alert_id: "a1",
                  alert_name: "X",
                  group_key: "g",
                  group_labels: {},
                  firing_started_at: 1796549774980630,
                  status: "firing",
                  priority: 3,
                  refire_count: 0,
                  base_url: "https://o2.example.com",
                },
              },
            },
          }),
          "application/json",
        ),
      click: (action: string, value: string) =>
        slack(
          new URLSearchParams({
            payload: JSON.stringify({
              type: "block_actions",
              user: { id: "UAAA" },
              team: { id: "T" },
              channel: { id: "C1" },
              response_url: `${at}/respond`,
              actions: [{ type: "button", action_id: action, value, action_ts: "1.1" }],
            }),
          }).toString(),
          "application/x-www-form-urlencoded",
        ),
      api: async (path: string, body?: object) => {
        const r = await fetch(`http://127.0.0.1:${apiPort}/api/v1/write-controls${path}`, {
          method: body ? "POST" : "GET",
          headers: { authorization: `Bearer ${key}` },
          ...(body && { body: JSON.stringify(body) }),
        });
        return (await r.json()) as Record<string, any>;
      },
    };
  }

  it("posts a comment that is asked for, and leaves a ticket whose caller it does not know", async () => {
    const jira = () => seen.filter((s) => s.startsWith("POST /rest/"));
    const idle = await start(false);
    await new Promise((r) => setTimeout(r, 1500));
    expect(jira()).toEqual([]);
    bots.pop()!.kill("SIGKILL");
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query(
      "INSERT INTO tickets (source, key, key_hash, state, project, issue_type, labels, summary, description, due_at) VALUES ('t', 'k', 'h', 'pending', 'OPS', 'Task', '{}', 's', '[]', now())",
    );
    await c.query(
      `INSERT INTO reply_outbox (idempotency_key, session_id, target, body, state) VALUES ('k', gen_random_uuid(), '{"kind":"jira","issueId":"7","channel":"7"}', '{"parts":[{"text":"t"}]}', 'pending')`,
    );
    const bot = await start(false);
    await until(
      () => jira().length > 0,
      () => `${idle.out()}${bot.out()}`,
    );
    await new Promise((r) => setTimeout(r, 1500));
    expect(jira()).toEqual(["POST /rest/api/2/issue/7/comment "]);
    expect((await c.query("SELECT state FROM tickets")).rows).toEqual([{ state: "pending" }]);
    await c.end();
    const child = bots.pop()!;
    const exited = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    expect(await exited, bot.out().slice(-2000)).toBe(0);
    seen.length = 0;
  }, 60_000);

  it("gates Onyx and Jira, answers the command and serves the API", async () => {
    const bot = await start(true);
    await bot.mention("create a ticket");
    await until(() => bot.out().includes("ticket-create:create"), bot.out);
    const draft = /ticket-create:create\\?",\\?"value\\?":\\?"([0-9a-f-]{36})/.exec(bot.out())![1]!;
    const models = seen.filter((s) => s.includes("/v1/")).length;

    await bot.mention("stop writes");
    await until(() => bot.out().includes("Stopped *writes*"), bot.out);
    expect(await bot.tasks()).toBe(200);
    expect((await bot.api("")).stops).toMatchObject([{ level: "writes", actor: "UAAA" }]);
    // The announcement, through the Notifier.
    expect(bot.out()).toMatch(/"channel":"CSRE"/);
    expect(seen.filter((s) => s.includes("/v1/"))).toHaveLength(models);

    await bot.click("kb-files:undo", "doc-1");
    await bot.click("ticket-create:create", draft);
    await until(() => seen.some((s) => s.includes("I did not write that")) && bot.out().includes("The draft is still there"), bot.out);
    expect(seen.filter((s) => /^(DELETE|POST \/rest\/api\/2\/issue )/.test(s))).toEqual([]);
  }, 60_000);

  it("writes a mention, its run's messages and its answer to the session log", async () => {
    // Stored events are any bot's to handle.
    for (const b of bots.splice(0)) b.kill("SIGKILL");
    const dir = mkdtempSync(join(tmpdir(), "packs-"));
    mkdirSync(join(dir, "guide"));
    writeFileSync(join(dir, "guide", "SKILL.md"), "---\nname: guide\ndescription: d\n---\nAnswer.\n");
    const bot = await start(
      true,
      `inbox: { slack: true }\nsessionLog: { enabled: true, runs: resume }\nskillPacks: { dir: "${dir}", packs: [guide] }\nroutes: { kb: { description: answers, packs: [guide], triggers: ["ask why.*"] } }\n`,
    );
    await bot.mention("ask why it is slow");
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    let rows: { kind: string; key: string; body: Record<string, unknown>; state: string | null }[] = [];
    for (let i = 0; i < 200 && rows.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 50));
      ({ rows } = await c.query("SELECT e.kind, e.key, e.body, r.state FROM session_entries e LEFT JOIN runs r ON r.id = e.run_id ORDER BY e.seq"));
    }
    await c.end();
    expect(
      rows.map((r) => [r.kind, r.key, r.state]),
      bot.out().slice(-3000),
    ).toEqual(
      [
        ["message", null],
        ["model", "done"],
        ["model", "done"],
        ["result", "done"],
      ].map(([kind, state]) => [kind, "slack:T:C1:1.0", state]),
    );
    expect(rows[0]!.body).toMatchObject({ from: "UAAA", text: "ask why it is slow" });
    expect(await bot.metrics()).toMatch(/^moose_session_log_write_seconds_count [1-9]/m);
    expect(rows[3]!.body).toMatchObject({ route: "kb", answer: expect.stringContaining("Onboard the cluster") });
  }, 60_000);

  it("starts an agent on an alert post, and keeps one off whose pack did not load", async () => {
    for (const b of bots.splice(0)) b.kill("SIGKILL");
    const dir = mkdtempSync(join(tmpdir(), "packs-"));
    mkdirSync(join(dir, "guide"));
    writeFileSync(join(dir, "guide", "SKILL.md"), "---\nname: guide\ndescription: d\n---\nAnswer.\n");
    const on = "description: d, on: [{ event: alert.posted }]";
    const platforms = `mcp: { servers: [{ name: o2, url: "http://127.0.0.1:1/mcp", allowTools: [SearchSQL] }] }\ntriage: { platforms: [{ baseUrl: "https://o2.example.com", orgs: { default: o2 } }] }`;
    const bot = await start(
      true,
      `inbox: { triage: true }\n${platforms}\nskillPacks: { dir: "${dir}", packs: [guide, absent] }\nagents: { helper: { ${on}, packs: [guide], reply: thread }, broken: { ${on}, packs: [absent] } }\n`,
    );
    expect(bot.out()).toMatch(/"agent":"broken".*agent is off/);
    await bot.alert();
    // In the alert's thread: this bot may also post the answer that the one of the test before left in the outbox.
    await until(
      () =>
        bot
          .out()
          .split("\n")
          .some((l) => l.includes("chat.postMessage") && l.includes('"thread_ts":"2.0"') && l.includes("Onboard the cluster")),
      bot.out,
    );
    const soon = { timeout: 15_000, interval: 50 };
    await expect.poll(bot.metrics, soon).toContain('moose_agent_deliveries_total{agent="helper",event="alert.posted",outcome="done"} 1');
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await expect
      .poll(async () => (await c.query("SELECT kind, state FROM inbox_events WHERE kind LIKE 'agent:%' ORDER BY kind")).rows, soon)
      .toEqual([
        { kind: "agent:broken", state: "queued" },
        { kind: "agent:helper", state: "done" },
      ]);
    // The Pod records both.
    expect((await c.query("SELECT name FROM agents ORDER BY name")).rows).toEqual([{ name: "broken" }, { name: "helper" }]);
    await c.end();
    const child = bots.pop()!;
    const exited = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    expect(await exited, bot.out().slice(-2000)).toBe(0);
  }, 60_000);

  it("starts agents when a triage or a route ends", async () => {
    for (const b of bots.splice(0)) b.kill("SIGKILL");
    triageAnswer = {
      verdict: "false_positive",
      confidence: "high",
      urgency: "no_action",
      state: "firing",
      summary: "s",
      problem: "p",
      cause: "c",
      impact: "none",
      actions: [],
      evidence: [{ id: "E1", label: "l" }],
      revision: "kept",
    };
    const dir = mkdtempSync(join(tmpdir(), "packs-"));
    mkdirSync(join(dir, "guide"));
    writeFileSync(join(dir, "guide", "SKILL.md"), "---\nname: guide\ndescription: d\n---\nAnswer.\n");
    const follow = (where: string) => `{ description: d, packs: [guide], on: [{ event: run.completed, where: { ${where} } }] }`;
    const config = `inbox: { slack: true, triage: true }
mcp: { servers: [{ name: o2, url: "http://127.0.0.1:1/mcp", allowTools: [SearchSQL] }] }
skillPacks: { dir: "${dir}", packs: [guide] }
agent: { entries: { triage: [guide] } }
triage: { enabled: true, channels: [C1], burst: { enabled: false }, platforms: [{ baseUrl: "https://o2.example.com", orgs: { default: o2 } }] }
routes: { kb: { description: answers, packs: [guide], triggers: ["ask why.*"] } }
agents: { after-triage: ${follow('agent: triage, output.verdict: false_positive, "alert.primary": true')}, after-route: ${follow("agent: kb")} }
`;
    const bot = await start(true, config);
    await bot.alert();
    // A bot killed above may still hold the lease of the other tests' thread.
    await bot.mention("ask why it is slow", "7.0");
    for (const name of ["after-triage", "after-route"])
      await expect.poll(bot.metrics, { timeout: 20_000, message: bot.out().slice(-3000) }).toContain(`moose_agent_deliveries_total{agent="${name}",event="run.completed",outcome="done"} 1`);
    // Where that stands, asked in its thread, or by a thread that nothing is known of.
    await bot.mention("flow", "7.0");
    await until(() => /chat\.postEphemeral.*event slack.task: done.*agent after-route: done/.test(bot.out()), bot.out);
    await bot.mention("flow", "7.1");
    await until(() => /chat\.postEphemeral.*I know of no flow/.test(bot.out()), bot.out);
    triageAnswer = undefined;
  }, 60_000);

  it.each([
    ["stores", "CLATE", 30],
    ["says that it lost", "CHUNG", 5],
  ])(
    "%s an event that waits for Slack as it stops",
    async (_, channel, drainSec) => {
      for (const b of bots.splice(0)) b.kill("SIGKILL");
      const dir = mkdtempSync(join(tmpdir(), "packs-"));
      mkdirSync(join(dir, "guide"));
      writeFileSync(join(dir, "guide", "SKILL.md"), "---\nname: guide\ndescription: d\n---\nAnswer.\n");
      const bot = await start(
        true,
        `inbox: { slack: true, triage: true }
skillPacks: { dir: "${dir}", packs: [guide] }
agent: { drainSec: ${drainSec} }
routes: { kb: { description: answers, packs: [guide], triggers: ["ask why.*"] } }
agents: { waits: { description: d, packs: [guide], on: [{ event: run.completed, where: { agent: kb } }] } }
`,
      );
      await bot.mention("ask why it is slow", "8.0", channel);
      await until(
        () =>
          bot
            .out()
            .split("\n")
            .some((l) => l.includes("chat.postMessage") && l.includes(channel)),
        bot.out,
      );
      const child = bots.pop()!;
      const exited = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      await exited;
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      const { rows } = await c.query("SELECT 1 FROM inbox_events WHERE kind = 'agent:waits' AND payload->'event'->>'channel' = $1", [channel]);
      await c.end();
      expect(rows, bot.out().slice(-3000)).toHaveLength(channel === "CLATE" ? 1 : 0);
      expect(bot.out().includes("event may not be stored: this Pod stopped")).toBe(channel === "CHUNG");
    },
    60_000,
  );

  it.each(["record", "off"])(
    "keeps triage state in PostgreSQL with sessionLog.triage, and clears it (session log: %s)",
    async (log) => {
      for (const b of bots.splice(0)) b.kill("SIGKILL");
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      // Also after a failure: a client left open errs when afterAll drops the database.
      onTestFinished(() => c.end());
      await c.query("TRUNCATE triage_firings, triage_threads, inbox_events, session_leases, sessions, session_keys, session_erasures CASCADE");
      // Past retention: the first pass drops it.
      await c.query("INSERT INTO triage_firings (firing, created_at) VALUES ('old', now() - interval '200 days')");
      const dir = mkdtempSync(join(tmpdir(), "packs-"));
      mkdirSync(join(dir, "guide"));
      writeFileSync(join(dir, "guide", "SKILL.md"), "---\nname: guide\ndescription: d\n---\nAnswer.\n");
      const on = log === "off" ? "" : "sessionLog: { enabled: true, runs: record, triage: true }";
      const triage = `inbox: { triage: true }\nmcp: { servers: [{ name: o2, url: "http://127.0.0.1:1/mcp", allowTools: [SearchSQL] }] }\nskillPacks: { dir: "${dir}", packs: [guide] }\nagent: { entries: { triage: [guide] } }\ntriage: { enabled: true, channels: [C1], burst: { enabled: false }, platforms: [{ baseUrl: "https://o2.example.com", orgs: { default: o2 } }] }\n`;
      const bot = await start(true, `${triage}${on || "sessionLog: { enabled: true, runs: record, triage: true }"}\n`);
      const rows = async (where: string) => (await c.query(`SELECT 1 FROM triage_firings WHERE ${where}`)).rowCount;
      await bot.alert();
      await expect.poll(() => rows("snapshot IS NOT NULL"), { timeout: 20_000, message: bot.out().slice(-3000) }).toBe(1);
      await expect.poll(() => rows("firing = 'old'")).toBe(0);
      // A triage that the deletion stops leaves a notice as the snapshot.
      await expect.poll(bot.out, { timeout: 20_000 }).toContain('"msg":"triage done"');
      // Switched off again, with the log: the deletion still clears the rows.
      let ask = bot;
      if (log === "off") {
        bots.pop()!.kill("SIGKILL");
        ask = await start(true, triage);
      }
      await ask.mention("session delete confirm", "2.0");
      await expect.poll(() => rows("snapshot IS NOT NULL"), { timeout: 20_000, message: ask.out().slice(-3000) }).toBe(0);
    },
    60_000,
  );

  it("serves the API without a model", async () => {
    const bot = await start(false);
    expect(await bot.api("/stop", { reason: "r" })).toHaveProperty("stopId");
    // The task API shares the port and /api/v1/, and the port has metrics without agent runs.
    expect(await bot.tasks()).toBe(200);
    expect(await bot.metrics()).toContain("moose_db_schema_ready 1");
    await expect.poll(bot.metrics).toContain('moose_flows_stuck{reason="dead"}');
  }, 60_000);
});
