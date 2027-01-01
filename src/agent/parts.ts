import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Json } from "../store/index.js";

// A run whose Pod was lost goes on in another one (docs/design/033-session-log.md §5). What its tools and its caller
// keep in memory has to come along: it is kept with each call's result in the session log, and given back.

/** Key of a tool result's `details` with what the tool needs of this call when the run goes on elsewhere. Kept as it is, redacted, so no secrets. */
export const KEPT = "mooseKept";

/** A call that has its result, from before the run's Pod was lost. */
export interface EarlierCall {
  name: string;
  /** The model's arguments. */
  args: unknown;
  isError: boolean;
  /** What the tool put under KEPT. */
  kept?: Json;
}

/** What a run's own tools are built from. */
export interface RunPart {
  softDeadline: number;
  /** In the order of the calls; none for a run that begins. */
  earlier?: readonly EarlierCall[];
  /** An id for a call of this run, the same when the call is made again after a lost Pod; undefined when the run does not go on. */
  runCall?: (toolCallId: string) => string | undefined;
  /** Set while a call of this run may wait (`waits`): by then the run is given up, whatever it waits for. */
  readonly waitUntil?: Date | undefined;
}

/** What a call can wait for. */
export interface WaitFor {
  kind: "timer" | "action" | "job";
  id: string;
  /** When a timer is due, in ISO form. */
  at?: string;
}

/** Key of a tool result's `details`: the call has no result yet, and waits for this. */
const WAITS = "mooseWaits";

/**
 * What a tool returns when its result comes later (docs/design/033-session-log.md §6). The run then stops, without a
 * process or a slot, and goes on once all that its calls wait for has ended. The call is made again then: it returns
 * its result, or waits again. So the tool is `repeatable`, and keys what it creates by `RunPart.runCall`.
 */
export const waits = (w: WaitFor) => ({ content: [], details: { [WAITS]: w } });

export const waitOf = (result: unknown): WaitFor | undefined => (result as { details?: { [WAITS]?: WaitFor } } | undefined)?.details?.[WAITS];

const REPEATABLE = Symbol("repeatable");

/**
 * Marks a tool whose call may be made again when nobody knows whether it ran: it only reads, or sees to it itself. With
 * `when`, only the calls for whose arguments that holds.
 */
export const repeatable = <T extends AgentTool<any>>(tool: T, when: (args: unknown) => boolean = () => true): T => Object.assign(tool, { [REPEATABLE]: when });

export const mayRepeat = (tool: object, args: unknown): boolean => (tool as { [REPEATABLE]?: (args: unknown) => boolean })[REPEATABLE]?.(args) ?? false;

const CONFIDENTIAL = Symbol("confidential");

/**
 * Marks a tool whose results may not leave the run but in its answer: once it was called, the run is refused every tool
 * that can carry text out (docs/design/036 §9).
 */
export const confidential = <T extends AgentTool<any>>(tool: T): T => Object.assign(tool, { [CONFIDENTIAL]: true });

export const isConfidential = (tool: object): boolean => CONFIDENTIAL in tool;

/** What a confidential tool puts under KEPT: a run that goes on elsewhere is known to hold its result, also where that tool is not offered any more. */
export const HELD = { confidential: true };
export const wasConfidential = ({ kept }: EarlierCall): boolean => !!kept && typeof kept === "object" && !Array.isArray(kept) && kept.confidential === true;
