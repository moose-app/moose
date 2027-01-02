import { randomBytes, randomUUID } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxText, fauxToolCall, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { obj, opt, str } from "@earendil-works/pi-schema";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KEPT, repeatable } from "../src/agent/parts.js";
import { DatabaseUnavailable } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { inboxRun } from "../src/inbox/context.js";
import { PgInbox } from "../src/inbox/index.js";
import { inFlow, Withdrawn } from "../src/sessions/cause.js";
import { runRecords } from "../src/sessions/log.js";
import { renderSessionLogMetrics } from "../src/sessions/metrics.js";
import { PgSessions, type NewEntry } from "../src/sessions/pg.js";
import { MemoryTriageState } from "../src/triage/state.js";
import { FAKE_SLACK_SQL, pod, type PodOptions } from "./fixtures/inbox-pod.js";
import { scripted, transcriptText } from "./fake-stream.js";

// Agent runs that go on in another Pod from the session log (docs/design/033-session-log.md §5), with real runs, a
// scripted model and a Slack kept in a table. Needs MOOSE_TEST_DATABASE_URL (see database.test.ts).
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const ALERT_TS = "1796549775.000001";
const ASK_TS = "1796549900.000001";

const calls = (...c: [string, Record<string, unknown>, string][]) =>
  fauxAssistantMessage(
    c.map(([name, args, id]) => fauxToolCall(name, args as never, { id })),
    { stopReason: "toolUse" },
  );
const says = (text: string) => fauxAssistantMessage(fauxText(text));

