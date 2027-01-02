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

/** What is for after the commit: the timer is done whatever comes of it. */
function afterwards(t: Timer, after: void | (() => void), log: FireOptions["log"]): void {
  try {
    if (after) inFlow(t, after);
  } catch (err) {
    log.error({ err, timer: t.id, purpose: t.purpose, session: t.sessionId }, "timer handled, but what follows its commit failed");
  }
}

/** Fires everything due, each in a transaction of its own: one whose handler fails holds back no other. */
export async function fireDueTimers(o: FireOptions, stopped: () => boolean = () => false): Promise<void> {
  const purposes = Object.keys(o.handlers);
  const failed: string[] = [];
  while (!stopped()) {
    let taken: Timer | undefined;
    let threw = false;
    let after: void | (() => void);
    try {
      after = await o.db.transaction(async (tx) => {
        [taken] = await o.timers.fire(tx, 1, { purposes, except: failed });
        const t = taken;
        return (
          t &&
          inFlow(t, () => handlerOf(o.handlers, t.purpose)!(tx, t)).catch((err: unknown) => {
            threw = true;
            throw err;
          })
        );
      });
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
    afterwards(taken, after, o.log);
    if (taken.state === "expired") o.log.warn({ timer: taken.id, session: taken.sessionId, dueAt: taken.dueAt }, "timer expired: found too late to fire");
  }
}

export const createTimerWorker = (o: FireOptions): Poller => poll("timers", POLL_MS, (stopped) => fireDueTimers(o, stopped), o.log);

/** The kind of the inbox event that a Pod of an older version makes of any timer that is due. */
export const TIMER_EVENT = "timer";

/**
 * Handles those events as if the timer fired here. Those without a handler are given up, or they would hold back their
 * session, once no other of the batch fails that another try may mend.
 */
export const firedElsewhere = (handlers: TimerHandlers, log: FireOptions["log"]): Handler => ({
  async run({ events, complete, signal }) {
    const failed: { says: string; err: unknown }[] = [];
    for (const e of events) {
      const { timerId, key, purpose, data, dueAt } = e.payload as { timerId: string; key: string; purpose: string; data: Json; dueAt: string };
      const t: Timer = { id: timerId, key, sessionId: e.sessionId, dueAt: new Date(dueAt), purpose, data, state: "fired", ...(e.flowId && { flowId: e.flowId }) };
      let after: void | (() => void) = undefined;
      try {
        const handle = handlerOf(handlers, purpose);
        if (!handle) throw new PermanentError(`no handler for timers of the purpose "${purpose}"`);
        await complete([e], async (tx) => void (after = await handle(tx, t)));
      } catch (err) {
        // These would fail the next one too.
        if (err instanceof LeaseLost || signal.aborted || passing(err)) throw err;
        log.warn({ err, event: e.id, timer: timerId, purpose, session: e.sessionId }, "timer of an older version's event not handled");
        failed.push({ says: `event ${e.id} (${purpose}): ${(err as Error | undefined)?.message ?? err}`, err });
        continue;
      }
      afterwards(t, after, log);
    }
    if (failed.length === 1) throw failed[0]!.err;
    // A PermanentError gives up all of them.
    const All = failed.every(({ err }) => err instanceof PermanentError) ? PermanentError : Error;
    if (failed.length) throw new All(failed.map((f) => f.says).join("; "), { cause: new AggregateError(failed.map((f) => f.err)) });
  },
});
