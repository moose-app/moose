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
  /** Set for a mention's run: stores the work as an event with a lease of its own. */
  detach?: (work: Detached) => Promise<void>;
  /** Work started in the background; the event is done when it is. */
  pending: Set<Promise<unknown>>;
}

export const inboxRun = new AsyncLocalStorage<InboxRun>();
