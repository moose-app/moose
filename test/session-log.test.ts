import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Database, DatabaseUnavailable, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { inboxRun, type InboxRun } from "../src/inbox/context.js";
import { PgInbox } from "../src/inbox/pg.js";
import type { RunResult } from "../src/runs/types.js";
import { attach } from "../src/sessions/attach.js";
import { cause, Withdrawn, type Cause } from "../src/sessions/cause.js";
import { MAX_ENTRY_BYTES } from "../src/sessions/journal.js";
import { runRecords, SessionLog, type EraseRequest, type RunSpec } from "../src/sessions/log.js";
import { PgSessions, RETENTION_DAYS } from "../src/sessions/pg.js";
import { Places } from "../src/sessions/places.js";
import type { Audience } from "../src/sessions/visibility.js";
import { LeaseLost, type Tx } from "../src/store/index.js";
import type { Job } from "../src/store/jobs.js";
import { sessionKey } from "../src/store/sessions.js";

// The session log (docs/design/033-session-log.md). Needs MOOSE_TEST_DATABASE_URL (see database.test.ts).
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const SECRET = `ghp_${"a1B2".repeat(9)}`;

const channels: Record<string, { kind: string; shared?: boolean }> = { CPUB: { kind: "public" }, CPRIV: { kind: "private" }, CEXT: { kind: "public", shared: true }, CGONE: { kind: "unknown" } };
const onMr = (j: { spec: unknown }) => !!j.spec && typeof j.spec === "object" && "iid" in j.spec;
const placesOf = (more: Partial<ConstructorParameters<typeof Places>[0]> = {}) =>
  new Places({
    slack: () => ({ channel: async (id: string) => ({ id, name: id, ...(channels[id] as { kind: "public" }) }), botWorkspace: async () => ({ teamId: "T1" }) }),
    gitlab: { project: async (p) => ({ visibility: p === "g/open" ? "public" : p === "g/internal" ? "internal" : "private", merge_requests_access_level: "enabled" }) },
    log: quiet,
    ...more,
  });

describe("places", () => {
  it("reads who may read a place, and takes an unknown one as narrow", async () => {
    const p = placesOf();
    expect(await p.source("slack:T1:CPUB")).toEqual({ kind: "org" });
    expect(await p.source("slack:T1:CPRIV")).toEqual({ kind: "place", place: "slack:T1:CPRIV" });
    expect(await p.source("slack:T1:CEXT")).toEqual({ kind: "place", place: "slack:T1:CEXT", external: true });
    expect(await p.source("slack:T1:CGONE")).toEqual({ kind: "place", place: "slack:T1:CGONE" });
    // It may have outsiders: nothing for the company only goes there.
    expect(await p.destination("slack:T1:CGONE")).toEqual({ kind: "place", place: "slack:T1:CGONE", external: true });
    expect(await p.source("gitlab:git.example.com:g/open")).toEqual({ kind: "public" });
    expect(await p.source("gitlab:git.example.com:g/internal")).toEqual({ kind: "org" });
    expect(await p.source("gitlab:git.example.com:g/p")).toEqual({ kind: "place", place: "gitlab:git.example.com:g/p" });
    expect(p.known("slack:T1:CPUB")).toEqual({ kind: "org" });
    // GitLab may keep a project's merge requests from those who see the project.
    for (const access of [{ merge_requests_access_level: "private" }, {}]) {
      const members = placesOf({ gitlab: { project: async () => ({ visibility: "public", ...access }) } });
      expect(await members.source("gitlab:git.example.com:g/open")).toEqual({ kind: "place", place: "gitlab:git.example.com:g/open" });
    }
    expect(await p.source("gitlab:git.example.com:8443:g/open")).toEqual({ kind: "public" });
    expect(await placesOf({ github: { project: async () => ({ visibility: "public" }) } }).source("github:github.com:acme/app")).toEqual({ kind: "public" });
    expect(p.known("slack:T1:CNEW")).toEqual({ kind: "place", place: "slack:T1:CNEW" });
  });

  it("does not wait for a platform that hangs or fails", async () => {
    const p = placesOf({
      slack: () => ({ channel: () => new Promise(() => {}), botWorkspace: () => new Promise(() => {}) }),
      gitlab: { project: () => Promise.reject(new Error("down")) },
      waitMs: 20,
    });
    expect(await p.source("slack:T1:CPUB")).toEqual({ kind: "place", place: "slack:T1:CPUB" });
    expect(await p.team()).toBeUndefined();
    expect(await p.source("gitlab:h:g/open")).toEqual({ kind: "place", place: "gitlab:h:g/open" });
  });
});

