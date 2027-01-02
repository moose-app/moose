import type { Json, Tx } from "./index.js";

// Timers (docs/design/019 §1): do something in a session later. Firing and what it does are one transaction.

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
  /** What handles it (src/timers/index.ts). */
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
  /** The timer of this key, whatever its state. */
  find(tx: Tx, key: string): Promise<Timer | undefined>;
  /** True if it was pending. */
  cancel(tx: Tx, id: string): Promise<boolean>;
  /**
   * Takes up to `limit` due timers, earliest first, marking each `fired`, or `expired` past TIMER_EXPIRY_MS. Do what they
   * were for in the same transaction: then it is done exactly once, across replicas. `only`: those
   * of these purposes, but for some ids; the others stay pending, for a Pod that handles them.
   */
  fire(tx: Tx, limit: number, only?: { purposes: string[]; except: string[] }): Promise<Timer[]>;
  /** Pending timers by due time, of one session or all. */
  pending(tx: Tx, sessionId?: string): Promise<Timer[]>;
}
