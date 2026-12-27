import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { poll } from "../db/poll.js";
import { LeaseLost, type Transactor, type Tx } from "../store/index.js";
import type { ClaimedReply, Receipt, ReplyOutbox } from "../store/replies.js";
import { KeyTaken, type Sessions } from "../store/sessions.js";
import { SendError, type ReplySender } from "./sender.js";

// The reply delivery worker (docs/design/019 §1): claims replies and posts each at most once. Not the routines'
// report delivery (src/outbox/).

/** Longer than any one Slack call, so a lapsed lease means its post has ended. */
const LEASE_MS = 60_000;
/** Replies being delivered at once, each of another channel. */
const CONCURRENCY = 20;
/** One claim takes one reply of a channel, so this also bounds a channel's rate on a Pod. */
const POLL_MS = 1000;
/** Slack takes about one message per second per channel. Per Pod; a 429 holds the channel as long as Slack says. */
const LANE_GAP_MS = 1000;
const MAX_ATTEMPTS = 20;
const BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 10 * 60_000;
/** Rate limits do not count as attempts, so age ends them: a day-old reply is stale. */
const MAX_RATE_LIMITED_AGE_MS = 24 * 3_600_000;

export interface DeliveryOptions {
  db: Transactor;
  outbox: ReplyOutbox;
  /** By `target.kind`. */
  senders: Record<string, ReplySender>;
  /** Binds each posted reply's thread to its session. */
  sessions?: Pick<Sessions, "bind">;
  holder: string;
  log: Pick<Logger, "info" | "warn" | "error">;
  leaseMs?: number;
  laneGapMs?: number;
}

class Stopping extends Error {}

export interface Delivery {
  /** Claims and starts delivering; `done` resolves when what this call started has ended. */
  tick(stopped?: () => boolean): Promise<{ done: Promise<unknown> }>;
  /** Resolves when nothing is being delivered. */
  idle(): Promise<unknown>;
}