describe.skipIf(!admin)("the session log on PostgreSQL", () => {
  const name = `t_${randomBytes(6).toString("hex")}`;
  const sessions = new PgSessions();
  const inbox = new PgInbox();
  let db: Database;
  let log: SessionLog;
  const dropped: string[][] = [];

  async function server(text: string) {
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    try {
      await c.query(text);
    } finally {
      await c.end();
    }
  }
  beforeAll(async () => {
    await server(`CREATE DATABASE ${name}`);
    const url = new URL(admin!);
    url.pathname = `/${name}`;
    await migrate({ url: url.href, log: quiet });
    db = new Database({ url: url.href, poolSize: 12, queryTimeoutMs: 5000, log: quiet, migrationsDir: MIGRATIONS_DIR });
    log = new SessionLog({
      db,
      places: placesOf(),
      log: quiet,
      onErase: async (_tx, keys) => void dropped.push(keys),
      jobKey: (j) => (onMr(j) ? mr : undefined),
      jobPlace: (j) => (onMr(j) ? "gitlab:git.example.com:g/p" : undefined),
      retryMs: [1, 1],
    });
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  const sql = async (text: string, values: unknown[] = []) => (await tx((t) => pgTx(t).query(text, values))).rows as Record<string, any>[];
  beforeEach(async () => {
    dropped.length = 0;
    await sql("TRUNCATE sessions, session_keys, session_entries, session_merges, session_erasures, runs, inbox_events, session_leases, workspace_jobs CASCADE");
  });

  const thread = sessionKey.slack("T1", "CPUB", "1.1");
  const other = sessionKey.slack("T1", "CPUB", "2.2");
  const alert = sessionKey.alert("org", "rule/g/1");
  const mr = sessionKey.gitlabMr("git.example.com", "g/p", 7);
  const org: Audience = { kind: "org" };
  const place = "slack:T1:CPUB";
  /** By the database's clock, which stamps events: not in the same millisecond as what came before. */
  const now = async (msAgo = 0) => new Date((await sql("SELECT clock_timestamp() AS at FROM pg_sleep(0.002)"))[0]!.at.getTime() - msAgo);

  const session = (...keys: string[]) =>
    tx(async (t) => {
      const { sessionId } = await sessions.resolve(t, keys[0]!);
      for (const k of keys.slice(1)) await sessions.bind(t, sessionId, k);
      return sessionId;
    });
  let events = 0;
  /** A message as its entry stores it: with its inbox event, in one transaction. */
  const say = (key: string, text: string, o: { event?: string; visibility?: Audience } = {}) =>
    tx(async (t) => {
      await log.hold(t, [key]);
      const { sessionId } = await attach(t, sessions, [key]);
      const dedupeKey = o.event ?? `Ev${++events}`;
      const added = await inbox.add(t, { source: "slack", dedupeKey, sessionId, kind: "x", payload: {} });
      if (!added.duplicate) await log.message(t, { event: added.id, key, dedupeKey: `slack:${dedupeKey}`, body: { from: "U1", text }, visibility: o.visibility ?? org });
      return added.id;
    });
  const bodies = async (key = thread) =>
    (await sql("SELECT e.body FROM session_entries e JOIN session_keys k ON k.session_id = e.session_id WHERE k.key = $1 ORDER BY e.seq", [key])).map((r) => r.body);
  const spec = (more: Partial<RunSpec> = {}): RunSpec => ({ name: "answer", work: "chat", route: "kb", askedBy: "U1", key: thread, place, private: false, ...more });
  const result = (more: Partial<RunResult> = {}): RunResult => ({
    id: "r",
    sessionId: "s",
    state: "done",
    answer: "it was the disk",
    steps: 1,
    toolCalls: 2,
    usage: { inputTokens: 1, outputTokens: 1 },
    durationMs: 5,
    ...more,
  });
  const asked = (key: string, more: Partial<Cause> = {}): Cause => ({
    keys: [thread],
    at: new Date(Date.now() + 60_000).toISOString(),
    event: { id: "00000000-0000-4000-8000-000000000001", key: `slack:${key}` },
    ...more,
  });
  const erase = async (key = thread, more: Partial<EraseRequest> = {}) => {
    const askedAt = more.askedAt ?? (await now());
    return tx(async (t) =>
      log.erase(t, { sessionId: (await sessions.find(t, key))!, actor: "slack:U1", may: () => true, mayStop: (by) => by === undefined || by === "U1", event: `del${++events}`, ...more, askedAt }),
    );
  };

  it("writes a message once with its event, redacted and cut, and a result that is too large without its text", async () => {
    await say(thread, `my token is ${SECRET}`, { event: "E1" });
    await say(thread, "again", { event: "E1" });
    await say(thread, "ab ".repeat(MAX_ENTRY_BYTES / 2));
    await log.finish(await cause.run(asked("E2"), () => log.start(spec())), result({ answer: "ab ".repeat(MAX_ENTRY_BYTES / 2) }));
    const got = await bodies();
    expect(got).toHaveLength(3);
    expect(got[0].text).toContain("[REDACTED]");
    expect(got[1].text).toHaveLength(16_001);
    expect(got[2]).toEqual({ omitted: "too large", bytes: expect.any(Number) });
  });

  it("stores text that jsonb refuses, and a secret known only by its name", async () => {
    await say(thread, "a\0b\uD800c");
    const run = await cause.run(asked("E1"), () => log.start(spec()));
    await log.finish(run, result({ output: { password: "hunter2hunter2", note: "fine", raw: "x\0y" } }));
    expect((await bodies())[0].text).toBe("a\uFFFDb\uFFFDc");
    expect((await bodies())[1].output).toEqual({ password: "[REDACTED]", note: "fine", raw: "x\uFFFDy" });
    expect(JSON.stringify(await sql("SELECT data FROM session_entries WHERE run_id IS NOT NULL"))).not.toContain("hunter2");
  });

  it("keeps what a run says of its result to others in its place, and none of it when it says nothing", async () => {
    for (const [event, told] of [
      ["E1", { answer: "", output: { verdict: "real" } }],
      ["E2", undefined],
    ] as const) {
      await sql("TRUNCATE session_entries CASCADE");
      await session(thread);
      const run = await cause.run(asked(event), () => log.start(spec({ told: () => told })));
      await log.finish(run, result({ answer: "the code says so", output: { verdict: "real", detail: "the code says so" } }));
      const [kept] = await bodies();
      expect(kept.output).toEqual(told?.output);
      // `data`, which no reader gets, has the result whole.
      expect(JSON.stringify(kept)).not.toContain("the code says so");
    }
  });

  it("records a run and its result, and of a private one only how it ended", async () => {
    await session(thread);
    for (const [event, hidden] of [
      ["E1", false],
      ["E2", true],
    ] as const) {
      const run = await cause.run(asked(event), () => log.start(spec({ private: hidden })));
      expect((await sql("SELECT state, asked_by, keys FROM runs WHERE origin = $1", [`slack:${event}:answer`]))[0]).toEqual({ state: "running", asked_by: "U1", keys: [thread] });
      await log.finish(run, result());
    }
    expect(await bodies()).toEqual([
      { route: "kb", state: "done", answer: "it was the disk" },
      { route: "kb", state: "done" },
    ]);
    expect(await sql("SELECT r.state, r.ended_at IS NOT NULL AS ended, e.data->>'answer' AS data FROM runs r JOIN session_entries e ON e.run_id = r.id ORDER BY e.seq")).toEqual([
      { state: "done", ended: true, data: "it was the disk" },
      { state: "done", ended: true, data: null },
    ]);
  });

  it("gives an event handled again its run with a new epoch, and drops the first holder's result", async () => {
    await session(thread);
    const c = asked("E1");
    const first = await cause.run(c, () => log.start(spec()));
    const second = await cause.run(c, () => log.start(spec()));
    expect(second).toMatchObject({ id: first!.id, epoch: 2 });
    await log.finish(first, result({ answer: "stale" }));
    await log.finish(second, result({ answer: "fresh" }));
    expect((await bodies()).map((b) => b.answer)).toEqual(["fresh"]);
    // Two alerts triaged in one event, and one alert's two runs, are runs of their own.
    const ids = await cause.run(c, () => Promise.all(["a:full", "b:full", "a:first_look"].map((n) => log.start(spec({ name: n })))));
    expect(new Set(ids.map((r) => r!.id)).size).toBe(3);
  });

  it("goes on unrecorded without the database, but not without its lease", async () => {
    await session(thread);
    let tries = 0;
    const away = {
      write: async () => {
        tries++;
        throw new DatabaseUnavailable("away");
      },
    } as unknown as InboxRun;
    expect(await inboxRun.run(away, () => log.start(spec()))).toBeUndefined();
    expect(tries).toBe(3);
    expect(away.failed).toBeUndefined();
    await log.finish(undefined, result());
    const lost = {
      write: async () => {
        throw new LeaseLost("s");
      },
    } as unknown as InboxRun;
    await expect(inboxRun.run(lost, () => log.start(spec()))).rejects.toThrow(LeaseLost);
    expect(lost.failed).toBeInstanceOf(LeaseLost);
  });

  it("lists each of two interleaved runs' entries, and moves them with their key when a merge is undone", async () => {
    const [a, b] = [await session(thread), await session(other)];
    const { mergeId } = await tx((t) => sessions.merge(t, { from: b, into: a, confirmedBy: "u" }));
    const one = await cause.run(asked("E1"), () => log.start(spec()));
    const two = await cause.run(asked("E2", { keys: [other] }), () => log.start(spec({ key: other })));
    await log.finish(two, result({ answer: "two" }));
    await log.finish(one, result({ answer: "one" }));
    expect((await tx((t) => sessions.history(t, a, org))).map((e) => [e.runId, (e.body as { answer: string }).answer])).toEqual([
      [two!.id, "two"],
      [one!.id, "one"],
    ]);
    await tx((t) => sessions.unmerge(t, { mergeId, actor: "u" }));
    expect((await bodies(thread)).map((x) => x.answer)).toEqual(["one"]);
    expect((await bodies(other)).map((x) => x.answer)).toEqual(["two"]);
  });

  describe("deletion", () => {
    it("ends what is open and lets nothing asked before it be written or started", async () => {
      await session(thread, alert);
      const c = asked("E1", { keys: [alert, thread], at: (await now(1000)).toISOString() });
      await say(thread, "before");
      const looking = await cause.run(c, () => log.start(spec({ name: "r:first_look", work: "triage" })));
      expect(await erase()).toEqual({ entries: 1 });
      expect(dropped).toEqual([[alert, thread]]);
      expect((await sql("SELECT state FROM runs"))[0]).toEqual({ state: "cancelled" });
      await expect(log.finish(looking, result())).rejects.toThrow(Withdrawn);
      await expect(cause.run(c, () => log.start(spec({ name: "r:full" })))).rejects.toThrow(Withdrawn);
      // A private one neither.
      await expect(cause.run(c, () => log.start(spec({ name: "x", private: true })))).rejects.toThrow(Withdrawn);
      expect(await log.stillAsked(c)).toBe(false);
      expect(await bodies()).toEqual([]);
      await say(thread, "after");
      expect(await log.stillAsked(asked("E2"))).toBe(true);
      expect(await bodies()).toHaveLength(1);
    });

    it("counts under either key of an alert, after a merge and after its undo", async () => {
      const [a, b] = [await session(thread), await session(other)];
      await session(alert);
      const before = (await now()).toISOString();
      const old = (keys: string[]) => asked("E9", { keys, at: before });
      await new Promise((r) => setTimeout(r, 5));
      const { mergeId } = await tx((t) => sessions.merge(t, { from: b, into: a, confirmedBy: "u" }));
      await erase(thread);
      await tx((t) => sessions.unmerge(t, { mergeId, actor: "u" }));
      for (const keys of [[thread], [other], [alert, other]]) expect(await log.stillAsked(old(keys))).toBe(false);
      expect(await log.stillAsked(old([alert]))).toBe(true);
      await tx(async (t) => sessions.merge(t, { from: (await sessions.find(t, thread))!, into: (await sessions.find(t, alert))!, confirmedBy: "u" }));
      expect(await log.stillAsked(old([thread]))).toBe(false);
    });

    it("keeps what came after the command, and deletes nothing more when the command runs again", async () => {
      await say(thread, "before");
      const askedAt = await now();
      await new Promise((r) => setTimeout(r, 5));
      await say(thread, "after");
      expect(await erase(thread, { event: "D", askedAt })).toEqual({ entries: 1 });
      expect((await bodies()).map((b) => b.text)).toEqual(["after"]);
      expect(await erase(thread, { event: "D" })).toEqual({ entries: 0 });
      expect(await bodies()).toHaveLength(1);
      // The command itself, handled again after its Pod was lost.
      expect(await log.stillAsked(asked("D", { at: askedAt.toISOString() }))).toBe(true);
    });

    it("is refused while a job is open, or a run that is not the person's to stop", async () => {
      const id = await session(thread);
      await sql("INSERT INTO workspace_jobs (idempotency_key, session_id, kind, spec) VALUES ('j', $1, 'code', '{}')", [id]);
      expect(await erase()).toEqual({ refused: "job" });
      await sql("UPDATE workspace_jobs SET state = 'cancelled'");
      await cause.run(asked("E1"), () => log.start(spec({ askedBy: "U2" })));
      expect(await erase()).toEqual({ refused: "run" });
      expect((await sql("SELECT state FROM runs"))[0]).toEqual({ state: "running" });
      expect(await erase(thread, { mayStop: () => true })).toEqual({ entries: 0 });
      expect((await sql("SELECT state FROM runs"))[0]).toEqual({ state: "cancelled" });
    });

    it("leaves no trace of a job that was asked for before it", async () => {
      const sessionId = await session(thread);
      const createdAt = await now();
      const job = (more: Partial<Job>): Job => ({
        id: "j1",
        idempotencyKey: "j1",
        sessionId,
        kind: "code",
        spec: { repo: "r", prompt: "p" },
        state: "succeeded",
        attempts: 1,
        createdAt,
        result: { status: "ok", patch: "secret diff" },
        ...more,
      });
      await tx((t) => log.job(t, job({})));
      await tx((t) => log.job(t, job({})));
      expect(await bodies()).toEqual([{ job: "j1", kind: "code", state: "succeeded", repo: "r", status: "ok" }]);
      await new Promise((r) => setTimeout(r, 5));
      await erase();
      await tx((t) => log.job(t, job({ id: "j2" })));
      expect(await bodies()).toEqual([]);
    });
  });

  it("writes the steps of an action where its proposal is, and none once that is deleted", async () => {
    await session(thread);
    const proposedAt = await now(50);
    const step = (event: string) => ({ id: "a1", event, actor: "U1", type: "restart", cluster: "c", namespace: "n", name: "web", at: proposedAt });
    await tx((t) => log.proposed(t, step("proposed"), { key: thread, visibility: org }));
    await tx(async (t) => (await log.holdActions(t, ["a1", "unknown"]))(step("approved")));
    expect((await bodies()).map((b) => b.event)).toEqual(["proposed", "approved"]);
    await erase();
    await tx(async (t) => (await log.holdActions(t, ["a1"]))(step("claimed")));
    expect(await bodies()).toEqual([]);
  });

  it("writes a review's end where its merge request is, for whom may read the project", async () => {
    const own = await session(`${mr}:review`);
    const id = await session(mr);
    const review = { id: "j", idempotencyKey: "j", sessionId: own, kind: "review", spec: { project: "g/p", iid: 7 }, state: "failed", attempts: 1, createdAt: new Date() } as Job;
    await log.jobAudience(review);
    await tx(async (t) => {
      await log.holdJobs(t, [review]);
      await log.job(t, review);
    });
    expect(await sql("SELECT session_id, visibility FROM session_entries")).toEqual([{ session_id: id, visibility: { kind: "place", place: "gitlab:git.example.com:g/p" } }]);
  });

  it("tells a thread what the rest of its session says, and nothing from a private channel", async () => {
    const a = await session(thread);
    const secret = sessionKey.slack("T1", "CPRIV", "3.3");
    await say(thread, "here already");
    await say(other, "there");
    await say(secret, "TOPSECRET", { visibility: { kind: "place", place: "slack:T1:CPRIV" } });
    for (const key of [other, secret]) await tx(async (t) => sessions.merge(t, { from: (await sessions.find(t, key))!, into: a, confirmedBy: "u" }));
    const c = asked("E1", { keys: [other] });
    for (const answer of ["first try", "it was the disk"]) await log.finish(await cause.run(c, () => log.start(spec({ key: other }))), result({ answer }));
    await log.finish(await cause.run(asked("E2", { keys: [other] }), () => log.start(spec({ key: other, private: true }))), result());
    const got = await log.recall(thread, place);
    expect(got.map((e) => [e.kind, e.text ?? e.answer, e.where])).toEqual([
      ["message", "there", "Slack thread 2.2 in <#CPUB>"],
      ["result", "it was the disk", "Slack thread 2.2 in <#CPUB>"],
    ]);
    expect(JSON.stringify(await log.recall(thread, "slack:T1:CPRIV"))).toContain("TOPSECRET");
    expect(await log.recall(thread, "slack:T1:CEXT")).toEqual([]);
    expect(await log.recall("slack:T1:CPUB:none", place)).toEqual([]);
  });

  it("gives up old runs, and forgets those whose entries are gone", async () => {
    await session(thread);
    const [lost, kept] = [await cause.run(asked("E1"), () => log.start(spec())), await cause.run(asked("E2"), () => log.start(spec()))];
    await log.finish(kept, result());
    await sql("UPDATE runs SET created_at = now() - interval '25 hours' WHERE id = $1", [lost!.id]);
    expect(await tx((t) => runRecords.purge(t))).toBe(0);
    expect((await sql("SELECT state FROM runs WHERE id = $1", [lost!.id]))[0]).toEqual({ state: "failed" });
    await sql("UPDATE runs SET ended_at = now() - make_interval(days => $1)", [RETENTION_DAYS + 1]);
    expect(await tx((t) => runRecords.purge(t))).toBe(1);
    expect((await sql("SELECT id FROM runs")).map((r) => r.id)).toEqual([kept!.id]);
    const again = await cause.run(asked("E3"), () => log.start(spec()));
    await tx((t) => log.dead(t, "00000000-0000-4000-8000-000000000001"));
    expect((await sql("SELECT state FROM runs WHERE id = $1", [again!.id]))[0]).toEqual({ state: "failed" });
  });

  it("does not deadlock: runs, messages, merges, undos and deletions of the same sessions at once", async () => {
    const [a, b] = [await session(thread, alert), await session(other)];
    const failed: string[] = [];
    const until = Date.now() + 2_500;
    const loop = async (what: string, fn: () => Promise<unknown>) => {
      while (Date.now() < until) await fn().catch((err: Error & { code?: string }) => void (err instanceof Withdrawn || failed.push(`${what}: ${err.code ?? ""} ${err.message}`)));
    };
    let n = 0;
    const work = (keys: string[], key: string) => async () => {
      const run = await cause.run(asked(`L${++n}`, { keys }), () => log.start(spec({ key })));
      await log.finish(run, result());
    };
    await Promise.all([
      loop("alert run", work([alert, thread], thread)),
      loop("run across both", work([other, thread], other)),
      loop("run", work([other], other)),
      loop("message", () => say(n++ % 2 ? thread : other, "hi")),
      loop("merge", async () => {
        const { mergeId } = await tx((t) => sessions.merge(t, { from: b, into: a, confirmedBy: "u" }));
        await tx((t) => sessions.unmerge(t, { mergeId, actor: "u" }));
      }),
      loop("delete", async () => {
        await erase(thread, { mayStop: () => true });
        await new Promise((r) => setTimeout(r, 15));
      }),
    ]);
    expect(failed).toEqual([]);
    // Everything is with its own key's session.
    expect(await sql("SELECT 1 FROM session_entries e JOIN session_keys k ON k.key = e.key WHERE k.session_id <> e.session_id")).toEqual([]);
  }, 20_000);
});
