// The peer task store's state machine (015 §2b) is frozen, so one suite runs against both implementations: the
// memory one with an injected clock, and the Redis one against NEOTAGS_TEST_REDIS_URL (a throwaway instance — Redis
// TIME cannot be faked, so each test fast-forwards a task by writing its timer fields and due score directly).

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { Redis } from "ioredis";
import { sharedStateErrors } from "../src/entries/metrics.js";
import { RedisPeerTaskStore } from "../src/peers/redis-store.js";
import {
  LEASE_MS,
  MAX_ATTEMPTS,
  MAX_EVENTS,
  MAX_FILES,
  MAX_FILE_BYTES,
  MAX_TEXT_BYTES,
  MemoryPeerTaskStore,
  PeerStoreUnavailable,
  RECORD_TTL_MS,
  RUNNING_LEASE_MS,
} from "../src/peers/store.js";
import type { NewPeerTask, PeerArtifact, PeerEvent, PeerFinal, PeerTaskStore, StoredCard } from "../src/peers/types.js";
import { createRedis } from "../src/state/redis.js";

const url = process.env.NEOTAGS_TEST_REDIS_URL;
const quiet = { info: () => {}, warn: () => {} };
const PEER = "helper";
const clients: Redis[] = [];
afterAll(() => clients.forEach((c) => c.disconnect()));

/** A timer the tests move into the past, as time passing would. */
type Timer = "lease" | "running" | "queued" | "cancel" | "deadline" | "record";

interface Harness {
  store: PeerTaskStore;
  /** Another Pod's view of the same state: a second store over the same keys (the same object for memory). */
  other: PeerTaskStore;
  expire(peer: string, taskId: string, what: Timer, ageMs?: number): Promise<void>;
  dispose(): Promise<void>;
}

/** The memory harness moves time itself; every test that expires a queued window uses queueWaitMs 5_000. */
const memoryHarness = (): Harness & { bump: (ms: number) => void } => {
  let clock = 1_700_000_000_000;
  const store = new MemoryPeerTaskStore({ now: () => clock });
  const bump = (ms: number) => {
    clock += ms;
  };
  return {
    store,
    other: store,
    bump,
    expire: async (_p, _t, what) => {
      // One step past the timer the test names; the deadlines in these tests always sit further out.
      if (what === "lease") bump(LEASE_MS + 1);
      else if (what === "running" || what === "cancel") bump(RUNNING_LEASE_MS + 1);
      else if (what === "queued") bump(6_000);
      else if (what === "record") bump(25 * 3600_000);
      else bump(600_000);
    },
    dispose: async () => {},
  };
};

// A real client connects asynchronously (no offline queue), so readiness needs a poll like shared-state.test.ts's.
const until = async (cond: () => boolean | Promise<boolean>, tries = 1000): Promise<void> => {
  for (let i = 0; i < tries; i++) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("timed out");
};

/** One "Pod"'s client, connected (commands sent before that fail: there is no offline queue). */
const client = async (prefix: string): Promise<Redis> => {
  // Tests get a longer command timeout than production (500 ms): a loaded CI Redis makes the suite flaky otherwise.
  const c = new Redis(url!, {
    keyPrefix: `${prefix}:`,
    connectTimeout: 2000,
    commandTimeout: 5000,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
  });
  c.on("error", () => {});
  clients.push(c);
  await until(() => c.status === "ready");
  return c;
};

interface RedisHarness extends Harness {
  /** PTTL of the task's events list (`peer:{P}:ev:<taskId>`), -2 when the key does not exist. */
  pttl(peer: string, taskId: string): Promise<number>;
}

const redisHarness = async (): Promise<RedisHarness> => {
  const prefix = `t${randomUUID().slice(0, 8)}`;
  const mine = await client(prefix);
  const otherClient = await client(prefix);
  const store = new RedisPeerTaskStore(mine, quiet);
  const other = new RedisPeerTaskStore(otherClient, quiet);
  return {
    store,
    other,
    pttl: (peer, taskId) => mine.pttl(`peer:{${peer}}:ev:${taskId}`),
    // Redis TIME is real, so a test ages a task by writing its timer and due score, then sweeping.
    expire: async (peer, taskId, what, ageMs = 60_000) => {
      const task = `peer:{${peer}}:task:${taskId}`;
      const past = Date.now() - ageMs;
      if (what === "record") {
        await mine.pexpireat(task, past);
        return;
      }
      const field =
        what === "lease" || what === "running" ? "leaseUntil" : what === "queued" ? "queuedUntil" : what === "cancel" ? "cancelUntil" : "deadlineAt";
      await mine.hset(task, field, String(past));
      await mine.zadd(`peer:{${peer}}:due`, past, taskId);
    },
    dispose: async () => {
      mine.disconnect();
      otherClient.disconnect();
    },
  };
};

