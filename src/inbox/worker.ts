import type { Logger } from "pino";
import { redact } from "../integrations/redact.js";
import { DatabaseUnavailable } from "../db/tx.js";
import { inFlow } from "../sessions/cause.js";
import { LeaseLost, type Transactor, type Tx } from "../store/index.js";
import type { Inbox, InboxEvent, SessionLease } from "../store/inbox.js";
import { Interrupted } from "./context.js";
import type { InboxStats } from "./pg.js";

// Works the inbox (docs/design/019 §1): a lease per session, its oldest waiting events of one kind as one run. A run happens
// at least once: what must happen once is written with `Batch.write` or returned as the commit.

export const MAX_RETRIES = 3;
const MAX_ATTEMPTS = 1 + MAX_RETRIES;
/** This many claims past the last, events go dead without a notice that still fails: it must not hold their session for good. */
const NOTICE_EXTRA = 2;
/** SQLSTATEs another try mends, besides an outage: serialization failure and deadlock. */
const PASSING_SQLSTATES = new Set(["40001", "40P01"]);
/** Whether another try may mend it by itself. */
export const passing = (err: unknown) => err instanceof DatabaseUnavailable || PASSING_SQLSTATES.has((err as { code?: string } | null)?.code ?? "");
const BACKOFF_MS = [2_000, 10_000, 60_000];
/** The most an error's `retryAfterMs` can ask for. */
const MAX_RETRY_AFTER_MS = 3_600_000;
const ERROR_CHARS = 2000;
const WAIT_BUCKETS = [0.5, 1, 2, 5, 10, 30, 60];

/** A failure another attempt cannot mend: the events are dead at once. */
export class PermanentError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PermanentError";
  }
}

export interface Batch {
  sessionId: string;
  /** Consecutive events of one kind, oldest first. */
  events: InboxEvent[];
  /** Aborted when the lease is lost or this Pod stops: end the run. Its result is then discarded. */
  signal: AbortSignal;
  /** A transaction that commits only while this run holds the session; LeaseLost otherwise. */
  write<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /**
   * Completes some of the events now, with `commit`'s writes, so that a later failure of the run retries and counts
   * only the others.
   */
  complete(events: InboxEvent[], commit?: (tx: Tx) => Promise<unknown>): Promise<void>;
}

export interface Handler {
  /** The waits before this kind's retries, one for each, instead of the worker's. */
  backoffMs?: number[];
  /**
   * Throw to retry (MAX_RETRIES times or `backoffMs`, with backoff; an error's `retryAfterMs` lengthens the wait),
   * PermanentError to give up, Interrupted to hand the events back when this Pod stops. A returned function writes in
   * the transaction that completes the events: both happen or neither does. It runs in the first event's flow: one that
   * works its events apart runs each in its own (`inFlow`), as `Batch.complete` does the commit it is given.
   */
  run(batch: Batch): Promise<void | ((tx: Tx) => Promise<void>)>;
  /** Tells the owner, in the transaction that declares the events dead: called for each, in its flow. */
  dead?(tx: Tx, events: InboxEvent[], error: string): Promise<void>;
}

export interface WorkerOptions {
  db: Transactor;
  inbox: Inbox & { stats?(tx: Tx): Promise<InboxStats> };
  holder: string;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** A session's events wait this long, so that a burst of messages is one run. */
  settleMs: number;
  /** Sessions worked at once on this Pod. */
  concurrency: number;
  /** The kinds that some worker of this process handles, for its workers to share; each adds its own. Default: one alone. */
  known?: Set<string>;
  /** Sessions worked at once by all pools together, which then take turns. */
  total?: number;
  /** Events of a session in one run; all that wait without it. */
  maxEvents?: number;
  pollMs?: number;
  /** How long a dead Pod keeps its sessions. */
  leaseMs?: number;
  backoffMs?: number[];
  statsMs?: number;
}

interface Running {
  pool: string;
  lease: SessionLease;
  abort: AbortController;
  done: Promise<void>;
}

/** `backoffMs` is one wait per retry. */
const maxAttempts = (handler: Handler | undefined) => (handler?.backoffMs ? 1 + handler.backoffMs.length : MAX_ATTEMPTS);

