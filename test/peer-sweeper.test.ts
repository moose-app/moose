// The sweeper is small: a timer that takes each peer's lock, walks due tasks and refreshes metrics. The store is a
// stub here, because the state machine's own tests live in peer-store.test.ts; timers are fake so the 10 s cadence
// and the 180 s grace window move without wall time.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PeerStoreUnavailable } from "../src/peers/store.js";
import { startPeerSweeper, type SweeperMetrics } from "../src/peers/sweeper.js";
import type { PeerTaskStore, SweepResult } from "../src/peers/types.js";

const PEERS = ["helper", "other"];

interface Stub {
  store: PeerTaskStore;
  locked: string[];
  dueCalls: { peer: string; limit: number }[];
  swept: { peer: string; taskId: string; lapseGrace: boolean }[];
  /** Make the next tick fail as if Redis went away. */
  fail(next: Error | null): void;
}

const stub = (o: {
  locks?: (peer: string) => boolean;
  due?: (peer: string) => string[];
  sweep?: (peer: string, taskId: string) => SweepResult;
} = {}): Stub => {
  let failure: Error | null = null;
  const s: Stub = {
    locked: [],
    dueCalls: [],
    swept: [],
    fail: (next) => {
      failure = next;
    },
    store: {
      async sweepLock(peer: string) {
        if (failure) throw failure;
        s.locked.push(peer);
        return o.locks ? o.locks(peer) : true;
      },
      async due(peer: string, limit: number) {
        s.dueCalls.push({ peer, limit });
        return o.due ? o.due(peer) : [];
      },
      async sweep(peer: string, taskId: string, opts: { lapseGrace: boolean }) {
        s.swept.push({ peer, taskId, lapseGrace: opts.lapseGrace });
        return o.sweep ? o.sweep(peer, taskId) : { changed: false };
      },
    } as unknown as PeerTaskStore,
  };
  return s;
};

const metrics = (): SweeperMetrics & { calls: { peers: readonly string[]; called: number }[] } => {
  const calls: { peers: readonly string[]; called: number }[] = [];
  return {
    calls,
    async refresh(_store, peers) {
      calls.push({ peers, called: calls.length + 1 });
    },
  };
};

const logs = () => {
  const infos: { obj: Record<string, unknown>; msg: string }[] = [];
  const warns: { obj: Record<string, unknown>; msg: string }[] = [];
  return {
    infos,
    warns,
    log: {
      info: (obj: Record<string, unknown>, msg: string) => void infos.push({ obj, msg }),
      warn: (obj: Record<string, unknown>, msg: string) => void warns.push({ obj, msg }),
    },
  };
};

describe("peer sweeper", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sweeps every peer immediately, logging only changed tasks, then refreshes metrics", async () => {
    const changed: SweepResult = { changed: true, from: "leased", to: "queued", reason: "lease_expired" };
    const s = stub({
      due: (peer) => (peer === "helper" ? ["t1", "t2"] : ["t3"]),
      sweep: (_peer, taskId) => (taskId === "t1" ? changed : { changed: false }),
    });
    const m = metrics();
    const l = logs();
    const sw = startPeerSweeper({ store: s.store, peers: PEERS, pod: "pod-a", log: l.log as never, metrics: m });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.locked).toEqual(["helper", "other"]);
    expect(s.dueCalls).toEqual([
      { peer: "helper", limit: 100 },
      { peer: "other", limit: 100 },
    ]);
    expect(s.swept).toEqual([
      { peer: "helper", taskId: "t1", lapseGrace: false },
      { peer: "helper", taskId: "t2", lapseGrace: false },
      { peer: "other", taskId: "t3", lapseGrace: false },
    ]);
    expect(l.infos).toHaveLength(1);
    expect(l.infos[0]).toMatchObject({
      obj: { peer: "helper", taskId: "t1", from: "leased", to: "queued", reason: "lease_expired" },
      msg: "peer task leased>queued:lease_expired",
    });
    expect(m.calls).toEqual([{ peers: PEERS, called: 1 }]);
    sw.stop();
  });

  it("skips a peer another Pod holds the lock for", async () => {
    const s = stub({ locks: (peer) => peer === "helper", due: () => ["t1"] });
    const sw = startPeerSweeper({ store: s.store, peers: PEERS, pod: "pod-a", log: logs().log as never });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.locked).toEqual(["helper", "other"]);
    expect(s.dueCalls).toEqual([{ peer: "helper", limit: 100 }]);
    expect(s.swept).toEqual([{ peer: "helper", taskId: "t1", lapseGrace: false }]);
    sw.stop();
  });

  it("skips a tick while the store is down, warns once, and grants lapse grace for 180 s", async () => {
    const s = stub({ due: () => ["t1"] });
    const l = logs();
    const m = metrics();
    s.fail(new PeerStoreUnavailable());
    const sw = startPeerSweeper({ store: s.store, peers: PEERS, pod: "pod-a", log: l.log as never, metrics: m, intervalMs: 10_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.locked).toEqual([]);
    expect(l.warns).toHaveLength(1);
    expect(l.warns[0]!.obj).toMatchObject({ err: expect.stringContaining("unavailable") });

    // Still down on the next tick: no second warn.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(l.warns).toHaveLength(1);
    expect(m.calls).toHaveLength(0);

    // Store is back 10 s after the last failure: sweeps with lapseGrace.
    s.fail(null);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.swept.map((x) => x.lapseGrace)).toContain(true);
    expect(m.calls).toHaveLength(1);
    expect(l.warns).toHaveLength(1);

    // 200 s after the failure the grace window is over: sweeps normally.
    await vi.advanceTimersByTimeAsync(200_000);
    expect(s.swept.some((x) => x.lapseGrace)).toBe(true);
    expect(s.swept.at(-1)?.lapseGrace).toBe(false);
    sw.stop();
  });

  it("stops ticking after stop", async () => {
    const s = stub({ due: () => ["t1"] });
    const sw = startPeerSweeper({ store: s.store, peers: ["helper"], pod: "pod-a", log: logs().log as never, intervalMs: 10_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.swept).toHaveLength(1);
    sw.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.swept).toHaveLength(1);
  });
});
