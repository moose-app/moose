// The peer task store's in-Pod memory implementation (docs/design/015-peer-agents.md §2b): every method mirrors the
// Redis scripts of redis-store.ts exactly, so a task follows the same state machine whether one Pod runs alone or
// several share Redis. Timing is `now()`, so tests can move a task through leases and deadlines deterministically.

import { uuidv7 } from "./ids.js";
import type {
  EventResult,
  HeartbeatResult,
  NewPeerTask,
  PeerEvent,
  PeerFinal,
  PeerTaskRecord,
  PeerTaskState,
  StoredCard,
  SubmitResult,
  SweepResult,
  TaskEnvelope,
} from "./types.js";
import { type PeerTaskStore } from "./types.js";

/** The state machine's ends: once one applies, no event but a duplicate (`seq ≤ lastSeq`) moves the task. */
export const TERMINAL: ReadonlySet<PeerTaskState> = new Set(["completed", "needs_input", "failed", "rejected", "canceled"]);

/** A store method failed while Redis is configured: there is no memory fallback for peer tasks (004 amendment). */
export class PeerStoreUnavailable extends Error {
  constructor(message = "the peer task store is unavailable") {
    super(message);
    this.name = "PeerStoreUnavailable";
  }
}

/** Lease and queue timings (§2b); Redis reads the same numbers inside its scripts. */
export const LEASE_MS = 30_000;
export const RUNNING_LEASE_MS = 90_000;
export const UP_MS = 60_000;
const SWEEP_LOCK_MS = 8_000;
export const MAX_ATTEMPTS = 3;
/** A task's record outlives its deadline by a day (Redis PEXPIREAT), for the waiter's last poll. */
export const RECORD_TTL_MS = 24 * 3600_000;
/** Caps the store itself enforces; the per-artifact caps are the relay's, before the event reaches the store. */
export const MAX_TEXT_BYTES = 128 * 1024;
export const MAX_FILES = 4;
export const MAX_FILE_BYTES = 12 * 1024 * 1024;
/**
 * Non-final events a task may record (docs/design/015-peer-agents.md §4): only `status` can repeat without bound
 * (`accepted` and `final` are one-shot, artifacts are text-capped), so this bounds an unthrottled peer's stream.
 * A `final` is always accepted, so a task's event list holds at most MAX_EVENTS + 1 entries.
 */
export const MAX_EVENTS = 256;

/** Which state each event kind may arrive in. `final` from `leased` is allowed: the module may reject before accepting. */
const VALID_FOR: Record<PeerEvent["kind"], readonly PeerTaskState[]> = {
  accepted: ["leased"],
  status: ["running", "canceling"],
  artifact: ["running", "canceling"],
  final: ["leased", "running", "canceling"],
};

type Task = {
  taskId: string;
  peer: string;
  kind: string;
  skill: string;
  contextId: string;
  state: PeerTaskState;
  static: { message: NewPeerTask["message"]; requester: NewPeerTask["requester"]; hops: 1; traceparent?: string; submitTrace?: string };
  leaseId?: string;
  leaseUntil?: number;
  attempt: number;
  seq: number;
  createdAt: number;
  queuedUntil?: number;
  deadlineAt: number;
  cancelUntil?: number;
  final?: PeerFinal;
  dropped?: boolean;
  endedAt?: number;
  reason?: string;
  files: number;
  fileBytes: number;
  fileIds: string[];
  textBytes: number;
  events: { seq: number; kind: PeerEvent["kind"]; payload: unknown; at: number }[];
  artifacts: PeerTaskRecord["artifacts"];
};

/**
 * One Pod's peer task store. Every method runs as if it were one Redis script over the same keys: state changes are
 * atomic per task, and `lease` takes ids from the queue's old end (`LRANGE q -n -1`), where a re-queued task is put
 * back first (`RPUSH`, the front of the line).
 */
export class MemoryPeerTaskStore implements PeerTaskStore {
  private tasks = new Map<string, Task>();
  private contexts = new Map<string, { taskId: string; expires: number }>();
  private cards = new Map<string, StoredCard>();
  private seenAt = new Map<string, number>();
  private locks = new Map<string, { pod: string; until: number }>();
  private stateCounts = new Map<string, { queued: number; leased: number; running: number; canceling: number }>();
  private queues = new Map<string, Map<string, string[]>>();

  private now: () => number;

  constructor(o?: { now?: () => number }) {
    this.now = o?.now ?? Date.now;
  }