const task = (o: Partial<NewPeerTask> = {}): NewPeerTask => {
  const t = { deadlineMs: 600_000, queueWaitMs: 600_000, ...o } as NewPeerTask;
  t.taskId = o.taskId ?? randomUUID();
  t.peer = o.peer ?? PEER;
  t.kind = o.kind ?? "path";
  t.skill = o.skill ?? "path";
  t.contextId = o.contextId ?? `ctx-${randomUUID()}`;
  t.mode = "wait";
  t.message = {
    kind: "message",
    role: "user",
    messageId: `m-${t.taskId}`,
    contextId: t.contextId,
    taskId: t.taskId,
    parts: [{ kind: "text", text: "why is 10.0.0.1 unreachable?" }],
  };
  t.requester = { source: "triage", lang: "en", token: "jwt" };
  return t;
};

const accepted = (seq: number, leaseId: string): PeerEvent => ({ seq, leaseId, kind: "accepted", payload: { queuePosition: 0 } });
const status = (seq: number, leaseId: string): PeerEvent => ({ seq, leaseId, kind: "status", payload: { state: "WORKING" } });
const textArtifact = (seq: number, leaseId: string): PeerEvent => ({
  seq,
  leaseId,
  kind: "artifact",
  payload: { artifact: { artifactId: `a${seq}`, name: "answer", parts: [{ kind: "text", text: "line one" }] } },
});
const imageArtifact = (seq: number, leaseId: string): PeerEvent => ({
  seq,
  leaseId,
  kind: "artifact",
  payload: { artifact: { artifactId: `a${seq}`, name: "image", parts: [{ kind: "file", file: { fileId: "f1", name: "diagram.png", mimeType: "image/png" } }] } },
});
const finalEvent = (seq: number, leaseId: string, payload: PeerFinal): PeerEvent => ({ seq, leaseId, kind: "final", payload });

const card: StoredCard = {
  card: { name: "helper-agent", version: "1.2.3", skills: [{ name: "path", kind: "path", readOnly: true, deadlineSec: 120 }] },
  agent: { name: "helper-agent", version: "1.2.3" },
  slots: { path: 2 },
  at: 1_700_000_000_000,
};

