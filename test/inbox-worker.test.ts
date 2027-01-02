import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InboxWorker, PermanentError, type Batch, type Handler } from "../src/inbox/index.js";
import { DatabaseUnavailable } from "../src/db/tx.js";
import { flow } from "../src/sessions/cause.js";
import { LeaseLost } from "../src/store/index.js";
import type { InboxEvent, NewEvent } from "../src/store/inbox.js";
import { MemoryDatabase, MemoryInbox } from "./doubles/store.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("inbox worker", () => {
  const workers: InboxWorker[] = [];
  afterEach(async () => {
    await Promise.all(workers.splice(0).map((w) => w.drain(100)));
  });

  function setup(o: Partial<ConstructorParameters<typeof InboxWorker>[0]> = {}) {
    const db = new MemoryDatabase();
    const inbox = new MemoryInbox(db);
    const worker = new InboxWorker({ db, inbox, holder: "w", log: quiet, settleMs: 0, concurrency: 4, pollMs: 10, backoffMs: [10, 10, 10], ...o });
    workers.push(worker);
    const add = (sessionId: string, e: Partial<NewEvent> = {}) => db.transaction((tx) => inbox.add(tx, { source: "slack", dedupeKey: randomUUID(), sessionId, kind: "message", payload: {}, ...e }));
    const start = (handler: Handler, kind = "message") => {
      worker.handle(kind, handler);
      worker.start();
    };
    const claim = () => db.transaction((tx) => inbox.claim(tx, { holder: "other", ttlMs: 60_000 }));
    return { db, inbox, worker, add, start, claim };
  }

  it("makes one run of a session's messages within the merge window", async () => {
    const { add, start } = setup({ settleMs: 100 });
    const runs: InboxEvent[][] = [];
    start({ run: async (b) => void runs.push(b.events) });
    await add("s", { dedupeKey: "1" });
    await sleep(30);
    await add("s", { dedupeKey: "2" });
    await sleep(250);
    expect(runs.map((r) => r.map((e) => e.dedupeKey))).toEqual([["1", "2"]]);
  });

  it("retries 3 times, then dead-letters and tells the owner", async () => {
    const { add, start, claim, worker } = setup();
    const told: [number, string][] = [];
    let runs = 0;
    start({
      run: async () => {
        runs++;
        throw new Error("boom password=hunter2secret");
      },
      dead: async (_tx, events, error) => void told.push([events[0]!.attempts, error]),
    });
    await add("s");
    await expect.poll(() => told).toHaveLength(1);
    await sleep(50);
    expect(runs).toBe(4);
    expect(told[0]![0]).toBe(4);
    expect(told[0]![1]).toContain("boom");
    expect(told[0]![1]).not.toContain("hunter2secret");
    expect(await claim()).toBeUndefined();
    expect(worker.render()).toContain("moose_inbox_retries_total 3");
    expect(worker.render()).toContain("moose_inbox_dead_total 1");
    expect(worker.render()).toContain("moose_inbox_wait_seconds_count 1");
  });

  it("works a session past an event that nobody here handles, but not past another worker's", async () => {
    const known = new Set<string>();
    const a = setup({ known });
    const other = new InboxWorker({ db: a.db, inbox: a.inbox, holder: "w2", log: quiet, settleMs: 0, concurrency: 4, pollMs: 10, known });
    workers.push(other);
    const ran: string[] = [];
    const handler = (slow: number): Handler => ({
      run: async (b) => {
        await sleep(slow);
        ran.push(...b.events.map((e) => e.dedupeKey));
      },
    });
    other.handle("job_done", handler(50));
    a.worker.handle("message", handler(0));
    for (const [dedupeKey, kind] of [
      ["1", "timer"],
      ["2", "job_done"],
      ["3", "message"],
    ] as const)
      await a.add("s", { dedupeKey, kind });
    a.worker.start();
    await sleep(50);
    expect(ran).toEqual([]);
    other.start();
    await expect.poll(() => ran).toEqual(["2", "3"]);
    expect((await a.claim())!.events.map((e) => [e.dedupeKey, e.attempts])).toEqual([["1", 1]]);
  });

  it("runs, commits and gives up each event in its own flow, and outlives none", async () => {
    const { add, start, db, inbox } = setup({ settleMs: 50, backoffMs: [] });
    const seen: [string, string | null | undefined][] = [];
    const note = (what: string) => void seen.push([what, flow.getStore()]);
    start({
      run: async (b) => {
        note("run");
        await b.complete(
          b.events.filter((e) => e.dedupeKey === "b"),
          async () => note("commit b"),
        );
        throw new PermanentError("x");
      },
      dead: async (tx, events) => {
        note(`dead ${events.map((e) => e.dedupeKey)}`);
        await inbox.add(tx, { source: "slack", dedupeKey: `after ${events[0]!.dedupeKey}`, sessionId: "other", kind: "later", payload: {} });
      },
    });
    const ids = Object.fromEntries(await Promise.all(["a", "b", "c"].map(async (k) => [k, (await add("s", { dedupeKey: k })).id])));
    await expect.poll(() => seen.length, { timeout: 2000 }).toBe(4);
    expect(seen).toEqual([
      ["run", ids.a],
      ["commit b", ids.b],
      ["dead a", ids.a],
      ["dead c", ids.c],
    ]);
    const later = (await db.transaction((tx) => inbox.claim(tx, { holder: "x", ttlMs: 1000, kinds: ["later"] })))!;
    expect(later.events.map((e) => e.flowId)).toEqual([ids.a, ids.c]);
    expect(flow.getStore()).toBeUndefined();
  });

  it("logs each event's failure in its own flow", async () => {
    const lines: unknown[][] = [];
    const line = (about: { events: string[] }, msg: string) => void lines.push([msg, about.events, flow.getStore()]);
    const { add, start } = setup({ settleMs: 50, backoffMs: [10], log: { ...quiet, warn: line, error: line } as never });
    start({
      run: async () => {
        throw new Error("x");
      },
      dead: async () => {
        throw new Error("no notice");
      },
    });
    const ids = await Promise.all(["a", "b"].map(async (k) => (await add("s", { dedupeKey: k })).id));
    await expect.poll(() => lines.length, { timeout: 2000 }).toBe(10);
    const retried = "inbox: events will be retried";
    expect(lines).toEqual([retried, retried, retried, "inbox: could not tell the owner of dead events", "inbox: events are dead"].flatMap((msg) => ids.map((id) => [msg, [id], id])));
  });

  it("retries and gives up only the events a run did not complete", async () => {
    const { add, start, worker } = setup();
    const ran: string[][] = [];
    const told: string[] = [];
    start({
      run: async (b) => {
        ran.push(b.events.map((e) => e.dedupeKey));
        const done = b.events.filter((e) => e.dedupeKey === "good");
        if (done.length) await b.complete(done);
        throw new Error("boom");
      },
      dead: async (_tx, events) => void told.push(...events.map((e) => e.dedupeKey)),
    });
    await add("s", { dedupeKey: "good" });
    await add("s", { dedupeKey: "bad" });
    await expect.poll(() => told).toEqual(["bad"]);
    expect(ran).toEqual([["good", "bad"], ["bad"], ["bad"], ["bad"]]);
    expect(worker.render()).toContain("moose_inbox_dead_total 1");
    expect(worker.render()).toContain("moose_inbox_retries_total 3");
  });

  it("tries a longer schedule's notice again after a deadlock", async () => {
    const { add, start } = setup({ leaseMs: 60 });
    let runs = 0;
    let notices = 0;
    start({
      backoffMs: [1, 1, 1, 1, 1, 1],
      run: async () => {
        runs++;
        throw new Error("boom");
      },
      dead: async () => {
        if (!notices++) throw Object.assign(new Error("deadlock"), { code: "40P01" });
      },
    });
    await add("s");
    await expect.poll(() => notices, { timeout: 3000 }).toBe(2);
    // The events ran no further while the notice waited.
    expect(runs).toBe(7);
  });

  it("waits no more than an hour, however long the error asks for", async () => {
    const { add, start, inbox } = setup();
    const fail = vi.spyOn(inbox, "fail");
    start({
      run: async () => {
        throw Object.assign(new Error("later"), { retryAfterMs: 30 * 86_400_000 });
      },
    });
    await add("s");
    await expect.poll(() => fail.mock.calls.length).toBe(1);
    const wait = fail.mock.calls[0]![3].retryAt!.getTime() - Date.now();
    expect(wait).toBeGreaterThan(3_500_000);
    expect(wait).toBeLessThanOrEqual(3_600_000);
  });

  it("gives up at once on a permanent error, even when the notice fails", async () => {
    const { add, start, worker } = setup();
    let runs = 0;
    start({
      run: async () => {
        runs++;
        throw new PermanentError("no such thing");
      },
      dead: async () => {
        throw new Error("notice broken");
      },
    });
    await add("s");
    await expect.poll(() => worker.render()).toContain("moose_inbox_dead_total 1");
    expect(runs).toBe(1);
  });

  it("dead-letters an event whose runs never end in an outcome, without running it", async () => {
    const { db, inbox, add, start, worker, claim } = setup();
    await add("s");
    // 4 claims by workers that died.
    for (let i = 0; i < 4; i++) {
      const c = await claim();
      await db.transaction((tx) => inbox.fail(tx, c!.lease, [c!.events[0]!.id], { error: "died", retryAt: new Date() }));
      await db.transaction((tx) => inbox.release(tx, c!.lease));
    }
    const run = vi.fn(async () => {});
    start({ run });
    await expect.poll(() => worker.render()).toContain("moose_inbox_dead_total 1");
    expect(run).not.toHaveBeenCalled();
  });

  it("keeps a session's order across a retry and runs each kind apart", async () => {
    const { add, worker } = setup();
    const seen: string[] = [];
    let failed = false;
    const run = async (b: Batch) => {
      seen.push(b.events.map((e) => e.dedupeKey).join("+"));
      if (!failed) {
        failed = true;
        throw new Error("once");
      }
    };
    worker.handle("message", { run });
    worker.handle("timer", { run });
    for (const [dedupeKey, kind] of [
      ["1", "message"],
      ["2", "message"],
      ["3", "timer"],
    ] as const)
      await add("s", { dedupeKey, kind });
    worker.start();
    await expect.poll(() => seen).toEqual(["1+2", "1+2", "3"]);
  });

  it("claims nothing without a handler", async () => {
    const { add, worker, claim } = setup();
    await add("s");
    worker.start();
    await sleep(50);
    expect((await claim())!.events[0]!.attempts).toBe(1);
  });

  it("stops claiming on drain and waits for the runs going", async () => {
    const { add, start, worker, claim } = setup();
    let done = false;
    let started = false;
    start({
      run: async () => {
        started = true;
        await sleep(100);
        done = true;
      },
    });
    await add("s");
    await expect.poll(() => started).toBe(true);
    expect(await worker.drain(2000)).toBe(true);
    expect(done).toBe(true);
    await add("s2");
    await sleep(50);
    expect((await claim())!.lease.sessionId).toBe("s2");
  });

  it("hands back what is unfinished at the drain timeout, uncounted, and refuses its later writes", async () => {
    const { add, start, worker, claim } = setup();
    let batch: Batch | undefined;
    let end!: () => void;
    start({
      run: (b) => {
        batch = b;
        return new Promise<void>((r) => (end = r));
      },
    });
    await add("s");
    await expect.poll(() => batch).toBeDefined();
    expect(await worker.drain(20)).toBe(false);
    expect(batch!.signal.aborted).toBe(true);
    await expect(batch!.write(async () => {})).rejects.toBeInstanceOf(LeaseLost);
    const next = await claim();
    expect(next!.events.map((e) => e.attempts)).toEqual([1]);
    end();
  });

  it("does not dead-letter events behind a run that takes its worker down", async () => {
    const { db, inbox, add, worker } = setup();
    await add("s", { dedupeKey: "crasher" });
    await add("s", { dedupeKey: "behind", kind: "timer" });
    // 4 workers that claim, die, and let the lease run out.
    for (let i = 0; i < 4; i++) {
      await db.transaction((tx) => inbox.claim(tx, { holder: "dies", ttlMs: 1 }));
      await sleep(5);
    }
    const ran: [string, number][] = [];
    const run = async (b: Batch) => void ran.push(...b.events.map((e): [string, number] => [e.dedupeKey, e.attempts]));
    worker.handle("message", { run });
    worker.handle("timer", { run });
    worker.start();
    await expect.poll(() => ran).toEqual([["behind", 1]]);
    expect(worker.render()).toContain("moose_inbox_dead_total 1");
  });

  it("tells the owner once the database is back, when the notice met an outage", async () => {
    const { add, start, worker } = setup({ leaseMs: 60 });
    let calls = 0;
    let told = 0;
    start({
      run: async () => {
        throw new PermanentError("no");
      },
      dead: async () => {
        if (++calls === 1) throw new DatabaseUnavailable("statement timeout");
        told++;
      },
    });
    await add("s");
    await expect.poll(() => told).toBe(1);
    await expect.poll(() => worker.render()).toContain("moose_inbox_dead_total 1");
  });

  it("tries the notice again after a deadlock", async () => {
    const { add, start } = setup({ leaseMs: 60 });
    let calls = 0;
    let told = 0;
    start({
      run: async () => {
        throw new PermanentError("no");
      },
      dead: async () => {
        if (++calls === 1) throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
        told++;
      },
    });
    await add("s");
    await expect.poll(() => told).toBe(1);
  });

  it("gives up on a notice that never gets through, and works the session again", async () => {
    const { add, start, worker } = setup({ leaseMs: 30 });
    const ran: string[] = [];
    let calls = 0;
    start({
      run: async (b) => {
        ran.push(b.events[0]!.dedupeKey);
        if (b.events[0]!.dedupeKey === "bad") throw new PermanentError("no");
      },
      dead: async () => {
        calls++;
        throw new DatabaseUnavailable("statement timeout");
      },
    });
    await add("s", { dedupeKey: "bad" });
    await expect.poll(() => worker.render(), { timeout: 3000 }).toContain("moose_inbox_dead_total 1");
    expect(calls).toBe(7);
    await add("s", { dedupeKey: "next" });
    await expect.poll(() => ran.at(-1)).toBe("next");
  });

  it("does not complete events of an aborted run that returned", async () => {
    const { inbox, add, start } = setup({ leaseMs: 60 });
    const renew = vi.spyOn(inbox, "renew").mockRejectedValue(new DatabaseUnavailable("down"));
    const committed: number[] = [];
    let runs = 0;
    start({
      run: async (b) => {
        runs++;
        if (runs === 1) {
          await new Promise((r) => b.signal.addEventListener("abort", r));
          renew.mockRestore();
        }
        const attempts = b.events[0]!.attempts;
        return async () => void committed.push(attempts);
      },
    });
    await add("s");
    await expect.poll(() => committed).toEqual([2]);
  });

  it("counts the attempt and waits out the lease when a failure cannot be recorded", async () => {
    const { inbox, add, start } = setup({ leaseMs: 300 });
    vi.spyOn(inbox, "fail").mockRejectedValueOnce(new DatabaseUnavailable("down"));
    const attempts: number[] = [];
    start({
      run: async (b) => {
        attempts.push(b.events[0]!.attempts);
        if (attempts.length === 1) throw new Error("boom");
      },
    });
    await add("s");
    await expect.poll(() => attempts).toEqual([1]);
    await sleep(100);
    expect(attempts).toEqual([1]);
    await expect.poll(() => attempts).toEqual([1, 2]);
  });

  it("leaves a kind it has no handler for queued", async () => {
    const { add, start, worker, claim } = setup();
    await add("s", { kind: "newer" });
    start({ run: async () => {} });
    await sleep(150);
    expect(worker.render()).toContain("moose_inbox_retries_total 0");
    expect((await claim())!.events.map((e) => e.attempts)).toEqual([1]);
  });

  it("measures each event's wait once", async () => {
    const { add, worker } = setup();
    let failed = false;
    const run = async () => {
      if (failed) return;
      failed = true;
      throw new Error("once");
    };
    worker.handle("message", { run });
    worker.handle("timer", { run });
    await add("s");
    await add("s", { kind: "timer" });
    worker.start();
    await expect.poll(() => worker.render()).toContain("moose_inbox_wait_seconds_count 2");
    await sleep(100);
    expect(worker.render()).toContain("moose_inbox_wait_seconds_count 2");
  });

  it("aborts a run whose session another took", async () => {
    const { db, inbox, add, start } = setup({ leaseMs: 60 });
    let signal: AbortSignal | undefined;
    start({
      run: (b) => {
        // The first run's: the worker may claim the session again.
        signal ??= b.signal;
        return new Promise<void>((_r, reject) => b.signal.addEventListener("abort", () => reject(new Error("aborted"))));
      },
    });
    await add("s");
    await expect.poll(() => signal).toBeDefined();
    // As if the lease had run out and passed on.
    const row = (inbox as unknown as { leases: Map<string, { epoch: number }> }).leases.get("s")!;
    await db.transaction(async () => void row.epoch++);
    await expect.poll(() => signal!.aborted).toBe(true);
  });
});