  /** `peer:{P}:n`: the counters the sweeper refreshes and /metrics reads. */
  private counter(peer: string) {
    let c = this.stateCounts.get(peer);
    if (!c) this.stateCounts.set(peer, (c = { queued: 0, leased: 0, running: 0, canceling: 0 }));
    return c;
  }

  /** `peer:{P}:q:<kind>`: task ids, newest first (`LPUSH`), so the last entry is the oldest. */
  private queueOf(peer: string, kind: string): string[] {
    let byKind = this.queues.get(peer);
    if (!byKind) this.queues.set(peer, (byKind = new Map()));
    let ids = byKind.get(kind);
    if (!ids) byKind.set(kind, (ids = []));
    return ids;
  }

  /**
   * The next time the sweeper must look at a live task (§2b `peer:{P}:due`), per state: `queuedUntil` stays in the
   * record across leases (a re-queued task keeps its original wait), so a flat min over every stored time would
   * keep scanning a running task at its long-past queue wait. Mirrors the `ZADD due` in each Redis script.
   */
  private dueAt(t: Task): number | undefined {
    switch (t.state) {
      case "queued":
        return t.queuedUntil;
      case "leased":
        return t.leaseUntil;
      case "running":
        return t.leaseUntil === undefined ? t.deadlineAt : Math.min(t.leaseUntil, t.deadlineAt);
      case "canceling":
        return t.cancelUntil;
      default:
        return undefined;
    }
  }

  private setState(t: Task, to: PeerTaskState): void {
    const from = t.state;
    if (from === to) return;
    const c = this.counter(t.peer);
    if (from === "queued") c.queued--;
    if (from === "leased") c.leased--;
    if (from === "running") c.running--;
    if (from === "canceling") c.canceling--;
    if (to === "queued") c.queued++;
    if (to === "leased") c.leased++;
    if (to === "running") c.running++;
    if (to === "canceling") c.canceling++;
    t.state = to;
  }

  private record(t: Task): PeerTaskRecord {
    return {
      taskId: t.taskId,
      peer: t.peer,
      kind: t.kind,
      skill: t.skill,
      contextId: t.contextId,
      state: t.state,
      attempt: t.attempt,
      seq: t.seq,
      createdAt: t.createdAt,
      deadlineAt: t.deadlineAt,
      ...(t.endedAt !== undefined && { endedAt: t.endedAt }),
      ...(t.reason !== undefined && { reason: t.reason }),
      ...(t.final && { final: t.final }),
      ...(t.dropped && { dropped: t.dropped }),
      artifacts: t.artifacts,
      fileIds: [...t.fileIds],
    };
  }

  /** Free the context key only if this task owns it: a follow-up may have taken the same contextId. */
  private freeContext(t: Task): void {
    if (this.contexts.get(t.contextId)?.taskId === t.taskId) this.contexts.delete(t.contextId);
  }

  /** Take the task out of its queue and context (both LREM/DEL): the one way a live task leaves the queues. */
  private detach(t: Task): void {
    const q = this.queueOf(t.peer, t.kind);
    const i = q.indexOf(t.taskId);
    if (i >= 0) q.splice(i, 1);
    this.freeContext(t);
  }

  async submit(t: NewPeerTask, o: { maxQueued: number }): Promise<SubmitResult> {
    const now = this.now();
    const seen = this.seenAt.get(t.peer);
    // `down`: the peer has not pulled within 60 s (or never hello'd), so nobody would take the task.
    if (seen === undefined || now - seen > UP_MS) return { ok: false, why: "down" };
    // Per peer and kind, like the Redis `LLEN q ≥ maxQueued`; the queue is created by the submit below.
    if (this.queueOf(t.peer, t.kind).length >= o.maxQueued) return { ok: false, why: "busy" };
    const ctx = this.contexts.get(t.contextId);
    if (ctx && ctx.expires > now) return { ok: false, why: "context_busy" };
    const task: Task = {
      taskId: t.taskId,
      peer: t.peer,
      kind: t.kind,
      skill: t.skill,
      contextId: t.contextId,
      state: "queued",
      static: { message: t.message, requester: t.requester, hops: 1, ...(t.traceparent && { traceparent: t.traceparent }), ...(t.submitTrace && { submitTrace: t.submitTrace }) },
      attempt: 0,
      seq: 0,
      createdAt: now,
      queuedUntil: now + Math.min(t.queueWaitMs, t.deadlineMs),
      deadlineAt: now + t.deadlineMs,
      files: 0,
      fileBytes: 0,
      fileIds: [],
      textBytes: 0,
      events: [],
      artifacts: [],
    };
    this.tasks.set(`${t.peer}\u0000${t.taskId}`, task);
    this.queueOf(t.peer, t.kind).unshift(t.taskId);
    this.contexts.set(t.contextId, { taskId: t.taskId, expires: task.deadlineAt });
    this.counter(t.peer).queued++;
    return { ok: true };
  }

