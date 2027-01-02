import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { inFlow } from "../../src/sessions/cause.js";
import { LeaseLost, type Transactor, type Tx } from "../../src/store/index.js";
import type { Inbox, NewEvent } from "../../src/store/inbox.js";
import { JobActive, MAX_JOB_ATTEMPTS, type JobLease, type NewJob, type WorkspaceJobs } from "../../src/store/jobs.js";
import type { NewReply, ReplyOutbox } from "../../src/store/replies.js";
import { KeyTaken, sessionKey, type Sessions } from "../../src/store/sessions.js";
import { MAX_PENDING_TIMERS, TIMER_EXPIRY_MS, TimerLimit, type NewTimer, type Timers } from "../../src/store/timers.js";
import { checkWrite, NoActiveStop, type Freeze, type WriteControls } from "../../src/store/write-controls.js";

// The suite every implementation of a store contract runs. Each `make` returns an empty store on its database; session
// ids are UUIDs. Leases are expired by really waiting, so no implementation needs a clock of its own.

type Make<T> = () => Promise<{ db: Transactor; store: T }>;

const TTL = 60_000;
/** A lease for SHORT ms has expired after `lapse()`. */
const SHORT = 100;
const lapse = () => new Promise((r) => setTimeout(r, SHORT * 2));
const ago = (ms: number) => new Date(Date.now() - ms);

/** `run(fn)` is `db.transaction(tx => fn(store, tx))`. */
async function open<T>(make: Make<T>) {
  const { db, store } = await make();
  return { db, store, run: <R>(fn: (s: T, tx: Tx) => Promise<R>) => db.transaction((tx) => fn(store, tx)) };
}

/** `refused` fails in a transaction that still commits what comes after it. */
async function refusesAndStaysUsable<R>(db: Transactor, refused: (tx: Tx) => Promise<unknown>, error: new (...a: never[]) => Error, after: (tx: Tx) => Promise<R>): Promise<R> {
  return db.transaction(async (tx) => {
    await expect(refused(tx)).rejects.toBeInstanceOf(error);
    return after(tx);
  });
}

const event = (sessionId: string, dedupeKey: string = randomUUID()): NewEvent => ({ source: "slack", dedupeKey, sessionId, kind: "message", payload: { text: "hi" } });