/** The shared suite: every body runs unchanged against both stores. */
const suite = (get: () => Harness) => {
  it("refuses submit until the peer has pulled, then takes the task", async () => {
    const h = get();
    const t = task();
    expect(await h.store.submit(t, { maxQueued: 20 })).toEqual({ ok: false, why: "down" });
    await h.store.seen(PEER, "pod-a");
    expect(await h.store.isUp(PEER)).toBe(true);
    expect(await h.store.submit(t, { maxQueued: 20 })).toEqual({ ok: true });
    expect(await h.store.counts(PEER)).toMatchObject({ up: true, queued: 1 });
  });

  it("bounds the queue per kind and refuses a second task on one context", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t1 = task();
    expect(await h.store.submit(t1, { maxQueued: 2 })).toEqual({ ok: true });
    expect(await h.store.submit(task({ contextId: t1.contextId }), { maxQueued: 2 })).toEqual({ ok: false, why: "context_busy" });
    // Another kind has its own queue and bound, so it is taken.
    expect(await h.store.submit(task({ kind: "lookup", skill: "lookup" }), { maxQueued: 2 })).toEqual({ ok: true });
    expect(await h.store.submit(task(), { maxQueued: 2 })).toEqual({ ok: true });
    expect(await h.store.submit(task(), { maxQueued: 2 })).toEqual({ ok: false, why: "busy" });
    // The context frees with the task, so a follow-up in the same context is taken again.
    expect(await h.store.cancel(PEER, t1.taskId, "user aborted")).toBe("canceled");
    expect(await h.store.submit(task({ contextId: t1.contextId }), { maxQueued: 2 })).toEqual({ ok: true });
  });

  it("leases the oldest queued task as an envelope", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t1 = task();
    await h.store.submit(t1, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    expect(e).toMatchObject({ taskId: t1.taskId, contextId: t1.contextId, skill: "path", kind: "path", attempt: 1, hops: 1 });
    expect(e!.leaseId).toBeTruthy();
    expect(e!.deadlineSec).toBeGreaterThan(0);
    expect(e!.deadlineAt).toBe(new Date(e!.deadlineAt).toISOString());
    expect(e!.message.parts).toEqual([{ kind: "text", text: "why is 10.0.0.1 unreachable?" }]);
    expect(e!.requester).toEqual({ source: "triage", lang: "en", token: "jwt" });
    expect(await h.store.lease(PEER, { path: 1 })).toEqual([]);
    expect(await h.store.lease(PEER, { path: 0 })).toEqual([]);
  });

  it("applies events in order and rejects gaps, duplicates and stale leases", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    expect(await h.store.event(PEER, t.taskId, accepted(1, "wrong-lease"), 0)).toEqual({ ok: false, code: "lease_superseded" });
    // A status before accepted does not fit the state; the frozen answer set makes the peer stop, not retry.
    expect(await h.store.event(PEER, t.taskId, status(1, e!.leaseId), 0)).toEqual({ ok: false, code: "lease_superseded" });
    expect(await h.store.event(PEER, t.taskId, accepted(2, e!.leaseId), 0)).toEqual({ ok: false, code: "seq_gap", lastSeq: 0 });
    expect(await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0)).toMatchObject({ ok: true, lastSeq: 1, dup: false, state: "running" });
    expect(await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0)).toMatchObject({ ok: true, lastSeq: 1, dup: true, state: "running" });
    expect(await h.store.event(PEER, t.taskId, status(2, e!.leaseId), 0)).toMatchObject({ ok: true, lastSeq: 2, state: "running" });
    expect((await h.store.get(PEER, t.taskId))?.seq).toBe(2);
  });

  it("caps the text artifacts of one task together", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0);
    expect(await h.store.event(PEER, t.taskId, textArtifact(2, e!.leaseId), 100_000)).toMatchObject({ ok: true, lastSeq: 2 });
    expect(await h.store.event(PEER, t.taskId, textArtifact(3, e!.leaseId), MAX_TEXT_BYTES)).toEqual({ ok: false, code: "too_large" });
    // Images were counted at upload, so naming one costs no text budget.
    expect(await h.store.event(PEER, t.taskId, imageArtifact(3, e!.leaseId), 0)).toMatchObject({ ok: true, lastSeq: 3 });
    expect((await h.store.get(PEER, t.taskId))?.artifacts).toHaveLength(2);
  });

  it("caps events per task without recording the rejected one or advancing seq", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    expect(await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0)).toMatchObject({ ok: true, lastSeq: 1 });
    for (let seq = 2; seq <= MAX_EVENTS; seq++) {
      expect(await h.store.event(PEER, t.taskId, status(seq, e!.leaseId), 0)).toMatchObject({ ok: true, lastSeq: seq });
    }
    expect(await h.store.event(PEER, t.taskId, status(MAX_EVENTS + 1, e!.leaseId), 0)).toEqual({ ok: false, code: "too_many_events" });
    // The rejection persisted nothing: seq stays at the cap and the task stays running.
    expect(await h.store.get(PEER, t.taskId)).toMatchObject({ seq: MAX_EVENTS, state: "running" });
    expect(await h.store.event(PEER, t.taskId, status(MAX_EVENTS + 1, e!.leaseId), 0)).toEqual({ ok: false, code: "too_many_events" });
    // A duplicate of an accepted event still drains the outbox even at the cap.
    expect(await h.store.event(PEER, t.taskId, status(MAX_EVENTS, e!.leaseId), 0)).toMatchObject({ ok: true, dup: true, lastSeq: MAX_EVENTS });
  });

  it("always accepts a final even past the event cap, so a chatty peer's answer lands", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    expect(await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0)).toMatchObject({ ok: true, lastSeq: 1 });
    for (let seq = 2; seq <= MAX_EVENTS; seq++) {
      expect(await h.store.event(PEER, t.taskId, status(seq, e!.leaseId), 0)).toMatchObject({ ok: true, lastSeq: seq });
    }
    // A 257th non-final event is still refused.
    expect(await h.store.event(PEER, t.taskId, status(MAX_EVENTS + 1, e!.leaseId), 0)).toEqual({ ok: false, code: "too_many_events" });
    // The final at seq MAX_EVENTS + 1 is accepted and ends the task with the peer's outcome.
    expect(await h.store.event(PEER, t.taskId, finalEvent(MAX_EVENTS + 1, e!.leaseId, { state: "FAILED", reason: "peer gave up" }), 0)).toMatchObject({
      ok: true,
      lastSeq: MAX_EVENTS + 1,
      state: "failed",
    });
    expect(await h.store.get(PEER, t.taskId)).toMatchObject({
      seq: MAX_EVENTS + 1,
      state: "failed",
      reason: "peer gave up",
      final: { state: "FAILED", reason: "peer gave up" },
    });
  });

  it("removes a task from its queue when leased, so the queue bound frees up", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t1 = task();
    expect(await h.store.submit(t1, { maxQueued: 1 })).toEqual({ ok: true });
    const [e] = await h.store.lease(PEER, { path: 1 });
    expect(e!.taskId).toBe(t1.taskId);
    expect(await h.store.submit(task(), { maxQueued: 1 })).toEqual({ ok: true });
    expect(await h.store.counts(PEER)).toMatchObject({ queued: 1, leased: 1, running: 0 });
  });

  it("reports only the task's state for polling, undefined when unknown", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    expect(await h.store.state(PEER, randomUUID())).toBeUndefined();
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    expect(await h.store.state(PEER, t.taskId)).toBe("queued");
    const [e] = await h.store.lease(PEER, { path: 1 });
    expect(await h.store.state(PEER, t.taskId)).toBe("leased");
    await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0);
    expect(await h.store.state(PEER, t.taskId)).toBe("running");
    await h.store.event(PEER, t.taskId, finalEvent(2, e!.leaseId, { state: "COMPLETED" }), 0);
    expect(await h.store.state(PEER, t.taskId)).toBe("completed");
  });
};

