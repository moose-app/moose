import type { SessionLog } from "../sessions/log.js";
import type { Tx } from "../store/index.js";
import type { Action, AuditEvent, PgActions } from "./store.js";

/** Not where an action stands: a refused click, what waits, what an executor saw. */
const UNLOGGED: readonly AuditEvent[] = ["refused", "held", "recorded"];

/** Writes a step of an action: its audit row and, with the session log, its entry there. `approver` as for `audit`. */
export type WriteStep = (a: Action, event: AuditEvent, actor: string, detail?: string, approver?: string) => Promise<void>;

/**
 * For the steps of these actions in `tx`. Before their rows are locked: with the log it takes their sessions, and a
 * deletion takes those first. No entry for an action whose proposal is not in the log, or not any more.
 */
export async function stepsOf(tx: Tx, store: PgActions, log: SessionLog | undefined, ids: readonly string[]): Promise<WriteStep> {
  const write = ids.length ? await log?.holdActions(tx, ids) : undefined;
  return async (a, event, actor, detail, approver) => {
    await store.audit(tx, a, event, actor, detail, approver);
    if (UNLOGGED.includes(event)) return;
    const { id, type, cluster, namespace, name, createdAt } = a;
    await write?.({ id, event, actor, type, cluster, namespace, name, at: createdAt });
  };
}