export function inboxContract(make: Make<Inbox>) {
  describe("Inbox contract", () => {
    const claim = (s: Inbox, tx: Tx, ttlMs = TTL) => s.claim(tx, { holder: "w", ttlMs });

    it("stores one event however often it is delivered", async () => {
      const { run } = await open(make);
      const e = event(randomUUID());
      const results = await Promise.all(Array.from({ length: 10 }, () => run((s, tx) => s.add(tx, e))));
      expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
      expect(new Set(results.map((r) => r.id)).size).toBe(1);
      expect((await run((s, tx) => claim(s, tx)))!.events).toHaveLength(1);
    });

    it("starts a flow with an event, unless one is handled", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      const first = await run((s, tx) => s.add(tx, event(session, "1")));
      await inFlow({ flowId: first.id }, () => run((s, tx) => s.add(tx, event(session, "2"))));
      await inFlow({}, () => run((s, tx) => s.add(tx, event(session, "3"))));
      // Delivered again, in another flow: it stays as it is.
      await inFlow({ flowId: randomUUID() }, () => run((s, tx) => s.add(tx, event(session, "1"))));
      expect((await run((s, tx) => claim(s, tx)))!.events.map((e) => e.flowId)).toEqual([first.id, first.id, undefined]);
    });

    it("gives each session to one worker, with all its events in order", async () => {
      const { run } = await open(make);
      const [a, b] = [randomUUID(), randomUUID()];
      for (const e of [event(a, "1"), event(b, "2"), event(a, "3")]) await run((s, tx) => s.add(tx, e));
      const claims = await Promise.all([1, 2, 3].map(() => run((s, tx) => claim(s, tx))));
      const got = claims.filter((c) => c !== undefined);
      expect(got.map((c) => c.events.map((e) => e.dedupeKey)).sort()).toEqual([["1", "3"], ["2"]]);
      expect(await run((s, tx) => s.acquire(tx, a, "panel", TTL))).toBeUndefined();
    });

    it("claims no more than `limit` events, the oldest, and counts no attempt on those behind", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      for (const key of ["1", "2"]) await run((s, tx) => s.add(tx, event(session, key)));
      const first = (await run((s, tx) => s.claim(tx, { holder: "w", ttlMs: TTL, limit: 1 })))!;
      expect(first.events.map((e) => [e.dedupeKey, e.attempts])).toEqual([["1", 1]]);
      await run((s, tx) => s.complete(tx, first.lease, [first.events[0]!.id]));
      await run((s, tx) => s.release(tx, first.lease));
      const second = (await run((s, tx) => s.claim(tx, { holder: "w", ttlMs: TTL, limit: 1 })))!;
      expect(second.events.map((e) => [e.dedupeKey, e.attempts])).toEqual([["2", 1]]);
    });

    it("claims the oldest events of one kind, and counts no attempt on those behind", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      for (const [key, kind] of [
        ["1", "message"],
        ["2", "message"],
        ["3", "timer"],
        ["4", "message"],
      ] as const)
        await run((s, tx) => s.add(tx, { ...event(session, key), kind }));
      const taken: [string[], number[]][] = [];
      for (let i = 0; i < 3; i++) {
        const c = (await run((s, tx) => claim(s, tx)))!;
        taken.push([c.events.map((e) => e.dedupeKey), c.events.map((e) => e.attempts)]);
        await run(async (s, tx) => {
          await s.complete(
            tx,
            c.lease,
            c.events.map((e) => e.id),
          );
          await s.release(tx, c.lease);
        });
      }
      expect(taken).toEqual([
        [
          ["1", "2"],
          [1, 1],
        ],
        [["3"], [1]],
        [["4"], [1]],
      ]);
    });

    it("leaves a session whose oldest event is of an unwanted kind", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      await run((s, tx) => s.add(tx, { ...event(session), kind: "new" }));
      await run((s, tx) => s.add(tx, event(session)));
      const of = (kinds: string[]) => run((s, tx) => s.claim(tx, { holder: "w", ttlMs: TTL, kinds }));
      expect(await of(["message"])).toBeUndefined();
      expect((await of(["message", "new"]))!.events.map((e) => [e.kind, e.attempts])).toEqual([["new", 1]]);
    });

    it("passes over events of a kind that is not known, wherever they are, and keeps them", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      for (const [dedupeKey, kind] of [
        ["1", "gone"],
        ["2", "message"],
        ["3", "gone"],
        ["4", "message"],
        ["5", "job"],
        ["6", "message"],
      ] as const) {
        await run((s, tx) => s.add(tx, { ...event(session), dedupeKey: `${session}:${dedupeKey}`, kind }));
      }
      const claimed = async (kinds: string[], known?: string[]) => {
        const c = await run((s, tx) => s.claim(tx, { holder: "w", ttlMs: TTL, kinds, ...(known && { known }) }));
        if (c)
          await run((s, tx) =>
            s
              .complete(
                tx,
                c.lease,
                c.events.map((e) => e.id),
              )
              .then(() => s.release(tx, c.lease)),
          );
        return c?.events.map((e) => e.dedupeKey.split(":").at(-1));
      };
      expect(await claimed(["message"], ["message", "job"])).toEqual(["2", "4"]);
      // Another worker of the process handles this one: it keeps its turn.
      expect(await claimed(["message"], ["message", "job"])).toBeUndefined();
      expect(await claimed(["job"], ["message", "job"])).toEqual(["5"]);
      expect(await claimed(["message"], ["message", "job"])).toEqual(["6"]);
      expect(await claimed(["message"], ["message", "job"])).toBeUndefined();
      // A version that has the handler.
      expect(await claimed(["gone"])).toEqual(["1", "3"]);
    });

    it("reports how long a claimed event waited, in ms", async () => {
      const { run } = await open(make);
      await run((s, tx) => s.add(tx, event(randomUUID())));
      await lapse();
      const { waitedMs } = (await run((s, tx) => claim(s, tx)))!.events[0]!;
      // Some slack below: a timer may fire a shade early.
      expect(waitedMs).toBeGreaterThan(SHORT);
      expect(waitedMs).toBeLessThan(5000);
    });

    it("waits for a session's events to settle", async () => {
      const { run } = await open(make);
      await run((s, tx) => s.add(tx, event(randomUUID())));
      expect(await run((s, tx) => s.claim(tx, { holder: "w", ttlMs: TTL, settleMs: 60_000 }))).toBeUndefined();
      await lapse();
      expect(await run((s, tx) => s.claim(tx, { holder: "w", ttlMs: TTL, settleMs: SHORT }))).toBeDefined();
    });

    it("refuses a worker whose session another took", async () => {
      const { run } = await open(make);
      await run((s, tx) => s.add(tx, event(randomUUID())));
      const first = (await run((s, tx) => claim(s, tx, SHORT)))!;
      await lapse();
      // Expired but not taken: still the holder's.
      await run((s, tx) => s.check(tx, first.lease));
      await run((s, tx) => s.renew(tx, first.lease, SHORT));
      await lapse();
      const second = (await run((s, tx) => claim(s, tx)))!;
      expect(second.lease.epoch).toBeGreaterThan(first.lease.epoch);
      expect(second.events[0]!.attempts).toBe(2);
      const ids = first.events.map((e) => e.id);
      for (const write of [
        (s: Inbox, tx: Tx) => s.check(tx, first.lease),
        (s: Inbox, tx: Tx) => s.renew(tx, first.lease, TTL),
        (s: Inbox, tx: Tx) => s.complete(tx, first.lease, ids),
        (s: Inbox, tx: Tx) => s.fail(tx, first.lease, ids, { error: "x" }),
      ])
        await expect(run(write)).rejects.toBeInstanceOf(LeaseLost);
      // A lost lease's release takes nothing from the new holder.
      await run((s, tx) => s.release(tx, first.lease));
      await run((s, tx) => s.complete(tx, second.lease, ids));
    });

    it("keeps a renewed lease from being taken", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      const lease = (await run((s, tx) => s.acquire(tx, session, "a", SHORT)))!;
      await run((s, tx) => s.renew(tx, lease, TTL));
      await lapse();
      expect(await run((s, tx) => s.acquire(tx, session, "b", TTL))).toBeUndefined();
    });

    // What makes `check` a fence. An implementation with concurrent transactions must lock the lease there.
    it("lets nobody take a checked session before the transaction ends", async () => {
      const { db, store: s, run } = await open(make);
      const session = randomUUID();
      const lease = (await run((s, tx) => s.acquire(tx, session, "a", SHORT)))!;
      await run((s, tx) => s.add(tx, event(session)));
      await lapse();
      let checked!: () => void;
      let end!: () => void;
      const afterCheck = new Promise<void>((r) => (checked = r));
      const held = db.transaction(async (tx) => {
        await s.check(tx, lease);
        checked();
        await new Promise<void>((r) => (end = r));
      });
      await afterCheck;
      const taken: unknown[] = [];
      const others = [run((s, tx) => s.acquire(tx, session, "b", TTL)), run((s, tx) => claim(s, tx))].map((p) => p.then((r) => void (r && taken.push(r))));
      await lapse();
      expect(taken).toEqual([]);
      end();
      await held;
      await Promise.all(others);
      // A taker may wait for the transaction or give up on a locked lease; either way it is free now.
      if (!taken.length) expect(await run((s, tx) => s.acquire(tx, session, "c", TTL))).toBeDefined();
      else expect(taken).toHaveLength(1);
    });

    it("hands back released events without counting the claim", async () => {
      const { run } = await open(make);
      await run((s, tx) => s.add(tx, event(randomUUID())));
      const first = (await run((s, tx) => claim(s, tx)))!;
      await run((s, tx) => s.release(tx, first.lease));
      await expect(run((s, tx) => s.check(tx, first.lease))).rejects.toBeInstanceOf(LeaseLost);
      expect((await run((s, tx) => claim(s, tx)))!.events[0]!.attempts).toBe(1);
    });

    it("retries when due, keeps the session's order meanwhile, and ends dead", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      await run((s, tx) => s.add(tx, event(session, "1")));
      const first = (await run((s, tx) => claim(s, tx)))!;
      await run(async (s, tx) => {
        await s.fail(tx, first.lease, [first.events[0]!.id], { error: "boom", retryAt: new Date(Date.now() + SHORT) });
        await s.release(tx, first.lease);
        await s.add(tx, event(session, "2"));
      });
      expect(await run((s, tx) => claim(s, tx))).toBeUndefined();
      await lapse();
      const second = (await run((s, tx) => claim(s, tx)))!;
      expect(second.events.map((e) => [e.dedupeKey, e.attempts, e.lastError])).toEqual([
        ["1", 2, "boom"],
        ["2", 1, undefined],
      ]);
      await run(async (s, tx) => {
        await s.fail(tx, second.lease, [second.events[0]!.id], { error: "boom" });
        await s.complete(tx, second.lease, [second.events[1]!.id]);
        await s.release(tx, second.lease);
      });
      expect(await run((s, tx) => claim(s, tx))).toBeUndefined();
    });

    it("gives a run outside the inbox the same lease", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      const lease = (await run((s, tx) => s.acquire(tx, session, "panel", TTL)))!;
      await run((s, tx) => s.add(tx, event(session)));
      expect(await run((s, tx) => claim(s, tx))).toBeUndefined();
      await run((s, tx) => s.release(tx, lease));
      expect((await run((s, tx) => claim(s, tx)))!.lease.epoch).toBeGreaterThan(lease.epoch);
    });

    it("keeps nothing of a transaction that throws", async () => {
      const { run } = await open(make);
      const e = event(randomUUID());
      const failed = run(async (s, tx) => {
        await s.add(tx, e);
        throw new Error("no");
      });
      // Started before the rollback: it must never see the event.
      const seen = run((s, tx) => claim(s, tx));
      await expect(failed).rejects.toThrow("no");
      expect(await seen).toBeUndefined();
      expect((await run((s, tx) => s.add(tx, e))).duplicate).toBe(false);
    });

    it("refuses a nested and an ended transaction", async () => {
      const { db, run } = await open(make);
      await expect(db.transaction(() => db.transaction(async () => {}))).rejects.toThrow("nested");
      const ended = await db.transaction(async (tx) => tx);
      await expect(run((s) => s.add(ended, event(randomUUID())))).rejects.toThrow("ended");
    });
  });
}

