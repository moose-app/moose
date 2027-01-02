import { randomUUID } from "node:crypto";
import { DatabaseUnavailable, inTransaction, Tx, type Transactor } from "../../src/db/tx.js";
import { flow } from "../../src/sessions/cause.js";
import { LeaseLost, type Json } from "../../src/store/index.js";
import type { Inbox, InboxEvent, NewEvent, SessionLease } from "../../src/store/inbox.js";
import { JobActive, MAX_JOB_ATTEMPTS, type Job, type JobHost, type JobKind, type JobLease, type NewJob, type WorkspaceJobs } from "../../src/store/jobs.js";
import type { ChannelRoom, NewReply, Reply, ReplyLease, ReplyOutbox, Receipt } from "../../src/store/replies.js";
import { KeyTaken, type Sessions } from "../../src/store/sessions.js";
import { MAX_PENDING_TIMERS, TIMER_EXPIRY_MS, TimerLimit, type NewTimer, type Timer, type Timers } from "../../src/store/timers.js";
import { decide, NoActiveStop, type ActiveStop, type Freeze, type Scope, type StopLevel, type WriteControls, type WriteTarget } from "../../src/store/write-controls.js";

// In-memory doubles of the store contracts, with their semantics (test/contracts/ checks both). Tests only: the bot
// has no memory fallback for process state.

/** Transactions run one at a time, and a throwing one is undone. */
export class MemoryDatabase implements Transactor {
  /** Simulates an outage. */
  down = false;
  private tables: Map<string, unknown>[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private current: Tx | undefined;

  table<T>(): Map<string, T> {
    const t = new Map<string, T>();
    this.tables.push(t);
    return t;
  }

  /** A store's guard: the tx is this database's, and open. */
  use(tx: Tx): void {
    if (tx !== this.current || tx.done) throw new Error("this transaction has ended, or is another database's");
  }

  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return inTransaction(this, () => {
      const run = this.queue.then(async () => {
        if (this.down) throw new DatabaseUnavailable("database unavailable");
        const before = this.tables.map((t) => structuredClone([...t]));
        const tx = (this.current = new (class extends Tx {})());
        try {
          return await fn(tx);
        } catch (err) {
          this.tables.forEach((t, i) => {
            t.clear();
            for (const [k, v] of before[i] ?? []) t.set(k, v);
          });
          throw err;
        } finally {
          tx.done = true;
        }
      });
      this.queue = run.catch(() => {});
      return run;
    });
  }
}

/** What a JSON column gives back, and a copy the caller cannot change the store through. */
const stored = <T extends Json>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const inThisFlow = () => ({ ...(flow.getStore() && { flowId: flow.getStore()! }) });

type EventRow = Omit<InboxEvent, "waitedMs"> & { state: "queued" | "claimed" | "done" | "dead"; notBefore?: number; epoch?: number };
type LeaseRow = { epoch: number; held: boolean; expiresAt: number };

export class MemoryInbox implements Inbox {
  private events;
  private leases;

  constructor(private db: MemoryDatabase) {
    this.events = db.table<EventRow>();
    this.leases = db.table<LeaseRow>();
  }

  async add(tx: Tx, e: NewEvent) {
    this.db.use(tx);
    const found = [...this.events.values()].find((r) => r.source === e.source && r.dedupeKey === e.dedupeKey);
    if (found) return { id: found.id, duplicate: true };
    const id = randomUUID();
    const flowId = flow.getStore() === undefined ? id : flow.getStore();
    this.events.set(id, { ...e, payload: stored(e.payload), id, state: "queued", attempts: 0, createdAt: new Date(), ...(flowId && { flowId }) });
    return { id, duplicate: false };
  }

  async claim(tx: Tx, o: { holder: string; ttlMs: number; settleMs?: number; kinds?: string[]; known?: string[]; limit?: number }) {
    this.db.use(tx);
    const now = Date.now();
    const open = [...this.events.values()].filter((r) => (r.state === "queued" || r.state === "claimed") && (o.known?.includes(r.kind) ?? true) && !this.live(r.sessionId));
    // Insertion order is age order.
    const session = open.find(
      // The first row of a session is its oldest event.
      (r, i) =>
        open.findIndex((e) => e.sessionId === r.sessionId) === i &&
        (o.kinds?.includes(r.kind) ?? true) &&
        now - r.createdAt.getTime() >= (o.settleMs ?? 0) &&
        open.every((e) => e.sessionId !== r.sessionId || (e.notBefore ?? 0) <= now),
    )?.sessionId;
    if (session === undefined) return undefined;
    const lease = this.take(session, o.ttlMs);
    const waiting = open.filter((r) => r.sessionId === session);
    const other = waiting.findIndex((r) => r.kind !== waiting[0]!.kind);
    const events = (other < 0 ? waiting : waiting.slice(0, other)).slice(0, o.limit);
    for (const r of events) Object.assign(r, { state: "claimed", epoch: lease.epoch, attempts: r.attempts + 1 });
    return { lease, events: events.map(({ state: _s, notBefore: _n, epoch: _e, ...e }) => ({ ...structuredClone(e), waitedMs: now - e.createdAt.getTime() })) };
  }

