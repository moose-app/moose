import { AsyncLocalStorage } from "node:async_hooks";
import type { WaitFor } from "../agent/parts.js";

/** What a person or an alert asked for, as all that is done for it carries it (docs/design/033-session-log.md §8). */
export interface Cause {
  /** The session keys it was asked under: a thread, and an alert's firing. */
  keys: string[];
  /** When it arrived, in ISO form. An event that Moose makes from another has the first one's. */
  at: string;
  /** The person who asked; null: an event started it, such as an alert. Undefined when that is not known. */
  by?: string | null | undefined;
  /**
   * Asked on its own, in the flow of somebody else's request: a comment on a merge request that Moose opened. A stop of
   * that flow leaves it.
   */
  own?: true;
  /**
   * The inbox event being handled. `key` is unique for good, and the first one's for one in which a run goes on that has
   * waited (`woken`).
   */
  event?: { id: string; key: string; woken?: true };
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

/**
 * The id of the flow that is being handled: its first event's (docs/design/034-platform-boundaries.md §4), or a random one
 * for a review of new commits, for which no event is stored. Apart from `cause`, which work may drop or replace while
 * its flow stays. Undefined: nothing is being handled, so an event stored now starts a flow. Null: what is handled has
 * none, and neither gets what it stores. For no model and nobody outside.
 */
export const flow = new AsyncLocalStorage<string | null>();

/** Runs `work` in the flow of a stored record: an event, a job, an action, a timer. What it stores takes that id. */
export const inFlow = <T>(of: { flowId?: string | null | undefined }, work: () => T): T => flow.run(of.flowId ?? null, work);

/** On each log line and span. */
export function flowAttribute(): { "moose.flow_id"?: string } {
  const id = flow.getStore();
  return id ? { "moose.flow_id": id } : {};
}

/** What was asked is not to be worked on any more: its session's content was deleted since, or a person stopped it. */
export class Withdrawn extends Error {
  constructor(readonly why: "erased" | "cancelled") {
    super(why === "erased" ? "the session's content was deleted after this was asked" : "a person stopped this");
    this.name = "Withdrawn";
  }
}

/** The run waits, and goes on in an event of its own: what is being handled is done, without an answer. */
export class Waiting extends Error {
  constructor(
    readonly run: string,
    /** What for; empty once that has ended. */
    readonly waits: readonly WaitFor[],
    /** What did not load, so that it could not go on. */
    readonly missing: readonly string[],
    /** It is given up then. */
    readonly until: Date,
    /** That this is missing was said already. */
    readonly told = false,
  ) {
    super("the run waits");
    this.name = "Waiting";
  }
}