export function sessionsContract(make: Make<Sessions>) {
  describe("Sessions contract", () => {
    it("gives one session per key", async () => {
      const { run } = await open(make);
      const key = sessionKey.slack("T1", "C1", "1.2");
      const all = await Promise.all(Array.from({ length: 5 }, () => run((s, tx) => s.resolve(tx, key))));
      expect(new Set(all.map((r) => r.sessionId)).size).toBe(1);
      expect(all.filter((r) => r.created)).toHaveLength(1);
      expect(await run((s, tx) => s.find(tx, key))).toBe(all[0]!.sessionId);
    });

    it("joins new keys to a session and keeps a key in one", async () => {
      const { db, store: s, run } = await open(make);
      const a = (await run((s, tx) => s.resolve(tx, "alert:o:1"))).sessionId;
      const b = (await run((s, tx) => s.resolve(tx, "alert:o:2"))).sessionId;
      const mr = sessionKey.gitlabMr("git.example.com", "g/p", 7);
      await run((s, tx) => s.bind(tx, a, mr));
      await run((s, tx) => s.bind(tx, a, mr));
      await refusesAndStaysUsable(
        db,
        (tx) => s.bind(tx, b, mr),
        KeyTaken,
        (tx) => s.bind(tx, b, "slack:T:C:1"),
      );
      expect((await run((s, tx) => s.keys(tx, a))).sort()).toEqual(["alert:o:1", mr]);
      await run((s, tx) => s.unbind(tx, b, mr));
      expect(await run((s, tx) => s.find(tx, mr))).toBe(a);
      await run((s, tx) => s.unbind(tx, a, mr));
      expect(await run((s, tx) => s.find(tx, mr))).toBeUndefined();
      await expect(run((s, tx) => s.bind(tx, randomUUID(), mr))).rejects.toThrow();
    });
  });
}

const reply = (sessionId: string, key = randomUUID()): NewReply => ({ idempotencyKey: key, sessionId, target: { kind: "slack", channel: "C1" }, body: { text: "done" } });

