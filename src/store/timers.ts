import type { Json, Tx } from "./index.js";

// Timers (docs/design/019 §1): wake a session later. Firing and the inbox event it causes are one transaction.

export const MAX_PENDING_TIMERS = 5;
/** A timer found this long after it was due is expired instead of fired. */
export const TIMER_EXPIRY_MS = 6 * 3_600_000;

export class TimerLimit extends Error {
  constructor(sessionId: string) {
    super(`session ${sessionId} already has ${MAX_PENDING_TIMERS} pending timers`);
    this.name = "TimerLimit";
  }
}

export interface NewTimer {
  sessionId: string;
  /** Unique for good: scheduling it again changes nothing. */
  key: string;
  /** How soon or far it may be is the caller's rule. */
  dueAt: Date;
  purpose: string;
  data: Json;
}

export interface Timer extends NewTimer {
  id: string;
  state: "pending" | "fired" | "expired" | "cancelled";
  /** The flow it was scheduled in, if any; its event's too. */
  flowId?: string;
}

export interface Timers {
  /** TimerLimit at MAX_PENDING_TIMERS pending in the session, concurrent calls included. */
  schedule(tx: Tx, timer: NewTimer): Promise<{ id: string; duplicate: boolean }>;
  /** True if it was pending. */
  cancel(tx: Tx, id: string): Promise<boolean>;
  /**
   * Takes up to `limit` due timers, earliest first, marking each `fired`, or `expired` past TIMER_EXPIRY_MS. Add the
   * inbox events in the same transaction: then each timer wakes its session exactly once, across replicas. `only`: those
   * of these purposes, but for some ids; the others stay pending, for a Pod that handles them.
   */
  fire(tx: Tx, limit: number, only?: { purposes: string[]; except: string[] }): Promise<Timer[]>;
  /** Pending timers by due time, of one session or all. */
  pending(tx: Tx, sessionId?: string): Promise<Timer[]>;
}
