import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { firedElsewhere, fireDueTimers, MAX_TIMER_MS, MIN_TIMER_MS, scheduleTimer, TimerOutOfRange } from "../src/timers/index.js";
import { TIMER_EXPIRY_MS } from "../src/store/timers.js";
import { InboxWorker, PermanentError } from "../src/inbox/worker.js";
import { DatabaseUnavailable } from "../src/db/tx.js";
import { flow, inFlow } from "../src/sessions/cause.js";
import { LeaseLost, type Tx } from "../src/store/index.js";
import type { Timer } from "../src/store/timers.js";
import type { TimerHandler } from "../src/timers/index.js";
import { MemoryDatabase, MemoryInbox, MemoryTimers } from "./doubles/store.js";

const log = { info: () => {}, warn: () => {}, error: () => {} };
const HOUR = 3_600_000;

function setup() {
  const db = new MemoryDatabase();
  const timers = new MemoryTimers(db);
  const inbox = new MemoryInbox(db);
  const due = (ago: number, sessionId: string = randomUUID(), purpose = "recheck") =>
    db.transaction((tx) => timers.schedule(tx, { sessionId, key: randomUUID(), dueAt: new Date(Date.now() - ago), purpose, data: { n: 1 } }));
  const events = () => db.transaction(async (tx) => (await inbox.claim(tx, { holder: "w", ttlMs: 1000 }))?.events ?? []);
  const wake: TimerHandler = async (tx, t) => void (await inbox.add(tx, { source: "x", dedupeKey: t.id, sessionId: t.sessionId, kind: `woken.${t.state}`, payload: t.data }));
  return { db, timers, inbox, due, events, wake, o: { db, timers, handlers: { recheck: wake }, log } };
}