export class InboxWorker {
  private o: Required<Omit<WorkerOptions, "maxEvents" | "total">> & Pick<WorkerOptions, "maxEvents" | "total">;
  private handlers = new Map<string, Handler>();
  private pools = new Map<string, string[]>();
  private running = new Set<Running>();
  private stopped = false;
  private poll: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  /** A run ended: a slot is free, and its session may have more. */
  private wake = false;
  private statsTimer: NodeJS.Timeout | undefined;
  private stats: InboxStats | undefined;
  private claimFailing = false;
  private retries = 0;
  private deadLettered = 0;
  private waits = { buckets: WAIT_BUCKETS.map(() => 0), count: 0, sum: 0 };

  constructor(o: WorkerOptions) {
    this.o = { pollMs: 200, leaseMs: 30_000, backoffMs: BACKOFF_MS, statsMs: 10_000, known: new Set(), ...o };
  }

  /** What runs events of `kind`. Register before `start`. Each `pool` has `concurrency` sessions of its own. */
  handle(kind: string, handler: Handler, pool = ""): void {
    if (this.handlers.has(kind)) throw new Error(`inbox kind ${kind} has a handler already`);
    this.handlers.set(kind, handler);
    this.o.known.add(kind);
    this.pools.set(pool, [...(this.pools.get(pool) ?? []), kind]);
  }

  /**
   * Claims only registered kinds. One that no worker of this process handles stays queued, for a version or a
   * configuration that has its handler, and holds nothing back.
   */
  start(): void {
    if (this.o.inbox.stats) {
      void this.refreshStats();
      this.statsTimer = setInterval(() => void this.refreshStats(), this.o.statsMs).unref();
    }
    if (this.handlers.size) this.schedule(0);
  }

  /**
   * Stops claiming and waits for the runs going. Those still going after `timeoutMs` are aborted and their sessions
   * handed back, which refuses their later writes; false then.
   */
  async drain(timeoutMs: number): Promise<boolean> {
    this.stopped = true;
    clearTimeout(this.poll);
    clearInterval(this.statsTimer);
    await this.polling;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((r) => (timer = setTimeout(r, timeoutMs, false)));
    const finished = await Promise.race([Promise.all([...this.running].map((r) => r.done)).then(() => true as const), timeout]);
    clearTimeout(timer);
    if (!finished) {
      await Promise.all(
        [...this.running].map((r) => {
          r.abort.abort();
          return this.release(r.lease);
        }),
      );
    }
    return finished;
  }

  /**
   * Prometheus lines for GET /metrics; the gauges are as of the last refresh. `others` work the same table: their
   * counters add to these.
   */
  render(others: InboxWorker[] = []): string[] {
    const s = this.stats;
    const all = [this, ...others];
    const sum = (of: (w: InboxWorker) => number) => all.reduce((n, w) => n + of(w), 0);
    return [
      ...(s
        ? [
            "# HELP moose_inbox_events Inbox events not done, by state (all Pods).",
            "# TYPE moose_inbox_events gauge",
            ...(["queued", "claimed", "dead"] as const).map((state) => `moose_inbox_events{state="${state}"} ${s[state]}`),
            "# HELP moose_inbox_oldest_queued_seconds Age of the oldest event waiting: queued, or claimed under a lease that ran out.",
            "# TYPE moose_inbox_oldest_queued_seconds gauge",
            `moose_inbox_oldest_queued_seconds ${s.oldestQueuedSeconds}`,
          ]
        : []),
      "# HELP moose_inbox_wait_seconds From an event's write to the start of its first run.",
      "# TYPE moose_inbox_wait_seconds histogram",
      ...WAIT_BUCKETS.map((le, i) => `moose_inbox_wait_seconds_bucket{le="${le}"} ${sum((w) => w.waits.buckets[i]!)}`),
      `moose_inbox_wait_seconds_bucket{le="+Inf"} ${sum((w) => w.waits.count)}`,
      `moose_inbox_wait_seconds_sum ${sum((w) => w.waits.sum)}`,
      `moose_inbox_wait_seconds_count ${sum((w) => w.waits.count)}`,
      "# HELP moose_inbox_retries_total Events queued again after a failure.",
      "# TYPE moose_inbox_retries_total counter",
      `moose_inbox_retries_total ${sum((w) => w.retries)}`,
      "# HELP moose_inbox_dead_total Events given up on.",
      "# TYPE moose_inbox_dead_total counter",
      `moose_inbox_dead_total ${sum((w) => w.deadLettered)}`,
    ];
  }

