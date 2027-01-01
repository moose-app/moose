import type { Logger } from "pino";
import { poll, type Poller } from "../db/poll.js";
import { passing, PermanentError, type Handler } from "../inbox/worker.js";
import { inFlow } from "../sessions/cause.js";
import { LeaseLost, type Json, type Transactor, type Tx } from "../store/index.js";
import type { NewTimer, Timer, Timers } from "../store/timers.js";

// Waking sessions later (docs/design/019 §1).

export const MIN_TIMER_MS = 5 * 60_000;
export const MAX_TIMER_MS = 14 * 24 * 3_600_000;
/** Allows for the time between a caller computing `dueAt` and this check. */
const TOLERANCE_MS = 1000;
/** A timer fires at most this long after it is due, well within 30 s. */
const POLL_MS = 10_000;

export class TimerOutOfRange extends Error {
  constructor() {
    super("a timer must be between 5 minutes and 14 days from now");
    this.name = "TimerOutOfRange";
  }
}

/** `Timers.schedule` within the allowed delay: what a request for a timer goes through. */
export async function scheduleTimer(timers: Timers, tx: Tx, timer: NewTimer): Promise<{ id: string; duplicate: boolean }> {
  const ms = timer.dueAt.getTime() - Date.now();
  if (ms >= MIN_TIMER_MS - TOLERANCE_MS && ms <= MAX_TIMER_MS + TOLERANCE_MS) return timers.schedule(tx, timer);
  // A retry of a call whose commit was lost arrives with less than the minimum left.
  const same = (await timers.pending(tx, timer.sessionId)).find((t) => t.key === timer.key);
  if (same) return { id: same.id, duplicate: true };
  throw new TimerOutOfRange();
}

/**
 * What a due timer does, in the transaction that marks it `fired`, or `expired` when it was found too late: both happen or
 * neither does. In the timer's flow. A function it returns is called once that has committed. One that throws leaves it
 * pending, and is tried again until the timer expires; if it throws then too, the timer is cancelled.
 */
export type TimerHandler = (tx: Tx, timer: Timer) => Promise<void | (() => void)>;
/** By `purpose`. A timer of another purpose stays pending, for a version that has its handler. */
export type TimerHandlers = Readonly<Record<string, TimerHandler>>;

const handlerOf = (handlers: TimerHandlers, purpose: string) => (Object.hasOwn(handlers, purpose) ? handlers[purpose] : undefined);

export interface FireOptions {
  db: Transactor;
  timers: Timers;
  handlers: TimerHandlers;
  log: Pick<Logger, "info" | "warn" | "error">;
}

/** Fires everything due, each in a transaction of its own: one whose handler fails holds back no other. */
export async function fireDueTimers(o: FireOptions, stopped: () => boolean = () => false): Promise<void> {
  const purposes = Object.keys(o.handlers);
  const failed: string[] = [];
  while (!stopped()) {
    let taken: Timer | undefined;
    let threw = false;
    try {
      const after = await o.db.transaction(async (tx) => {
        [taken] = await o.timers.fire(tx, 1, { purposes, except: failed });
        const t = taken;
        return t && inFlow(t, () => handlerOf(o.handlers, t.purpose)!(tx, t)).catch((err: unknown) => {
          threw = true;
          throw err;
        });
      });
      if (taken && after) inFlow(taken, after);
    } catch (err) {
      // No timer: the database did not answer.
      if (!taken) throw err;
      const { id, state } = taken;
      failed.push(id);
      // A commit that failed, or the database's own trouble, says nothing about the handler.
      if (state === "expired" && threw && !passing(err)) {
        await o.db.transaction((tx) => o.timers.cancel(tx, id));
        o.log.error({ err, timer: id, purpose: taken.purpose, session: taken.sessionId }, "timer not handled; given up, as it had expired");
        continue;
      }
      o.log.error({ err, timer: taken.id, purpose: taken.purpose, session: taken.sessionId }, "timer not handled; trying again");
      continue;
    }
    if (!taken) return;
    if (taken.state === "expired") o.log.warn({ timer: taken.id, session: taken.sessionId, dueAt: taken.dueAt }, "timer expired: found too late to fire");
  }
}

export const createTimerWorker = (o: FireOptions): Poller => poll("timers", POLL_MS, (stopped) => fireDueTimers(o, stopped), o.log);

/** The kind of the inbox event that a Pod of an older version makes of any timer that is due. */
export const TIMER_EVENT = "timer";

/** Handles those events as if the timer fired here. Those without a handler are given up, or they would hold back their session. */
export const firedElsewhere = (handlers: TimerHandlers): Handler => ({
  async run({ events, complete, signal }) {
    let unknown: string | undefined;
    const failed: unknown[] = [];
    for (const e of events) {
      const { timerId, key, purpose, data, dueAt } = e.payload as { timerId: string; key: string; purpose: string; data: Json; dueAt: string };
      const handle = handlerOf(handlers, purpose);
      if (!handle) {
        unknown ??= purpose;
        continue;
      }
      const t: Timer = { id: timerId, key, sessionId: e.sessionId, dueAt: new Date(dueAt), purpose, data, state: "fired", ...(e.flowId && { flowId: e.flowId }) };
      let after: void | (() => void);
      try {
        await complete([e], async (tx) => void (after = await handle(tx, t)));
        inFlow(e, () => after && after());
      } catch (err) {
        // These would fail the next one too.
        if (err instanceof LeaseLost || signal.aborted || passing(err)) throw err;
        failed.push(err);
      }
    }
    // First, as a PermanentError would give up the failed ones too.
    if (failed.length) throw failed[0];
    if (unknown !== undefined) throw new PermanentError(`no handler for timers of the purpose "${unknown}"`);
  },
});
