import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { conclude, eventToActOn, type Conclusion, type Subject } from "../src/agents/conclusions.js";
import { AGENT_TIMER, AgentDeliveries, type AgentDeliveriesOptions } from "../src/agents/deliveries.js";
import type { PostedEvent } from "../src/agents/match.js";
import { PgSubjects, subjectRecords } from "../src/agents/subjects.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { createDurableEntries } from "../src/entries/durable.js";
import { PgInbox, type InboxWorker } from "../src/inbox/index.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import type { RunInput } from "../src/runs/types.js";
import { SessionLog } from "../src/sessions/log.js";
import { PgSessions } from "../src/sessions/pg.js";
import { Places } from "../src/sessions/places.js";
import type { Tx } from "../src/store/index.js";
import type { Notifier } from "../src/task.js";
import { fireDueTimers } from "../src/timers/index.js";
import { PgTimers } from "../src/timers/store.js";

// Several conclusions about one subject, and deliveries that wait (docs/design/034 §4), on the database. Needs
// MOOSE_TEST_DATABASE_URL (see database.test.ts). The rule itself: test/agent-conclusions.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const ON = { event: "run.completed", where: { agent: "triage", "output.verdict": "false_positive", "alert.primary": true }, channels: ["C1"] };
const agent = (over: object = {}) => ({ description: "d", packs: ["p"], mcp: [], maxRunsPerDay: 100, workspace: "none", reply: "thread", on: [ON], ...over });
const DELAYED = { one: agent({ on: [{ ...ON, delayMinutes: 5 }] }) };