/** Part 2 of the shared suite: finals, heartbeat, cancels. */
const suite2 = (get: () => Harness) => {
  it("ends a final only from its own lease, and a duplicate still answers after the end", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0);
    expect(await h.store.event(PEER, t.taskId, finalEvent(2, "wrong-lease", { state: "COMPLETED" }), 0)).toEqual({ ok: false, code: "lease_superseded" });
    expect(await h.store.event(PEER, t.taskId, finalEvent(2, e!.leaseId, { state: "COMPLETED" }), 0)).toMatchObject({ ok: true, lastSeq: 2, state: "completed" });
    const r = await h.store.get(PEER, t.taskId);
    expect(r).toMatchObject({ state: "completed", endedAt: expect.any(Number) });
    // The outbox rule: a resent event is a no-op in any state, so the peer's queue can always drain.
    expect(await h.store.event(PEER, t.taskId, status(2, e!.leaseId), 0)).toMatchObject({ ok: true, dup: true });
    expect(await h.store.event(PEER, t.taskId, status(3, e!.leaseId), 0)).toEqual({ ok: false, code: "task_ended" });
    // The context is free again.
    expect(await h.store.submit(task({ contextId: t.contextId }), { maxQueued: 20 })).toEqual({ ok: true });
  });

  it("maps every final state", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const cases: [NewPeerTask, PeerFinal, string][] = [
      [task(), { state: "COMPLETED" }, "completed"],
      [task(), { state: "INPUT_REQUIRED", question: "which env?", choices: [{ label: "prod", params: {} }] }, "needs_input"],
      [task(), { state: "FAILED", reason: "the database is unreachable" }, "failed"],
      [task(), { state: "REJECTED", reason: "no such skill" }, "rejected"],
    ];
    for (const [t, payload, state] of cases) {
      await h.store.submit(t, { maxQueued: 20 });
      const [e] = await h.store.lease(PEER, { path: 4 });
      await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0);
      expect(await h.store.event(PEER, t.taskId, finalEvent(2, e!.leaseId, payload), 0)).toMatchObject({ ok: true, state });
      const r = await h.store.get(PEER, t.taskId);
      expect(r?.final).toEqual(payload);
      if (payload.state === "FAILED" || payload.state === "REJECTED") expect(r?.reason).toBe(payload.reason);
    }
  });

  it("drops the output when a final lands while canceling", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0);
    await h.store.event(PEER, t.taskId, textArtifact(2, e!.leaseId), 10);
    expect(await h.store.cancel(PEER, t.taskId, "user aborted")).toBe("canceling");
    expect(await h.store.event(PEER, t.taskId, finalEvent(3, e!.leaseId, { state: "COMPLETED" }), 0)).toMatchObject({ ok: true, state: "canceled" });
    const r = await h.store.get(PEER, t.taskId);
    expect(r).toMatchObject({ state: "canceled", dropped: true, reason: "user aborted" });
    expect(r?.artifacts).toEqual([]);
  });

  it("accepts a final straight from leased", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    // The module may reject without ever accepting.
    expect(await h.store.event(PEER, t.taskId, finalEvent(1, e!.leaseId, { state: "REJECTED", reason: "not for me" }), 0)).toMatchObject({ ok: true, state: "rejected" });
  });

  it("heartbeats only a running task with the same lease", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    expect(await h.store.heartbeat(PEER, randomUUID(), "any")).toEqual({ ok: false, code: "unknown_task" });
    const t = task();
    expect(await h.store.submit(t, { maxQueued: 20 })).toEqual({ ok: true });
    const [e] = await h.store.lease(PEER, { path: 1 });
    // Both stores check the state before the lease: a heartbeat on a merely-leased task is bad_state either way.
    expect(await h.store.heartbeat(PEER, t.taskId, e!.leaseId)).toEqual({ ok: false, code: "bad_state" });
    expect(await h.store.heartbeat(PEER, t.taskId, "wrong-lease")).toEqual({ ok: false, code: "bad_state" });
    await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0);
    expect(await h.store.heartbeat(PEER, t.taskId, "wrong-lease")).toEqual({ ok: false, code: "lease_superseded" });
    expect(await h.store.heartbeat(PEER, t.taskId, e!.leaseId)).toMatchObject({ ok: true, cancel: false, deadlineSec: expect.any(Number) });
    await h.store.cancel(PEER, t.taskId, "user aborted");
    expect(await h.store.heartbeat(PEER, t.taskId, e!.leaseId)).toMatchObject({ ok: true, cancel: true });
    await h.store.event(PEER, t.taskId, finalEvent(2, e!.leaseId, { state: "CANCELED", reason: "ok" }), 0);
    expect(await h.store.heartbeat(PEER, t.taskId, e!.leaseId)).toEqual({ ok: false, code: "task_ended" });
  });
};