  async acquire(tx: Tx, sessionId: string, _holder: string, ttlMs: number) {
    this.db.use(tx);
    return this.live(sessionId) ? undefined : this.take(sessionId, ttlMs);
  }

  async check(tx: Tx, lease: SessionLease) {
    this.db.use(tx);
    this.row(lease);
  }

  async renew(tx: Tx, lease: SessionLease, ttlMs: number) {
    this.db.use(tx);
    this.row(lease).expiresAt = Date.now() + ttlMs;
  }

  async complete(tx: Tx, lease: SessionLease, eventIds: string[]) {
    for (const e of this.claimed(tx, lease, eventIds)) e.state = "done";
  }

  async fail(tx: Tx, lease: SessionLease, eventIds: string[], o: { error: string; retryAt?: Date }) {
    for (const e of this.claimed(tx, lease, eventIds)) {
      Object.assign(e, { state: o.retryAt ? "queued" : "dead", lastError: o.error, notBefore: o.retryAt?.getTime() });
    }
  }

  async release(tx: Tx, lease: SessionLease) {
    this.db.use(tx);
    const row = this.leases.get(lease.sessionId);
    if (!row?.held || row.epoch !== lease.epoch) return;
    row.held = false;
    for (const e of this.events.values()) {
      if (e.sessionId === lease.sessionId && e.state === "claimed") Object.assign(e, { state: "queued", attempts: e.attempts - 1 });
    }
  }

  private live(sessionId: string): boolean {
    const row = this.leases.get(sessionId);
    return !!row?.held && row.expiresAt > Date.now();
  }

  private take(sessionId: string, ttlMs: number): SessionLease {
    const epoch = (this.leases.get(sessionId)?.epoch ?? 0) + 1;
    this.leases.set(sessionId, { epoch, held: true, expiresAt: Date.now() + ttlMs });
    for (const e of this.events.values()) if (e.sessionId === sessionId && e.state === "claimed") e.state = "queued";
    return { sessionId, epoch };
  }

  private row(lease: SessionLease): LeaseRow {
    const row = this.leases.get(lease.sessionId);
    if (!row?.held || row.epoch !== lease.epoch) throw new LeaseLost(`session ${lease.sessionId}`);
    return row;
  }

  private claimed(tx: Tx, lease: SessionLease, ids: string[]): EventRow[] {
    this.db.use(tx);
    this.row(lease);
    return ids.map((id) => {
      const e = this.events.get(id);
      if (e?.state !== "claimed" || e.epoch !== lease.epoch || e.sessionId !== lease.sessionId) throw new Error(`event ${id} is not claimed by this lease`);
      return e;
    });
  }
}

export class MemorySessions implements Sessions {
  private sessions;
  private byKey;

  constructor(private db: MemoryDatabase) {
    this.sessions = db.table<true>();
    this.byKey = db.table<string>();
  }

  async resolve(tx: Tx, key: string) {
    this.db.use(tx);
    const found = this.byKey.get(key);
    if (found) return { sessionId: found, created: false };
    const sessionId = randomUUID();
    this.sessions.set(sessionId, true);
    this.byKey.set(key, sessionId);
    return { sessionId, created: true };
  }

  async find(tx: Tx, key: string) {
    this.db.use(tx);
    return this.byKey.get(key);
  }

  async bind(tx: Tx, sessionId: string, key: string) {
    this.db.use(tx);
    if (!this.sessions.has(sessionId)) throw new Error(`unknown session ${sessionId}`);
    if ((this.byKey.get(key) ?? sessionId) !== sessionId) throw new KeyTaken(key);
    this.byKey.set(key, sessionId);
  }

  async unbind(tx: Tx, sessionId: string, key: string) {
    this.db.use(tx);
    if (this.byKey.get(key) === sessionId) this.byKey.delete(key);
  }