export function replyOutboxContract(make: Make<ReplyOutbox>) {
  describe("ReplyOutbox contract", () => {
    const claim = (s: ReplyOutbox, tx: Tx, ttlMs = TTL, limit = 10) => s.claim(tx, { holder: "w", ttlMs, limit });

    it("records a reply once, and each is claimed by one worker", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      const r = reply(session);
      await run((s, tx) => s.add(tx, r));
      expect((await run((s, tx) => s.add(tx, r))).duplicate).toBe(true);
      await run((s, tx) => s.add(tx, reply(session)));
      const claims = (await Promise.all([1, 2, 3].map(() => run((s, tx) => claim(s, tx, TTL, 1))))).flat();
      expect(claims).toHaveLength(2);
      expect(claims.every((c) => !c.maybeSent)).toBe(true);
    });

    it("names the flow a reply was written in with its claim, not on the reply", async () => {
      const { run } = await open(make);
      const flowId = randomUUID();
      await inFlow({ flowId }, () => run((s, tx) => s.add(tx, reply(randomUUID()))));
      await run((s, tx) => s.add(tx, reply(randomUUID())));
      const claims = await run((s, tx) => claim(s, tx));
      expect(claims.map((c) => c.flowId)).toEqual([flowId, undefined]);
      expect(JSON.stringify(claims.map((c) => c.reply))).not.toContain(flowId);
    });

    it("renews a claim, and tells a worker that lost it before it posts", async () => {
      const { run } = await open(make);
      await run((s, tx) => s.add(tx, reply(randomUUID())));
      const [first] = await run((s, tx) => claim(s, tx, SHORT));
      await run((s, tx) => s.renew(tx, first!.lease, SHORT));
      await lapse();
      // Expired but not taken: still the holder's.
      await run((s, tx) => s.renew(tx, first!.lease, TTL));
      await lapse();
      expect(await run((s, tx) => claim(s, tx))).toEqual([]);
      await run((s, tx) => s.renew(tx, first!.lease, SHORT));
      await lapse();
      expect(await run((s, tx) => claim(s, tx))).toHaveLength(1);
      await expect(run((s, tx) => s.renew(tx, first!.lease, TTL))).rejects.toBeInstanceOf(LeaseLost);
    });

    it("keeps when a stop last held a reply, and no other release", async () => {
      const { run } = await open(make);
      await run((s, tx) => s.add(tx, reply(randomUUID())));
      const next = async () => (await run((s, tx) => claim(s, tx)))[0]!;
      const first = await next();
      await run((s, tx) => s.release(tx, first.lease, { retryAt: new Date(0), error: "rate limited" }));
      const second = await next();
      expect(second.reply.heldAt).toBeUndefined();
      await run((s, tx) => s.release(tx, second.lease, { retryAt: new Date(0), error: "stopped", held: true }));
      const third = await next();
      expect(third.reply.heldAt).toBeInstanceOf(Date);
      expect(third.reply.attempts).toBe(1);
      expect(third.maybeSent).toBe(false);
    });

    it("keeps when a stop held a reply's channel for those behind it, and for no other channel", async () => {
      const { run } = await open(make);
      const [first, behind, other] = ["C1", "C1", "C2"].map((channel) => ({ ...reply(randomUUID()), target: { kind: "slack", channel, threadTs: randomUUID() } }));
      for (const r of [first!, behind!, other!]) await run((s, tx) => s.add(tx, r));
      const claimed = (await run((s, tx) => claim(s, tx, TTL, 1)))[0]!;
      expect(claimed.reply.idempotencyKey).toBe(first!.idempotencyKey);
      await run((s, tx) => s.release(tx, claimed.lease, { retryAt: new Date(Date.now() + 60_000), held: true }));
      const rest = await run((s, tx) => s.claim(tx, { holder: "b", ttlMs: TTL, limit: 10 }));
      expect(rest.map((c) => [c.reply.idempotencyKey, !!c.reply.heldAt])).toEqual([
        [behind!.idempotencyKey, true],
        [other!.idempotencyKey, false],
      ]);
    });

    it("does not count a released claim, and keeps what it knew", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      await run((s, tx) => s.add(tx, reply(session)));
      const [first] = await run((s, tx) => claim(s, tx, SHORT));
      await lapse();
      const [second] = await run((s, tx) => claim(s, tx));
      await expect(run((s, tx) => s.release(tx, first!.lease, { retryAt: new Date() }))).rejects.toBeInstanceOf(LeaseLost);
      await run((s, tx) => s.release(tx, second!.lease, { retryAt: new Date(Date.now() + SHORT), error: "rate limited" }));
      expect(await run((s, tx) => claim(s, tx))).toEqual([]);
      await lapse();
      const [third] = await run((s, tx) => claim(s, tx));
      expect(third).toMatchObject({ maybeSent: true, reply: { attempts: 2, error: "rate limited" } });
    });

    it("claims one reply of a channel at a time when asked", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      const to = (channel: string, key: string) => ({ ...reply(session, `${session}-${key}`), target: { kind: "slack", channel } });
      for (const r of [to("A", "1"), to("A", "2"), to("B", "3")]) await run((s, tx) => s.add(tx, r));
      const one = (s: ReplyOutbox, tx: Tx) => s.claim(tx, { holder: "w", ttlMs: TTL, limit: 10, perChannel: 1 });
      const got = (await Promise.all([1, 2].map(() => run(one)))).flat();
      expect(got.map((c) => c.reply.idempotencyKey).sort()).toEqual([`${session}-1`, `${session}-3`]);
      expect(await run(one)).toEqual([]);
      await run((s, tx) => s.sent(tx, got.find((c) => c.reply.target.channel === "A")!.lease, {}));
      expect(await run(one)).toMatchObject([{ maybeSent: false, reply: { idempotencyKey: `${session}-2` } }]);
    });

    it("claims one reply of a thread, and `perChannel` of a channel, live at once", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      const to = (key: string, threadTs?: string) => ({ ...reply(session, `${session}-${key}`), target: { kind: "slack", channel: "A", ...(threadTs && { threadTs }) } });
      for (const r of [to("1", "t1"), to("2", "t1"), to("3"), to("4"), to("5", "t2"), to("6", "t3")]) await run((s, tx) => s.add(tx, r));
      const three = (s: ReplyOutbox, tx: Tx) => s.claim(tx, { holder: "w", ttlMs: TTL, limit: 10, perChannel: 3 });
      const keys = (claimed: { reply: { idempotencyKey: string } }[]) => claimed.map((c) => c.reply.idempotencyKey.slice(session.length + 1));
      const got = await run(three);
      // "3" and "4" are both the channel's own.
      expect(keys(got)).toEqual(["1", "3", "5"]);
      expect(await run(three)).toEqual([]);
      await run((s, tx) => s.sent(tx, got[0]!.lease, {}));
      expect(keys(await run(three))).toEqual(["2"]);
    });

    it("claims no more of a channel than `room` leaves it", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      const to = (channel: string, key: string) => ({ ...reply(session, `${session}-${key}`), target: { kind: "slack", channel, threadTs: key } });
      for (const r of [to("A", "1"), to("B", "2"), to("A", "3"), to("B", "4"), to("A", "5"), to("C", "6")]) await run((s, tx) => s.add(tx, r));
      const room = [
        { kind: "slack", channel: "A", max: 2 },
        { kind: "slack", channel: "B", max: 0 },
        { kind: "gitlab", channel: "C", max: 0 },
      ];
      const claim = () => run((s, tx) => s.claim(tx, { holder: "w", ttlMs: TTL, limit: 3, perChannel: 10, room }));
      const keys = async () => (await claim()).map((c) => c.reply.idempotencyKey.slice(session.length + 1));
      // "B" takes none of the limit.
      expect(await keys()).toEqual(["1", "3", "6"]);
      // Of this claim, whatever is already live.
      expect(await keys()).toEqual(["5"]);
    });

    it("lets a channel's untried replies go before one that was claimed", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      await run((s, tx) => s.add(tx, reply(session, `${session}-1`)));
      const one = (s: ReplyOutbox, tx: Tx, ttlMs = TTL) => s.claim(tx, { holder: "w", ttlMs, limit: 10, perChannel: 1 });
      await run((s, tx) => one(s, tx, SHORT));
      await run((s, tx) => s.add(tx, reply(session, `${session}-2`)));
      await lapse();
      const [next] = await run((s, tx) => one(s, tx));
      expect(next!.reply.idempotencyKey).toBe(`${session}-2`);
      await run((s, tx) => s.sent(tx, next!.lease, {}));
      expect(await run((s, tx) => one(s, tx))).toMatchObject([{ maybeSent: true, reply: { idempotencyKey: `${session}-1` } }]);
    });

    it("keeps a decision not to send, and never claims it", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      await run((s, tx) => s.add(tx, { ...reply(session), skip: "nothing new" }));
      expect(await run((s, tx) => claim(s, tx))).toEqual([]);
      expect(await run((s, tx) => s.list(tx, session))).toMatchObject([{ state: "skipped", skip: "nothing new" }]);
    });

    it("keeps the receipt, the retry and the unknown", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      for (const key of ["a", "b", "c"]) await run((s, tx) => s.add(tx, reply(session, `${session}-${key}`)));
      const [a, b, c] = await run((s, tx) => claim(s, tx));
      await run(async (s, tx) => {
        await s.sent(tx, a!.lease, { ts: "1.2" });
        await s.fail(tx, b!.lease, { error: "rate limited", retryAt: new Date(Date.now() + SHORT) });
        await s.unknown(tx, c!.lease, "timed out");
      });
      expect(await run((s, tx) => claim(s, tx))).toEqual([]);
      await lapse();
      const [again, ...rest] = await run((s, tx) => claim(s, tx));
      expect(rest).toEqual([]);
      expect(again).toMatchObject({ maybeSent: false, reply: { id: b!.reply.id, attempts: 2 } });
      await run((s, tx) => s.fail(tx, again!.lease, { error: "no such channel" }));
      expect((await run((s, tx) => s.list(tx, session))).map((r) => [r.state, r.receipt?.ts])).toEqual([
        ["sent", "1.2"],
        ["failed", undefined],
        ["unknown", undefined],
      ]);
    });

    it("marks a reply whose worker vanished as maybe sent until resolved", async () => {
      const { run } = await open(make);
      await run((s, tx) => s.add(tx, reply(randomUUID())));
      const [first] = await run((s, tx) => claim(s, tx, SHORT));
      await lapse();
      const [second] = await run((s, tx) => claim(s, tx));
      expect(second!.maybeSent).toBe(true);
      await expect(run((s, tx) => s.sent(tx, first!.lease, {}))).rejects.toBeInstanceOf(LeaseLost);
      await run((s, tx) => s.fail(tx, second!.lease, { error: "lookup failed", retryAt: new Date() }));
      const [third] = await run((s, tx) => claim(s, tx));
      expect(third!.maybeSent).toBe(true);
    });
  });
}

