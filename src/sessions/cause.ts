import { AsyncLocalStorage } from "node:async_hooks";

/** What a person or an alert asked for, as all that is done for it carries it (docs/design/033-session-log.md §8). */
export interface Cause {
  /** The session keys it was asked under: a thread, and an alert's firing. */
  keys: string[];
  /** When it arrived, in ISO form. An event that Moose makes from another has the first one's. */
  at: string;
  /** The inbox event being handled. `key` is unique for good. */
  event?: { id: string; key: string };
}

export const cause = new AsyncLocalStorage<Cause>();