  async keys(tx: Tx, sessionId: string) {
    this.db.use(tx);
    return [...this.byKey].filter(([, s]) => s === sessionId).map(([k]) => k);
  }
}

type ReplyRow = Reply & { epoch: number; expiresAt: number; retryAt: number; maybeSent: boolean; flowId?: string };
const replyOf = ({ epoch: _e, expiresAt: _x, retryAt: _r, maybeSent: _m, flowId: _f, ...r }: ReplyRow): Reply => structuredClone(r);

export class MemoryReplyOutbox implements ReplyOutbox {
  private rows;

  constructor(private db: MemoryDatabase) {
    this.rows = db.table<ReplyRow>();
  }

  async add(tx: Tx, r: NewReply) {
    this.db.use(tx);
    const found = [...this.rows.values()].find((x) => x.idempotencyKey === r.idempotencyKey);
    if (found) return { id: found.id, duplicate: true };
    const id = randomUUID();
    this.rows.set(id, {
      ...r,
      target: stored(r.target),
      body: stored(r.body),
      id,
      state: r.skip === undefined ? "pending" : "skipped",
      attempts: 0,
      createdAt: new Date(),
      epoch: 0,
      expiresAt: 0,
      retryAt: 0,
      maybeSent: false,
      ...inThisFlow(),
    });
    return { id, duplicate: false };
  }

  async claim(tx: Tx, o: { holder: string; ttlMs: number; limit: number; perChannel?: number; room?: ChannelRoom[] }) {
    this.db.use(tx);
    const now = Date.now();
    const channel = (r: ReplyRow) => JSON.stringify([r.target.kind, r.target.channel]);
    const thread = (r: ReplyRow) => JSON.stringify([r.target.kind, r.target.channel, r.target.threadTs]);
    let due = [...this.rows.values()].filter((r) => (r.state === "pending" && r.retryAt <= now) || (r.state === "sending" && r.expiresAt <= now));
    if (o.perChannel !== undefined) {
      const live = [...this.rows.values()].filter((r) => r.state === "sending" && r.expiresAt > now);
      const taken = new Set(live.map(thread));
      const inChannel = new Map<string, number>();
      for (const r of live) inChannel.set(channel(r), (inChannel.get(channel(r)) ?? 0) + 1);
      const picked = new Set<ReplyRow>();
      const left = new Map((o.room ?? []).map((f) => [JSON.stringify([f.kind, f.channel]), f.max]));
      for (const r of [...due].sort((a, b) => a.attempts - b.attempts)) {
        const n = inChannel.get(channel(r)) ?? 0;
        const room = left.get(channel(r));
        if (taken.has(thread(r)) || n >= o.perChannel || (room !== undefined && room <= 0)) continue;
        if (room !== undefined) left.set(channel(r), room - 1);
        taken.add(thread(r));
        inChannel.set(channel(r), n + 1);
        picked.add(r);
      }
      due = due.filter((r) => picked.has(r));
    }
    return due.slice(0, o.limit).map((r) => {
      r.maybeSent ||= r.state === "sending";
      Object.assign(r, { state: "sending", epoch: r.epoch + 1, expiresAt: now + o.ttlMs, attempts: r.attempts + 1 });
      return { reply: replyOf(r), lease: { replyId: r.id, epoch: r.epoch }, maybeSent: r.maybeSent, ...(r.flowId && { flowId: r.flowId }) };
    });
  }

  async renew(tx: Tx, lease: ReplyLease, ttlMs: number) {
    this.held(tx, lease).expiresAt = Date.now() + ttlMs;
  }

  async release(tx: Tx, lease: ReplyLease, o: { retryAt: Date; error?: string; held?: boolean }) {
    const row = this.held(tx, lease);
    Object.assign(row, { state: "pending", attempts: row.attempts - 1, retryAt: o.retryAt.getTime(), ...(o.error !== undefined && { error: o.error }) });
    if (!o.held) return;
    for (const r of this.rows.values()) if (r.state === "pending" && r.target.kind === row.target.kind && r.target.channel === row.target.channel) r.heldAt = new Date();
  }

  async sent(tx: Tx, lease: ReplyLease, receipt: Receipt) {
    Object.assign(this.held(tx, lease), { state: "sent", receipt: { ...receipt } });
  }