const timer = (sessionId: string, dueAt: Date, key = randomUUID()): NewTimer => ({ sessionId, key, dueAt, purpose: "recheck", data: {} });
const later = () => new Date(Date.now() + 600_000);

export function timersContract(make: Make<Timers>) {
  describe("Timers contract", () => {
    it("fires each due timer once across replicas, and expires a very late one", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      const t = timer(session, ago(1000));
      await run((s, tx) => s.schedule(tx, t));
      expect((await run((s, tx) => s.schedule(tx, t))).duplicate).toBe(true);
      await run((s, tx) => s.schedule(tx, timer(session, ago(TIMER_EXPIRY_MS + 60_000))));
      await run((s, tx) => s.schedule(tx, timer(session, later())));
      const fired = (await Promise.all([1, 2].map(() => run((s, tx) => s.fire(tx, 10))))).flat();
      expect(fired.map((f) => f.state).sort()).toEqual(["expired", "fired"]);
      expect(await run((s, tx) => s.pending(tx, session))).toHaveLength(1);
    });

    it("keeps the flow a timer was scheduled in", async () => {
      const { run } = await open(make);
      const flowId = randomUUID();
      const add = () => run((s, tx) => s.schedule(tx, timer(randomUUID(), ago(1000))));
      await inFlow({ flowId }, add);
      await add();
      expect((await run((s, tx) => s.fire(tx, 10))).map((t) => t.flowId).sort()).toEqual([flowId, undefined]);
    });

    it("fires only the purposes and ids asked for", async () => {
      const { run } = await open(make);
      const add = (purpose: string) => run((s, tx) => s.schedule(tx, { ...timer(randomUUID(), ago(1000)), purpose }));
      const [a, b] = [await add("x"), await add("x")];
      const other = await add("y");
      const fire = (purposes: string[], except: string[] = []) => run(async (s, tx) => (await s.fire(tx, 10, { purposes, except })).map((t) => t.id));
      expect(await fire([])).toEqual([]);
      expect(await fire(["x"], [a.id])).toEqual([b.id]);
      expect(await fire(["x"])).toEqual([a.id]);
      expect((await run((s, tx) => s.pending(tx))).map((t) => t.id)).toEqual([other.id]);
    });

    it("finds a timer by its key, whatever its state", async () => {
      const { run } = await open(make);
      const session = randomUUID();
      const key = randomUUID();
      const t = timer(session, later(), key);
      const { id } = await run((s, tx) => s.schedule(tx, t));
      const found = await run((s, tx) => s.find(tx, key));
      expect(found).toMatchObject({ id, key, sessionId: session, purpose: "recheck", state: "pending", data: {} });
      expect(found!.dueAt.getTime()).toBe(t.dueAt.getTime());
      expect(await run((s, tx) => s.find(tx, randomUUID()))).toBeUndefined();
      // A copy of the row, not the store's own.
      found!.state = "cancelled";
      expect((await run((s, tx) => s.find(tx, key)))!.state).toBe("pending");
      await run((s, tx) => s.cancel(tx, id));
      expect(await run((s, tx) => s.find(tx, key))).toMatchObject({ id, state: "cancelled" });
      const due = randomUUID();
      await run((s, tx) => s.schedule(tx, timer(randomUUID(), ago(1000), due)));
      await run((s, tx) => s.fire(tx, 10));
      expect(await run((s, tx) => s.find(tx, due))).toMatchObject({ key: due, state: "fired" });
    });

    it("leaves a timer pending when the transaction that fired it throws", async () => {
      const { run } = await open(make);
      await run((s, tx) => s.schedule(tx, timer(randomUUID(), ago(1000))));
      await expect(
        run(async (s, tx) => {
          await s.fire(tx, 10);
          throw new Error("no");
        }),
      ).rejects.toThrow("no");
      expect(await run((s, tx) => s.fire(tx, 10))).toHaveLength(1);
    });

    it("cancels, and limits pending timers per session", async () => {
      const { db, store: s, run } = await open(make);
      const session = randomUUID();
      const results = await Promise.allSettled(Array.from({ length: MAX_PENDING_TIMERS + 2 }, () => run((s, tx) => s.schedule(tx, timer(session, later())))));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(MAX_PENDING_TIMERS);
      const first = (await run((s, tx) => s.pending(tx, session)))[0]!;
      await refusesAndStaysUsable(
        db,
        (tx) => s.schedule(tx, timer(session, later())),
        TimerLimit,
        async (tx) => {
          expect(await s.cancel(tx, first.id)).toBe(true);
          expect(await s.cancel(tx, first.id)).toBe(false);
          await s.schedule(tx, timer(session, later()));
        },
      );
    });
  });
}

