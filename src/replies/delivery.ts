import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { poll } from "../db/poll.js";
import { inboxRun } from "../inbox/context.js";
import { cause, flow, inFlow } from "../sessions/cause.js";
import { LeaseLost, type Transactor, type Tx } from "../store/index.js";
import type { ChannelRoom, ClaimedReply, Receipt, ReplyOutbox } from "../store/replies.js";
import { KeyTaken, type Sessions } from "../store/sessions.js";
import { SendError, type ReplySender } from "./sender.js";

// The reply delivery worker (docs/design/019 §1): claims replies and posts each at most once. Not the routines'
// report delivery (src/outbox/).

/** Longer than any one Slack call, so a lapsed lease means its post has ended. */
const LEASE_MS = 60_000;
/** Replies being delivered at once, each with its token: none holds a slot waiting for one. */
const CONCURRENCY = 50;
const POLL_MS = 1000;
/**
 * Slack takes about one message per second per channel, short bursts aside: each channel has a bucket of LANE_BURST
 * posts, refilled one per LANE_GAP_MS, and a reply is claimed only when it has a token. Per Pod; a 429 holds the
 * channel as long as Slack says.
 */
const LANE_GAP_MS = 1000;
/** Also a channel's replies in flight at once, across Pods, each of another thread. */
const LANE_BURST = 10;
const MAX_ATTEMPTS = 20;
const BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 10 * 60_000;
/** How soon a reply that a stop holds is tried again, for as long as the stop lasts. */
const HELD_MS = 30_000;
/** Rate limits do not count as attempts, so age ends them, counted from the last stop: a day-old reply is stale. */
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
  heldMs?: number;
  laneBurst?: number;
}

class Stopping extends Error {}

export interface Delivery {
  /** Claims and starts delivering; `done` resolves when what this call started has ended. */
  tick(stopped?: () => boolean): Promise<{ done: Promise<unknown> }>;
  /** Resolves when nothing is being claimed or delivered. */
  idle(): Promise<unknown>;
  /** When the first channel the last claim found or left with no token gets one. */
  nextToken(): number | undefined;
}

