import type { Transactor, Tx } from "./index.js";

// Write controls (docs/design/019 §1): whether Moose may write right now. Code asks in the transaction that
// proposes, approves or claims; a model never stops or resumes. Records are only added.

/** `actions` stops production actions; `writes` stops those and every other write (push, merge request, ticket, KB). */
export type StopLevel = "actions" | "writes";

/**
 * What a stop covers; `{}` is everything. Every set field must be the target's value, or one the target does not name:
 * an unknown service is not taken to be another one.
 */
export interface Scope {
  cluster?: string;
  service?: string;
  actionType?: string;
}

/** A production action names its cluster and type. */
export type WriteTarget =
  | { kind: "action"; cluster: string; actionType: string; service?: string }
  | { kind: "write"; cluster?: string; service?: string; actionType?: string };

export type WriteDecision = { allowed: true } | { allowed: false; by: "stop" | "unavailable"; reason: string };

export interface WriteControls {
  /**
   * With `since` (when an action was approved), a stop set after it blocks even if resumed since: an approval does not
   * survive a stop.
   */
  check(tx: Tx, target: WriteTarget, since?: Date): Promise<WriteDecision>;
  /** Returns the stop's id. */
  stop(tx: Tx, o: { level: StopLevel; scope: Scope; actor: string; reason: string }): Promise<string>;
  /** Ends a stop; who may, and who must confirm, is the caller's rule. An unknown or ended stop: an error. */
  resume(tx: Tx, o: { stopId: string; actor: string; reason: string }): Promise<void>;
}

/** `check` in its own transaction, failing closed: whatever goes wrong, the write is not allowed. */
export async function checkWrite(db: Transactor, controls: WriteControls, target: WriteTarget, since?: Date): Promise<WriteDecision> {
  try {
    return await db.transaction((tx) => controls.check(tx, target, since));
  } catch (err) {
    return { allowed: false, by: "unavailable", reason: `cannot read the write controls: ${(err as Error).message}` };
  }
}