const job = (sessionId: string, kind: NewJob["kind"] = "code"): NewJob => ({ idempotencyKey: randomUUID(), sessionId, kind, spec: { goal: "fix" } });

export function workspaceJobsContract(make: Make<WorkspaceJobs>) {
  describe("WorkspaceJobs contract", () => {
    const claim = (s: WorkspaceJobs, tx: Tx, ttlMs = TTL) => s.claim(tx, { kind: "code", runnerId: "r", ttlMs });
    const ok = { state: "succeeded" as const, result: { patch: "ref" } };

    it("has one active job per session and kind", async () => {
      const { db, store: s, run } = await open(make);
      const session = randomUUID();
      const first = job(session);
      const { id } = await run((s, tx) => s.enqueue(tx, first));
      expect(await run((s, tx) => s.enqueue(tx, first))).toEqual({ id, duplicate: true });
      await run((s, tx) => s.enqueue(tx, job(session, "review")));
      const next = await refusesAndStaysUsable(
        db,
        (tx) => s.enqueue(tx, job(session)),
        JobActive,
        async (tx) => {
          expect((await s.cancel(tx, id)).state).toBe("cancelled");
          return s.enqueue(tx, job(session));
        },
      );
      expect((await run((s, tx) => s.list(tx, session))).map((j) => j.state)).toEqual(["cancelled", "queued", "queued"]);
      expect((await run((s, tx) => claim(s, tx)))!.job.id).toBe(next.id);
    });

    it("keeps the flow a job was enqueued in", async () => {
      const { run } = await open(make);
      const flowId = randomUUID();
      const { id } = await inFlow({ flowId }, () => run((s, tx) => s.enqueue(tx, job(randomUUID()))));
      const other = await run((s, tx) => s.enqueue(tx, job(randomUUID())));
      expect((await run((s, tx) => s.get(tx, id)))!.flowId).toBe(flowId);
      expect(await run((s, tx) => s.get(tx, other.id))).not.toHaveProperty("flowId");
      expect((await run((s, tx) => claim(s, tx)))!.job.flowId).toBe(flowId);
    });

    it("gives each job to one runner of its kind", async () => {
      const { run } = await open(make);
      await run((s, tx) => s.enqueue(tx, job(randomUUID())));
      await run((s, tx) => s.enqueue(tx, job(randomUUID())));
      await run((s, tx) => s.enqueue(tx, job(randomUUID(), "review")));
      const claims = await Promise.all([1, 2, 3].map(() => run((s, tx) => claim(s, tx))));
      const got = claims.filter((c) => c !== undefined);
      expect(new Set(got.map((c) => c.job.id)).size).toBe(2);
      expect(got.every((c) => c.job.kind === "code")).toBe(true);
    });

    it("gives a runner only jobs of its hosts, on a retry and to concurrent callers too", async () => {
      const { run } = await open(make);
      const review = (spec: NewJob["spec"]) => run((s, tx) => s.enqueue(tx, { ...job(randomUUID(), "review"), spec }));
      const of = (hosts: ("github" | "gitlab")[], ttlMs = TTL) => run((s, tx) => s.claim(tx, { kind: "review", runnerId: hosts.join(), ttlMs, hosts }));
      // The older job is GitHub's; a spec without a provider is GitLab's.
      const github = await review({ provider: "github" });
      const gitlab = await review({ goal: "review" });
      expect((await of(["gitlab"], SHORT))!.job.id).toBe(gitlab.id);
      expect(await of(["gitlab"])).toBeUndefined();
      expect((await of(["github"], SHORT))!.job.id).toBe(github.id);
      await lapse();
      // Both leases ran out: each is retried by its own host's runner.
      expect((await of(["github"]))!.job.id).toBe(github.id);
      expect(await of(["github"])).toBeUndefined();
      expect((await of(["gitlab"]))!.job.id).toBe(gitlab.id);

      const more = [await review({}), await review({ provider: "github" })];
      const claims = await Promise.all([of(["github"]), of(["github"]), of(["gitlab"]), of(["gitlab"])]);
      expect(
        claims
          .map((c) => c?.job.id)
          .filter(Boolean)
          .sort(),
      ).toEqual(more.map((j) => j.id).sort());
      expect(claims.slice(0, 2).map((c) => c?.job.id)).toContain(more[1]!.id);

      // Both hosts, or none named: any job, oldest first.
      const last = [await review({ provider: "github" }), await review({})];
      expect((await of(["github", "gitlab"]))!.job.id).toBe(last[0]!.id);
      expect((await run((s, tx) => s.claim(tx, { kind: "review", runnerId: "r", ttlMs: TTL })))!.job.id).toBe(last[1]!.id);
    });

    it("keeps a job whose runner heartbeats", async () => {
      const { run } = await open(make);
      await run((s, tx) => s.enqueue(tx, job(randomUUID())));
      const { lease } = (await run((s, tx) => claim(s, tx, SHORT)))!;
      await run((s, tx) => s.heartbeat(tx, lease, TTL));
      await lapse();
      expect(await run((s, tx) => claim(s, tx))).toBeUndefined();
    });

    it("accepts the holder's result once and repeats the answer", async () => {
      const { run } = await open(make);
      await run((s, tx) => s.enqueue(tx, job(randomUUID())));
      const { lease } = (await run((s, tx) => claim(s, tx)))!;
      expect(await run((s, tx) => s.heartbeat(tx, lease, TTL))).toEqual({ cancelled: false });
      const done = await run((s, tx) => s.complete(tx, lease, ok));
      expect(done).toMatchObject(ok);
      expect(await run((s, tx) => s.complete(tx, lease, { state: "failed", result: null }))).toEqual(done);
      await expect(run((s, tx) => s.heartbeat(tx, lease, TTL))).rejects.toBeInstanceOf(LeaseLost);
      expect(await run((s, tx) => claim(s, tx))).toBeUndefined();
    });

    it("tells a cancelled job's runner and refuses its result", async () => {
      const { run } = await open(make);
      await run((s, tx) => s.enqueue(tx, job(randomUUID())));
      const { job: j, lease } = (await run((s, tx) => claim(s, tx)))!;
      await run((s, tx) => s.cancel(tx, j.id));
      expect(await run((s, tx) => s.heartbeat(tx, lease, TTL))).toEqual({ cancelled: true });
      await expect(run((s, tx) => s.complete(tx, lease, ok))).rejects.toBeInstanceOf(LeaseLost);
    });

    it("re-runs a lost runner's job, then fails it on the last attempt", async () => {
      const { run } = await open(make);
      await run((s, tx) => s.enqueue(tx, job(randomUUID())));
      const leases: JobLease[] = [];
      for (let i = 0; i < MAX_JOB_ATTEMPTS; i++) {
        leases.push((await run((s, tx) => claim(s, tx, SHORT)))!.lease);
        expect(await run((s, tx) => s.reap(tx, 10))).toEqual([]);
        await lapse();
      }
      await expect(run((s, tx) => s.complete(tx, leases[0]!, ok))).rejects.toBeInstanceOf(LeaseLost);
      expect(await run((s, tx) => claim(s, tx))).toBeUndefined();
      expect(await run((s, tx) => s.reap(tx, 10))).toMatchObject([{ state: "failed", attempts: MAX_JOB_ATTEMPTS }]);
      expect(await run((s, tx) => s.reap(tx, 10))).toEqual([]);
      await expect(run((s, tx) => s.complete(tx, leases.at(-1)!, ok))).rejects.toBeInstanceOf(LeaseLost);
    });
  });
}