  async fail(tx: Tx, lease: ReplyLease, o: { error: string; retryAt?: Date }) {
    Object.assign(this.held(tx, lease), { state: o.retryAt ? "pending" : "failed", error: o.error, retryAt: o.retryAt?.getTime() ?? 0 });
  }

  async unknown(tx: Tx, lease: ReplyLease, error: string) {
    Object.assign(this.held(tx, lease), { state: "unknown", error });
  }

  async list(tx: Tx, sessionId: string) {
    this.db.use(tx);
    return [...this.rows.values()].filter((r) => r.sessionId === sessionId).map(replyOf);
  }

  private held(tx: Tx, lease: ReplyLease): ReplyRow {
    this.db.use(tx);
    const row = this.rows.get(lease.replyId);
    if (row?.state !== "sending" || row.epoch !== lease.epoch) throw new LeaseLost(`reply ${lease.replyId}`);
    return row;
  }
}

export class MemoryTimers implements Timers {
  private rows;

  constructor(private db: MemoryDatabase) {
    this.rows = db.table<Timer>();
  }

  async schedule(tx: Tx, t: NewTimer) {
    this.db.use(tx);
    const found = [...this.rows.values()].find((r) => r.key === t.key);
    if (found) return { id: found.id, duplicate: true };
    if ((await this.pending(tx, t.sessionId)).length >= MAX_PENDING_TIMERS) throw new TimerLimit(t.sessionId);
    const id = randomUUID();
    this.rows.set(id, { ...t, dueAt: new Date(t.dueAt), data: stored(t.data), id, state: "pending", ...inThisFlow() });
    return { id, duplicate: false };
  }

  async find(tx: Tx, key: string) {
    this.db.use(tx);
    return structuredClone([...this.rows.values()].find((r) => r.key === key));
  }

  async cancel(tx: Tx, id: string) {
    this.db.use(tx);
    const row = this.rows.get(id);
    if (row?.state !== "pending") return false;
    row.state = "cancelled";
    return true;
  }

  async fire(tx: Tx, limit: number, only?: { purposes: string[]; except: string[] }) {
    const now = Date.now();
    const due = (await this.pending(tx)).filter((t) => t.dueAt.getTime() <= now && (!only || (only.purposes.includes(t.purpose) && !only.except.includes(t.id)))).slice(0, limit);
    return due.map((t) => {
      const row = this.rows.get(t.id)!;
      row.state = now - t.dueAt.getTime() > TIMER_EXPIRY_MS ? "expired" : "fired";
      return structuredClone(row);
    });
  }

  async pending(tx: Tx, sessionId?: string) {
    this.db.use(tx);
    const rows = [...this.rows.values()].filter((r) => r.state === "pending" && (sessionId === undefined || r.sessionId === sessionId));
    return structuredClone(rows.sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime()));
  }
}

type JobRow = Job & { epoch: number; expiresAt: number };
const jobOf = ({ epoch: _e, expiresAt: _x, ...j }: JobRow): Job => structuredClone(j);
const active = (j: Job) => j.state === "queued" || j.state === "running";

export class MemoryWorkspaceJobs implements WorkspaceJobs {
  private rows;

  constructor(private db: MemoryDatabase) {
    this.rows = db.table<JobRow>();
  }

  async enqueue(tx: Tx, j: NewJob) {
    this.db.use(tx);
    const all = [...this.rows.values()];
    const same = all.find((r) => r.idempotencyKey === j.idempotencyKey);
    if (same) return { id: same.id, duplicate: true };
    const busy = all.find((r) => active(r) && r.sessionId === j.sessionId && r.kind === j.kind);
    if (busy) throw new JobActive(busy.id);
    const id = randomUUID();
    this.rows.set(id, { ...j, spec: stored(j.spec), id, state: "queued", attempts: 0, createdAt: new Date(), epoch: 0, expiresAt: 0, ...inThisFlow() });
    return { id, duplicate: false };
  }

  async get(tx: Tx, id: string) {
    this.db.use(tx);
    const row = this.rows.get(id);
    return row && jobOf(row);
  }

  async list(tx: Tx, sessionId: string) {
    this.db.use(tx);
    return [...this.rows.values()].filter((r) => r.sessionId === sessionId).map(jobOf);
  }