/** Part 3 of the shared suite: cancels, sweeps, cross-Pod visibility, caps. */
const suite3 = (get: () => Harness) => {
  it("cancels in every state", async () => {
    const h = get();
    expect(await h.store.cancel(PEER, randomUUID(), "gone")).toBeUndefined();
    await h.store.seen(PEER, "pod-a");
    // queued
    const queued = task();
    await h.store.submit(queued, { maxQueued: 20 });
    expect(await h.store.cancel(PEER, queued.taskId, "user aborted")).toBe("canceled");
    expect(await h.store.get(PEER, queued.taskId)).toMatchObject({ state: "canceled", dropped: true, reason: "user aborted" });
    expect(await h.store.lease(PEER, { path: 4 })).toEqual([]);
    // leased
    const leased = task();
    await h.store.submit(leased, { maxQueued: 20 });
    await h.store.lease(PEER, { path: 1 });
    expect(await h.store.cancel(PEER, leased.taskId, "user aborted")).toBe("canceled");
    // running → canceling, and canceling stays canceling
    const running = task();
    await h.store.submit(running, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    await h.store.event(PEER, running.taskId, accepted(1, e!.leaseId), 0);
    expect(await h.store.cancel(PEER, running.taskId, "user aborted")).toBe("canceling");
    expect(await h.store.cancel(PEER, running.taskId, "again")).toBe("canceling");
    // A final from canceling drops the output and ends the task canceled, whatever it says; then it stays put.
    await h.store.event(PEER, running.taskId, finalEvent(2, e!.leaseId, { state: "COMPLETED" }), 0);
    expect(await h.store.cancel(PEER, running.taskId, "late")).toBe("canceled");
    expect((await h.store.get(PEER, running.taskId))?.reason).toBe("user aborted");
  });

  it("requeues a lapsed pull lease and fails after three attempts", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    let [e] = await h.store.lease(PEER, { path: 1 });
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await h.expire(PEER, t.taskId, "lease");
      expect(await h.store.due(PEER, 100)).toContain(t.taskId);
      if (attempt < MAX_ATTEMPTS) {
        expect(await h.store.sweep(PEER, t.taskId, { lapseGrace: false })).toEqual({ changed: true, from: "leased", to: "queued", reason: "lease_expired" });
        // The stale lease cannot race the requeue: its events answer superseded.
        expect(await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0)).toEqual({ ok: false, code: "lease_superseded" });
        [e] = await h.store.lease(PEER, { path: 1 });
        expect(e!.attempt).toBe(attempt + 1);
      } else {
        expect(await h.store.sweep(PEER, t.taskId, { lapseGrace: false })).toEqual({ changed: true, from: "leased", to: "failed", reason: "not_accepted" });
      }
    }
    expect(await h.store.get(PEER, t.taskId)).toMatchObject({ state: "failed", attempt: MAX_ATTEMPTS, reason: "not_accepted", dropped: true });
  });

  it("fails a requeued task past its original queue window as not_accepted", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task({ queueWaitMs: 5_000 });
    await h.store.submit(t, { maxQueued: 20 });
    await h.store.lease(PEER, { path: 1 });
    await h.expire(PEER, t.taskId, "lease");
    expect(await h.store.sweep(PEER, t.taskId, { lapseGrace: false })).toEqual({ changed: true, from: "leased", to: "queued", reason: "lease_expired" });
    expect((await h.store.get(PEER, t.taskId))?.attempt).toBe(1);
    await h.expire(PEER, t.taskId, "queued");
    expect(await h.store.sweep(PEER, t.taskId, { lapseGrace: false })).toEqual({ changed: true, from: "queued", to: "failed", reason: "not_accepted" });
    expect(await h.store.get(PEER, t.taskId)).toMatchObject({ state: "failed", reason: "not_accepted", dropped: true });
  });

  it("fails a task that waited past its queue window", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task({ queueWaitMs: 5_000 });
    await h.store.submit(t, { maxQueued: 20 });
    await h.expire(PEER, t.taskId, "queued");
    expect(await h.store.sweep(PEER, t.taskId, { lapseGrace: false })).toEqual({ changed: true, from: "queued", to: "failed", reason: "busy" });
    expect(await h.store.get(PEER, t.taskId)).toMatchObject({ state: "failed", reason: "busy" });
  });

  it("turns a running task past its deadline into canceling, then canceled", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0);
    await h.expire(PEER, t.taskId, "deadline");
    expect(await h.store.sweep(PEER, t.taskId, { lapseGrace: false })).toEqual({ changed: true, from: "running", to: "canceling", reason: "deadline" });
    expect(await h.store.heartbeat(PEER, t.taskId, e!.leaseId)).toMatchObject({ ok: true, cancel: true });
    // The peer ends it itself.
    expect(await h.store.event(PEER, t.taskId, finalEvent(2, e!.leaseId, { state: "CANCELED", reason: "stopping" }), 0)).toMatchObject({ ok: true, state: "canceled" });
    // Or the cancel window lapses and the sweeper ends it. The deadline jump above also aged `seen` past UP_MS.
    await h.store.seen(PEER, "pod-a");
    const t2 = task();
    expect(await h.store.submit(t2, { maxQueued: 20 })).toEqual({ ok: true });
    const [e2] = await h.store.lease(PEER, { path: 1 });
    await h.store.event(PEER, t2.taskId, accepted(1, e2!.leaseId), 0);
    await h.store.cancel(PEER, t2.taskId, "user aborted");
    await h.expire(PEER, t2.taskId, "cancel");
    expect(await h.store.sweep(PEER, t2.taskId, { lapseGrace: false })).toEqual({ changed: true, from: "canceling", to: "canceled", reason: "cancel_timeout" });
  });
};