/** `delivered` runs as each claimed reply is dealt with: the next of its thread or channel can be claimed then. */
export function replyDelivery(o: DeliveryOptions, delivered?: () => void): Delivery {
  const leaseMs = o.leaseMs ?? LEASE_MS;
  const gap = o.laneGapMs ?? LANE_GAP_MS;
  const burst = o.laneBurst ?? LANE_BURST;
  /** By channel: when its bucket is full again, and the end of a rate limit's hold. */
  const lanes = new Map<string, { kind: string; channel: string; full: number; held: number }>();
  const running = new Set<Promise<void>>();
  let due: number | undefined;
  /** One claim at a time, so that no two count the same tokens. */
  let claiming: Promise<unknown> = Promise.resolve();

  function laneOf({ target }: ClaimedReply["reply"]) {
    const channel = String(target.channel);
    const key = JSON.stringify([target.kind, channel]);
    let lane = lanes.get(key);
    if (!lane) lanes.set(key, (lane = { kind: target.kind, channel, full: 0, held: 0 }));
    return lane;
  }

  /** The posts a channel may make now. */
  function tokens({ full, held }: { full: number; held: number }): number {
    const now = Date.now();
    if (held > now) return 0;
    return full <= now ? burst : Math.max(0, burst - Math.ceil((full - now) / gap));
  }

  async function claim(limit: number): Promise<ClaimedReply[]> {
    const start = Date.now();
    const room: ChannelRoom[] = [];
    for (const [key, lane] of lanes) {
      const max = tokens(lane);
      if (max < burst) room.push({ kind: lane.kind, channel: lane.channel, max });
      else lanes.delete(key);
    }
    const claimed = await o.db.transaction((tx) => o.outbox.claim(tx, { holder: o.holder, ttlMs: leaseMs, limit, perChannel: burst, room }));
    for (const c of claimed) {
      const lane = laneOf(c.reply);
      // Held since `room` was counted: this reply is released unposted, and takes no token.
      if (lane.held <= Date.now()) lane.full = Math.max(lane.full, Date.now()) + gap;
    }
    // From `start`: a token that came while the claim ran was not offered to it.
    const waits = [...lanes.values()].map((l) => Math.max(l.held, l.full - (burst - 1) * gap)).filter((at) => at > start);
    due = waits.length ? Math.min(...waits) : undefined;
    return claimed;
  }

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

  async function deliver(c: ClaimedReply, sender: ReplySender, name: string, stopped: () => boolean): Promise<void> {
    const { reply, lease } = c;
    // Looked up at each use: a claim drops a full lane, also one whose reply is still being delivered.
    const lane = () => laneOf(reply);
    /** Nothing posted, and no fault of the reply's: the claim does not count. */
    const release = (at: number, error?: string) => write((tx) => o.outbox.release(tx, lease, { retryAt: new Date(at), ...(error !== undefined && { error }) }));
    const rateLimited = (e: SendError, giveUp: typeof failed) => {
      const limited = lane();
      const until = Math.max(limited.held, Date.now() + e.retryAfterMs);
      limited.held = until;
      // One post when the hold ends, then the sustained rate: no burst.
      limited.full = until + (burst - 1) * gap;
      o.log.warn({ reply: reply.id, lane: name, retryAfterMs: e.retryAfterMs, error: e.message }, "reply rate limited");
      if (Date.now() - (reply.heldAt ?? reply.createdAt).getTime() > MAX_RATE_LIMITED_AGE_MS) return giveUp(c, `still rate limited a day after it was written: ${e.message}`);
      return release(until, e.message);
    };
    const again = (error: string) => write((tx) => o.outbox.fail(tx, lease, { error, retryAt: retryAt(reply.attempts) }));
    const renew = () => write((tx) => o.outbox.renew(tx, lease, leaseMs));
    if (stopped()) return release(Date.now());
    // Another reply of this claim may have been rate limited already.
    if (lane().held > Date.now()) return release(lane().held, "channel rate limited");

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

    if (stopped()) return release(Date.now());
    // Another post of this claim, or the marker search, may have been rate limited meanwhile.
    if (lane().held > Date.now()) return release(lane().held, "channel rate limited");
    await renew();
    let receipt: Receipt;
    try {
      receipt = await sender.send(reply);
    } catch (err) {
      const e = err instanceof SendError ? err : new SendError((err as Error).message, "unsure");
      if (e.outcome === "rejected") return failed(c, e.message);
      if (e.outcome === "rate_limited") return rateLimited(e, failed);
      if (e.outcome === "held") {
        // The whole channel waits, so that its oldest reply goes first afterwards.
        const until = (lane().held = Math.max(lane().held, Date.now() + (o.heldMs ?? HELD_MS)));
        return write((tx) => o.outbox.release(tx, lease, { retryAt: new Date(until), error: e.message, held: true }));
      }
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
      let name: string;
      try {
        name = sender.lane(c.reply);
      } catch (err) {
        return await failed(c, (err as Error).message);
      }
      await deliver(c, sender, name, stopped);
    } catch (err) {
      // Another worker's now, or the outcome could not be written: the lease lapses and the next claim looks first.
      if (err instanceof LeaseLost) o.log.warn({ reply: c.reply.id }, err.message);
      else o.log.error({ err, reply: c.reply.id }, "reply delivery failed");
    }
  }

  return {
    async tick(stopped = () => false) {
      const next = claiming.then(async () => {
        const limit = CONCURRENCY - running.size;
        // With every slot taken, `delivered` brings the next claim.
        if (limit <= 0) due = undefined;
        const claimed = limit > 0 ? await claim(limit) : [];
        // Not awaited: a slow channel holds up no other.
        return claimed.map((c) => {
          const p = inFlow(c, () => one(c, stopped)).finally(() => {
            running.delete(p);
            delivered?.();
          });
          running.add(p);
          return p;
        });
      });
      claiming = next.catch(() => {});
      const started = await next;
      return { done: Promise.all(started) };
    },
    idle: () => claiming.then(() => Promise.all(running)),
    nextToken: () => due,
  };
}

/** Delivers until stopped. */
export function startDelivery(o: DeliveryOptions): { wake(): void; stop(timeoutMs: number): Promise<boolean> } {
  const delivery = replyDelivery(o, () => wake());
  let stopping = false;
  /** Claims again when a channel out of tokens gets one: the next poll may be a second later. */
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(timer);
    const at = delivery.nextToken();
    if (at !== undefined && !stopping) timer = setTimeout(() => wake(), Math.max(1, at - Date.now())).unref();
  };
  const tick = async (stopped: () => boolean) => {
    await delivery.tick(stopped);
    arm();
  };
  const poller = poll("reply delivery", POLL_MS, tick, o.log);
  const wake = () => {
    // It goes on for others: not in the flow of whoever wakes it, nor for what that one handles.
    if (!stopping) inboxRun.exit(() => cause.exit(() => flow.exit(() => void claim())));
  };
  /** One claim of `wake` at a time, and one more for what was written meanwhile. */
  let waking = false;
  let again = false;
  const claim = async () => {
    if (waking) return void (again = true);
    waking = true;
    do {
      again = false;
      // A failure is the poller's to log.
      await tick(() => stopping).catch(() => {});
    } while (again && !stopping);
    waking = false;
  };
  return {
    /** Claims now, for a reply just written: the next poll is up to a second away. */
    wake,
    /** False when something is still being delivered after `timeoutMs`: its lease lapses. */
    stop(timeoutMs) {
      stopping = true;
      clearTimeout(timer);
      const ended = poller
        .stop()
        .then(() => delivery.idle())
        .then(() => true);
      return Promise.race([ended, delay(timeoutMs, false, { ref: false })]);
    },
  };
}