  async get(peer: string, taskId: string): Promise<PeerTaskRecord | undefined> {
    const t = this.tasks.get(`${peer}\u0000${taskId}`);
    // The record lives a day past the deadline (PEXPIREAT deadlineAt + 24 h), then is gone.
    if (!t || this.now() > t.deadlineAt + RECORD_TTL_MS) return undefined;
    return this.record(t);
  }

  async state(peer: string, taskId: string): Promise<PeerTaskState | undefined> {
    const t = this.tasks.get(`${peer}\u0000${taskId}`);
    if (!t || this.now() > t.deadlineAt + RECORD_TTL_MS) return undefined;
    return t.state;
  }

  async cancel(peer: string, taskId: string, reason: string): Promise<PeerTaskState | undefined> {
    const t = this.tasks.get(`${peer}\u0000${taskId}`);
    if (!t || this.now() > t.deadlineAt + RECORD_TTL_MS) return undefined;
    const now = this.now();
    this.freeContext(t);
    if (t.state === "queued" || t.state === "leased") {
      this.detach(t);
      this.setState(t, "canceled");
      t.endedAt = now;
      t.reason = reason;
      t.dropped = true;
    } else if (t.state === "running") {
      // The peer keeps its lease: a final it sends while canceling ends the task canceled, the output dropped.
      this.setState(t, "canceling");
      t.cancelUntil = now + RUNNING_LEASE_MS;
      t.reason = reason;
    }
    return t.state;
  }

  async isUp(peer: string): Promise<boolean> {
    const at = this.seenAt.get(peer);
    return at !== undefined && this.now() - at <= UP_MS;
  }

  async card(peer: string): Promise<StoredCard | undefined> {
    return this.cards.get(peer);
  }

  async hello(peer: string, c: StoredCard): Promise<void> {
    this.cards.set(peer, c);
  }

  async seen(peer: string, _pod: string): Promise<void> {
    this.seenAt.set(peer, this.now());
  }

  /** One non-blocking pass: lease queued tasks, oldest first, while the kind has a free slot. */
  async lease(peer: string, slots: Record<string, number>): Promise<TaskEnvelope[]> {
    const out: TaskEnvelope[] = [];
    for (const [kind, n] of Object.entries(slots)) {
      let free = n;
      const q = this.queueOf(peer, kind);
      while (free > 0 && q.length) {
        const id = q[q.length - 1]!;
        const t = this.tasks.get(`${peer}\u0000${id}`);
        q.pop();
        // Not queued anymore (a stale id), or past its deadline: out of the queue, but not leased — the sweeper
        // fails a task that waited past its deadline.
        if (!t || t.state !== "queued" || this.now() >= t.deadlineAt) continue;
        const leaseId = uuidv7(this.now());
        const now = this.now();
        this.setState(t, "leased");
        t.leaseId = leaseId;
        t.attempt++;
        t.leaseUntil = now + LEASE_MS;
        out.push(this.envelope(t, leaseId));
        free--;
      }
    }
    return out;
  }

  private envelope(t: Task, leaseId: string): TaskEnvelope {
    const left = Math.max(0, Math.ceil((t.deadlineAt - this.now()) / 1000));
    return {
      taskId: t.taskId,
      contextId: t.contextId,
      skill: t.skill,
      kind: t.kind,
      message: { ...t.static.message, contextId: t.contextId, taskId: t.taskId },
      requester: t.static.requester,
      deadlineSec: left,
      deadlineAt: new Date(t.deadlineAt).toISOString(),
      attempt: t.attempt,
      leaseId,
      hops: 1,
      ...(t.static.traceparent && { traceparent: t.static.traceparent }),
    };
  }