describe.skipIf(!admin)("an agent's subjects on PostgreSQL", { timeout: 40_000 }, () => {
  const name = `t_subjects_${randomBytes(6).toString("hex")}`;
  let db: Database;
  const workers: InboxWorker[] = [];

  async function server(text: string) {
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    await c.query(text).finally(() => c.end());
  }
  const sql = async (text: string, values: unknown[] = []) => (await db.transaction((t) => pgTx(t).query(text, values))).rows as Record<string, any>[];

  beforeAll(async () => {
    await server(`CREATE DATABASE ${name}`);
    const url = Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
    await migrate({ url, log: quiet });
    db = new Database({ url, poolSize: 8, queryTimeoutMs: 5000, log: quiet });
  });
  beforeEach(
    async () =>
      void (await sql(
        "TRUNCATE inbox_events, session_leases, timers, agents, agent_runs, agent_subjects, wrong_answers, reply_outbox, runs, sessions, session_keys, session_entries, session_erasures CASCADE",
      )),
  );
  afterEach(async () => void (await Promise.all(workers.splice(0).map((w) => w.drain(1000)))));
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });

  interface Pod {
    agents?: Record<string, object>;
    during?: (i: RunInput, n: number) => Promise<unknown>;
    /** The runs that fail, by number. */
    fails?: number[];
    private?: string[];
    /** Around storing a reply. */
    replying?: (store: () => Promise<void>) => Promise<void>;
    options?: Partial<AgentDeliveriesOptions>;
  }
  /** What is merged into another alert's incident. */
  let merged = new Set<string>();
  beforeEach(() => void (merged = new Set()));

  function pod(o: Pod = {}) {
    const inputs: RunInput[] = [];
    const slack = { channel: async (id: string) => ({ id, name: id, kind: o.private?.includes(id) ? "private" : "public" }), thread: async (_c: string, ts: string) => [{ ts }] } as never;
    const sessionLog = new SessionLog({ db, places: new Places({ slack: () => slack, log: quiet }), log: quiet, retryMs: [1] });
    const inbox = new PgInbox();
    const d = new AgentDeliveries({
      cfg: {
        slack: {},
        agent: { concurrency: { subscribed: 4 } },
        agents: o.agents ?? { one: agent() },
        triage: { platforms: [{ baseUrl: "https://o2.example.com", orgs: { default: "o2" } }] },
      } as never,
      db,
      inbox,
      slack: () => slack,
      sessions: new PgSessions(),
      sessionLog,
      log: quiet,
      sendRetryMs: [1, 1],
      current: async (_tx, e) => ({ ...e.data, alert: { ...(e.data.alert as object), primary: !merged.has(e.about?.subject ?? "") } }),
      notifier: () => ({ ...notifier, reply: (...a) => (o.replying ?? ((store) => store()))(() => notifier.reply(...a)) }),
      runs: () => ({
        submit: (i: RunInput) => {
          const n = inputs.push(i);
          const r = { id: `r${n}`, sessionId: i.sessionId, state: o.fails?.includes(n) ? "failed" : "done", answer: "acted", steps: 1, toolCalls: 0, usage: {}, durationMs: 1 };
          return { ok: true, run: { id: r.id, result: Promise.resolve(o.during?.(i, n)).then(() => r) } } as never;
        },
      }),
      ...o.options,
    });
    const { handler, notifier: durable } = createDurableEntries({
      db,
      inbox,
      outbox: new PgReplyOutbox(),
      sessions: new PgSessions(),
      wake: () => {},
      holder: "h",
      switches: { slack: true, triage: true },
      triage: () => undefined,
      sessionLog,
      log: quiet,
    });
    const notifier = durable({} as Notifier);
    const worker = d.worker({ get: () => ({ body: "b" }) as never }, handler, `h${workers.length}`, { pollMs: 20, leaseMs: 2000, backoffMs: [100, 100] });
    workers.push(worker);
    return {
      d,
      inputs,
      sessionLog,
      replies: async () => (await sql("SELECT target->>'channel' || '/' || (target->>'threadTs') || ': ' || (body->>'text') AS r FROM reply_outbox ORDER BY seq")).map((r) => r.r),
      start: () => worker.start(),
      /** Lost: it does nothing more. */
      stop: () => worker.drain(0),
      ran: () => inputs.map((i) => (i.event as { id: string }).id),
      outcomes: () =>
        Object.fromEntries(
          d
            .render()
            .slice(2)
            .map((l) => [/outcome="(\w+)"/.exec(l)![1], Number(l.split(" ").at(-1))]),
        ),
      fire: (more = {}) => fireDueTimers({ db, timers: new PgTimers(), handlers: { [AGENT_TIMER]: d.delayed, ...more }, log: quiet }),
    };
  }

  let n = 0;
  const about = (subject: string, over: Partial<NonNullable<PostedEvent["about"]>> = {}, verdict = "false_positive"): PostedEvent => {
    const key = `run.completed:${++n}`;
    const threads = over.threads ?? [{ channel: "C1", ts: "1.1" }];
    return {
      name: "run.completed",
      key,
      at: new Date().toISOString(),
      channel: threads[0]!.channel,
      threadTs: threads[0]!.ts,
      depth: 2,
      by: ["triage"],
      data: { agent: "triage", state: "done", output: { verdict, summary: `said in ${key}` }, alert: { identity: "o2", org: "default", url: "https://o2.example.com" } },
      about: { subject, concluded: Date.now(), answer: `record-${subject}`, ...over, threads },
    };
  };
  const real = (subject: string, over: Partial<NonNullable<PostedEvent["about"]>> = {}) => about(subject, over, "real");
  const send = (p: ReturnType<typeof pod>, e: PostedEvent) => p.d.send(e, { team: "T1", keys: [] });
  const due = (ago = "1 second") => sql(`UPDATE timers SET due_at = now() - interval '${ago}'`);
  const idle = () => expect.poll(async () => (await sql("SELECT 1 FROM inbox_events WHERE state IN ('queued', 'claimed')")).length, { timeout: 10_000, interval: 20 }).toBe(0);

  it("gives for every order of up to four conclusions, in listed and unlisted channels, what the rule says", async () => {
    // Every state that up to three lead to, and each next one on it: the same as every sequence, as a state is all that is kept.
    const N = 4;
    const EVENTS = ["c", "a", "d", "b"];
    type Kind = Omit<Conclusion, "event">;
    const kinds: Kind[] = Array.from({ length: N * N }, (_, i) => ({ ...(i % N > 0 && { asked: i % N }), concluded: 1 + Math.floor(i / N) })).flatMap((t) =>
      [
        [true, true],
        [false, true],
        [false, false],
        [true, false],
      ].map(([matches, listed]) => ({ ...t, matches: matches!, listed: listed! })),
    );
    const levels = [new Map<string, Conclusion[]>([["", []]])];
    for (let d = 1; d < N; d++) {
      const next = new Map<string, Conclusion[]>();
      for (const path of levels[d - 1]!.values()) {
        for (const k of kinds) {
          const all = [...path, { ...k, event: EVENTS[d - 1]! }];
          const key = JSON.stringify(all.reduce((s, c) => conclude(s, c).subject, { waiting: false, ended: false } as Subject));
          if (!next.has(key)) next.set(key, all);
        }
      }
      levels.push(next);
    }
    const expected = (all: Conclusion[]): string | undefined => {
      const count = all.filter((c) => c.listed || !c.matches);
      const most = (of: Conclusion[], time: (c: Conclusion) => number) => of.filter((c) => of.every((o) => time(o) <= time(c)));
      const askedLast = most(
        most(count, (c) => c.asked ?? 0),
        (c) => c.concluded,
      );
      return [...askedLast, ...most(count, (c) => c.concluded)].every((c) => c.matches)
        ? askedLast
            .map((c) => c.event)
            .sort()
            .at(-1)
        : undefined;
    };
    const { d } = pod({ options: { sessionLog: undefined } });
    const subjects = new PgSubjects();
    const tell = (tx: Tx, subject: string, c: Conclusion) => {
      const e = {
        ...about(
          subject,
          { concluded: c.concluded, ...(c.asked !== undefined && { asked: c.asked }), threads: [{ channel: c.listed ? "C1" : "C9", ts: "1.1" }] },
          c.matches ? "false_positive" : "real",
        ),
        key: c.event,
      };
      return d["sent"](tx, e, e.about!.threads, { team: "T1", keys: [] });
    };
    const wrong: unknown[] = [];
    let steps = 0;
    const paths = levels.flatMap((l) => [...l.values()]);
    const walk = async () => {
      for (let path = paths.pop(); path; path = paths.pop()) {
        const before = path;
        const subject = randomUUID();
        await db.transaction(async (tx) => {
          for (const c of before) await tell(tx, subject, c);
          await pgTx(tx).query("SAVEPOINT before");
          for (const k of kinds) {
            const all = [...before, { ...k, event: EVENTS[before.length]! }];
            await tell(tx, subject, all.at(-1)!);
            const s = await subjects.load(tx, "one", subject);
            const want = expected(all);
            const { rows } = await pgTx(tx).query("SELECT count(*)::int AS n FROM inbox_events WHERE session_id = $1", [`agent:one:${subject}`]);
            if ((eventToActOn(s) !== want || s.waiting !== (want !== undefined) || s.given?.event.key !== s.askedLast?.event || rows[0]!.n !== s.deliveries) && wrong.length < 3)
              wrong.push({ all, want, s, rows });
            steps++;
            await pgTx(tx).query("ROLLBACK TO SAVEPOINT before");
          }
        });
      }
    };
    await Promise.all(Array.from({ length: 6 }, walk));
    expect(wrong).toEqual([]);
    expect(steps).toBe(63_232);
  }, 240_000);

  it("acts once on the newest of several that agree, when its time has come", async () => {
    const p = pod({ agents: DELAYED });
    p.start();
    const last = about("s", {
      concluded: 3,
      threads: [
        { channel: "C9", ts: "9.9" },
        { channel: "C1", ts: "1.2" },
      ],
    });
    for (const e of [about("s", { concluded: 1 }), last, about("s", { concluded: 2 }), last]) await send(p, e);
    await p.fire();
    expect(await sql("SELECT state FROM timers")).toEqual([{ state: "pending" }]);
    await due();
    await Promise.all([p.fire(), p.fire()]);
    await idle();
    expect(p.ran()).toEqual([last.key]);
    expect(await p.replies()).toEqual(["C1/1.2: acted"]);
    expect(p.outcomes()).toEqual({ done: 1 });
    // It has ended: nothing starts again, also after a contradiction.
    for (const e of [real("s", { concluded: 4 }), about("s", { asked: 5, concluded: 5 })]) await send(p, e);
    expect(await sql("SELECT 1 FROM timers WHERE state = 'pending'")).toEqual([]);
  });

  it("keeps no key of a private thread that the sender names, with a subject or without one", async () => {
    const p = pod({ agents: DELAYED, private: ["P1"] });
    const keys = ["slack:T1:P1:7.7", "slack:T1:C1:1.1", "alert:prod:x"];
    const threads = [
      { channel: "P1", ts: "7.7" },
      { channel: "C1", ts: "1.1" },
    ];
    await p.d.send(about("s", { threads }), { team: "T1", keys });
    const { about: _, ...plain } = about("s");
    await p.d.send(plain, { team: "T1", keys });
    const kept = JSON.stringify([await sql("SELECT * FROM agent_subjects"), await sql("SELECT * FROM timers"), await sql("SELECT * FROM inbox_events")]);
    expect(await sql("SELECT 1 FROM timers")).toHaveLength(2);
    expect(kept).toContain("alert:prod:x");
    expect(kept).not.toMatch(/P1|7\.7/);
  });

  it("leaves the timers of another kind to the handler that it registers", async () => {
    const p = pod({ agents: DELAYED });
    await send(p, about("s"));
    await db.transaction((tx) => new PgTimers().schedule(tx, { key: "k", sessionId: "other", dueAt: new Date(), purpose: "reminder", data: { to: "U1" } }));
    await due();
    const seen: unknown[] = [];
    await p.fire({ reminder: async (_tx: Tx, t: { data: unknown }) => void seen.push(t.data) });
    expect(seen).toEqual([{ to: "U1" }]);
    expect((await sql("SELECT kind FROM inbox_events")).map((r) => r.kind)).toEqual(["agent.subject:one"]);
  });

  const AGAINST: [string, (p: ReturnType<typeof pod>) => Promise<unknown>][] = [
    ["a contradiction", (p) => send(p, real("s", { asked: 1 }))],
    ["a contradiction in an unlisted channel", (p) => send(p, real("s", { threads: [{ channel: "C9", ts: "9.9" }] }))],
    ["a merge", async () => merged.add("s")],
    ["a rating as wrong", (p) => p.d.ratedWrong("record-s")],
  ];
  describe.each(AGAINST)("%s", (_what, against) => {
    it("during the delay prevents the run", async () => {
      const p = pod({ agents: DELAYED });
      p.start();
      await send(p, about("s"));
      await against(p);
      await due();
      await p.fire();
      await idle();
      expect(p.ran()).toEqual([]);
      expect(p.outcomes()).toEqual({ overturned: 1 });
    });

    it("between the timer and the run prevents it", async () => {
      const p = pod({ agents: DELAYED });
      await send(p, about("s"));
      await due();
      await p.fire();
      await against(p);
      p.start();
      await idle();
      expect(p.ran()).toEqual([]);
      expect(p.outcomes()).toEqual({ overturned: 1 });
    });

    it("during the run prevents the answer, and a write that asks", async () => {
      let may: unknown[] = [];
      const ask = () => db.transaction((tx) => p.d.toActOn(tx, "one", "s"));
      const p = pod({ during: async () => void (may = [!!(await ask()), await against(p), !!(await ask())]) });
      p.start();
      await send(p, about("s"));
      await idle();
      expect([may[0], may[2]]).toEqual([true, false]);
      expect(p.ran()).toHaveLength(1);
      expect(await p.replies()).toEqual([]);
      expect(p.outcomes()).toEqual({ overturned: 1 });
      expect(await sql("SELECT ended, delivery FROM agent_subjects")).toEqual([{ ended: false, delivery: null }]);
    });

    it("prevents a retry", async () => {
      const p = pod({ fails: [1], during: () => against(p) });
      p.start();
      await send(p, about("s"));
      await idle();
      expect(p.ran()).toHaveLength(1);
      expect(p.outcomes()).toEqual({ overturned: 1 });
    });
  });

  it("acts once when a contradiction is lifted during the run", async () => {
    const p = pod({
      during: async (_i, run) => {
        if (run === 1) for (const e of [real("s", { concluded: Date.now() + 1 }), about("s", { concluded: Date.now() + 2 })]) await send(p, e);
      },
    });
    p.start();
    await send(p, about("s"));
    await idle();
    expect(p.ran()).toHaveLength(2);
    expect(await p.replies()).toHaveLength(1);
    expect(p.outcomes()).toEqual({ overturned: 1, done: 1 });
  });

  const LIFTED = (p: ReturnType<typeof pod>) =>
    [real("s", { concluded: Date.now() + 1 }), about("s", { concluded: Date.now() + 2 })].reduce((before, e) => before.then(() => send(p, e)), Promise.resolve());

  it("gives no answer after a contradiction just before it is stored", async () => {
    const p = pod({
      replying: async (store) => {
        await send(p, real("s", { asked: 1 }));
        await store();
      },
    });
    p.start();
    await send(p, about("s"));
    await idle();
    expect(await p.replies()).toEqual([]);
    expect(p.outcomes()).toEqual({ overturned: 1 });
    expect(await sql("SELECT ended, delivery FROM agent_subjects")).toEqual([{ ended: false, delivery: null }]);
  });

  it("gives no second answer when the Pod is lost right after the first is stored, and a contradiction is lifted", async () => {
    let lost = false;
    const p = pod({
      replying: async (store) => {
        await store();
        if (lost) return;
        lost = true;
        await LIFTED(p);
        throw new Error("lost");
      },
    });
    p.start();
    await send(p, about("s"));
    await idle();
    expect(p.ran()).toHaveLength(1);
    expect(await p.replies()).toEqual(["C1/1.1: acted"]);
    expect(await sql("SELECT ended, delivery FROM agent_subjects")).toEqual([{ ended: true, delivery: null }]);
    // The count was lost with the Pod.
    expect(p.outcomes()).toEqual({});
  });

  it("acts once also without a reply", async () => {
    const p = pod({ agents: { one: agent({ reply: "none" }) }, during: async (_i, run) => run === 1 && send(p, real("s", { concluded: Date.now() + 1 })) });
    p.start();
    await send(p, about("s"));
    await idle();
    expect(p.outcomes()).toEqual({ overturned: 1 });
    await send(p, about("s", { concluded: Date.now() + 2 }));
    await idle();
    await LIFTED(p);
    await idle();
    expect(p.ran()).toHaveLength(2);
    expect(p.outcomes()).toEqual({ overturned: 1, done: 1 });
    expect(await p.replies()).toEqual([]);
  });

  it("counts what it ended once, however often the commit fails", async () => {
    let fails = 0;
    const flaky = {
      transaction: (fn: (tx: Tx) => Promise<unknown>) =>
        db.transaction(async (tx) => {
          const r = await fn(tx);
          if (fails-- > 0) throw new Error("not committed");
          return r;
        }),
    } as never;
    const p = pod({ agents: DELAYED, options: { db: flaky } });
    await send(p, about("s"));
    fails = 2;
    await send(p, real("s", { concluded: Date.now() + 1 }));
    expect(p.outcomes()).toEqual({ overturned: 1 });
    await send(p, about("t"));
    await due("7 hours");
    const fire = () => fireDueTimers({ db: flaky, timers: new PgTimers(), handlers: { [AGENT_TIMER]: p.d.delayed }, log: quiet });
    fails = 1;
    await fire();
    expect(p.outcomes()).toEqual({ overturned: 1 });
    await fire();
    expect(p.outcomes()).toEqual({ overturned: 1, expired: 1 });
  });

  it("drops a delivery that is claimed after a run has ended for the subject", async () => {
    const p = pod();
    await send(p, about("s"));
    await sql("UPDATE agent_subjects SET ended = true");
    p.start();
    await idle();
    expect(p.ran()).toEqual([]);
    expect(p.outcomes()).toEqual({ superseded: 1 });
  });

  it("gives a retry the newest event, in a run of its own", async () => {
    const newer = about("s", { concluded: Date.now() + 1000 });
    const p = pod({ fails: [1], during: async (_i, run) => run === 1 && send(p, newer) });
    await db.transaction((tx) => new PgSessions().resolve(tx, "slack:T1:C1:1.1"));
    p.start();
    const first = about("s");
    await send(p, first);
    await idle();
    expect(p.ran()).toEqual([first.key, newer.key]);
    const origins = (await sql("SELECT origin FROM runs ORDER BY created_at")).map((r) => r.origin);
    expect(origins).toEqual([first, newer].map((e) => expect.stringContaining(e.key)));
  });

  it("starts after a delivery was given up only for another event", async () => {
    const p = pod({ agents: DELAYED });
    const e = about("s");
    await send(p, e);
    await due("7 hours");
    await p.fire();
    expect(p.outcomes()).toEqual({ expired: 1 });
    await send(p, e);
    expect(await sql("SELECT 1 FROM timers WHERE state = 'pending'")).toEqual([]);
    expect(await sql("SELECT 1 FROM inbox_events")).toEqual([]);
    await send(p, about("s", { concluded: Date.now() + 1 }));
    expect(await sql("SELECT 1 FROM timers WHERE state = 'pending'")).toHaveLength(1);
  });

  it("starts again for another event after one that failed for good", async () => {
    const p = pod({ fails: [1, 2, 3] });
    p.start();
    await send(p, about("s"));
    await idle();
    const e = about("s", { concluded: Date.now() + 1 });
    await send(p, e);
    await idle();
    expect(p.ran()).toHaveLength(4);
    expect(p.ran().at(-1)).toBe(e.key);
    expect(p.outcomes()).toEqual({ failed: 1, done: 1 });
  });

  it("says also after the run has ended whether the agent may still act", async () => {
    const p = pod();
    const may = async () => (await db.transaction((tx) => p.d.toActOn(tx, "one", "s")))?.event.key;
    const again = about("s", { asked: 5, concluded: 1 });
    await send(p, again);
    await sql("UPDATE agent_subjects SET ended = true");
    expect(await may()).toBe(again.key);
    // The first triage's: `again` was still asked for last.
    await send(p, real("s", { concluded: 2 }));
    expect(await may()).toBeUndefined();
    await send(p, about("s", { concluded: 3 }));
    expect(await may()).toBe(again.key);
  });

  it("keeps the wait when the Pod is lost", async () => {
    const lost = pod({ agents: DELAYED });
    const e = about("s");
    await send(lost, e);
    await lost.stop();
    await due("1 hour");
    const next = pod({ agents: DELAYED });
    next.start();
    await next.fire();
    await idle();
    expect(next.ran()).toEqual([e.key]);
  });

  it("is the same whichever of two Pods concludes first", async () => {
    const [a, b] = [pod({ agents: DELAYED }), pod({ agents: DELAYED })];
    const pairs = Array.from({ length: 30 }, (_, i) => [about(`x${i}`, { concluded: 1 }), about(`x${i}`, { concluded: 2 }), ...(i % 2 ? [real(`x${i}`, { concluded: 3 })] : [])]);
    await Promise.all(pairs.flatMap((of) => of.map((e, i) => send(i % 2 ? a : b, e))));
    const waiting = await sql("SELECT session_id FROM timers WHERE state = 'pending' ORDER BY session_id");
    expect(waiting.map((r) => r.session_id)).toEqual(pairs.flatMap((_, i) => (i % 2 ? [] : [`agent:one:x${i}`])).sort());
    const given = await sql("SELECT subject, given->'event'->>'key' AS key FROM agent_subjects");
    for (const [i, of] of pairs.entries()) expect(given.find((g) => g.subject === `x${i}`)!.key).toBe(i % 2 ? null : of[1]!.key);
  });

  it("keeps of an unlisted or private channel no more than that it does not match", async () => {
    const p = pod({ private: ["C1"] });
    await send(p, about("a"));
    await send(p, about("b", { threads: [{ channel: "C9", ts: "9.9" }] }));
    expect(await sql("SELECT 1 FROM agent_subjects")).toEqual([]);
    expect(p.outcomes()).toEqual({ private_channel: 1 });
    await send(p, real("c"));
    await send(p, real("d", { threads: [{ channel: "C9", ts: "9.9" }] }));
    const rows = await sql("SELECT * FROM agent_subjects");
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toMatch(/said in|run\.completed|C1|C9/);
  });

  it("takes what another of its entries would match, in a channel of this one, as a contradiction", async () => {
    const p = pod({
      agents: {
        one: agent({
          on: [
            { ...ON, delayMinutes: 5 },
            { event: "run.completed", where: { agent: "triage", "output.verdict": "real" }, channels: ["C2"], delayMinutes: 5 },
          ],
        }),
      },
    });
    await send(p, about("s"));
    await send(p, real("s", { concluded: Date.now() + 1 }));
    expect(p.outcomes()).toEqual({ overturned: 1 });
    await send(p, real("s", { concluded: Date.now() + 2, threads: [{ channel: "C2", ts: "2.2" }] }));
    expect(await sql("SELECT given->'event'->>'channel' AS c FROM agent_subjects")).toEqual([{ c: "C2" }]);
  });

  it("takes no channel of an entry for another agent's runs for one that it listens to", async () => {
    const p = pod({
      agents: {
        one: agent({
          on: [
            { ...ON, delayMinutes: 5 },
            { event: "run.completed", where: { agent: "ops" }, channels: ["C2"], delayMinutes: 5 },
          ],
        }),
      },
    });
    const first = about("s");
    await send(p, first);
    await send(p, about("s", { asked: 1, concluded: Date.now() + 1, threads: [{ channel: "C2", ts: "2.2" }] }));
    expect(p.outcomes()).toEqual({});
    expect(await sql("SELECT given->'event'->>'key' AS key FROM agent_subjects")).toEqual([{ key: first.key }]);
  });

  it("keeps nothing of the other threads that show it", async () => {
    const p = pod({ private: ["P1"] });
    await send(
      p,
      about("s", {
        threads: [
          { channel: "P1", ts: "7.7" },
          { channel: "C1", ts: "1.1" },
          { channel: "C9", ts: "9.9" },
        ],
      }),
    );
    const rows = JSON.stringify([await sql("SELECT * FROM agent_subjects"), await sql("SELECT * FROM inbox_events")]);
    expect(rows).toContain('"channel":"C1"');
    expect(rows).not.toMatch(/P1|7\.7|C9|9\.9/);
  });

  it("goes to no agent beyond the depth, and not to the one whose run it was", async () => {
    const p = pod({ agents: { one: agent(), triage: agent({ on: [{ event: "run.completed", where: {} }] }) } });
    await send(p, { ...about("s"), depth: 4 });
    expect(await sql("SELECT 1 FROM agent_subjects")).toEqual([]);
    await send(p, { ...about("s"), depth: 3 });
    expect((await sql("SELECT kind FROM inbox_events")).map((r) => r.kind)).toEqual(["agent.subject:one"]);
  });

  it("ends the waits of an agent that no Pod has had for a day, and only those", async () => {
    const p = pod({ agents: { ...DELAYED, two: agent({ on: [{ ...ON, delayMinutes: 5 }] }) } });
    await send(p, about("s"));
    const without = pod({ agents: { two: agent() } });
    await p.d.sweep();
    await without.d.sweep();
    expect(await sql("SELECT 1 FROM timers WHERE state = 'pending'")).toHaveLength(2);
    await sql("UPDATE agents SET seen_at = now() - interval '25 hours'");
    await without.d.sweep();
    expect(await sql("SELECT session_id, state FROM timers ORDER BY 1")).toEqual([
      { session_id: "agent:one:s", state: "cancelled" },
      { session_id: "agent:two:s", state: "pending" },
    ]);
    expect(without.outcomes()).toEqual({ removed: 1 });
    await send(p, about("t"));
    await due();
    await p.fire();
    await sql("UPDATE agents SET seen_at = now() - interval '25 hours'");
    await without.d.sweep();
    expect(await sql("SELECT kind, state FROM inbox_events ORDER BY 1")).toEqual([
      { kind: "agent.subject:one", state: "done" },
      { kind: "agent.subject:two", state: "queued" },
      { kind: "agent.subject:two", state: "queued" },
    ]);
  });

  it("counts maxRunsPerDay for these deliveries too", async () => {
    const p = pod({ agents: { one: agent({ maxRunsPerDay: 1 }) } });
    p.start();
    await send(p, about("s"));
    await send(p, about("t"));
    await idle();
    expect(p.outcomes()).toEqual({ done: 1, over_limit: 1 });
  });

  const erase = async (p: ReturnType<typeof pod>, key: string) => {
    const sessionId = await db.transaction((tx) => new PgSessions().find(tx, key));
    await db.transaction((tx) => p.sessionLog.erase(tx, { sessionId: sessionId!, actor: "slack:U1", may: () => true, mayStop: () => true, event: randomUUID() }));
  };
  it("does not run on what was deleted while it waited", async () => {
    const p = pod({ agents: { ...DELAYED, two: agent({ on: [{ event: "alert.posted", where: {}, delayMinutes: 5 }] }) } });
    p.start();
    const key = "slack:T1:C1:1.1";
    await db.transaction((tx) => new PgSessions().resolve(tx, key));
    await send(p, about("s"));
    const posted: PostedEvent = { name: "alert.posted", key: "alert.posted:C1:1.1", at: new Date().toISOString(), channel: "C1", threadTs: "1.1", depth: 1, data: {} };
    await db.transaction((tx) => p.d.store(tx, posted, { team: "T1", keys: [key], by: null }));
    await erase(p, key);
    await due();
    await p.fire();
    await idle();
    expect(p.ran()).toEqual([]);
    expect(p.outcomes()).toEqual({ deleted: 1 });
    expect(p.d.render().filter((l) => l.includes('outcome="deleted"'))).toHaveLength(2);
  });

  it("stores an event after the database was away, and says so when it stays away", async () => {
    let down = 2;
    const errors: unknown[] = [];
    const flaky = { transaction: (fn: (tx: Tx) => Promise<unknown>) => (down-- > 0 ? Promise.reject(new Error("away")) : db.transaction(fn)) } as never;
    const p = pod({ options: { db: flaky, log: { ...quiet, error: (...a: unknown[]) => void errors.push(a[1]) } as never } });
    await send(p, about("s"));
    expect(await sql("SELECT 1 FROM inbox_events")).toHaveLength(1);
    expect(errors).toEqual([]);
    down = 3;
    await send(p, about("t"));
    expect(errors).toEqual(["event not stored: no agent gets it"]);
  });

  it("forgets subjects and ratings after the session log's time", async () => {
    const p = pod();
    await send(p, about("s"));
    await p.d.ratedWrong("x");
    await db.transaction((tx) => subjectRecords.purge(tx));
    expect(await sql("SELECT 1 FROM agent_subjects, wrong_answers")).toHaveLength(1);
    await sql("UPDATE agent_subjects SET changed_at = now() - interval '181 days'");
    await sql("UPDATE wrong_answers SET created_at = now() - interval '181 days'");
    await db.transaction((tx) => subjectRecords.purge(tx));
    expect(await sql("SELECT 1 FROM agent_subjects UNION ALL SELECT 1 FROM wrong_answers")).toEqual([]);
  });
});
