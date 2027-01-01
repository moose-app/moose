import type { Json, Tx } from "./index.js";

// The event inbox and the one-worker-per-session lease (docs/design/019 §1): what arrives asynchronously (Slack,
// webhooks, job results, timers) is stored before it is answered, then worked session by session.

export interface NewEvent {
  /** Where it came from, e.g. `slack`, `gitlab`, `job`, `timer`; with `dedupeKey`, unique for good. */
  source: string;
  dedupeKey: string;
  sessionId: string;
  kind: string;
  payload: Json;
}

export interface InboxEvent extends NewEvent {
  id: string;
  /** Claims of this event including the current one, ones whose worker died too: a worker can give up on a poison event. */
  attempts: number;
  createdAt: Date;
  /** Its age at this claim, by the store's clock. */
  waitedMs: number;
  lastError?: string;
  /** Absent on an event stored by a version without it. */
  flowId?: string;
}

export interface SessionLease {
  sessionId: string;
  epoch: number;
}

/**
 * Events are queued, claimed, done or dead. Whoever takes a session's lease (`claim` or `acquire`) first puts events
 * left claimed by an earlier holder back in the queue.
 */
export interface Inbox {
  /**
   * Stores an event; one already there (same source and dedupe key) changes nothing and returns `duplicate`. It has the
   * flow that is being handled (`inFlow`), or starts one with its own id.
   */
  add(tx: Tx, event: NewEvent): Promise<{ id: string; duplicate: boolean }>;

  /**
   * The session waiting longest among those with no live lease whose queued events are all due, the oldest at least
   * `settleMs` old and of one of `kinds` (any without it): its lease and the oldest events of that one kind, up to the
   * first of another, `limit` at most, oldest first. Only these count an attempt, so a run that takes its worker down
   * costs the events behind it nothing. Undefined when there is none. Concurrent callers get different sessions.
   *
   * With `known`, an event of another kind is passed over as if it were not there: nobody here handles it, so it would
   * hold back those behind it for good. It stays queued for a version, or a configuration, that does.
   */
  claim(tx: Tx, o: { holder: string; ttlMs: number; settleMs?: number; kinds?: string[]; known?: string[]; limit?: number }): Promise<{ lease: SessionLease; events: InboxEvent[] } | undefined>;

  /** The lease for a run that does not come from the inbox; undefined while another holds a live one. */
  acquire(tx: Tx, sessionId: string, holder: string, ttlMs: number): Promise<SessionLease | undefined>;

  /**
   * LeaseLost unless `lease` is still the session's. The session cannot be taken before this transaction ends: call it
   * in the transaction of every write made on the lease's behalf.
   */
  check(tx: Tx, lease: SessionLease): Promise<void>;
  /** LeaseLost as `check`. */
  renew(tx: Tx, lease: SessionLease, ttlMs: number): Promise<void>;

  /** The claimed events are done. LeaseLost as `check`; an event this lease did not claim is an error. */
  complete(tx: Tx, lease: SessionLease, eventIds: string[]): Promise<void>;
  /**
   * The claimed events failed: queued again from `retryAt`, or dead without it (the caller then tells the owner).
   * For a worker that knows the kind of that event, a session with an event waiting to be retried is not claimable, so
   * its events stay in order. Errors as `complete`.
   */
  fail(tx: Tx, lease: SessionLease, eventIds: string[], o: { error: string; retryAt?: Date }): Promise<void>;
  /**
   * Gives the session up. Events still claimed go back to the queue without the claim counting (shutdown). Nothing
   * happens if the lease was lost.
   */
  release(tx: Tx, lease: SessionLease): Promise<void>;
}
