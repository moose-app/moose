import type { Transactor, Tx } from "./index.js";

// Write controls (docs/design/019 §1, docs/write-controls.md): whether Moose may write right now. Code asks in the
// transaction that proposes, approves or claims; a model never stops or resumes. Records are only added.

/** `actions` stops production actions; `writes` stops those and every other write (push, merge request, ticket, KB). */
export type StopLevel = "actions" | "writes";

/**
 * What a stop or a freeze covers; `{}` is everything. Every set field must be the target's value, or one the target does
 * not name: an unknown service is not taken to be another one.
 */
export interface Scope {
  cluster?: string;
  service?: string;
  actionType?: string;
}

/** A production action names its cluster and type; `actionId` is what a freeze exemption is given to. */
export type WriteTarget =
  | { kind: "action"; cluster: string; actionType: string; service?: string; actionId?: string }
  /** `production`: a production action that counts as a write for freezes, and that an `actions` stop holds too. */
  | { kind: "write"; cluster?: string; service?: string; actionType?: string; production?: boolean };

/** A change freeze, from configuration: production actions in its scope wait from `start` up to `end`. */
export interface Freeze {
  name: string;
  start: Date;
  end: Date;
  scope: Scope;
}

export type WriteDecision = { allowed: true } | { allowed: false; by: "stop" | "freeze" | "unavailable"; reason: string };

/** A stop nobody has ended, and who last asked to end it. */
export interface ActiveStop {
  id: string;
  level: StopLevel;
  scope: Scope;
  actor: string;
  reason: string;
  at: Date;
  resumeRequest?: { actor: string; reason: string; at: Date };
}

/** `resume` and `requestResume` on a stop that is unknown or already ended. */
export class NoActiveStop extends Error {
  constructor(id: string) {
    super(`no active stop ${id}`);
    this.name = "NoActiveStop";
  }
}

export interface WriteControls {
  /**
   * With `since` (when an action was approved, by the database's clock), a stop set after it blocks even if resumed
   * since: an approval does not survive a stop. A stop wins over a freeze exemption. A stop waits for every transaction
   * that has checked, so what was allowed before it has committed when it returns.
   */
  check(tx: Tx, target: WriteTarget, since?: Date): Promise<WriteDecision>;
  /** Returns the stop's id. */
  stop(tx: Tx, o: { level: StopLevel; scope: Scope; actor: string; reason: string }): Promise<string>;
  /** Ends a stop; who may, and who must confirm, is the caller's rule. An unknown or ended stop: NoActiveStop. */
  resume(tx: Tx, o: { stopId: string; actor: string; reason: string }): Promise<void>;
  /** Records who asks to end a stop that needs a second person. An unknown or ended stop: NoActiveStop. */
  requestResume(tx: Tx, o: { stopId: string; actor: string; reason: string }): Promise<void>;
  /** Oldest first. */
  active(tx: Tx): Promise<ActiveStop[]>;
  /** Lets one action run during freezes. An approver who is the requester: an error; who is on call is the caller's rule. */
  exempt(tx: Tx, o: { actionId: string; requester: string; approver: string; reason: string }): Promise<void>;
}

const FIELDS = ["cluster", "service", "actionType"] as const;

/** The action type `create_ticket` writes what `ticket` names, so a stop of either holds both. */
const written = (v: string): string => (v === "create_ticket" ? "ticket" : v);

/** Whether `scope` covers `target`, failing closed on what the target does not name. */
export const covers = (scope: Scope, target: Scope): boolean =>
  FIELDS.every((f) => {
    const [a, b] = [scope[f], target[f]];
    return a === undefined || b === undefined || (f === "actionType" ? written(a) === written(b) : a === b);
  });

export const describeScope = (scope: Scope): string =>
  FIELDS.flatMap((f) => (scope[f] === undefined ? [] : [`${f === "actionType" ? "action" : f}=${scope[f]}`])).join(" ") || "everything";

/** The decision, from the stops in force for this check and whether the action has an exemption. */
export function decide(
  stops: readonly { id: string; level: StopLevel; scope: Scope }[],
  freezes: readonly Freeze[],
  target: WriteTarget,
  exempted: boolean,
  now = new Date(),
): WriteDecision {
  const stop = stops.find((s) => (s.level === "writes" || target.kind === "action" || target.production) && covers(s.scope, target));
  if (stop) return { allowed: false, by: "stop", reason: `stopped: ${stop.level}, ${describeScope(stop.scope)} (stop ${stop.id})` };
  if (target.kind !== "action" || exempted) return { allowed: true };
  const freeze = freezes.find((f) => f.start <= now && now < f.end && covers(f.scope, target));
  if (!freeze) return { allowed: true };
  return { allowed: false, by: "freeze", reason: `change freeze "${freeze.name}" until ${freeze.end.toISOString()}` };
}

/** `check` in its own transaction, failing closed: whatever goes wrong, the write is not allowed. */
export async function checkWrite(db: Transactor, controls: WriteControls, target: WriteTarget, since?: Date): Promise<WriteDecision> {
  try {
    return await db.transaction((tx) => controls.check(tx, target, since));
  } catch (err) {
    return { allowed: false, by: "unavailable", reason: `cannot read the write controls: ${(err as Error).message}` };
  }
}
