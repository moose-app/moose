import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { LeaseLost, type Transactor, type Tx } from "../store/index.js";
import type { ClaimedReply, Receipt, ReplyOutbox } from "../store/replies.js";
import type { Sessions } from "../store/sessions.js";
import { SendError, type ReplySender } from "./sender.js";

// The reply delivery worker (docs/design/019 §1): claims replies and posts each at most once. Not the routines'
// report delivery (src/outbox/).

/** Longer than any one Slack call, so a lapsed lease means its post has ended. */
const LEASE_MS = 60_000;
const BATCH = 20;
/** Slack takes about one message per second per channel. Per Pod; a 429 holds the channel as long as Slack says. */
const LANE_GAP_MS = 1000;
const MAX_ATTEMPTS = 20;
const BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 10 * 60_000;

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

export function replyDelivery(o: DeliveryOptions): (stopped?: () => boolean) => Promise<void> {
  const leaseMs = o.leaseMs ?? LEASE_MS;
  const gap = o.laneGapMs ?? LANE_GAP_MS;
  /** Each lane's next free slot, and the end of a rate limit's hold. */
  const next = new Map<string, number>();
  const held = new Map<string, number>();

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
    await write(async (tx) => {
      await o.outbox.sent(tx, lease, receipt);
      for (const key of o.sessions ? sender.sessionKeys(reply, receipt) : []) {
        // A refusal (the thread is another session's) keeps the receipt.
        await o.sessions!.bind(tx, reply.sessionId, key).catch((err: unknown) => o.log.warn({ err, reply: reply.id, key }, "thread not bound to the reply's session"));
      }
    });
  }

  async function deliver(c: ClaimedReply, sender: ReplySender, lane: string, stopped: () => boolean): Promise<void> {
    const { reply, lease } = c;
    // Not attempted: certainly not posted.
    const putBack = (at: number, error: string) => write((tx) => o.outbox.fail(tx, lease, { error, retryAt: new Date(at) }));
    if (stopped()) return putBack(Date.now(), "shutting down");
    const until = held.get(lane) ?? 0;
    if (until > Date.now()) return putBack(until, "channel rate limited");

    if (c.maybeSent) {
      let found: Receipt | "unsure" | undefined;
      try {
        found = await sender.find(reply);
      } catch (err) {
        const { message, outcome, retryAfterMs } = err as SendError;
        if (outcome === "rejected" || reply.attempts >= MAX_ATTEMPTS) return unknown(c, message);
        return putBack(Math.max(retryAt(reply.attempts).getTime(), Date.now() + retryAfterMs), message);
      }
      if (found === "unsure") return unknown(c, "too many messages to search for the marker");
      if (found) return sent(c, sender, found);
    }
    if (reply.attempts > MAX_ATTEMPTS) return failed(c, `gave up after ${MAX_ATTEMPTS} attempts: ${reply.error ?? "no outcome"}`);

    const slot = Math.max(Date.now(), next.get(lane) ?? 0);
    next.set(lane, slot + gap);
    if (slot > Date.now()) await delay(slot - Date.now());
    if (stopped()) return putBack(Date.now(), "shutting down");
    await write((tx) => o.outbox.renew(tx, lease, leaseMs));
    let receipt: Receipt;
    try {
      receipt = await sender.send(reply);
    } catch (err) {
      const e = err instanceof SendError ? err : new SendError((err as Error).message, "unsure");
      if (e.outcome === "rejected") return failed(c, e.message);
      if (e.outcome === "rate_limited") {
        held.set(lane, Date.now() + e.retryAfterMs);
        return putBack(Date.now() + e.retryAfterMs, e.message);
      }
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

  /** One claim: replies of different channels go in parallel, of one channel in order. */
  return async (stopped = () => false) => {
    const claimed = await o.db.transaction((tx) => o.outbox.claim(tx, { holder: o.holder, ttlMs: leaseMs, limit: BATCH }));
    const channels = new Map<string, ClaimedReply[]>();
    for (const c of claimed) {
      const channel = `${c.reply.target.kind}:${String(c.reply.target.channel)}`;
      channels.set(channel, [...(channels.get(channel) ?? []), c]);
    }
    await Promise.all(
      [...channels.values()].map(async (replies) => {
        for (const c of replies) await one(c, stopped);
      }),
    );
  };
}
