import type { Json, Tx } from "./index.js";

// The reply outbox and its receipts (docs/design/019 §1): every reply, card and comment, and every decision not to
// send, is written here before anything is posted. Not the routines' report delivery (src/outbox/).

export interface NewReply {
  /** Unique for good; also the marker a worker looks for on the platform to see whether a reply arrived. */
  idempotencyKey: string;
  sessionId: string;
  /** `kind` names the platform; the rest is that worker's. */
  target: { kind: string; [key: string]: Json };
  body: Json;
  /** Why nothing is sent: the reply is recorded as `skipped` and never claimed. */
  skip?: string;
}

export interface Receipt {
  ts?: string;
  url?: string;
  discussionId?: string;
}

export type ReplyState = "pending" | "sending" | "sent" | "skipped" | "unknown" | "failed";

export interface Reply extends NewReply {
  id: string;
  state: ReplyState;
  attempts: number;
  createdAt: Date;
  /** When a stop last held it, or its channel, back. */
  heldAt?: Date;
  receipt?: Receipt;
  error?: string;
}

export interface ReplyLease {
  replyId: string;
  epoch: number;
}

export interface ClaimedReply {
  reply: Reply;
  lease: ReplyLease;
  /** An earlier claim ended with no outcome: look for the marker before posting, and report `unknown` if unsure. */
  maybeSent: boolean;
  /** The flow it was written in, if any. Not on `reply`, which goes to the sender. */
  flowId?: string;
}

export interface ChannelRoom {
  kind: string;
  channel: string;
  max: number;
}

export interface ReplyOutbox {
  /** Records a reply; one with the same idempotency key changes nothing and returns `duplicate`. */
  add(tx: Tx, reply: NewReply): Promise<{ id: string; duplicate: boolean }>;
  /**
   * Leases up to `limit` replies, oldest first: pending ones that are due, and sending ones whose lease ran out.
   * Concurrent callers get different replies. No order is promised across claims. With `perChannel`, at most one per
   * thread (`target.kind`, `channel` and `threadTs`; without `threadTs`, the channel's own), the least claimed and then
   * the oldest, so that one that keeps failing does not hold up the rest; none of a thread that has a live lease; and no
   * more than would give the channel `perChannel` live leases. `room` lowers that for the channels it names: this
   * claim takes at most `max` of one.
   */
  claim(tx: Tx, o: { holder: string; ttlMs: number; limit: number; perChannel?: number; room?: ChannelRoom[] }): Promise<ClaimedReply[]>;
  /**
   * Extends the lease; LeaseLost if another has taken the reply. A claim of several shares one ttl: call this just
   * before posting each.
   */
  renew(tx: Tx, lease: ReplyLease, ttlMs: number): Promise<void>;
  /**
   * Gives back a claim that posted nothing and is no fault of the reply's (rate limit, shutdown, a stop): pending again
   * from `retryAt`, and the claim does not count. `held`: by a stop, which sets `heldAt`, also on the
   * pending replies behind it in its channel. LeaseLost as for every lease.
   */
  release(tx: Tx, lease: ReplyLease, o: { retryAt: Date; error?: string; held?: boolean }): Promise<void>;
  /** LeaseLost as for every lease; so are `fail` and `unknown`. */
  sent(tx: Tx, lease: ReplyLease, receipt: Receipt): Promise<void>;
  /** Certainly not posted: pending again from `retryAt`, or `failed` without it. */
  fail(tx: Tx, lease: ReplyLease, o: { error: string; retryAt?: Date }): Promise<void>;
  /** Cannot tell whether it was posted: left for a person, never claimed again. */
  unknown(tx: Tx, lease: ReplyLease, error: string): Promise<void>;
  /** A session's replies, oldest first. */
  list(tx: Tx, sessionId: string): Promise<Reply[]>;
}