  async claim(tx: Tx, o: { kind: JobKind; runnerId: string; ttlMs: number; hosts?: readonly JobHost[] | undefined }) {
    this.db.use(tx);
    const now = Date.now();
    const host = (spec: Json) => (spec as { provider?: JobHost } | null)?.provider ?? "gitlab";
    const row = [...this.rows.values()].find(
      (r) => r.kind === o.kind && (o.hosts?.includes(host(r.spec)) ?? true) && (r.state === "queued" || (r.state === "running" && r.expiresAt <= now && r.attempts < MAX_JOB_ATTEMPTS)),
    );
    if (!row) return undefined;
    Object.assign(row, { state: "running", runnerId: o.runnerId, attempts: row.attempts + 1, epoch: row.epoch + 1, expiresAt: now + o.ttlMs });
    return { job: jobOf(row), lease: { jobId: row.id, epoch: row.epoch } };
  }

  async heartbeat(tx: Tx, lease: JobLease, ttlMs: number) {
    const row = this.held(tx, lease, ["running", "cancelled"]);
    row.expiresAt = Date.now() + ttlMs;
    return { cancelled: row.state === "cancelled" };
  }

  async complete(tx: Tx, lease: JobLease, o: { state: "succeeded" | "failed"; result: Json }) {
    const row = this.held(tx, lease, ["running", "succeeded", "failed"]);
    if (row.state === "running") Object.assign(row, { state: o.state, result: stored(o.result) });
    return jobOf(row);
  }

  async cancel(tx: Tx, id: string) {
    this.db.use(tx);
    const row = this.rows.get(id);
    if (!row) throw new Error(`unknown job ${id}`);
    if (active(row)) row.state = "cancelled";
    return jobOf(row);
  }

  async reap(tx: Tx, limit: number) {
    this.db.use(tx);
    const now = Date.now();
    const lost = [...this.rows.values()].filter((r) => r.state === "running" && r.expiresAt <= now && r.attempts >= MAX_JOB_ATTEMPTS);
    return lost.slice(0, limit).map((r) => {
      // The epoch moves on, so the lost runner's late result is refused.
      Object.assign(r, { state: "failed", epoch: r.epoch + 1 });
      return jobOf(r);
    });
  }

  private held(tx: Tx, lease: JobLease, states: Job["state"][]): JobRow {
    this.db.use(tx);
    const row = this.rows.get(lease.jobId);
    if (!row || row.epoch !== lease.epoch || !states.includes(row.state)) throw new LeaseLost(`job ${lease.jobId}`);
    return row;
  }
}

type StopRow = { id: string; level: StopLevel; scope: Scope; actor: string; reason: string; at: Date; ended: boolean; resumeRequest?: { actor: string; reason: string; at: Date } };

export class MemoryWriteControls implements WriteControls {
  private stops;
  private exemptions;

  constructor(
    private db: MemoryDatabase,
    private freezes: Freeze[] = [],
  ) {
    this.stops = db.table<StopRow>();
    this.exemptions = db.table<true>();
  }

  async check(tx: Tx, target: WriteTarget, since?: Date) {
    this.db.use(tx);
    const stops = [...this.stops.values()].filter((s) => !s.ended || (since !== undefined && s.at >= since));
    const exempted = target.kind === "action" && target.actionId !== undefined && this.exemptions.has(target.actionId);
    return decide(stops, this.freezes, target, exempted);
  }

  async stop(tx: Tx, o: { level: StopLevel; scope: Scope; actor: string; reason: string }) {
    this.db.use(tx);
    const id = randomUUID();
    this.stops.set(id, { id, ...o, scope: { ...o.scope }, at: new Date(), ended: false });
    return id;
  }

  async resume(tx: Tx, o: { stopId: string; actor: string; reason: string }) {
    this.open(tx, o.stopId).ended = true;
  }

  async requestResume(tx: Tx, o: { stopId: string; actor: string; reason: string }) {
    this.open(tx, o.stopId).resumeRequest = { actor: o.actor, reason: o.reason, at: new Date() };
  }

  async active(tx: Tx): Promise<ActiveStop[]> {
    this.db.use(tx);
    return [...this.stops.values()].filter((s) => !s.ended).map(({ ended: _e, ...s }) => structuredClone(s));
  }

  async exempt(tx: Tx, o: { actionId: string; requester: string; approver: string; reason: string }) {
    this.db.use(tx);
    if (o.approver === o.requester) throw new Error("the requester cannot approve their own exemption");
    this.exemptions.set(o.actionId, true);
  }

  private open(tx: Tx, id: string): StopRow {
    this.db.use(tx);
    const s = this.stops.get(id);
    if (!s || s.ended) throw new NoActiveStop(id);
    return s;
  }
}