describe.skipIf(!admin)("runs that go on from the session log", { timeout: 40_000 }, () => {
  const name = `t_resume_${randomBytes(6).toString("hex")}`;
  let url: string;
  const pods: ReturnType<typeof pod>[] = [];
  /** What the model was asked and which queries ran, on all Pods. */
  let asked: TranscriptContext[] = [];
  let ran: string[] = [];

  async function sql(at: string, text: string, values?: unknown[]) {
    const c = new pg.Client({ connectionString: at });
    await c.connect();
    try {
      return (await c.query(text, values)).rows as Record<string, any>[];
    } finally {
      await c.end();
    }
  }
  /** The model: its answer by what it is sent and how often it has answered. It keeps nothing between requests. */
  type Model = (n: number, text: string) => AssistantMessage | Promise<AssistantMessage> | "hang";
  const query = repeatable({
    name: "o2__SearchSQL",
    label: "q",
    description: "Runs a query",
    parameters: obj({ q: str(), token: opt(str()) }) as never,
    execute: async (_id: string, a: { q: string }) => {
      ran.push(a.q);
      await (during.get(a.q) ?? (() => {}))();
      return { content: [{ type: "text" as const, text: `rows of ${a.q}` }], details: { whole: "not for the log" } };
    },
  } satisfies AgentTool<any>);
  let during = new Map<string, () => unknown>();
  const start = (model: Model, o: Partial<PodOptions> & { tools?: AgentTool<any>[]; slots?: number } = {}) => {
    const p = pod({
      url,
      name: `p${pods.length}`,
      logged: true,
      runs: "resume",
      ...o,
      agent: {
        tools: o.tools ?? [query],
        ...(o.slots && { concurrency: o.slots }),
        model: (m, context, options) => {
          asked.push(context);
          const reply = model(context.messages.filter((x) => x.role === "assistant").length, transcriptText(context));
          return scripted([reply === "hang" ? "hang" : () => reply])(m, context, options);
        },
      },
    });
    pods.push(p);
    return p;
  };
  const texts = async () => (await sql(url, "SELECT text FROM fake_slack ORDER BY seq")).map((r) => r.text as string);
  /** Every event is handled, and every reply posted: that comes after. */
  const idle = () =>
    expect
      .poll(async () => (await sql(url, "SELECT 1 FROM inbox_events WHERE state NOT IN ('done', 'dead') UNION ALL SELECT 1 FROM reply_outbox WHERE state IN ('pending', 'sending')")).length, {
        timeout: 20_000,
        interval: 50,
      })
      .toBe(0);
  const runs = () => sql(url, "SELECT id, route, phase, state, epoch, resumes, resumable, active_ms::int AS ms, versions, from_seq::int AS from_seq FROM runs ORDER BY created_at");
  const steps = () => sql(url, "SELECT kind, body, data, replay, visibility, run_id FROM session_entries WHERE kind = 'model' ORDER BY seq");
  const stored = async () => (await steps()).map((e) => `${e.body.role}${e.body.call === undefined ? "" : `#${e.body.call}`}`);
  const metric = (line: string) =>
    Number(
      renderSessionLogMetrics()
        .find((l) => l.startsWith(`${line} `))!
        .split(" ")
        .at(-1),
    );
  const nth = (n: number, kind = "model") => {
    let count = 0;
    return (e: NewEntry) => e.kind === kind && ++count === n;
  };

  beforeAll(async () => {
    await sql(admin!, `CREATE DATABASE ${name}`);
    const u = new URL(admin!);
    u.pathname = `/${name}`;
    url = u.href;
    await migrate({ url, log: { info: () => {} } });
    await sql(url, FAKE_SLACK_SQL);
  });
  beforeEach(async () => {
    [asked, ran, during] = [[], [], new Map()];
    await sql(
      url,
      "TRUNCATE fake_slack, inbox_events, session_leases, reply_outbox, sessions, session_keys, session_entries, session_merges, session_erasures, run_stops, workspace_jobs, runs, run_prompts CASCADE",
    );
  });
  afterEach(async () => {
    await Promise.all(pods.splice(0).map((p) => p.stop()));
  });
  afterAll(() => sql(admin!, `DROP DATABASE ${name} WITH (FORCE)`));

  /** Two queries at once, one more, the answer. */
  const course: Model = (n) => [calls(["o2__SearchSQL", { q: "a" }, "c1"], ["o2__SearchSQL", { q: "b" }, "c2"]), calls(["o2__SearchSQL", { q: "c" }, "c3"]), says("the answer")][n]!;

  it("goes on in another Pod after any of its writes: no answer paid twice, no finished call repeated, one reply", async () => {
    // user, answer, two results, answer, result, answer; then its result.
    for (let n = 1; n <= 8; n++) {
      await sql(url, "TRUNCATE fake_slack, inbox_events, session_leases, reply_outbox, sessions, session_keys, session_entries, runs CASCADE");
      [asked, ran] = [[], []];
      const a = start(course, { diesAfter: n === 8 ? nth(1, "result") : nth(n) });
      await a.mention("Ev1", ASK_TS, "ask why");
      await expect.poll(async () => (await sql(url, "SELECT count(*)::int AS n FROM session_entries WHERE kind IN ('model', 'result')"))[0]!.n, { timeout: 10_000 }).toBeGreaterThanOrEqual(n);
      const before = ran.length;
      start(course);
      await idle();
      await expect.poll(texts, { timeout: 5000 }).toEqual(["the answer"]);
      expect({ n, asked: asked.length }).toEqual({ n, asked: 3 });
      // Of the two that run at once, the one without a result is made again.
      expect(
        ran.slice(before).every((q) => q === "b" || q === "a" || !ran.slice(0, before).includes(q)),
        `${n}: ${ran}`,
      ).toBe(true);
      expect(ran.length, `${n}: ${ran}`).toBeLessThanOrEqual(3 + (n < 4 ? 2 : 0));
      const [run] = await runs();
      expect(run).toMatchObject(n === 8 ? { state: "done", epoch: 1, resumes: 0 } : { state: "done", epoch: 2, resumes: 1 });
      expect(await stored()).toHaveLength(7);
      expect((await steps()).every((e) => e.replay === null)).toBe(true);
      await Promise.all(pods.splice(0).map((p) => p.stop()));
    }
    expect(metric('moose_runs_resumed_total{outcome="continued"}')).toBe(7);
    expect(metric('moose_runs_resumed_total{outcome="ended"}')).toBe(1);
  });

  it("goes on after an orderly stop, and starts what never got a slot, without telling anyone to ask again", async () => {
    const a = start((n) => (n === 0 ? calls(["o2__SearchSQL", { q: "a" }, "c1"]) : "hang"), { slots: 1 });
    await a.mention("Ev1", ASK_TS, "ask one");
    await expect.poll(stored).toHaveLength(3);
    await a.mention("Ev2", "1796549900.000002", "ask two");
    await expect.poll(async () => (await runs()).length).toBe(2);
    await pods.pop()!.stop(50);
    expect((await runs()).map((r) => r.state)).toEqual([expect.stringMatching(/running|queued/), "queued"]);
    expect(await sql(url, "SELECT state, attempts FROM inbox_events ORDER BY seq")).toEqual([
      { state: "queued", attempts: 0 },
      { state: "queued", attempts: 0 },
    ]);
    expect(await texts()).toEqual([]);
    start((n, text) => (text.includes("ask two") ? says("answer two") : n === 1 ? says("answer one") : says("asked from the start")));
    await idle();
    await expect.poll(async () => (await texts()).sort()).toEqual(["answer one", "answer two"]);
    expect(ran).toEqual(["a"]);
  });

  it("does nothing more on a Pod that lost its lease", async () => {
    let release!: () => void;
    during.set("a", () => (ran.length === 1 ? new Promise<void>((r) => (release = r)) : undefined));
    const model: Model = (n) => (n === 0 ? calls(["o2__SearchSQL", { q: "a" }, "c1"]) : says(`the answer`));
    const a = start(model);
    await a.mention("Ev1", ASK_TS, "ask why");
    await expect.poll(() => ran).toEqual(["a"]);
    // Another Pod finds the lease free, as after a long pause of this one.
    const b = start(model);
    await expect
      .poll(async () => (await sql(url, "UPDATE session_leases SET expires_at = now() - interval '1 second' WHERE holder = 'p0' RETURNING 1")).length + ran.length, { interval: 20, timeout: 5000 })
      .toBe(2);
    await idle();
    release();
    await new Promise((r) => setTimeout(r, 300));
    expect(await texts()).toEqual(["the answer"]);
    expect(ran).toEqual(["a", "a"]);
    expect(asked).toHaveLength(2);
    expect((await runs())[0]).toMatchObject({ epoch: 2, state: "done" });
    expect(b.agent!.stats()).toEqual({ running: 0, queued: 0 });
    await expect.poll(() => a.agent!.stats()).toEqual({ running: 0, queued: 0 });
  });

  it("waits for a database that is away for a moment", async () => {
    let away = 0;
    during.set("a", () => void (away = 4));
    const p = start((n) => (n === 0 ? calls(["o2__SearchSQL", { q: "a" }, "c1"]) : says("the answer")), {
      database: () => {
        if (away-- > 0) throw new DatabaseUnavailable("away");
      },
    });
    await p.mention("Ev1", ASK_TS, "ask why");
    await idle();
    await expect.poll(texts).toEqual(["the answer"]);
    expect(await stored()).toEqual(["user", "assistant", "toolResult#0", "assistant"]);
    expect((await runs())[0]).toMatchObject({ epoch: 1 });
  });

  /** A triage: a query and its output in the first look, two queries in the full run. */
  const out = (summary: string, more = {}) => ({
    verdict: "real",
    confidence: "high",
    urgency: "watch",
    state: "firing",
    summary,
    problem: "a collector restarted [E1]",
    cause: "memory [E1]",
    impact: "none",
    actions: [],
    evidence: [{ id: "E1", label: "events" }],
    ...more,
  });
  const sqlArgs = (q: string) => ({ request_body: { query: { sql: q, start_time: 1, end_time: 2 } }, stream_name: "t", stream_type: "logs" });
  const search: AgentTool<any> = repeatable({
    ...query,
    parameters: { type: "object" } as never,
    execute: async (_id, a: { request_body: { query: { sql: string } } }) => (ran.push(a.request_body.query.sql), { content: [{ type: "text" as const, text: "3 rows" }], details: undefined }),
  });
  const triaged: Model = (n, text) => {
    const full = text.includes("in full, as your skill packs describe");
    if (n === 0) return calls(["o2__SearchSQL", sqlArgs(full ? "SELECT full" : "SELECT first"), "c1"]);
    if (full && n === 1) return calls(["o2__SearchSQL", sqlArgs("SELECT more"), "c2"]);
    return calls(["submit_output", out(full ? "summary from full" : "summary from first_look", full ? { detail: "d", revision: "kept" } : {}), "c9"]);
  };

  it("triages an alert once: the first look is not repeated, the full run goes on, its evidence with it", async () => {
    const state = new MemoryTriageState();
    // Of the full run: its prompt, an answer, the result, the next answer.
    let full = 0;
    const a = start(triaged, { state, tools: [search], diesAfter: (e) => e.kind === "model" && ran.includes("SELECT full") && ++full === 1 });
    await a.alert("Ev1", ALERT_TS);
    await expect
      .poll(async () => (await runs()).map((r) => [r.phase, r.state]), { timeout: 10_000 })
      .toEqual([
        ["first_look", "done"],
        ["full", "running"],
      ]);
    await expect.poll(stored).toHaveLength(9 - 2 + 1);
    start(triaged, { state, tools: [search] });
    await idle();
    expect(ran).toEqual(["SELECT first", "SELECT full", "SELECT more"]);
    expect(asked).toHaveLength(5);
    expect((await runs()).map((r) => [r.phase, r.state, r.epoch])).toEqual([
      ["first_look", "done", 1],
      ["full", "done", 2],
    ]);
    const posts = await sql(url, "SELECT blocks::text AS blocks FROM fake_slack ORDER BY seq");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.blocks).toContain("summary from full");
    // The link of E1 is to the query that ran before the Pod was lost.
    expect(posts[0]!.blocks).toContain(Buffer.from("SELECT full").toString("base64").replace(/=+$/, ""));
  });

  it("starts a triage's runs again when their output has another schema by now, one that had ended too", async () => {
    const state = new MemoryTriageState();
    // The first look has five messages.
    const a = start(triaged, { state, tools: [search], diesAfter: nth(7) });
    await a.alert("Ev1", ALERT_TS);
    await expect
      .poll(async () => (await runs()).map((r) => [r.phase, r.state]), { timeout: 10_000 })
      .toEqual([
        ["first_look", "done"],
        ["full", "running"],
      ]);
    await expect.poll(stored).toHaveLength(7);
    // As a version that asked for a "gist" had written them.
    await sql(url, `UPDATE run_prompts SET body = replace(body::text, '"summary"', '"gist"')::json`);
    const restarted = metric('moose_runs_resumed_total{outcome="restarted"}');
    start(triaged, { state, tools: [search] });
    await idle();
    expect((await runs()).map((r) => [r.phase, r.state, r.epoch, r.resumes])).toEqual([
      ["first_look", "done", 2, 0],
      ["full", "done", 2, 0],
    ]);
    expect(metric('moose_runs_resumed_total{outcome="restarted"}')).toBe(restarted + 2);
    expect(ran).toEqual(["SELECT first", "SELECT first", "SELECT full", "SELECT more"]);
  });

  it("ends what a completed event leaves open, also a run that could not have gone on", async () => {
    const p = start(() => "hang");
    await p.mention("Ev1", ASK_TS, "ask why");
    await expect.poll(stored).toHaveLength(1);
    await sql(url, "UPDATE runs SET resumable = false");
    const id = (await sql(url, "SELECT id FROM inbox_events"))[0]!.id as string;
    await p.db.transaction((tx) => p.sessionLog.done(tx, id));
    expect((await runs())[0]).toMatchObject({ state: "cancelled" });
  });

  it.each([
    ["cancels", undefined, "cancelled"],
    ["has start again", new Date(0), "queued"],
  ] as const)("forgets the exact copies of a run that a deletion %s, also when its messages are in another session", async (_name, askedAt, state) => {
    const p = start(() => "hang");
    await p.alert("Ev1", ALERT_TS);
    await expect.poll(stored, { timeout: 10_000 }).toHaveLength(1);
    await sql(url, "UPDATE session_entries SET replay = '{}' WHERE kind = 'model'");
    const other = (await sql(url, "INSERT INTO sessions (id) VALUES (gen_random_uuid()) RETURNING id"))[0]!.id as string;
    await sql(url, "UPDATE session_keys SET session_id = $1 WHERE key LIKE 'alert:%'", [other]);
    // While the run stores another.
    const step = new pg.Client({ connectionString: url });
    await step.connect();
    await step.query("BEGIN");
    await step.query("UPDATE runs SET active_ms = 1");
    await step.query(
      "INSERT INTO session_entries (session_id, kind, body, visibility, run_id, data, replay) SELECT session_id, kind, body, visibility, run_id, data, '{}' FROM session_entries WHERE kind = 'model'",
    );
    const erased = p.db.transaction((tx) => p.sessionLog.erase(tx, { sessionId: other, actor: "slack:U1", may: () => true, mayStop: () => true, event: "delete", ...(askedAt && { askedAt }) }));
    await expect.poll(async () => (await sql(url, "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).length).toBe(1);
    await step.query("COMMIT");
    await step.end();
    await erased;
    expect((await runs())[0]).toMatchObject({ state });
    expect((await steps()).map((e) => e.replay)).toEqual([null, null]);
  });

  it("starts again what a deletion of its session reached, though it was asked later, and cancels what was asked before", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    during.set("a", () => (ran.length <= 2 ? held : undefined));
    const model: Model = (n, text) => (n === 0 ? calls(["o2__SearchSQL", { q: "a" }, "c1"]) : says(text.includes("ask one") ? "answer one" : "answer two"));
    const p = start(model);
    await p.mention("Ev1", ASK_TS, "ask one");
    await expect.poll(() => ran.length).toBe(1);
    const at = (await sql(url, "SELECT clock_timestamp() AS at FROM pg_sleep(0.002)"))[0]!.at as Date;
    await p.mention("Ev2", "1796549900.000002", "ask two");
    await expect.poll(() => ran.length).toBe(2);
    await expect.poll(stored).toHaveLength(4);
    // The command arrived between the two; both threads are one session.
    await p.db.transaction(async (tx) => {
      const s = new PgSessions();
      const [one, two] = await Promise.all([ASK_TS, "1796549900.000002"].map((ts) => s.find(tx, `slack:T1:C1:${ts}`)));
      await s.merge(tx, { from: two!, into: one!, confirmedBy: "U1" });
      expect(await p.sessionLog.erase(tx, { sessionId: one!, actor: "slack:U1", may: () => true, mayStop: () => true, event: "delete", askedAt: at })).toEqual({ entries: 5 });
    });
    release();
    await idle();
    const said = await texts();
    expect(said).toHaveLength(2);
    expect(said).toEqual(expect.arrayContaining([expect.stringContaining("content was deleted after you asked"), "answer two"]));
    expect(ran).toEqual(["a", "a", "a"]);
    expect(await sql(url, "SELECT state, resumes FROM runs ORDER BY asked_at")).toEqual([
      { state: "cancelled", resumes: 0 },
      { state: "done", resumes: 0 },
    ]);
    // Asked from the start: what the first try read is gone.
    expect(asked.map((c) => c.messages.filter((m) => m.role !== "system").length)).toEqual([1, 1, 1, 3]);
    expect(await stored()).toEqual(["user", "assistant", "toolResult#0", "assistant"]);
  });

  describe("cancelled by a person", () => {
    let sent = 0;
    const say = (p: ReturnType<typeof pod>, user: string, text: string, thread = ASK_TS) =>
      p.send(`EvC${++sent}`, { type: "app_mention", user, channel: "C1", ts: `1796549950.${String(sent).padStart(6, "0")}`, thread_ts: thread, text: `<@UBOT1> ${text}` });
    const states = async () => (await runs()).map((r) => r.state);
    const CANCELLED = "Cancelled. What was carried out already stays.";

    it.each(["off", "record", "resume"] as const)("ends an answer under way at once, and posts nothing more, with `runs: %s`", async (mode) => {
      const p = start(() => "hang", { runs: mode });
      await p.mention("Ev1", ASK_TS, "ask one");
      await expect.poll(() => asked.length).toBe(1);
      await say(p, "U7", "cancel");
      await idle();
      expect(await texts()).toEqual([CANCELLED]);
      expect(await states()).toEqual(["cancelled"]);
      expect(await sql(url, "SELECT 1 FROM session_entries WHERE replay IS NOT NULL")).toEqual([]);
      expect(await sql(url, "SELECT body->>'by' AS by FROM session_entries WHERE kind = 'note'")).toEqual([{ by: "slack:U7" }]);
    });

    it("makes no further call once the one under way ends", async () => {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      during.set("a", () => held);
      const p = start(course);
      await p.mention("Ev1", ASK_TS, "ask one");
      await expect.poll(() => ran).toContain("a");
      await say(p, "U7", "取消");
      release();
      await idle();
      expect(await texts()).toEqual(["已取消。已经执行的操作不会撤回。"]);
      expect(ran).not.toContain("c");
      expect(asked).toHaveLength(1);
    });

    it("is for whoever asked and for admins", async () => {
      const p = start(() => "hang");
      await p.mention("Ev1", ASK_TS, "ask one");
      await expect.poll(() => asked.length).toBe(1);
      await say(p, "U8", "cancel");
      expect(await states()).toEqual(["running"]);
      await say(p, "UADMIN", "cancel");
      await idle();
      expect(await texts()).toEqual([expect.stringContaining("asked for by somebody else"), CANCELLED]);
      expect(await states()).toEqual(["cancelled"]);
    });

    it("gives an app that posts as an admin no admin's right", async () => {
      const p = start(() => "hang");
      await p.mention("Ev1", ASK_TS, "ask one");
      await expect.poll(() => asked.length).toBe(1);
      const event = { type: "app_mention", user: "UADMIN", bot_id: "B7", channel: "C1", ts: "1796549990.000001", thread_ts: ASK_TS, text: "<@UBOT1> cancel" };
      await p.send("EvApp", event);
      expect(await states()).toEqual(["running"]);
      await say(p, "UADMIN", "cancel");
      await idle();
      expect(await states()).toEqual(["cancelled"]);
    });

    it("stops a triage that an alert started for anyone, with the run that would follow", async () => {
      const p = start(() => "hang");
      await p.alert("Ev1", ALERT_TS);
      await expect.poll(async () => (await runs()).map((r) => r.phase)).toEqual(["first_look"]);
      await expect.poll(() => asked.length).toBe(1);
      await say(p, "U8", "cancel", ALERT_TS);
      await idle();
      expect((await runs()).map((r) => [r.phase, r.state])).toEqual([["first_look", "cancelled"]]);
      expect(await texts()).toEqual(expect.arrayContaining([expect.stringContaining("The triage was stopped, as asked."), CANCELLED]));
      expect(await texts()).toHaveLength(2);
    });

    it("stops the agents that the same alert started, for anyone too", async () => {
      const p = start(() => "hang", { agents: { helper: { description: "Looks at alerts.", packs: ["p"], on: [{ event: "alert.posted", channels: ["C1"] }] } } });
      await p.alert("Ev1", ALERT_TS);
      await expect.poll(async () => (await runs()).map((r) => r.route).sort()).toEqual(["helper", "triage"]);
      await expect.poll(() => asked.length).toBe(2);
      await say(p, "U8", "cancel", ALERT_TS);
      await idle();
      expect(await states()).toEqual(["cancelled", "cancelled"]);
      expect(p.deliveries.render().filter((l) => l.includes('agent="helper"'))).toEqual([expect.stringMatching(/outcome="cancelled".* 1$/)]);
      expect(await texts()).toHaveLength(2);
    });

    it("is not undone by the loss of the Pod that had the run", async () => {
      const a = start(course, { diesAfter: nth(2) });
      await a.mention("Ev1", ASK_TS, "ask one");
      await expect.poll(stored).toHaveLength(2);
      const b = start(course);
      await say(b, "U7", "cancel");
      const before = asked.length;
      await idle();
      expect(asked).toHaveLength(before);
      expect(await texts()).toEqual([CANCELLED]);
      expect(await states()).toEqual(["cancelled"]);
    });

    it("leaves what somebody else asked behind it", async () => {
      const p = start((_n, text) => (text.includes("ask two") ? says("answer two") : "hang"));
      await p.mention("Ev1", ASK_TS, "ask one");
      await expect.poll(() => asked.length).toBe(1);
      await say(p, "U8", "ask two");
      await say(p, "U7", "cancel");
      await idle();
      expect(await texts()).toEqual([`${CANCELLED} Something that somebody else asked for goes on here: only they or an admin can cancel it.`, "answer two"]);
      expect(await states()).toEqual(["cancelled", "done"]);
    });

    it("cancels the jobs of what it stops, no others, and lets its flow be asked again", async () => {
      const p = start(() => "hang");
      await p.mention("Ev1", ASK_TS, "ask one");
      await expect.poll(() => asked.length).toBe(1);
      await sql(
        url,
        `INSERT INTO workspace_jobs (idempotency_key, session_id, kind, spec, flow_id, asked_by)
        SELECT k, s.session_id, CASE k WHEN 'its' THEN 'code' ELSE 'review' END, '{}', CASE k WHEN 'its' THEN r.flow_id ELSE gen_random_uuid() END, CASE k WHEN 'its' THEN 'U7' ELSE 'U8' END FROM runs r, session_keys s, unnest(ARRAY['its', 'other']) k WHERE s.key = $1`,
        [`slack:T1:C1:${ASK_TS}`],
      );
      await say(p, "U7", "cancel");
      await idle();
      expect(await sql(url, "SELECT idempotency_key AS key, state FROM workspace_jobs ORDER BY 1")).toEqual([
        { key: "its", state: "cancelled" },
        { key: "other", state: "queued" },
      ]);
      const [stop] = await sql(url, "SELECT flow_id, asked_at FROM run_stops");
      const why = (ms: number) =>
        inFlow({ flowId: stop!.flow_id }, () => p.db.transaction((tx) => p.sessionLog.withdrawn(tx, { keys: [`slack:T1:C1:${ASK_TS}`], at: new Date(stop!.asked_at.getTime() + ms).toISOString() })));
      expect([await why(-1000), await why(1000)]).toEqual(["cancelled", undefined]);
    });

    it("says so when nothing goes on, and takes no sentence for it", async () => {
      const p = start(() => says("the answer"));
      await p.mention("Ev1", ASK_TS, "ask one");
      await idle();
      await say(p, "U7", "Cancel.");
      await say(p, "U7", "cancel the deployment");
      await idle();
      expect(await texts()).toEqual(["the answer", "There is nothing here that you can cancel.", "re: cancel the deployment"]);
    });

    it("reaches another thread of a merged session only for an admin, and says nothing of it to others", async () => {
      const p = start(() => "hang");
      await p.alert("Ev1", ALERT_TS);
      await p.mention("Ev2", ASK_TS, "ask one");
      await expect.poll(() => asked.length).toBe(2);
      await p.db.transaction(async (tx) => {
        const s = new PgSessions();
        const [from, into] = [await s.find(tx, `slack:T1:C1:${ALERT_TS}`), await s.find(tx, `slack:T1:C1:${ASK_TS}`)];
        await s.merge(tx, { from: from!, into: into!, confirmedBy: "U7" });
      });
      await say(p, "U8", "cancel", ALERT_TS.replace("775", "776"));
      await say(p, "U7", "cancel");
      await expect.poll(async () => (await sql(url, "SELECT route, state FROM runs ORDER BY route")).map((r) => `${String(r.route)} ${String(r.state)}`)).toEqual(["kb cancelled", "triage running"]);
      await say(p, "U7", "cancel");
      await say(p, "UADMIN", "cancel");
      await idle();
      expect(await states()).toEqual(["cancelled", "cancelled"]);
      expect((await texts()).filter((t) => !t.includes("triage"))).toEqual(["There is nothing here that you can cancel.", CANCELLED, "There is nothing here that you can cancel.", CANCELLED]);
    });

    it("works whatever other open events hold, which the database may not be able to read", async () => {
      const p = start(() => "hang");
      await p.mention("Ev1", ASK_TS, "ask one");
      await expect.poll(() => asked.length).toBe(1);
      for (const [i, text] of ["a \u0000 b", "half of \ud83d"].entries()) {
        await sql(url, "INSERT INTO inbox_events (source, dedupe_key, session_id, kind, payload, flow_id) VALUES ('other', $1, $1, 'of.another.version', $2, gen_random_uuid())", [
          `o${i}`,
          JSON.stringify({ text, asked: { keys: ["slack:T1:C9:1.1"], by: "U9" } }),
        ]);
      }
      await say(p, "U7", "cancel");
      await expect.poll(states).toEqual(["cancelled"]);
      expect(await texts()).toEqual([CANCELLED]);
      await sql(url, "DELETE FROM inbox_events WHERE source = 'other'");
      await idle();
    });

    it("ends an event whose work a stop cut short, whatever it was doing", async () => {
      const p = start(() => says("unused"));
      const handled = p.durable.handler(
        async () => {
          throw new Withdrawn("cancelled");
        },
        async () => {},
      );
      const event = { id: "0b8f5c1e-0000-4000-8000-000000000001", source: "slack", dedupeKey: "x", sessionId: "s", kind: "k", payload: { team: "T1" }, attempts: 1, createdAt: new Date() };
      const batch = { sessionId: "s", events: [event], signal: new AbortController().signal, write: (fn: never) => p.db.transaction(fn), complete: async () => {} };
      await expect(handled.run(batch as never)).resolves.toBeTypeOf("function");
    });

    it("still tells what was written to another system just before the stop", async () => {
      const p = start(() => says("unused"));
      const key = `slack:T1:C1:${ASK_TS}`;
      const flowId = randomUUID();
      await p.db.transaction((tx) => new PgSessions().resolve(tx, key));
      const told = async (wrote: boolean) => {
        const handled = p.durable.handler(
          async () => {
            if (wrote) inboxRun.getStore()!.wrote = true;
            await p.durable.notifier({} as never).reply({ kind: "slack", channel: "C1", threadTs: ASK_TS }, `wrote: ${String(wrote)}`);
          },
          async () => {},
        );
        const event = {
          id: randomUUID(),
          source: "slack",
          dedupeKey: `w${String(wrote)}`,
          sessionId: "s",
          kind: "k",
          payload: { team: "T1", asked: { keys: [key], by: "U7" } },
          attempts: 1,
          createdAt: new Date(Date.now() - 60_000),
        };
        await inFlow({ flowId }, () =>
          handled.run({ sessionId: "s", events: [event], signal: new AbortController().signal, write: (fn: never) => p.db.transaction(fn), complete: async () => {} } as never),
        );
      };
      await sql(url, "INSERT INTO run_stops (flow_id, event, session_id, stopped_by) VALUES ($1, 'c', gen_random_uuid(), 'slack:U7')", [flowId]);
      await told(false);
      await told(true);
      expect((await sql(url, "SELECT body->>'text' AS text FROM reply_outbox")).map((r) => r.text)).toEqual(["wrote: true"]);
    });

    it.each(["lost", "stopped in good order"])("changes the pending reply of a follow-up whose Pod was %s", async (how) => {
      const state = new MemoryTriageState();
      const a = start((n, text) => (text.includes("why?") ? "hang" : triaged(n, text)), { state, tools: [search] });
      await a.alert("Ev1", ALERT_TS);
      await idle();
      const before = (await texts()).length;
      await a.mention("Ev2", ASK_TS, "why?", ALERT_TS);
      await expect.poll(async () => (await runs()).at(-1)).toMatchObject({ route: "triage-followup", state: "running" });
      await expect.poll(async () => (await texts()).length).toBe(before + 1);
      if (how === "lost") a.lose();
      else await pods.pop()!.stop();
      // Not yet claimed again when the command comes.
      if (how !== "lost") await sql(url, "UPDATE inbox_events SET not_before = now() + interval '1 hour' WHERE state = 'queued'");
      const b = start(() => "hang", { state, tools: [search] });
      await say(b, "U7", "cancel", ALERT_TS);
      await sql(url, "UPDATE inbox_events SET not_before = NULL WHERE not_before IS NOT NULL");
      await idle();
      expect((await texts()).slice(before)).toEqual(["Stopped, as asked.", CANCELLED]);
    });

    it.each([0, 1])("stops what still waits for its turn, after %i tries", async (tries) => {
      const a = start(() => "hang");
      await a.mention("Ev1", ASK_TS, "ask one");
      await expect.poll(() => asked.length).toBe(1);
      await a.stop();
      pods.pop();
      await sql(url, "UPDATE inbox_events SET state = 'queued', attempts = $1, not_before = now() + interval '1 hour'", [tries]);
      await sql(url, "UPDATE runs SET state = 'failed', ended_at = now()");
      const b = start(() => says("the answer"));
      await say(b, "U7", "cancel");
      await sql(url, "UPDATE inbox_events SET not_before = NULL");
      await idle();
      expect(await texts()).toEqual([CANCELLED]);
      expect(asked).toHaveLength(1);
    });

    it("gives no answer that was ready but not yet posted", async () => {
      const p = start(() => says("the answer"));
      const finish = p.sessionLog.finish.bind(p.sessionLog);
      let ended!: () => void;
      let goOn!: () => void;
      const [end, more] = [new Promise<void>((r) => (ended = r)), new Promise<void>((r) => (goOn = r))];
      p.sessionLog.finish = async (...a) => {
        const r = await finish(...a);
        ended();
        await more;
        return r;
      };
      await p.mention("Ev1", ASK_TS, "ask one");
      await end;
      await say(p, "U7", "cancel");
      goOn();
      await idle();
      expect(await texts()).toEqual([CANCELLED]);
      expect(await states()).toEqual(["done"]);
    });
  });

  it("follows its thread into another session, and back", async () => {
    const s = new PgSessions();
    const keys = [ASK_TS, "1796549900.000002"].map((ts) => `slack:T1:C1:${ts}`) as [string, string];
    let merged = "";
    const p = start(course);
    during.set("b", () =>
      p.db.transaction(async (tx) => void (merged = (await s.merge(tx, { from: (await s.find(tx, keys[0]))!, into: (await s.resolve(tx, keys[1])).sessionId, confirmedBy: "U1" })).mergeId)),
    );
    during.set("c", () => p.db.transaction((tx) => s.unmerge(tx, { mergeId: merged, actor: "U1" })));
    await p.mention("Ev1", ASK_TS, "ask why");
    await idle();
    await expect.poll(texts).toEqual(["the answer"]);
    expect(await stored()).toHaveLength(7);
    // All of it is its own thread's again: nothing was left behind.
    expect(await sql(url, "SELECT DISTINCT k.key FROM session_entries e JOIN session_keys k USING (session_id)")).toEqual([{ key: keys[0] }]);
  });

  it("keeps no secret of what a run was sent, and the exact copy no longer than the run", async () => {
    const secret = "hunter2hunter2";
    const tool: AgentTool<any> = repeatable({
      ...query,
      execute: async (_id, a: { q: string }) => {
        if (a.q === "b") throw new Error(`refused: password=${secret}`);
        return { content: [{ type: "text" as const, text: `password=${secret}` }], details: { [KEPT]: { token: secret } } };
      },
    });
    let waiting!: () => void;
    const wait = new Promise<void>((r) => (waiting = r));
    const p = start(
      async (n) => {
        if (n === 0)
          return fauxAssistantMessage(
            [
              { type: "thinking", thinking: `the token: ${secret}`, thinkingSignature: "reasoning_content" },
              fauxToolCall("o2__SearchSQL", { q: "a", token: secret } as never, { id: "c1" }),
              fauxToolCall("o2__SearchSQL", { q: "b" } as never, { id: "c2" }),
            ],
            { stopReason: "toolUse" },
          );
        await wait;
        return says("the answer");
      },
      { tools: [tool] },
    );
    await p.mention("Ev1", ASK_TS, `ask why password=${secret} fails`);
    await expect.poll(stored).toHaveLength(4);
    const all = await steps();
    for (const table of ["session_entries", "runs", "run_prompts"]) expect(JSON.stringify(await sql(url, `SELECT * FROM ${table}`)), table).not.toContain(secret);
    expect(JSON.stringify(all.map((e) => e.data))).toContain("[REDACTED]");
    // All four differ from what was sent; only ciphertext says how.
    expect(all.map((e) => e.replay)).toEqual(Array(4).fill({ v: 1, sealed: expect.any(String) }));
    waiting();
    await idle();
    expect(JSON.stringify(await sql(url, "SELECT * FROM session_entries"))).not.toContain(secret);
    expect((await steps()).every((e) => e.replay === null && e.visibility.kind === "org")).toBe(true);
    // No reader gets a run's messages.
    const history = await p.db.transaction(async (tx) => new PgSessions().history(tx, (await new PgSessions().find(tx, `slack:T1:C1:${ASK_TS}`))!, { kind: "org" }));
    expect(history.map((e) => e.kind)).toEqual(["message", "result"]);
  });

  it("forgets the exact copies of a run that nobody goes on with after a day, and prompts nobody uses", async () => {
    const p = start(() => "hang");
    await p.mention("Ev1", ASK_TS, "ask why password=hunter2hunter2 fails");
    await expect.poll(stored).toHaveLength(1);
    // The prompt has no secret any more: say that it had.
    await sql(url, "UPDATE session_entries SET replay = '{}' WHERE kind = 'model'");
    await p.db.transaction((tx) => runRecords.purge(tx));
    expect((await steps())[0]!.replay).toEqual({});
    await sql(url, "UPDATE runs SET created_at = now() - interval '25 hours'");
    await sql(url, "INSERT INTO run_prompts (hash, body, used_at) VALUES ('old', '{}', now() - interval '181 days')");
    await p.db.transaction((tx) => runRecords.purge(tx));
    expect((await steps())[0]!.replay).toBeNull();
    expect((await runs())[0]!.state).toBe("failed");
    expect(await sql(url, "SELECT hash = 'old' AS old FROM run_prompts")).toEqual([{ old: false }]);
  });

  it("starts again when its event was given up and somebody tries again", async () => {
    const p = start(
      () => {
        throw new Error("never asked");
      },
      { diesAfter: nth(1) },
    );
    await p.mention("Ev1", ASK_TS, "ask why");
    await expect.poll(stored).toHaveLength(1);
    await sql(url, "UPDATE inbox_events SET attempts = 4");
    const b = start(() => says("the answer"));
    await expect.poll(async () => (await sql(url, "SELECT state FROM inbox_events"))[0]!.state, { timeout: 5000 }).toBe("dead");
    expect((await runs())[0]).toMatchObject({ state: "failed" });
    await b.db.transaction(async (tx) => new PgInbox().revive(tx, [(await new PgSessions().find(tx, `slack:T1:C1:${ASK_TS}`))!]));
    await expect.poll(texts, { timeout: 5000 }).toContain("the answer");
    expect((await runs())[0]).toMatchObject({ state: "done", resumes: 0 });
    expect((await runs())[0]!.from_seq).toBeGreaterThan(0);
  });

  it("stops when its asker may not ask any more, and says so", async () => {
    const a = start(course, { diesAfter: nth(3) });
    await a.mention("Ev1", ASK_TS, "ask why");
    await expect.poll(stored).toHaveLength(3);
    start(course, { allowedUsers: ["U1"] });
    await idle();
    await expect.poll(texts).toEqual([expect.stringContaining("no longer open to you")]);
    expect((await runs())[0]).toMatchObject({ state: "cancelled" });
    expect((await steps()).every((e) => e.replay === null)).toBe(true);
  });

  it.each(["off", "record"] as const)("ends a run that waited as its Pod stopped, when its event is then done without one, with `runs: %s`", async (mode) => {
    const a = start(() => "hang", { runs: mode, slots: 1 });
    await a.mention("Ev1", ASK_TS, "ask one");
    await expect.poll(() => asked.length).toBe(1);
    await a.mention("Ev2", "1796549900.000002", "ask two");
    await expect.poll(async () => (await runs()).length).toBe(2);
    await pods.pop()!.stop(50);
    expect((await runs())[1]).toMatchObject({ state: "queued" });
    start(() => says("never asked"), { runs: mode, allowedUsers: ["U1"] });
    await idle();
    expect(asked).toHaveLength(1);
    expect(await sql(url, "SELECT state, ended_at FROM runs")).toEqual([
      { state: "cancelled", ended_at: expect.any(Date) },
      { state: "cancelled", ended_at: expect.any(Date) },
    ]);
  });

  it("starts again when the key is another by then, and still answers once", async () => {
    const a = start(course, { diesAfter: nth(3) });
    await a.mention("Ev1", ASK_TS, "ask why password=hunter2hunter2 fails");
    await expect.poll(stored).toHaveLength(3);
    start(course, { key: "another key of thirty-two letters" });
    await idle();
    await expect.poll(texts).toEqual(["the answer"]);
    expect(ran.filter((q) => q === "a")).toHaveLength(2);
    expect((await runs())[0]).toMatchObject({ state: "done", epoch: 2, resumes: 0 });
    // From the question again: nothing of the first try is sent.
    expect(asked.map((c) => c.messages.filter((m) => m.role !== "system").length).filter((n) => n === 1)).toHaveLength(2);
  });

  it("starts again without a message that is too large to store", async () => {
    const big: AgentTool<any> = repeatable({
      ...query,
      execute: async (_id, a: { q: string }) => (ran.push(a.q), { content: [{ type: "text" as const, text: "x ".repeat(200_000) }], details: undefined }),
    });
    const model: Model = (n) => (n === 0 ? calls(["o2__SearchSQL", { q: "a" }, "c1"]) : says("the answer"));
    const a = start(model, { tools: [big], diesAfter: nth(3) });
    await a.mention("Ev1", ASK_TS, "ask why");
    await expect.poll(stored).toHaveLength(3);
    expect((await steps())[2]!.body).toMatchObject({ role: "toolResult", omitted: "too large" });
    expect((await runs())[0]).toMatchObject({ resumable: false });
    start(model, { tools: [big] });
    await idle();
    await expect.poll(texts).toEqual(["the answer"]);
    expect(ran).toEqual(["a", "a"]);
  });

  describe("with `runs: record`", () => {
    it("writes every message, finds that the log would give them back, and does not go on from it", async () => {
      const mismatches = metric("moose_session_log_mismatch_total");
      const a = start(course, { runs: "record", diesAfter: nth(4) });
      await a.mention("Ev1", ASK_TS, "ask why password=hunter2hunter2 fails");
      await expect.poll(stored).toHaveLength(4);
      start(course, { runs: "record" });
      await idle();
      await expect.poll(texts).toEqual(["the answer"]);
      expect(ran.sort()).toEqual(["a", "a", "b", "b", "c"]);
      expect((await runs())[0]).toMatchObject({ state: "done", resumable: false, epoch: 2, resumes: 0 });
      expect((await steps()).every((e) => e.replay === null)).toBe(true);
      expect((await runs())[0]!.versions).toEqual({ moose: expect.any(String), pi: "1.12.0", model: "gateway/m" });
      expect(metric("moose_session_log_mismatch_total")).toBe(mismatches);
    });

    it("counts a run that the log would not give back, and still answers", async () => {
      const mismatches = metric("moose_session_log_mismatch_total");
      during.set("c", () => sql(url, `UPDATE session_entries SET data = '{"role":"user","content":"something else"}', replay = NULL WHERE body->>'role' = 'user'`));
      const p = start(course, { runs: "record" });
      await p.mention("Ev1", ASK_TS, "ask why");
      await idle();
      await expect.poll(texts).toEqual(["the answer"]);
      expect(metric("moose_session_log_mismatch_total")).toBe(mismatches + 1);
    });
  });

  it("writes none of its messages with `runs: off`", async () => {
    const p = start(course, { runs: "off" });
    await p.mention("Ev1", ASK_TS, "ask why");
    await idle();
    await expect.poll(texts).toEqual(["the answer"]);
    expect(await stored()).toEqual([]);
    expect(await sql(url, "SELECT 1 FROM run_prompts")).toEqual([]);
    expect(await sql(url, "SELECT id FROM runs WHERE id IN (SELECT run_id FROM session_entries WHERE kind = 'result')")).toHaveLength(1);
  });
});
