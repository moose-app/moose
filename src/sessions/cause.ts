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

/**
 * For work that the event being handled sets off only once: handled again, it would not bring it back. So the work names
 * no event, and a Pod that stops ends it with what it has by then.
 */
export function withoutEvent<T>(work: () => Promise<T>): Promise<T> {
  const by = cause.getStore();
  if (!by?.event) return work();
  const { event: _event, ...rest } = by;
  return cause.run(rest, work);
}

/** What was asked has been deleted with its session: it is not to be worked on. */
export class SessionErased extends Error {
  constructor() {
    super("the session's content was deleted after this was asked");
    this.name = "SessionErased";
  }
}