/** 019 §1: a finished job and the event that wakes its session are written together, or neither is. */
export function compositionContract(make: () => Promise<{ db: Transactor; jobs: WorkspaceJobs; inbox: Inbox }>) {
  it("commits a finished job and its wake event together, or neither", async () => {
    const { db, jobs, inbox } = await make();
    const session = randomUUID();
    await db.transaction((tx) => jobs.enqueue(tx, job(session)));
    const claimed = (await db.transaction((tx) => jobs.claim(tx, { kind: "code", runnerId: "r", ttlMs: TTL })))!;
    const finish = (then: () => void) =>
      db.transaction(async (tx) => {
        const done = await jobs.complete(tx, claimed.lease, { state: "succeeded", result: {} });
        await inbox.add(tx, { source: "job", dedupeKey: done.id, sessionId: done.sessionId, kind: "job_done", payload: { jobId: done.id } });
        then();
      });
    await expect(
      finish(() => {
        throw new Error("crash");
      }),
    ).rejects.toThrow("crash");
    expect((await db.transaction((tx) => jobs.get(tx, claimed.job.id)))!.state).toBe("running");
    expect(await db.transaction((tx) => inbox.claim(tx, { holder: "w", ttlMs: TTL }))).toBeUndefined();
    await finish(() => {});
    await finish(() => {});
    expect((await db.transaction((tx) => inbox.claim(tx, { holder: "w", ttlMs: TTL })))!.events).toHaveLength(1);
  });
}

