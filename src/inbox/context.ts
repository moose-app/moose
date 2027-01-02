import { AsyncLocalStorage } from "node:async_hooks";
import type { FollowUp } from "../triage/followup.js";
import type { TriageCommand } from "../triage/service.js";
import type { Batch } from "./worker.js";

export type Detached = { command: TriageCommand } | { followUp: FollowUp };

/** The inbox event being run, seen by what it calls: replies go to the reply outbox under keys made from it. */
export interface InboxRun {
  /** The event's dedupe key: the same when the event runs again after a lost Pod. */
  owner: string;
  team: string;
  signal: AbortSignal;
  write: Batch["write"];
  /** Replies so far, to number their keys. */
  replies: number;
  /** A write that failed: the event runs again. */
  failed?: unknown;
  /** It wrote to another system, or was about to: its reply, which says so, is given also after a stop. */
  wrote?: boolean;
  /** The run, by its id in the session log, whose answer the next reply is. */
  answers?: string | undefined;
  /** Set for a mention's run: stores the work as an event with a lease of its own. */
  detach?: (work: Detached) => Promise<void>;
  /** Work started in the background; the event is done when it is. */
  pending: Set<Promise<unknown>>;
}

export const inboxRun = new AsyncLocalStorage<InboxRun>();

/**
 * Work on an event stopped halfway: this Pod is going away, or a run of it cannot go on here. Nothing is posted and the
 * event is handled again, on the next Pod without counting as a try.
 */
export class Interrupted extends Error {
  constructor(why: string, options?: ErrorOptions) {
    super(`interrupted: ${why}`, options);
    this.name = "Interrupted";
  }
}