  private async refreshStats(): Promise<void> {
    try {
      this.stats = await this.o.db.transaction((tx) => this.o.inbox.stats!(tx));
    } catch {
      // moose_db_errors_total counts it; stale gauges would read as a healthy backlog.
      this.stats = undefined;
    }
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    clearTimeout(this.poll);
    this.poll = setTimeout(() => {
      this.wake = false;
      this.polling ??= this.claimAll().finally(() => {
        this.polling = undefined;
        this.schedule(this.wake ? 0 : this.o.pollMs);
      });
    }, ms);
  }

  private async claimAll(): Promise<void> {
    const { total } = this.o;
    try {
      for (const [pool, kinds] of this.pools) {
        while (!this.stopped && this.running.size < (total ?? Infinity) && [...this.running].filter((r) => r.pool === pool).length < this.o.concurrency) {
          const since = Date.now();
          const claim = await this.o.db.transaction((tx) =>
            this.o.inbox.claim(tx, { holder: this.o.holder, ttlMs: this.o.leaseMs, settleMs: this.o.settleMs, kinds, known: [...this.o.known], ...(this.o.maxEvents && { limit: this.o.maxEvents }) }),
          );
          this.claimFailing = false;
          if (!claim) break;
          if (this.stopped) return await this.release(claim.lease);
          this.startRun(pool, claim.lease, claim.events, since);
          if (total === undefined) continue;
          // To the end, where this loop comes to it again.
          this.pools.delete(pool);
          this.pools.set(pool, kinds);
          break;
        }
      }
    } catch (err) {
      // Once per outage, not once per poll.
      if (!this.claimFailing) this.o.log.warn({ err: (err as Error).message }, "inbox: cannot claim events");
      this.claimFailing = true;
    }
  }

  private startRun(pool: string, lease: SessionLease, events: InboxEvent[], claimedAt: number): void {
    const abort = new AbortController();
    const running: Running = { pool, lease, abort, done: Promise.resolve() };
    this.running.add(running);
    running.done = this.work(lease, events, abort, claimedAt)
      .catch((err: unknown) => this.o.log.error({ err, session: lease.sessionId }, "inbox: run failed; the lease will expire"))
      .finally(() => {
        this.running.delete(running);
        this.wake = true;
        // A poll going on schedules the next one itself.
        if (!this.polling) this.schedule(0);
      });
  }

  private observeWait(seconds: number): void {
    this.waits.count++;
    this.waits.sum += seconds;
    WAIT_BUCKETS.forEach((le, i) => {
      if (seconds <= le) this.waits.buckets[i]!++;
    });
  }

  private async work(lease: SessionLease, events: InboxEvent[], abort: AbortController, claimedAt: number): Promise<void> {
    const { db, inbox, log, leaseMs } = this.o;
    let renewedAt = claimedAt;
    const renewal = setInterval(async () => {
      const at = Date.now();
      try {
        await db.transaction((tx) => inbox.renew(tx, lease, leaseMs));
        renewedAt = at;
      } catch (err) {
        // Without a renewal for a whole lease, another Pod may have the session.
        if (err instanceof LeaseLost || Date.now() - renewedAt >= leaseMs) abort.abort();
      }
    }, leaseMs / 3);
    const write = <T>(fn: (tx: Tx) => Promise<T>) =>
      db.transaction(async (tx) => {
        await inbox.check(tx, lease);
        return fn(tx);
      });
    let handBack = true;
    try {
      handBack = await this.runEvents(lease, events, abort.signal, write);
    } finally {
      clearInterval(renewal);
      // A hand-back uncounts the claim, right only when this Pod stops. Otherwise the lease runs out: the claim counts
      // and the next run waits.
      if (handBack && (this.stopped || !abort.signal.aborted)) await this.release(lease);
    }
  }

