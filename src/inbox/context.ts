import { AsyncLocalStorage } from "node:async_hooks";
import type { Batch } from "./worker.js";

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
  /** Work started in the background; the event is done when it is. */
  pending: Set<Promise<unknown>>;
}

export const inboxRun = new AsyncLocalStorage<InboxRun>();
