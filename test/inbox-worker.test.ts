import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InboxWorker, PermanentError, type Batch, type Handler } from "../src/inbox/index.js";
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
    const add = (sessionId: string, e: Partial<NewEvent> = {}) =>
      db.transaction((tx) => inbox.add(tx, { source: "slack", dedupeKey: randomUUID(), sessionId, kind: "message", payload: {}, ...e }));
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
    expect(worker.render()).toContain("neotags_inbox_retries_total 3");
    expect(worker.render()).toContain("neotags_inbox_dead_total 1");
    expect(worker.render()).toContain("neotags_inbox_wait_seconds_count 1");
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
    await expect.poll(() => worker.render()).toContain("neotags_inbox_dead_total 1");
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
    await expect.poll(() => worker.render()).toContain("neotags_inbox_dead_total 1");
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
    for (const [dedupeKey, kind] of [["1", "message"], ["2", "message"], ["3", "timer"]] as const) await add("s", { dedupeKey, kind });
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