  /** False when a failure could not be recorded. */
  private async runEvents(lease: SessionLease, events: InboxEvent[], signal: AbortSignal, write: Batch["write"]): Promise<boolean> {
    const handler = this.handlers.get(events[0]!.kind);
    // Claimed too often: its runs ended without an outcome, as when it takes the process down.
    const max = maxAttempts(handler);
    const poison = events.filter((e) => e.attempts > max);
    if (poison.length) {
      const error = new PermanentError(poison[0]!.lastError ?? `claimed ${max} times without an outcome`);
      if (!(await this.fail(lease, handler, poison, error))) return false;
    }
    const batch = events.filter((e) => e.attempts <= max);
    if (!batch.length || signal.aborted) return true;
    // At the outcome, so that a run handed back is not counted twice.
    const observe = () => batch.forEach((e) => e.attempts === 1 && this.observeWait(e.waitedMs / 1000));
    let left = batch;
    const complete: Batch["complete"] = async (done, commit) => {
      await write(async (tx) => {
        if (commit) await inFlow(done[0] ?? {}, () => commit(tx));
        await this.o.inbox.complete(
          tx,
          lease,
          done.map((e) => e.id),
        );
      });
      left = left.filter((e) => !done.includes(e));
    };
    try {
      if (!handler) throw new Error(`no handler for event kind "${batch[0]!.kind}"`);
      const commit = await inFlow(batch[0]!, () => handler.run({ sessionId: lease.sessionId, events: batch, signal, write, complete }));
      // A handler may return early on abort: what it did not finish must not be completed.
      if (signal.aborted) return true;
      await write(async (tx) => {
        if (commit) await inFlow(batch[0]!, () => commit(tx));
        await this.o.inbox.complete(
          tx,
          lease,
          left.map((e) => e.id),
        );
      });
    } catch (err) {
      // Stopped, not failed.
      if (signal.aborted || (this.stopped && err instanceof Interrupted)) return true;
      observe();
      return this.fail(lease, handler, left, err);
    }
    observe();
    return true;
  }

  /** False when nothing was recorded. */
  private async fail(lease: SessionLease, handler: Handler | undefined, events: InboxEvent[], err: unknown): Promise<boolean> {
    const { db, inbox, log } = this.o;
    const backoffMs = handler?.backoffMs ?? this.o.backoffMs;
    const max = maxAttempts(handler);
    const retryAfter = Math.min((err as { retryAfterMs?: number } | null)?.retryAfterMs ?? 0, MAX_RETRY_AFTER_MS);
    const error = redact(err instanceof Error ? err.message : String(err)).text.slice(0, ERROR_CHARS);
    const dead = events.filter((e) => err instanceof PermanentError || e.attempts >= max);
    const retry = events.filter((e) => !dead.includes(e));
    /** A line for each event, in its flow. */
    const each = (of: InboxEvent[], say: (about: object) => void) => of.forEach((e) => inFlow(e, () => say({ session: lease.sessionId, kind: e.kind, err: error, events: [e.id] })));
    const record = (tell: boolean) =>
      db.transaction(async (tx) => {
        if (retry.length) {
          const wait = backoffMs[Math.min(Math.max(...retry.map((e) => e.attempts)), backoffMs.length) - 1]!;
          await inbox.fail(
            tx,
            lease,
            retry.map((e) => e.id),
            { error, retryAt: new Date(Date.now() + Math.max(wait, retryAfter)) },
          );
        }
        if (dead.length) {
          await inbox.fail(
            tx,
            lease,
            dead.map((e) => e.id),
            { error },
          );
          if (tell) for (const e of dead) await inFlow(e, () => handler?.dead?.(tx, [e], error));
        }
      });
    try {
      await record(true).catch(async (e: unknown) => {
        // An outage or a deadlock passes: the notice is tried again with the events, not dropped.
        if (e instanceof LeaseLost || !dead.length || !handler?.dead || (passing(e) && dead.every((d) => d.attempts <= max + NOTICE_EXTRA))) throw e;
        // A broken notice must not keep the events alive for good.
        each(dead, (about) => log.error({ ...about, notice: (e as Error).message }, "inbox: could not tell the owner of dead events"));
        await record(false);
      });
    } catch (e) {
      each(events, (about) => log.warn({ ...about, cause: (e as Error).message }, "inbox: a failure was not recorded; the events will run again"));
      return false;
    }
    this.retries += retry.length;
    this.deadLettered += dead.length;
    each(retry, (about) => log.warn(about, "inbox: events will be retried"));
    each(dead, (about) => log.error(about, "inbox: events are dead"));
    return true;
  }

  /** Hands a session back; a no-op once another has it. If the database fails, the lease expires instead. */
  private async release(lease: SessionLease): Promise<void> {
    try {
      await this.o.db.transaction((tx) => this.o.inbox.release(tx, lease));
    } catch (err) {
      this.o.log.warn({ err: (err as Error).message, session: lease.sessionId }, "inbox: could not release a session; its lease will expire");
    }
  }
}
