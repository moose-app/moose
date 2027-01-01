import type { Logger } from "pino";
import { poll, type Poller } from "../db/poll.js";
import { inFlow } from "../sessions/cause.js";
import type { Transactor, Tx } from "../store/index.js";
import type { Inbox } from "../store/inbox.js";
import type { NewTimer, Timers } from "../store/timers.js";

// Waking sessions later (docs/design/019 §1).

export const MIN_TIMER_MS = 5 * 60_000;
export const MAX_TIMER_MS = 14 * 24 * 3_600_000;
/** Allows for the time between a caller computing `dueAt` and this check. */
const TOLERANCE_MS = 1000;
/** A timer fires at most this long after it is due, well within 30 s. */
const POLL_MS = 10_000;
const BATCH = 100;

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

export interface FireOptions {
  db: Transactor;
  timers: Timers;
  inbox: Pick<Inbox, "add">;
  log: Pick<Logger, "info" | "warn" | "error">;
}

/** Fires everything due: each batch's marks and inbox events commit together, so a timer wakes its session once. */
export async function fireDueTimers(o: FireOptions, stopped: () => boolean = () => false): Promise<void> {
  let taken: number;
  do {
    const due = await o.db.transaction(async (tx) => {
      const due = await o.timers.fire(tx, BATCH);
      for (const t of due) {
        if (t.state !== "fired") continue;
        await inFlow(t, () => o.inbox.add(tx, {
          source: "timer",
          dedupeKey: t.id,
          sessionId: t.sessionId,
          kind: "timer",
          payload: { timerId: t.id, key: t.key, purpose: t.purpose, data: t.data, dueAt: t.dueAt.toISOString() },
        }));
      }
      return due;
    });
    for (const t of due) if (t.state === "expired") o.log.warn({ timer: t.id, session: t.sessionId, dueAt: t.dueAt }, "timer expired: found too late to fire");
    taken = due.length;
  } while (taken === BATCH && !stopped());
}

export const createTimerWorker = (o: FireOptions): Poller => poll("timers", POLL_MS, (stopped) => fireDueTimers(o, stopped), o.log);