export function writeControlsContract(make: (freezes?: Freeze[]) => ReturnType<Make<WriteControls>>) {
  describe("WriteControls contract", () => {
    const restart = { kind: "action" as const, cluster: "c1", actionType: "restart" };
    const who = { actor: "u1", reason: "r" };

    it("blocks by level and scope until resumed", async () => {
      const { db, store, run } = await open(make);
      const allowed = async (t: Parameters<WriteControls["check"]>[1]) => (await checkWrite(db, store, t)).allowed;
      const actions = await run((s, tx) => s.stop(tx, { level: "actions", scope: { cluster: "c1" }, ...who }));
      expect(await allowed(restart)).toBe(false);
      expect(await allowed({ ...restart, cluster: "c2" })).toBe(true);
      expect(await allowed({ kind: "write", cluster: "c1" })).toBe(true);
      await run((s, tx) => s.stop(tx, { level: "writes", scope: {}, ...who }));
      expect(await allowed({ kind: "write" })).toBe(false);
      await run((s, tx) => s.resume(tx, { stopId: actions, ...who }));
      await expect(run((s, tx) => s.resume(tx, { stopId: actions, ...who }))).rejects.toThrow();
      expect(await allowed({ ...restart, cluster: "c2" })).toBe(false);
    });

    it("stops what has the scope's value or does not say", async () => {
      const { db, store, run } = await open(make);
      const allowed = async (t: Parameters<WriteControls["check"]>[1]) => (await checkWrite(db, store, t)).allowed;
      await run((s, tx) => s.stop(tx, { level: "actions", scope: { service: "x" }, ...who }));
      expect(await allowed({ ...restart, service: "x" })).toBe(false);
      expect(await allowed({ ...restart, service: "y" })).toBe(true);
      expect(await allowed(restart)).toBe(false);
      await run((s, tx) => s.stop(tx, { level: "writes", scope: { actionType: "push" }, ...who }));
      expect(await allowed({ ...restart, service: "y" })).toBe(true);
      expect(await allowed({ ...restart, service: "y", actionType: "push" })).toBe(false);
      expect(await allowed({ kind: "write", actionType: "ticket" })).toBe(true);
      expect(await allowed({ kind: "write" })).toBe(false);
    });

    it("voids what was approved before a stop", async () => {
      const { run } = await open(make);
      const approved = ago(1000);
      const id = await run((s, tx) => s.stop(tx, { level: "actions", scope: {}, ...who }));
      await run((s, tx) => s.resume(tx, { stopId: id, ...who }));
      expect((await run((s, tx) => s.check(tx, restart))).allowed).toBe(true);
      expect(await run((s, tx) => s.check(tx, restart, approved))).toMatchObject({ allowed: false, by: "stop" });
      await lapse();
      expect((await run((s, tx) => s.check(tx, restart, ago(1)))).allowed).toBe(true);
    });

    it("lists active stops with the latest request to resume them", async () => {
      const { db, store: s, run } = await open(make);
      const id = await run((s, tx) => s.stop(tx, { level: "writes", scope: { cluster: "c1", actionType: "push" }, ...who }));
      expect(await run((s, tx) => s.active(tx))).toMatchObject([{ id, level: "writes", scope: { cluster: "c1", actionType: "push" }, actor: "u1", reason: "r" }]);
      await run((s, tx) => s.requestResume(tx, { stopId: id, actor: "u1", reason: "first" }));
      await run((s, tx) => s.requestResume(tx, { stopId: id, actor: "u2", reason: "second" }));
      expect((await run((s, tx) => s.active(tx)))[0]!.resumeRequest).toEqual({ actor: "u2", reason: "second", at: expect.any(Date) });
      await run((s, tx) => s.resume(tx, { stopId: id, ...who }));
      expect(await run((s, tx) => s.active(tx))).toEqual([]);
      // Refusals leave the transaction usable.
      await db.transaction(async (tx) => {
        for (const stopId of [id, randomUUID(), "nonsense"]) {
          await expect(s.requestResume(tx, { stopId, ...who })).rejects.toThrow("no active stop");
          await expect(s.resume(tx, { stopId, ...who })).rejects.toThrow("no active stop");
        }
        await s.stop(tx, { level: "actions", scope: {}, ...who });
      });
      expect(await run((s, tx) => s.active(tx))).toHaveLength(1);
    });

    it("lets one of two concurrent resumes end a stop and tells the other so", async () => {
      const { run } = await open(make);
      const id = await run((s, tx) => s.stop(tx, { level: "actions", scope: {}, ...who }));
      const both = await Promise.allSettled([1, 2].map(() => run((s, tx) => s.resume(tx, { stopId: id, ...who }))));
      expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(both.find((r) => r.status === "rejected")!.reason).toBeInstanceOf(NoActiveStop);
    });

    it("makes a stop wait for a transaction that has checked", async () => {
      const { db, store: s, run } = await open(make);
      let checked!: () => void;
      let end!: () => void;
      const afterCheck = new Promise<void>((r) => (checked = r));
      const held = db.transaction(async (tx) => {
        await s.check(tx, restart);
        checked();
        await new Promise<void>((r) => (end = r));
      });
      await afterCheck;
      let stopped = false;
      const stop = run((s, tx) => s.stop(tx, { level: "actions", scope: {}, ...who })).then(() => (stopped = true));
      await lapse();
      expect(stopped).toBe(false);
      end();
      await Promise.all([held, stop]);
    });

    it("holds actions, not other writes, during a freeze that covers them", async () => {
      const window = (name: string, from: number, to: number, scope: Freeze["scope"]): Freeze => ({ name, start: new Date(Date.now() + from), end: new Date(Date.now() + to), scope });
      const { run } = await open(() => make([window("release", -TTL, TTL, { cluster: "c1" }), window("over", -TTL, -1000, {}), window("later", TTL, 2 * TTL, {})]));
      const check = (t: Parameters<WriteControls["check"]>[1]) => run((s, tx) => s.check(tx, t));
      expect(await check(restart)).toMatchObject({ allowed: false, by: "freeze", reason: expect.stringContaining("release") });
      expect((await check({ ...restart, cluster: "c2" })).allowed).toBe(true);
      expect((await check({ kind: "write", cluster: "c1" })).allowed).toBe(true);
    });

    it("exempts one action from freezes, never from a stop, and never by its requester", async () => {
      const freeze = { name: "f", start: ago(TTL), end: new Date(Date.now() + TTL), scope: {} };
      const { db, store: s, run } = await open(() => make([freeze]));
      const one = { ...restart, actionId: "a1" };
      await db.transaction(async (tx) => {
        await expect(s.exempt(tx, { actionId: "a1", requester: "u1", approver: "u1", reason: "r" })).rejects.toThrow("requester");
        expect((await s.check(tx, one)).allowed).toBe(false);
        await s.exempt(tx, { actionId: "a1", requester: "u1", approver: "u2", reason: "r" });
      });
      expect((await run((s, tx) => s.check(tx, one))).allowed).toBe(true);
      expect((await run((s, tx) => s.check(tx, { ...restart, actionId: "a2" }))).allowed).toBe(false);
      expect((await run((s, tx) => s.check(tx, restart))).allowed).toBe(false);
      await run((s, tx) => s.stop(tx, { level: "actions", scope: {}, ...who }));
      expect(await run((s, tx) => s.check(tx, one))).toMatchObject({ allowed: false, by: "stop" });
    });
  });
}