/** Part 4 of the shared suite: lapses, grace, cross-Pod, files, record TTL, locks, due. */
const suite4 = (get: () => Harness) => {
  it("fails a silent peer's running lease, unless grace holds it", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0);
    await h.expire(PEER, t.taskId, "running");
    // With grace, the lease is extended and the task lives on.
    expect(await h.store.sweep(PEER, t.taskId, { lapseGrace: true })).toEqual({ changed: false });
    expect(await h.store.get(PEER, t.taskId)).toMatchObject({ state: "running" });
    expect(await h.store.heartbeat(PEER, t.taskId, e!.leaseId)).toMatchObject({ ok: true });
    await h.expire(PEER, t.taskId, "running");
    // Without grace the next sweep fails the task and ends the heartbeat's answers.
    expect(await h.store.sweep(PEER, t.taskId, { lapseGrace: false })).toEqual({ changed: true, from: "running", to: "failed", reason: "peer_lost" });
    expect(await h.store.heartbeat(PEER, t.taskId, e!.leaseId)).toEqual({ ok: false, code: "task_ended" });
    // …and the other order: the heartbeat extends the lease before the sweep looks. The lease jumps above aged
    // `seen` past UP_MS, so pull again before submitting.
    await h.store.seen(PEER, "pod-a");
    const t2 = task();
    expect(await h.store.submit(t2, { maxQueued: 20 })).toEqual({ ok: true });
    const [e2] = await h.store.lease(PEER, { path: 1 });
    await h.store.event(PEER, t2.taskId, accepted(1, e2!.leaseId), 0);
    await h.expire(PEER, t2.taskId, "running");
    expect(await h.store.heartbeat(PEER, t2.taskId, e2!.leaseId)).toMatchObject({ ok: true });
    expect(await h.store.sweep(PEER, t2.taskId, { lapseGrace: false })).toEqual({ changed: false });
  });

  it("keeps cards, counts and tasks visible across Pods", async () => {
    const h = get();
    await h.store.hello(PEER, card);
    expect(await h.other.card(PEER)).toMatchObject({ agent: card.agent, slots: card.slots });
    await h.store.seen(PEER, "pod-a");
    expect(await h.other.isUp(PEER)).toBe(true);
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    // Another Pod's relay can lease and serve the task.
    const [e] = await h.other.lease(PEER, { path: 1 });
    expect(e!.taskId).toBe(t.taskId);
    expect(await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0)).toMatchObject({ ok: true, state: "running" });
    expect(await h.other.counts(PEER)).toMatchObject({ up: true, queued: 0, leased: 0, running: 1 });
    await h.store.event(PEER, t.taskId, finalEvent(2, e!.leaseId, { state: "COMPLETED" }), 0);
    expect(await h.other.counts(PEER)).toMatchObject({ running: 0 });
  });

  it("caps image files per task and checks their lease", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    expect((await h.store.get(PEER, t.taskId))?.fileIds).toEqual([]);
    const [e] = await h.store.lease(PEER, { path: 1 });
    const fid = (i: number) => `${i}`.padStart(64, "0");
    expect(await h.store.addFile(PEER, t.taskId, e!.leaseId, fid(9), 1)).toEqual({ ok: false, code: "bad_state" });
    await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0);
    expect(await h.store.addFile(PEER, t.taskId, "wrong-lease", fid(9), 1)).toEqual({ ok: false, code: "lease_superseded" });
    for (let i = 0; i < MAX_FILES; i++) expect(await h.store.addFile(PEER, t.taskId, e!.leaseId, fid(i), 1)).toEqual({ ok: true });
    // A recorded fileId is idempotent: accepted without counting or hitting the caps, even once full.
    expect(await h.store.addFile(PEER, t.taskId, e!.leaseId, fid(0), 1)).toEqual({ ok: true });
    expect(await h.store.addFile(PEER, t.taskId, e!.leaseId, fid(9), 1)).toEqual({ ok: false, code: "too_many" });
    expect((await h.store.get(PEER, t.taskId))?.fileIds).toEqual([fid(0), fid(1), fid(2), fid(3)]);
    expect(await h.store.addFile(PEER, randomUUID(), e!.leaseId, fid(9), 1)).toEqual({ ok: false, code: "unknown_task" });
    await h.store.event(PEER, t.taskId, finalEvent(2, e!.leaseId, { state: "COMPLETED" }), 0);
    expect(await h.store.addFile(PEER, t.taskId, e!.leaseId, fid(0), 1)).toEqual({ ok: false, code: "task_ended" });
    const t2 = task();
    await h.store.submit(t2, { maxQueued: 20 });
    const [e2] = await h.store.lease(PEER, { path: 1 });
    await h.store.event(PEER, t2.taskId, accepted(1, e2!.leaseId), 0);
    expect(await h.store.addFile(PEER, t2.taskId, e2!.leaseId, fid(5), MAX_FILE_BYTES)).toEqual({ ok: true });
    // A duplicate at the size cap is still a no-op; a new file is over the cap.
    expect(await h.store.addFile(PEER, t2.taskId, e2!.leaseId, fid(5), MAX_FILE_BYTES)).toEqual({ ok: true });
    expect(await h.store.addFile(PEER, t2.taskId, e2!.leaseId, fid(6), 1)).toEqual({ ok: false, code: "too_large" });
  });

  it("ends a task without freeing a context key a follow-up now owns", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const ctx = `ctx-${randomUUID()}`;
    const t1 = task({ contextId: ctx });
    await h.store.submit(t1, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    await h.store.event(PEER, t1.taskId, accepted(1, e!.leaseId), 0);
    expect(await h.store.cancel(PEER, t1.taskId, "user aborted")).toBe("canceling");
    // Canceling freed the context, so a follow-up takes it while t1 is still canceling.
    const t2 = task({ contextId: ctx });
    expect(await h.store.submit(t2, { maxQueued: 20 })).toEqual({ ok: true });
    // t1's eventual sweep end must not delete t2's context.
    await h.expire(PEER, t1.taskId, "cancel");
    expect(await h.store.sweep(PEER, t1.taskId, { lapseGrace: false })).toEqual({ changed: true, from: "canceling", to: "canceled", reason: "cancel_timeout" });
    // The lease jump above aged `seen` past UP_MS in the memory store; pull once more before checking.
    await h.store.seen(PEER, "pod-a");
    expect(await h.store.submit(task({ contextId: ctx }), { maxQueued: 20 })).toEqual({ ok: false, why: "context_busy" });
  });

  it("forgets a record a day after its deadline", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    expect(await h.store.get(PEER, t.taskId)).toBeDefined();
    await h.expire(PEER, t.taskId, "record");
    expect(await h.store.get(PEER, t.taskId)).toBeUndefined();
  });

  it("lets one Pod sweep a peer at a time", async () => {
    const h = get();
    expect(await h.store.sweepLock(PEER, "pod-a")).toBe(true);
    expect(await h.other.sweepLock(PEER, "pod-b")).toBe(false);
    // Like SET NX: even the holder does not re-take a held lock.
    expect(await h.store.sweepLock(PEER, "pod-a")).toBe(false);
  });

  it("lists due tasks oldest first with a limit", async () => {
    const h = get();
    await h.store.seen(PEER, "pod-a");
    // t1's wait is shorter than the queue bump, t2's longer than one bump but shorter than two: one expire makes
    // only t1 due, a second expire on t2 adds it with a later (memory) / less-aged (Redis) score.
    const t1 = task({ queueWaitMs: 5_000 });
    await h.store.submit(t1, { maxQueued: 20 });
    const t2 = task({ queueWaitMs: 10_000 });
    await h.store.submit(t2, { maxQueued: 20 });
    await h.expire(PEER, t1.taskId, "queued");
    expect(await h.store.due(PEER, 10)).toEqual([t1.taskId]);
    await h.expire(PEER, t2.taskId, "queued", 30_000);
    expect(await h.store.due(PEER, 1)).toEqual([t1.taskId]);
    expect(await h.store.due(PEER, 10)).toEqual([t1.taskId, t2.taskId]);
  });
};