  async event(peer: string, taskId: string, e: PeerEvent, textBytes: number): Promise<EventResult> {
    const t = this.tasks.get(`${peer}\u0000${taskId}`);
    if (!t || this.now() > t.deadlineAt + RECORD_TTL_MS) return { ok: false, code: "unknown_task" };
    // Checked in the frozen order: a duplicate before the terminal check, so an event resent after the end is a
    // no-op (200), not an error — the peer's outbox can always drain.
    if (e.seq <= t.seq) return { ok: true, lastSeq: t.seq, dup: true, state: t.state };
    if (TERMINAL.has(t.state)) return { ok: false, code: "task_ended" };
    if (t.leaseId !== e.leaseId) return { ok: false, code: "lease_superseded" };
    if (e.seq !== t.seq + 1) return { ok: false, code: "seq_gap", lastSeq: t.seq };
    // Checked before any state change, so a rejected event leaves `seq` and the task as they were. A `final` is
    // never refused by the cap: a chatty peer's answer must still land after MAX_EVENTS status events.
    if (e.kind !== "final" && t.events.length >= MAX_EVENTS) return { ok: false, code: "too_many_events" };
    // The event does not fit the state (a `status` before `accepted`, a second `accepted`): the lease does not own
    // the state it names. The frozen answer set has no `bad_state` for events; `lease_superseded` is the one that
    // makes a conforming peer stop instead of resending, and a buggy one cannot corrupt the state machine with it.
    if (!VALID_FOR[e.kind].includes(t.state)) return { ok: false, code: "lease_superseded" };
    const now = this.now();
    if (e.kind === "accepted") {
      this.setState(t, "running");
      t.leaseUntil = now + RUNNING_LEASE_MS;
    } else if (e.kind === "artifact") {
      const a = e.payload.artifact;
      if (a.name === "image") {
        // Image bytes were counted at upload (`addFile`); the artifact only names the file.
        t.artifacts.push(a);
      } else {
        if (t.textBytes + textBytes > MAX_TEXT_BYTES) return { ok: false, code: "too_large" };
        t.textBytes += textBytes;
        t.artifacts.push(a);
      }
    } else if (e.kind === "final") {
      const from = t.state;
      // From `canceling` the output is dropped, whatever the final says; its own reason gives way to the cancel's.
      const canceled = from === "canceling";
      const state: PeerTaskState = canceled
        ? "canceled"
        : e.payload.state === "COMPLETED"
          ? "completed"
          : e.payload.state === "INPUT_REQUIRED"
            ? "needs_input"
            : e.payload.state === "FAILED"
              ? "failed"
              : e.payload.state === "REJECTED"
                ? "rejected"
                : "canceled";
      this.setState(t, state);
      t.final = e.payload;
      if (canceled) {
        t.dropped = true;
        t.artifacts = [];
      } else if (e.payload.state !== "COMPLETED" && e.payload.state !== "INPUT_REQUIRED") {
        t.reason = e.payload.reason;
      }
      t.endedAt = now;
      this.detach(t);
    }
    t.seq = e.seq;
    t.events.push({ seq: e.seq, kind: e.kind, payload: e.payload, at: now });
    return { ok: true, lastSeq: t.seq, dup: false, state: t.state };
  }

  async heartbeat(peer: string, taskId: string, leaseId: string): Promise<HeartbeatResult> {
    const t = this.tasks.get(`${peer}\u0000${taskId}`);
    if (!t || this.now() > t.deadlineAt + RECORD_TTL_MS) return { ok: false, code: "unknown_task" };
    if (TERMINAL.has(t.state)) return { ok: false, code: "task_ended" };
    // Not yet accepted: a heartbeat cannot extend a pull lease.
    if (t.state !== "running" && t.state !== "canceling") return { ok: false, code: "bad_state" };
    if (t.leaseId !== leaseId) return { ok: false, code: "lease_superseded" };
    t.leaseUntil = this.now() + RUNNING_LEASE_MS;
    return { ok: true, cancel: t.state === "canceling", deadlineSec: Math.max(0, Math.ceil((t.deadlineAt - this.now()) / 1000)) };
  }

  async addFile(peer: string, taskId: string, leaseId: string, fileId: string, bytes: number): Promise<{ ok: true } | { ok: false; code: string }> {
    const t = this.tasks.get(`${peer}\u0000${taskId}`);
    if (!t || this.now() > t.deadlineAt + RECORD_TTL_MS) return { ok: false, code: "unknown_task" };
    if (TERMINAL.has(t.state)) return { ok: false, code: "task_ended" };
    if (t.state !== "running" && t.state !== "canceling") return { ok: false, code: "bad_state" };
    if (t.leaseId !== leaseId) return { ok: false, code: "lease_superseded" };
    // Content-addressed: a duplicate upload of a recorded fileId is a no-op, so it counts and checks caps once.
    if (t.fileIds.includes(fileId)) return { ok: true };
    if (t.files >= MAX_FILES) return { ok: false, code: "too_many" };
    if (t.fileBytes + bytes > MAX_FILE_BYTES) return { ok: false, code: "too_large" };
    t.files++;
    t.fileBytes += bytes;
    t.fileIds.push(fileId);
    return { ok: true };
  }

