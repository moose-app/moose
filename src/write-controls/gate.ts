import type { Logger } from "pino";
import { inboxRun } from "../inbox/context.js";
import type { JiraApi } from "../integrations/jira.js";
import type { OnyxClient } from "../integrations/onyx.js";
import { Withdrawn } from "../sessions/cause.js";
import type { Transactor } from "../store/index.js";
import type { Tx } from "../store/index.js";
import { checkWrite, covers, type Freeze, type WriteControls, type WriteDecision, type WriteTarget } from "../store/write-controls.js";

// The writes Moose does today, behind the `writes` level: each asks right before it happens.

/** A write that did not happen; its message is for the person who asked. */
export class WriteRefused extends Error {
  constructor(
    readonly reason: string,
    message = `I did not write that: ${reason}.`,
    readonly by: Extract<WriteDecision, { allowed: false }>["by"] = "stop",
  ) {
    super(message);
    this.name = "WriteRefused";
  }
}

/** A stop or a freeze, not an unreadable control store, which is a fault to alert on. */
export const isDeliberate = (err: unknown): err is WriteRefused => err instanceof WriteRefused && err.by !== "unavailable";

/** The action types of these writes; a job's is `code`. */
export const WRITE_TYPES = ["kb", "ticket", "page"] as const;
/** Checked as writes alone, which a `stop actions` does not cover. */
export const WRITE_ONLY = [...WRITE_TYPES, "code", "create_ticket"] as const;

/** Throws WriteRefused unless a write of this kind may happen now, Withdrawn when a person cancelled what asks for it. */
export type WriteGate = (actionType: (typeof WRITE_TYPES)[number]) => Promise<void>;

/** `withdrawn`: whether what is being handled is still asked for (`SessionLog.noLongerAsked`). */
export function createGate(db: Transactor, controls: WriteControls, log: Pick<Logger, "warn">, withdrawn?: () => Promise<Withdrawn["why"] | undefined>): WriteGate {
  return async (actionType) => {
    const d = await checkWrite(db, controls, { kind: "write", actionType });
    if (d.allowed) {
      if ((await withdrawn?.()) === "cancelled") throw new Withdrawn("cancelled");
      const run = inboxRun.getStore();
      if (run) run.wrote = true;
      return;
    }
    log.warn({ actionType, by: d.by, reason: d.reason }, "write refused");
    // The database's own error text stays in the log.
    throw new WriteRefused(d.by === "unavailable" ? "I cannot check whether writes are stopped" : d.reason, undefined, d.by);
  };
}

const JOB: WriteTarget = { kind: "write", actionType: "code" };

/**
 * Whether a runner may be handed a job, of any kind: each ends in code or a comment. A `writes` stop holds
 * it, and so does a freeze, unlike other writes. Ask in the claim's transaction, so a stop waits for it.
 */
export const createJobGate =
  (controls: WriteControls, freezes: readonly Freeze[]) =>
  async (tx: Tx): Promise<boolean> => {
    if (!(await controls.check(tx, JOB)).allowed) return false;
    const now = new Date();
    return !freezes.some((f) => f.start <= now && now < f.end && covers(f.scope, JOB));
  };

export const gateOnyx = (c: OnyxClient, gate: WriteGate): OnyxClient => ({
  upsert: async (doc) => (await gate("kb"), c.upsert(doc)),
  delete: async (id) => (await gate("kb"), c.delete(id)),
  search: (...args) => c.search(...args),
});

export const gateJira = (c: JiraApi, gate: WriteGate): JiraApi => ({
  findOpen: (...args) => c.findOpen(...args),
  findByLabel: (...args) => c.findByLabel(...args),
  issue: (id) => c.issue(id),
  me: () => c.me(),
  comments: (...args) => c.comments(...args),
  create: async (issue) => (await gate("ticket"), c.create(issue)),
  comment: async (...args) => (await gate("ticket"), c.comment(...args)),
});

/** For an HTTP client that takes its `fetch`: reads pass, anything else is a write. */
export const gateFetch =
  (gate: WriteGate, actionType: Parameters<WriteGate>[0], next: typeof fetch = fetch): typeof fetch =>
  async (input, init) => {
    if ((init?.method ?? "GET").toUpperCase() !== "GET") await gate(actionType);
    return next(input, init);
  };
