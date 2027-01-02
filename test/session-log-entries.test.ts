import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PgLateTasks } from "../src/a2a/late.js";
import { createWaker, wakeHandler, wakeKind } from "../src/app/wake.js";
import { MemoryArtifactStore } from "../src/artifacts/index.js";
import { pgTx } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { InboxWorker, PgInbox } from "../src/inbox/index.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import type { RunInput } from "../src/runs/types.js";
import { PgSessions } from "../src/sessions/pg.js";
import { MemoryTriageState } from "../src/triage/state.js";
import { FAKE_SLACK_SQL, pod, type PodOptions } from "./fixtures/inbox-pod.js";

// What Slack messages, alerts and their runs write to the session log (docs/design/033), and what a deletion stops.
// Needs MOOSE_TEST_DATABASE_URL (see database.test.ts).
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const ALERT_TS = "1796549775.000001";
const THREAD = `slack:T1:C1:${ALERT_TS}`;

describe.skipIf(!admin)("the session log of Slack messages and alerts", { timeout: 30_000 }, () => {
  const name = `t_log_${randomBytes(6).toString("hex")}`;
  let url: string;
  const pods: ReturnType<typeof pod>[] = [];

  async function sql(at: string, text: string) {
    const c = new pg.Client({ connectionString: at });
    await c.connect();
    try {
      return (await c.query(text)).rows as Record<string, any>[];
    } finally {
      await c.end();
    }
  }
  const start = (o: Partial<PodOptions> = {}) => {
    const p = pod({ url, name: `p${pods.length}`, logged: true, ...o });
    pods.push(p);
    return p;
  };
  const texts = async () => (await sql(url, "SELECT text FROM fake_slack ORDER BY seq")).map((r) => r.text as string);
  const idle = () => expect.poll(async () => (await sql(url, "SELECT 1 FROM inbox_events WHERE state <> 'done'")).length, { timeout: 15_000, interval: 50 }).toBe(0);
  const entries = () => sql(url, "SELECT e.key, e.kind, e.body, e.visibility, r.origin, r.epoch FROM session_entries e LEFT JOIN runs r ON r.id = e.run_id ORDER BY e.seq");
  const said = async () => (await entries()).map((e) => [e.kind, e.body.phase ?? e.body.text ?? e.body.alert ?? e.body.answer]);
  const runs = () => sql(url, "SELECT origin, state, epoch, work, route, phase, asked_by, keys FROM runs ORDER BY created_at");
  /** `session delete` in the thread of `key`, arriving now: not in the same millisecond as what came before. */
  const erase = (p: ReturnType<typeof pod>, key = THREAD) =>
    p.db.transaction(async (tx) => {
      const { rows } = await pgTx(tx).query<{ session_id: string; at: Date }>("SELECT session_id, clock_timestamp() AS at FROM pg_sleep(0.002), session_keys WHERE key = $1", [key]);
      return p.sessionLog.erase(tx, { sessionId: rows[0]!.session_id, actor: "slack:U1", may: () => true, mayStop: () => true, event: `delete-${Math.random()}`, askedAt: rows[0]!.at });
    });
  /** Holds the runs that `which` picks, until released. */
  const gate = (which: (i: RunInput) => boolean) => {
    let release!: () => void;
    const open = new Promise<void>((r) => (release = r));
    let reached = 0;
    return { release, reached: () => reached, during: async (i: RunInput) => void (which(i) && (reached++, await open)) };
  };

  beforeAll(async () => {
    await sql(admin!, `CREATE DATABASE ${name}`);
    const u = new URL(admin!);
    u.pathname = `/${name}`;
    url = u.href;
    await migrate({ url, log: { info: () => {} } });
    await sql(url, FAKE_SLACK_SQL);
  });
  beforeEach(() => sql(url, "TRUNCATE fake_slack, inbox_events, session_leases, reply_outbox, sessions, session_keys, session_entries, session_merges, session_erasures, runs CASCADE"));
  afterEach(() => Promise.all(pods.splice(0).map((p) => p.stop())));
  afterAll(() => sql(admin!, `DROP DATABASE ${name} WITH (FORCE)`));

  it("has an alert's whole course in order: its post, both runs, a question and its answer", async () => {
    const p = start();
    await p.alert("Ev1", ALERT_TS);
    await idle();
    await p.mention("Ev2", "1796549900.000001", "why?", ALERT_TS);
    await idle();
    // Slack sends both again.
    await p.alert("Ev1", ALERT_TS);
    await p.mention("Ev2", "1796549900.000001", "why?", ALERT_TS);
    await idle();
    expect(await said()).toEqual([
      ["message", "[obs]_CollectorRestarted"],
      ["result", "first_look"],
      ["result", "full"],
      ["message", "why?"],
      ["result", "followup"],
    ]);
    const all = await entries();
    expect(all.every((e) => e.key === THREAD && e.visibility.kind === "org")).toBe(true);
    expect(all[2]!.body).toMatchObject({ route: "triage", state: "done", output: { summary: "summary from full", verdict: "real" } });
    expect(all[4]!.body).toMatchObject({ route: "triage-followup", answer: "answer to why?" });
    const rows = await runs();
    expect(rows.map((r) => [r.work, r.route, r.phase, r.state, r.asked_by])).toEqual([
      ["triage", "triage", "first_look", "done", null],
      ["triage", "triage", "full", "done", null],
      ["triage", "triage-followup", "followup", "done", "U7"],
    ]);
    expect(rows[1]!.origin).toMatch(/^slack:Ev1:triage\/\d{4}-\d{2}-\d{2}\/a1-[0-9a-f]{16}:full$/);
    // Asked under both of the alert's keys, so that a deletion in either one's session reaches it.
    expect(rows[1]!.keys).toEqual([THREAD, expect.stringMatching(/^alert:default:/)]);
  });

  it("records runs that go on side by side in one thread, each result under its run", async () => {
    const full = gate((i) => i.phase === "full");
    const p = start({ during: full.during });
    await p.alert("Ev1", ALERT_TS);
    await expect.poll(full.reached).toBe(1);
    await p.mention("Ev2", "1796549900.000001", "ask about it", ALERT_TS);
    await expect.poll(async () => (await runs()).map((r) => r.state)).toEqual(["done", "running", "done"]);
    full.release();
    await idle();
    expect((await entries()).filter((e) => e.kind === "result").map((e) => [e.body.route, e.origin.split(":").at(-1)])).toEqual([
      ["triage", "first_look"],
      ["kb", "answer"],
      ["triage", "full"],
    ]);
  });

  it("gives a run what its session's other threads hold, and none of a private channel's in a public one", async () => {
    const p = start({ privateChannels: ["C2"] });
    await p.mention("Ev1", "1796549800.000001", "ask one", undefined, "C1");
    await p.mention("Ev2", "1796549800.000002", "ask two", undefined, "C2");
    await idle();
    await sql(url, "UPDATE session_keys SET session_id = (SELECT session_id FROM session_keys WHERE key = 'slack:T1:C1:1796549800.000001')");
    await p.mention("Ev3", "1796549801.000001", "ask three", "1796549800.000001", "C1");
    await p.mention("Ev4", "1796549801.000002", "ask four", "1796549800.000002", "C2");
    await idle();
    const given = (q: string) => JSON.stringify(p.inputs.find((i) => i.question === q)!.context ?? null);
    expect(given("ask three")).toBe("null");
    expect(p.inputs.find((i) => i.question === "ask four")!.notes!.join()).toContain("`session` in <page_context>");
    expect(given("ask four")).toContain("answer to ask one");
    expect(given("ask four")).not.toContain("answer to ask two");
    expect((await entries()).filter((e) => e.key.includes(":C2:")).map((e) => e.visibility.place)).toEqual(Array(4).fill("slack:T1:C2"));
  });

  it("keeps a run's row and one result when its event is run again after the Pod was lost", async () => {
    const state = new MemoryTriageState();
    const a = start({ mode: "hang", state });
    await a.alert("Ev1", ALERT_TS);
    await expect.poll(async () => (await runs()).length).toBe(1);
    await pods.pop()!.stop();
    start({ state });
    await idle();
    expect((await runs()).map((r) => [r.phase, r.state, r.epoch])).toEqual([
      ["first_look", "done", 2],
      ["full", "done", 1],
    ]);
    expect(await said()).toEqual([
      ["message", "[obs]_CollectorRestarted"],
      ["result", "first_look"],
      ["result", "full"],
    ]);
  });

  it("counts an alert that does not come through the inbox from its post, for all its runs", async () => {
    const p = start({ on: false });
    // Somebody has mentioned the bot in its thread before.
    await p.db.transaction((tx) => new PgSessions().resolve(tx, THREAD));
    await p.alert("Ev1", ALERT_TS);
    await expect.poll(async () => await texts(), { timeout: 15_000 }).toEqual([expect.stringContaining("summary from full")]);
    const rows = await sql(url, "SELECT phase, state, asked_at, keys FROM runs ORDER BY created_at");
    expect(rows.map((r) => [r.phase, r.state])).toEqual([
      ["first_look", "done"],
      ["full", "done"],
    ]);
    for (const r of rows) {
      expect(r.asked_at).toEqual(new Date(Number(ALERT_TS) * 1000));
      expect(r.keys).toEqual([THREAD, expect.stringMatching(/^alert:default:/)]);
    }
  });

  it.each(["off", "record"] as const)("answers as before when the log's tables cannot be written, with `runs: %s`", async (runs) => {
    await sql(url, "ALTER TABLE runs RENAME TO runs_gone");
    try {
      const p = start({ runs });
      await p.alert("Ev1", ALERT_TS);
      await p.mention("Ev2", "1796549900.000001", "ask it");
      await idle();
      await expect.poll(async () => (await texts()).sort()).toEqual([expect.stringContaining("summary from full"), "answer to ask it"]);
    } finally {
      await sql(url, "ALTER TABLE runs_gone RENAME TO runs");
    }
  });

  it("does not store a link code, nor anything while switched off", async () => {
    const p = start();
    await p.mention("Ev1", "1796549900.000001", "identity link gitlab 1234-5678");
    await idle();
    expect((await said())[0]).toEqual(["message", "identity link"]);
    await pods.pop()!.stop();
    await sql(url, "TRUNCATE session_entries, runs CASCADE");
    const off = start({ logged: false });
    await off.alert("Ev2", ALERT_TS);
    await off.mention("Ev3", "1796549901.000001", "ask it");
    await idle();
    expect([await entries(), await runs()]).toEqual([[], []]);
    expect(await sql(url, "SELECT 1 FROM inbox_events WHERE dedupe_key IN ('Ev2', 'Ev3') AND payload::jsonb ? 'asked'")).toEqual([]);
  });

  it("stores and answers what comes in while the threads are merged and separated", async () => {
    const p = start();
    const threads = ["1796549800.000001", "1796549800.000002"];
    for (const [i, t] of threads.entries()) await p.mention(`Ev${i}`, t, "ask first");
    await idle();
    const sessions = new PgSessions();
    const [a, b] = (await sql(url, "SELECT session_id FROM session_keys ORDER BY key")).map((r) => r.session_id as string);
    let going = true;
    const failed: unknown[] = [];
    const merging = (async () => {
      for (let turn = 0; going; turn++) {
        const [from, into] = turn % 2 ? [a!, b!] : [b!, a!];
        try {
          const { mergeId } = await p.db.transaction((tx) => sessions.merge(tx, { from, into, confirmedBy: "U1" }));
          await p.db.transaction((tx) => sessions.unmerge(tx, { mergeId, actor: "U1" }));
        } catch (err) {
          failed.push(err);
        }
      }
    })();
    await Promise.all(
      threads.map(async (t, i) => {
        for (let n = 0; n < 25; n++) await p.mention(`Ev${i}-${n}`, `179654990${i}.${String(n).padStart(6, "0")}`, `ask ${i}-${n}`, t);
      }),
    );
    await idle();
    going = false;
    await merging;
    expect(failed).toEqual([]);
    expect(await sql(url, "SELECT kind, count(*)::int AS n FROM session_entries GROUP BY kind ORDER BY kind")).toEqual([
      { kind: "message", n: 52 },
      { kind: "result", n: 52 },
    ]);
    expect(await sql(url, "SELECT 1 FROM session_entries e JOIN session_keys k ON k.key = e.key WHERE k.session_id <> e.session_id")).toEqual([]);
  });

  describe("after a deletion", () => {
    it("ends the triage under way, says so, and triages anew when asked", async () => {
      const full = gate((i) => i.phase === "full");
      const p = start({ during: full.during });
      await p.alert("Ev1", ALERT_TS);
      await expect.poll(full.reached).toBe(1);
      expect(await erase(p)).toEqual({ entries: 2 });
      full.release();
      await idle();
      await expect.poll(async () => await texts()).toEqual([expect.stringContaining("The triage was stopped")]);
      expect(await said()).toEqual([]);
      expect((await runs()).map((r) => r.state)).toEqual(["done", "cancelled"]);
      await p.mention("Ev2", "1796549900.000001", "triage again", ALERT_TS);
      await idle();
      await expect.poll(async () => await texts()).toEqual([expect.stringContaining("The triage was stopped"), expect.stringContaining("summary from full")]);
      expect(await said()).toEqual([
        ["message", "triage again"],
        ["result", "first_look"],
        ["result", "full"],
      ]);
    });

    it("triages the alerts a stopped triage answered for: those of its burst, before the deletion and after", async () => {
      const first = gate((i) => i.phase === "first_look");
      const p = start({ burst: { windowSec: 30, quietSec: 0.2 }, during: first.during });
      const other = (n: number) => ({ group_key: `g${n}`, firing_started_at: 1796549774980630 + n * 1e6 });
      await p.alert("Ev1", ALERT_TS);
      await expect.poll(first.reached).toBe(1);
      await p.alert("Ev2", "1796549785.000001", other(2));
      await expect.poll(async () => (await texts()).length).toBe(2);
      await erase(p);
      await p.alert("Ev3", "1796549786.000001", other(3));
      await expect.poll(async () => (await texts()).length).toBe(3);
      first.release();
      await idle();
      await expect
        .poll(async () =>
          (await sql(url, "SELECT thread_ts, text FROM fake_slack ORDER BY thread_ts")).map((r) => [r.thread_ts, r.text.includes("summary from full") ? "triaged" : r.text.slice(0, 22)]),
        )
        .toEqual([
          [ALERT_TS, "The triage was stopped"],
          ["1796549785.000001", "triaged"],
          ["1796549786.000001", "triaged"],
        ]);
      // Each triage and reply is in its own alert's flow, whichever event brought it about.
      const own = "(SELECT id FROM inbox_events WHERE payload::text LIKE '%' || t.ts || '%')";
      for (const from of ["(SELECT flow_id, target->>'threadTs' AS ts FROM reply_outbox)", "(SELECT flow_id, split_part(k, ':', 4) AS ts FROM runs, unnest(keys) k WHERE k LIKE 'slack:%')"])
        expect(await sql(url, `SELECT DISTINCT ts, flow_id = ${own} AS own FROM ${from} t ORDER BY ts`)).toEqual([ALERT_TS, "1796549785.000001", "1796549786.000001"].map((ts) => ({ ts, own: true })));
      // The alert's next firing leads a burst of its own.
      await p.alert("Ev4", "1796549787.000001", other(4));
      await idle();
      await expect.poll(async () => (await texts()).at(-1)).toContain("summary from full");
    });

    it("leaves a burst's member alone that triages itself, and triages one that is listed twice once", async () => {
      const state = new MemoryTriageState();
      const first = gate((i) => i.phase === "first_look");
      const p = start({ state, burst: { windowSec: 30, quietSec: 0.2 }, during: first.during });
      await p.alert("Ev1", ALERT_TS);
      await expect.poll(first.reached).toBe(1);
      for (const n of [2, 3]) await p.alert(`Ev${n}`, `179654978${n}.000001`, { group_key: `g${n}`, firing_started_at: 1796549774980630 + n * 1e6 });
      await expect.poll(async () => (await texts()).length).toBe(3);
      const leader = (await sql(url, "SELECT metadata->'event_payload'->>'triage' AS leader FROM fake_slack WHERE metadata->'event_payload'->>'triage' IS NOT NULL"))[0]!.leader as string;
      const [, two, three] = (await state.burst(leader)).members;
      await state.publish(two!.firing, { seq: 3, rendered: { text: "its own answer", blocks: [] }, shows: { firing: two!.firing, record: "r" } });
      await state.joinBurst("https://o2.example.com|default/a1", three!, 30_000);
      expect((await state.burst(leader)).members).toHaveLength(4);
      await erase(p);
      first.release();
      await idle();
      expect(p.inputs.map((i) => i.phase)).toEqual(["first_look", "first_look", "full"]);
    });

    it("posts no conclusion of a run that ended just before", async () => {
      const store = new MemoryArtifactStore();
      const saved = gate(() => true);
      const put = store.put.bind(store);
      store.put = async (...a: Parameters<typeof put>) => (await saved.during({} as RunInput), put(...a));
      const p = start({ store });
      await p.alert("Ev1", ALERT_TS);
      await expect.poll(saved.reached).toBe(1);
      expect((await runs()).map((r) => r.state)).toEqual(["done", "done"]);
      await erase(p);
      saved.release();
      await idle();
      await expect.poll(texts).toEqual([expect.stringContaining("The triage was stopped")]);
    });

    it("starts no full run once the first look's content is gone", async () => {
      const first = gate((i) => i.phase === "first_look");
      const p = start({ during: first.during });
      await p.alert("Ev1", ALERT_TS);
      await expect.poll(first.reached).toBe(1);
      // By the alert's own key: grouping may have moved it to another session than the thread.
      const [alert] = await sql(url, "SELECT key FROM session_keys WHERE key LIKE 'alert:%'");
      await erase(p, alert!.key);
      first.release();
      await idle();
      expect(p.inputs.map((i) => i.phase)).toEqual(["first_look"]);
      await expect.poll(async () => await texts()).toEqual([expect.stringContaining("The triage was stopped")]);
    });

    it("leaves out a question that waited, tells its author, and answers a later one", async () => {
      const one = gate((i) => i.question === "ask one");
      const p = start({ during: one.during });
      await p.mention("Ev1", "1796549900.000001", "ask one", ALERT_TS);
      await expect.poll(one.reached).toBe(1);
      await p.mention("Ev2", "1796549901.000001", "ask 二", ALERT_TS);
      await erase(p);
      await p.mention("Ev3", "1796549902.000001", "ask three", ALERT_TS);
      one.release();
      await idle();
      await expect.poll(async () => (await texts()).length).toBe(3);
      expect(await texts()).toEqual([expect.stringContaining("stored content was deleted after you asked"), expect.stringContaining("被删除"), "answer to ask three"]);
      expect(p.inputs.map((i) => i.question)).toEqual(["ask one", "ask three"]);
      expect(await said()).toEqual([
        ["message", "ask three"],
        ["result", "answer to ask three"],
      ]);
    });

    it("drops an agent's late answer to what was asked before, and posts one asked for since", async () => {
      const p = start();
      await p.mention("Ev1", "1796549900.000001", "ask one", ALERT_TS);
      await idle();
      const arrive = (key: string, at: string) =>
        p.db.transaction((tx) =>
          p.durable.storeArrival(tx, {
            key,
            team: "T1",
            at,
            visibility: { kind: "org" },
            arrival: { thread: { channel: "C1", threadTs: ALERT_TS, asked: { route: "gone", user: "U7", ts: "1.1" } }, from: "Storage agent", text: `says ${key}`, post: `*Answer*: ${key}` },
          }),
        );
      const before = new Date((await sql(url, "SELECT clock_timestamp() AS at"))[0]!.at).toISOString();
      await erase(p);
      await arrive("old", before);
      await arrive("new", new Date((await sql(url, "SELECT clock_timestamp() AS at"))[0]!.at).toISOString());
      await idle();
      await expect.poll(async () => (await texts()).slice(1)).toEqual(["*Answer*: new"]);
      expect(await said()).toEqual([["message", "says new"]]);
    });

    it("wakes a thread only for what was asked since, and waits for no answer asked for before", async () => {
      const p = start();
      const at = async () => (await sql(url, "SELECT extract(epoch FROM clock_timestamp())::numeric(20, 6)::text AS ts"))[0]!.ts as string;
      const asked = (ts: string) => ({ channel: "C1", threadTs: ALERT_TS, asked: { route: "kb", user: "U7", ts } });
      const goneOn: string[] = [];
      const inbox = new PgInbox();
      const worker = new InboxWorker({ db: p.db, inbox, holder: "wakes", log: { info: () => {}, warn: () => {}, error: () => {} }, settleMs: 0, concurrency: 2, pollMs: 20 });
      const onWake = async (w: { key: string }) => (w.key.startsWith("post") ? w.key : { from: "Storage agent", text: w.key, post: w.key });
      const goOn = async (_tx: unknown, a: { arrival: { text: string } }) => void goneOn.push(a.arrival.text);
      worker.handle(wakeKind("demo"), wakeHandler({ extension: "demo", onWake, outbox: new PgReplyOutbox(), sessions: new PgSessions(), goOn, team: async () => "T1", sessionLog: p.sessionLog }));
      const waker = createWaker({ extension: "demo", inbox });
      const tasks = new PgLateTasks();
      await p.mention("Ev1", "1796549900.000001", "ask one", ALERT_TS);
      await idle();

      const before = await at();
      const wait = (taskId: string, threadTs: string) =>
        p.db.transaction((tx) => tasks.add(tx, { agent: "storage", taskId, thread: { channel: "C1", threadTs }, lang: "en", deadlineAt: new Date(Date.now() + 60_000) }));
      await wait("here", ALERT_TS);
      await wait("elsewhere", "1.1");
      await erase(p);
      await p.db.transaction((tx) => tasks.drop(tx, [THREAD, "alert:default:a1"]));
      expect(await sql(url, "SELECT task_id FROM a2a_tasks WHERE ended_at IS NULL")).toEqual([{ task_id: "elsewhere" }]);

      const since = await at();
      await p.db.transaction(async (tx) => {
        for (const [when, ts] of [
          ["old", before],
          ["new", since],
        ] as const)
          for (const kind of ["post", "run"]) await waker.wake(tx, { key: `${kind} ${when}`, thread: asked(ts), data: null });
      });
      worker.start();
      await idle();
      await worker.drain(1000);
      expect(goneOn).toEqual(["run new"]);
      expect(await sql(url, "SELECT body->>'text' AS text FROM reply_outbox WHERE body->>'text' LIKE 'post%'")).toEqual([{ text: "post new" }]);
    });
  });
});