  async due(peer: string, limit: number): Promise<string[]> {
    const now = this.now();
    const due: { id: string; at: number }[] = [];
    for (const t of this.tasks.values()) {
      if (t.peer !== peer || TERMINAL.has(t.state)) continue;
      const at = this.dueAt(t);
      if (at !== undefined && at <= now) due.push({ id: t.taskId, at });
    }
    return due.sort((a, b) => a.at - b.at).slice(0, limit).map((x) => x.id);
  }

  async sweep(peer: string, taskId: string, o: { lapseGrace: boolean }): Promise<SweepResult> {
    const t = this.tasks.get(`${peer}\u0000${taskId}`);
    // Missing (expired or never was): out of `due`.
    if (!t || TERMINAL.has(t.state)) return { changed: false };
    const now = this.now();
    const end = (state: PeerTaskState, reason: string) => {
      this.setState(t, state);
      t.endedAt = now;
      t.reason = reason;
      // `dropped` means the output is gone: the sweeper ends a task the peer never finished.
      t.dropped = true;
      t.artifacts = [];
      this.detach(t);
    };
    switch (t.state) {
      case "queued":
        // `queuedUntil` is min(queueWait, deadline), so a task that outlived its deadline lands here too. A requeued
        // task (attempt > 0) keeps its original queue window and ends `not_accepted`, not `busy`.
        if (t.queuedUntil !== undefined && now >= t.queuedUntil) {
          const reason = t.attempt > 0 ? "not_accepted" : "busy";
          end("failed", reason);
          return { changed: true, from: "queued", to: "failed", reason };
        }
        return { changed: false };
      case "leased":
        if (t.leaseUntil === undefined || now < t.leaseUntil) return { changed: false };
        if (t.attempt < MAX_ATTEMPTS) {
          // Back to the front of the queue: RPUSH, the end leases take from first.
          this.setState(t, "queued");
          t.leaseId = undefined;
          t.leaseUntil = undefined;
          this.queueOf(peer, t.kind).push(taskId);
          return { changed: true, from: "leased", to: "queued", reason: "lease_expired" };
        }
        end("failed", "not_accepted");
        return { changed: true, from: "leased", to: "failed", reason: "not_accepted" };
      case "running":
        if (now >= t.deadlineAt) {
          // Give the peer its running lease to notice the cancel and end the task itself.
          this.setState(t, "canceling");
          t.cancelUntil = now + RUNNING_LEASE_MS;
          t.reason = "deadline";
          return { changed: true, from: "running", to: "canceling", reason: "deadline" };
        }
        if (t.leaseUntil !== undefined && now >= t.leaseUntil) {
          if (o.lapseGrace) {
            // Two running leases of grace after this Pod's last store error: keep the peer's work alive.
            t.leaseUntil = now + RUNNING_LEASE_MS;
            return { changed: false };
          }
          end("failed", "peer_lost");
          return { changed: true, from: "running", to: "failed", reason: "peer_lost" };
        }
        return { changed: false };
      case "canceling":
        if (t.cancelUntil !== undefined && now >= t.cancelUntil) {
          end("canceled", "cancel_timeout");
          return { changed: true, from: "canceling", to: "canceled", reason: "cancel_timeout" };
        }
        return { changed: false };
      default:
        return { changed: false };
    }
  }

  async sweepLock(peer: string, pod: string): Promise<boolean> {
    const now = this.now();
    const held = this.locks.get(peer);
    // Like the Redis script's SET NX: a held lock is held, even by this Pod.
    if (held && held.until > now) return false;
    this.locks.set(peer, { pod, until: now + SWEEP_LOCK_MS });
    return true;
  }

  async counts(peer: string): Promise<{ up: boolean; queued: number; leased: number; running: number; canceling: number }> {
    const c = this.counter(peer);
    return { up: await this.isUp(peer), queued: c.queued, leased: c.leased, running: c.running, canceling: c.canceling };
  }
}