export function replyDelivery(o: DeliveryOptions): Delivery {
  const leaseMs = o.leaseMs ?? LEASE_MS;
  const gap = o.laneGapMs ?? LANE_GAP_MS;
  /** Each lane's next free slot, and the end of a rate limit's hold. */
  const next = new Map<string, number>();
  const held = new Map<string, number>();
  const running = new Set<Promise<void>>();

  const write = (fn: (tx: Tx) => Promise<void>) => o.db.transaction(fn);

  const retryAt = (attempts: number) => new Date(Date.now() + Math.min(BACKOFF_MS * 2 ** (attempts - 1), MAX_BACKOFF_MS));

  async function unknown({ reply, lease }: ClaimedReply, error: string): Promise<void> {
    await write((tx) => o.outbox.unknown(tx, lease, error));
    o.log.error({ reply: reply.id, session: reply.sessionId, error }, "cannot tell whether a reply was posted; not sending it again");
  }

  async function failed({ reply, lease }: ClaimedReply, error: string): Promise<void> {
    await write((tx) => o.outbox.fail(tx, lease, { error }));
    o.log.error({ reply: reply.id, session: reply.sessionId, error }, "reply not sent");
  }

  async function sent({ reply, lease }: ClaimedReply, sender: ReplySender, receipt: Receipt): Promise<void> {
    const keys = o.sessions ? sender.sessionKeys(reply, receipt) : [];
    const notBound = (key: string) => (err: unknown) => o.log.warn({ err, reply: reply.id, key }, "thread not bound to the reply's session");
    const bind = (tx: Tx, key: string) => o.sessions!.bind(tx, reply.sessionId, key);
    // With the receipt, so that a passing failure leaves the reply to be claimed and bound again. On the last attempt
    // the receipt goes first: a bind that always fails must not undo it for ever.
    const together = reply.attempts < MAX_ATTEMPTS;
    await write(async (tx) => {
      await o.outbox.sent(tx, lease, receipt);
      for (const key of together ? keys : []) {
        await bind(tx, key).catch((err: unknown) => {
          if (!(err instanceof KeyTaken)) throw err;
          notBound(key)(err);
        });
      }
    });
    for (const key of together ? [] : keys) await write((tx) => bind(tx, key)).catch(notBound(key));
  }

  async function deliver(c: ClaimedReply, sender: ReplySender, lane: string, stopped: () => boolean): Promise<void> {
    const { reply, lease } = c;
    /** Nothing posted, and no fault of the reply's: the claim does not count. */
    const release = (at: number, error?: string) => write((tx) => o.outbox.release(tx, lease, { retryAt: new Date(at), ...(error !== undefined && { error }) }));
    const rateLimited = (e: SendError, giveUp: typeof failed) => {
      held.set(lane, Date.now() + e.retryAfterMs);
      o.log.warn({ reply: reply.id, lane, retryAfterMs: e.retryAfterMs, error: e.message }, "reply rate limited");
      if (Date.now() - reply.createdAt.getTime() > MAX_RATE_LIMITED_AGE_MS) return giveUp(c, `still rate limited a day after it was written: ${e.message}`);
      return release(Date.now() + e.retryAfterMs, e.message);
    };
    const again = (error: string) => write((tx) => o.outbox.fail(tx, lease, { error, retryAt: retryAt(reply.attempts) }));
    const renew = () => write((tx) => o.outbox.renew(tx, lease, leaseMs));
    if (stopped()) return release(Date.now());
    const until = held.get(lane) ?? 0;
    if (until > Date.now()) return release(until, "channel rate limited");

    if (c.maybeSent) {
      let found: Receipt | "unsure" | undefined;
      try {
        found = await sender.find(reply, async () => {
          if (stopped()) throw new Stopping();
          await renew();
        });
      } catch (err) {
        if (err instanceof Stopping) return release(Date.now());
        if (!(err instanceof SendError)) throw err;
        if (err.outcome === "rate_limited") return rateLimited(err, unknown);
        if (err.outcome === "rejected" || reply.attempts >= MAX_ATTEMPTS) return unknown(c, err.message);
        return again(err.message);
      }
      if (found === "unsure") return unknown(c, "too many messages to search for the marker");
      if (found) return sent(c, sender, found);
    }
    if (reply.attempts > MAX_ATTEMPTS) return failed(c, `gave up after ${MAX_ATTEMPTS} attempts: ${reply.error ?? "no outcome"}`);

    const slot = Math.max(Date.now(), next.get(lane) ?? 0);
    next.set(lane, slot + gap);
    if (slot > Date.now()) await delay(slot - Date.now());
    if (stopped()) return release(Date.now());
    await renew();
    let receipt: Receipt;
    try {
      receipt = await sender.send(reply);
    } catch (err) {
      const e = err instanceof SendError ? err : new SendError((err as Error).message, "unsure");
      if (e.outcome === "rejected") return failed(c, e.message);
      if (e.outcome === "rate_limited") return rateLimited(e, failed);
      if (e.outcome === "retry") return reply.attempts < MAX_ATTEMPTS ? again(e.message) : failed(c, e.message);
      // The lease is left to lapse: the next claim searches for the marker first.
      o.log.warn({ reply: reply.id, error: e.message }, "reply may or may not have been posted");
      return;
    }
    await sent(c, sender, receipt);
  }

  async function one(c: ClaimedReply, stopped: () => boolean): Promise<void> {
    try {
      const sender = o.senders[c.reply.target.kind];
      if (!sender) {
        // A newer version's platform, during a rollout.
        const error = `no sender for ${c.reply.target.kind}`;
        if (c.reply.attempts < MAX_ATTEMPTS) return await write((tx) => o.outbox.fail(tx, c.lease, { error, retryAt: retryAt(c.reply.attempts) }));
        return await (c.maybeSent ? unknown(c, error) : failed(c, error));
      }
      let lane: string;
      try {
        lane = sender.lane(c.reply);
      } catch (err) {
        return await failed(c, (err as Error).message);
      }
      await deliver(c, sender, lane, stopped);
    } catch (err) {
      // Another worker's now, or the outcome could not be written: the lease lapses and the next claim looks first.
      if (err instanceof LeaseLost) o.log.warn({ reply: c.reply.id }, err.message);
      else o.log.error({ err, reply: c.reply.id }, "reply delivery failed");
    }
  }

  return {
    async tick(stopped = () => false) {
      const limit = CONCURRENCY - running.size;
      const claimed = limit > 0 ? await o.db.transaction((tx) => o.outbox.claim(tx, { holder: o.holder, ttlMs: leaseMs, limit, onePerChannel: true })) : [];
      // Not awaited: a slow channel holds up no other.
      const started = claimed.map((c) => {
        const p = one(c, stopped).finally(() => running.delete(p));
        running.add(p);
        return p;
      });
      return { done: Promise.all(started) };
    },
    idle: () => Promise.all(running),
  };
}

/** Delivers until stopped. */
export function startDelivery(o: DeliveryOptions): { wake(): void; stop(timeoutMs: number): Promise<boolean> } {
  const delivery = replyDelivery(o);
  const poller = poll("reply delivery", POLL_MS, async (stopped) => void (await delivery.tick(stopped)), o.log);
  let stopping = false;
  /** One claim of `wake` at a time, and one more for what was written meanwhile. */
  let waking = false;
  let again = false;
  const wake = async () => {
    if (waking) return void (again = true);
    waking = true;
    do {
      again = false;
      // A failure is the poller's to log.
      await delivery.tick(() => stopping).catch(() => {});
    } while (again && !stopping);
    waking = false;
  };
  return {
    /** Claims now, for a reply just written: the next poll is up to a second away. */
    wake() {
      if (!stopping) void wake();
    },
    /** False when something is still being delivered after `timeoutMs`: its lease lapses. */
    stop(timeoutMs) {
      stopping = true;
      const ended = poller.stop().then(() => delivery.idle()).then(() => true);
      return Promise.race([ended, delay(timeoutMs, false, { ref: false })]);
    },
  };
}