describe("memory peer task store", () => {
  let h: Harness & { bump: (ms: number) => void };
  beforeEach(() => {
    h = memoryHarness();
  });
  suite(() => h);
  suite2(() => h);
  suite3(() => h);
  suite4(() => h);

  it("expires the sweep lock", async () => {
    const m = memoryHarness();
    expect(await m.store.sweepLock(PEER, "pod-a")).toBe(true);
    m.bump(8_001);
    expect(await m.store.sweepLock(PEER, "pod-b")).toBe(true);
  });
});

describe.runIf(url)("redis peer task store", () => {
  let h: RedisHarness;
  beforeEach(async () => {
    h = await redisHarness();
  });
  afterEach(async () => {
    await h.dispose();
  });
  suite(() => h);
  suite2(() => h);
  suite3(() => h);
  suite4(() => h);

  it("gives the events list its TTL when the first event arrives, not at submit", async () => {
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    expect(await h.pttl(PEER, t.taskId)).toBe(-2);
    const [e] = await h.store.lease(PEER, { path: 1 });
    await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0);
    const ttl = await h.pttl(PEER, t.taskId);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(600_000 + RECORD_TTL_MS);
  });

  it("stores event payloads verbatim, keeping large integers and empty arrays through get()", async () => {
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0);
    const wide = 1234567890123456;
    const tableData = { columns: ["pod", "n"], rows: [] as string[][] };
    const dataData = { updatedAt: wide, vpcs: [] as string[], note: "ok" };
    const table: PeerArtifact = { artifactId: "t1", name: "table", parts: [{ kind: "data", data: tableData }] };
    const data: PeerArtifact = { artifactId: "d1", name: "data", parts: [{ kind: "data", data: dataData }] };
    const artifactEvent = (seq: number, artifact: PeerArtifact): PeerEvent => ({ seq, leaseId: e!.leaseId, kind: "artifact", payload: { artifact } });
    expect(await h.store.event(PEER, t.taskId, artifactEvent(2, table), 10)).toMatchObject({ ok: true, lastSeq: 2 });
    expect(await h.store.event(PEER, t.taskId, artifactEvent(3, data), 10)).toMatchObject({ ok: true, lastSeq: 3 });
    await h.store.event(PEER, t.taskId, finalEvent(4, e!.leaseId, { state: "COMPLETED" }), 0);
    const rec = await h.store.get(PEER, t.taskId);
    expect(rec!.artifacts).toEqual([table, data]);
    const [gotTable, gotData] = rec!.artifacts;
    expect(gotTable?.name === "table" && Array.isArray(gotTable.parts[0].data.rows)).toBe(true);
    expect(gotData?.name === "data" && gotData.parts[0].data.updatedAt).toBe(wide);
    expect(gotData?.name === "data" && Array.isArray(gotData.parts[0].data.vpcs)).toBe(true);
  });

  it("records fileIds in the task hash and treats a duplicate fileId as a no-op", async () => {
    await h.store.seen(PEER, "pod-a");
    const t = task();
    await h.store.submit(t, { maxQueued: 20 });
    const [e] = await h.store.lease(PEER, { path: 1 });
    await h.store.event(PEER, t.taskId, accepted(1, e!.leaseId), 0);
    expect(await h.store.addFile(PEER, t.taskId, e!.leaseId, "a".repeat(64), 100)).toEqual({ ok: true });
    expect(await h.store.addFile(PEER, t.taskId, e!.leaseId, "a".repeat(64), 100)).toEqual({ ok: true });
    expect(await h.store.addFile(PEER, t.taskId, e!.leaseId, "b".repeat(64), 50)).toEqual({ ok: true });
    expect((await h.store.get(PEER, t.taskId))?.fileIds).toEqual(["a".repeat(64), "b".repeat(64)]);
  });

  it("throws PeerStoreUnavailable and counts when Redis is unreachable", async () => {
    const before = sharedStateErrors.peer_task;
    const bad = createRedis("redis://127.0.0.1:1", `t${randomUUID().slice(0, 8)}`, quiet);
    clients.push(bad);
    const store = new RedisPeerTaskStore(bad, quiet);
    await expect(store.get(PEER, "x")).rejects.toThrow(PeerStoreUnavailable);
    await expect(store.submit(task(), { maxQueued: 20 })).rejects.toThrow(PeerStoreUnavailable);
    expect(sharedStateErrors.peer_task).toBeGreaterThan(before);
    bad.disconnect();
  });
});