describe("timers", () => {
  it("are handled once however many replicas scan", async () => {
    const s = setup();
    const { id } = await s.due(1000);
    await Promise.all([fireDueTimers(s.o), fireDueTimers(s.o)]);
    expect(await s.events()).toMatchObject([{ dedupeKey: id, kind: "woken.fired", payload: { n: 1 } }]);
    expect(await s.events()).toEqual([]);
  });

  it("fires after an hour's outage what came due in it", async () => {
    const s = setup();
    const session = randomUUID();
    for (let i = 0; i < 5; i++) await s.due(HOUR, session);
    for (let i = 0; i < 120; i++) await s.due(HOUR - 1, randomUUID());
    await fireDueTimers(s.o);
    expect(await s.db.transaction((tx) => s.timers.pending(tx))).toEqual([]);
    expect(await s.events()).toHaveLength(5);
  });

  it("go to the handler of their purpose, and wait without one", async () => {
    const s = setup();
    const seen: string[] = [];
    const sees =
      (by: string): TimerHandler =>
      async (_tx, t) =>
        void seen.push(`${by}:${t.purpose}`);
    await s.due(1000, "a", "wait");
    await s.due(900, "b", "recheck");
    await s.due(800, "c", "toString");
    await fireDueTimers({ ...s.o, handlers: { wait: sees("1"), recheck: sees("2") } });
    expect(seen).toEqual(["1:wait", "2:recheck"]);
    expect((await s.db.transaction((tx) => s.timers.pending(tx))).map((t) => t.purpose)).toEqual(["toString"]);
  });

  it("holds back no other when a handler fails, and tries that one again", async () => {
    const s = setup();
    await s.due(2000, "a", "broken");
    await s.due(1000, "b");
    await fireDueTimers({
      ...s.o,
      handlers: {
        broken: async (tx, t) => {
          await s.wake(tx, t);
          throw new Error("no");
        },
        recheck: s.wake,
      },
    });
    expect(await s.events()).toMatchObject([{ sessionId: "b" }]);
    expect(await s.events()).toEqual([]);
    await fireDueTimers({ ...s.o, handlers: { broken: s.wake } });
    expect(await s.events()).toMatchObject([{ sessionId: "a" }]);
  });

  it("fails as a whole while the database is down", async () => {
    const s = setup();
    await s.due(1000);
    s.db.down = true;
    await expect(fireDueTimers(s.o)).rejects.toThrow("unavailable");
  });

  it("are handled also when a Pod of an older version made them events, and hold back nothing without a handler", async () => {
    const s = setup();
    const old = (session: string, purpose: string) =>
      s.db.transaction((tx) =>
        s.inbox.add(tx, {
          source: "timer",
          dedupeKey: session,
          sessionId: session,
          kind: "timer",
          payload: { timerId: `t-${session}`, key: "k", purpose, data: { n: 2 }, dueAt: new Date(0).toISOString() },
        }),
      );
    const { id } = await old("a", "recheck");
    await old("b", "other");
    await s.db.transaction((tx) => s.inbox.add(tx, { source: "x", dedupeKey: "after", sessionId: "b", kind: "message", payload: {} }));
    const got: (Timer | string | null | undefined)[] = [];
    const worker = new InboxWorker({ db: s.db, inbox: s.inbox, holder: "w", log, settleMs: 0, concurrency: 2, pollMs: 5 });
    worker.handle("timer", firedElsewhere({ recheck: async (_tx, t) => void got.push(t, flow.getStore()) }, log));
    worker.handle("message", { run: async () => void got.push("message") });
    worker.start();
    await expect.poll(() => got.length).toBe(3);
    await worker.drain(100);
    expect(got).toEqual(expect.arrayContaining([{ id: "t-a", key: "k", sessionId: "a", dueAt: new Date(0), purpose: "recheck", data: { n: 2 }, state: "fired", flowId: id }, id, "message"]));
  });

  it("handles each of a batch of such events in its own flow, before it gives up those without a handler", async () => {
    const s = setup();
    const add = (purpose: string, flowId: string) =>
      inFlow({ flowId }, () =>
        s.db.transaction((tx) =>
          s.inbox.add(tx, { source: "timer", dedupeKey: flowId, sessionId: "a", kind: "timer", payload: { timerId: flowId, key: flowId, purpose, data: {}, dueAt: new Date(0).toISOString() } }),
        ),
      );
    for (const [purpose, f] of [
      ["recheck", "A"],
      ["other", "B"],
      ["recheck", "C"],
    ] as const)
      await add(purpose, f);
    const got: unknown[] = [];
    const dead: unknown[] = [];
    const error = (about: { events?: string[]; err: string }, msg: string) => void (msg === "inbox: events are dead" && dead.push([about.events!.length, about.err, flow.getStore()]));
    const worker = new InboxWorker({ db: s.db, inbox: s.inbox, holder: "w", log: { ...log, error } as never, settleMs: 0, concurrency: 1, pollMs: 5 });
    worker.handle(
      "timer",
      firedElsewhere(
        {
          recheck: async (_tx, t) => {
            got.push([t.id, flow.getStore()]);
            return () => void got.push([`after ${t.id}`, flow.getStore()]);
          },
        },
        log,
      ),
    );
    worker.start();
    await expect.poll(() => dead.length).toBe(1);
    await worker.drain(100);
    expect(got).toEqual([
      ["A", "A"],
      ["after A", "A"],
      ["C", "C"],
      ["after C", "C"],
    ]);
    expect(dead).toEqual([[1, 'no handler for timers of the purpose "other"', "B"]]);
  });

  it("handles the others of such a batch at the first try when one fails, and tries only that one again", async () => {
    const s = setup();
    for (const purpose of ["broken", "other", "recheck"])
      await s.db.transaction((tx) =>
        s.inbox.add(tx, { source: "timer", dedupeKey: purpose, sessionId: "a", kind: "timer", payload: { timerId: purpose, key: purpose, purpose, data: {}, dueAt: new Date(0).toISOString() } }),
      );
    const got: string[] = [];
    const dead: unknown[] = [];
    const error = (about: { err: string }, msg: string) => void (msg === "inbox: events are dead" && dead.push(about.err));
    const worker = new InboxWorker({ db: s.db, inbox: s.inbox, holder: "w", log: { ...log, error } as never, settleMs: 0, concurrency: 1, pollMs: 5, backoffMs: [5] });
    worker.handle(
      "timer",
      firedElsewhere(
        {
          broken: async () => {
            got.push("broken");
            if (got.length === 1) throw new Error("no");
          },
          recheck: async () => void got.push("recheck"),
        },
        log,
      ),
    );
    worker.start();
    await expect.poll(() => dead.length).toBe(1);
    await worker.drain(100);
    expect(got).toEqual(["broken", "recheck", "broken"]);
    expect(dead).toEqual(['no handler for timers of the purpose "other"']);
  });

  it.each([
    ["the lease is lost", new LeaseLost("a")],
    ["the database is away", new DatabaseUnavailable("away")],
  ])("stops such a batch at once when %s", async (_, err) => {
    const event = (id: string) => ({ id, sessionId: "a", payload: { timerId: id, key: id, purpose: "recheck", data: {}, dueAt: new Date(0).toISOString() } });
    const complete = vi.fn(async () => {
      throw err;
    });
    await expect(firedElsewhere({ recheck: async () => {} }, log).run({ events: [event("1"), event("2")], complete, signal: new AbortController().signal } as never)).rejects.toBe(err);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("names each failed event of a batch with its own error, and gives the batch up only if no try can mend it", async () => {
    const event = (purpose: string) => ({ id: `e-${purpose}`, sessionId: "a", payload: { timerId: purpose, key: purpose, purpose, data: {}, dueAt: new Date(0).toISOString() } });
    const warn = vi.fn();
    const handlers = {
      one: async () => {
        throw new Error("first");
      },
      two: async () => {
        throw new Error("second");
      },
      never: async () => {
        throw new PermanentError("bad");
      },
    };
    const run = (...of: string[]) =>
      Promise.resolve(
        firedElsewhere(handlers, { ...log, warn }).run({ events: of.map(event), complete: (_: unknown, fn: (tx: Tx) => Promise<void>) => fn({} as Tx), signal: new AbortController().signal } as never),
      ).then(
        () => undefined,
        (e: Error) => e,
      );
    const mixed = await run("one", "gone", "two");
    expect(mixed?.message).toBe('event e-one (one): first; event e-gone (gone): no handler for timers of the purpose "gone"; event e-two (two): second');
    expect(mixed).not.toBeInstanceOf(PermanentError);
    expect(warn.mock.calls.map(([about]) => [about.event, about.purpose, about.err.message])).toEqual([
      ["e-one", "one", "first"],
      ["e-gone", "gone", 'no handler for timers of the purpose "gone"'],
      ["e-two", "two", "second"],
    ]);
    expect(await run("never", "gone")).toBeInstanceOf(PermanentError);
  });

  it("are done once committed, whatever what follows throws", async () => {
    const s = setup();
    await s.due(1000);
    const error = vi.fn();
    const fails: TimerHandler = async () => () => {
      throw new Error("no");
    };
    await fireDueTimers({ ...s.o, log: { ...log, error }, handlers: { recheck: fails } });
    expect(await s.db.transaction((tx) => s.timers.pending(tx))).toEqual([]);
    const event = { id: "e", sessionId: "a", payload: { timerId: "t", key: "k", purpose: "recheck", data: {}, dueAt: new Date(0).toISOString() } };
    await firedElsewhere({ recheck: fails }, { ...log, error }).run({
      events: [event],
      complete: (_: unknown, fn: (tx: Tx) => Promise<void>) => fn({} as Tx),
      signal: new AbortController().signal,
    } as never);
    expect(error.mock.calls.map(([, msg]) => msg)).toEqual(Array(2).fill("timer handled, but what follows its commit failed"));
  });

  it("are not given up when expired if only the commit failed", async () => {
    const s = setup();
    await s.due(TIMER_EXPIRY_MS + 60_000);
    let fails = true;
    const db = {
      transaction: <T>(fn: (tx: Tx) => Promise<T>) =>
        s.db.transaction(async (tx) => {
          const r = await fn(tx);
          if (fails) {
            fails = false;
            throw new Error("not committed");
          }
          return r;
        }),
    };
    await fireDueTimers({ ...s.o, db });
    expect(await s.db.transaction((tx) => s.timers.pending(tx))).toHaveLength(1);
    await fireDueTimers(s.o);
    expect(await s.events()).toMatchObject([{ kind: "woken.expired" }]);
  });

  it("do what is for after the commit only then, once", async () => {
    const s = setup();
    await s.due(1000);
    let after = 0;
    let fails = true;
    const db = {
      transaction: <T>(fn: (tx: Tx) => Promise<T>) =>
        s.db.transaction(async (tx) => {
          const r = await fn(tx);
          if (after) throw new Error("called before the commit");
          if (fails) throw new Error("not committed");
          return r;
        }),
    };
    const o = { ...s.o, db, handlers: { recheck: async () => () => void after++ } };
    await expect(fireDueTimers(o)).rejects.toThrow("not committed");
    expect(after).toBe(0);
    fails = false;
    await fireDueTimers({ ...o, db: s.db });
    expect(after).toBe(1);
  });

  it("are tried again until they expire, and then given up, but for a database that is away", async () => {
    const s = setup();
    const pending = async () => (await s.db.transaction((tx) => s.timers.pending(tx))).length;
    const fails = (err: Error) =>
      fireDueTimers({
        ...s.o,
        handlers: {
          recheck: async () => {
            throw err;
          },
        },
      });
    await s.due(1000);
    await fails(new Error("no"));
    expect(await pending()).toBe(1);
    await fireDueTimers(s.o);
    await s.due(TIMER_EXPIRY_MS + 60_000);
    await fails(new DatabaseUnavailable("away"));
    expect(await pending()).toBe(1);
    await fails(new Error("no"));
    expect(await pending()).toBe(0);
  });

  it("tells the handler of one more than 6 hours late that it expired", async () => {
    const s = setup();
    await s.due(TIMER_EXPIRY_MS + 60_000);
    await fireDueTimers(s.o);
    expect(await s.events()).toMatchObject([{ kind: "woken.expired" }]);
    expect(await s.db.transaction((tx) => s.timers.pending(tx))).toEqual([]);
  });

  it("answers a retry of a scheduled timer with less than 5 minutes left as a duplicate", async () => {
    const s = setup();
    const timer = { sessionId: "s", key: "k", dueAt: new Date(Date.now() + MIN_TIMER_MS), purpose: "recheck", data: {} };
    const first = await s.db.transaction((tx) => scheduleTimer(s.timers, tx, timer));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    try {
      expect(await s.db.transaction((tx) => scheduleTimer(s.timers, tx, timer))).toEqual({ id: first.id, duplicate: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes delays from 5 minutes to 14 days", async () => {
    const s = setup();
    const at = (ms: number) => s.db.transaction((tx) => scheduleTimer(s.timers, tx, { sessionId: "s", key: randomUUID(), dueAt: new Date(Date.now() + ms), purpose: "recheck", data: {} }));
    await at(MIN_TIMER_MS);
    await at(MAX_TIMER_MS);
    for (const ms of [MIN_TIMER_MS - 5000, MAX_TIMER_MS + 5000, -1, NaN]) await expect(at(ms)).rejects.toBeInstanceOf(TimerOutOfRange);
  });
});
