import type { AgentTool } from "@earendil-works/pi-agent-core";
import { repeatable, waits, type RunPart } from "../agent/parts.js";
import type { Transactor } from "../store/index.js";
import type { Timers } from "../store/timers.js";
import { MIN_TIMER_MS, scheduleTimer } from "./index.js";

// `wait`: a run looks again later (docs/design/033-session-log.md §6).

export const WAIT_TOOL = "wait";
/** The `purpose` of its timers. */
export const RUN_TIMER = "run";
const MAX_WAITS = 8;
/** Left of the run's day after a wait, to end in. */
const RESERVE_MS = 30 * 60_000;
const MINUTE = 60_000;

export function waitTool(o: { db: Transactor; timers: Timers }, part: Pick<RunPart, "earlier" | "runCall" | "waitUntil">): AgentTool<any> {
  let made = (part.earlier ?? []).filter((c) => c.name === WAIT_TOOL && !c.isError).length;
  const say = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: undefined, ...(isError && { isError }) });
  return repeatable({
    name: WAIT_TOOL,
    label: "Wait",
    description:
      "Stops here, and goes on with this request after that many minutes with all you have found. Use it only when something needs time before you can answer, or when you were asked to look again later. The thread is told that you wait.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["minutes"],
      properties: { minutes: { type: "integer", minimum: MIN_TIMER_MS / MINUTE } },
    },
    execute: async (toolCallId, args: unknown) => {
      const call = part.runCall?.(toolCallId);
      const until = part.waitUntil;
      if (!call || !until) return say("You cannot wait in this run. Answer with what you have.", true);
      const key = `run:${call}`;
      const { minutes } = args as { minutes: number };
      return o.db.transaction(async (tx) => {
        const had = await o.timers.find(tx, key);
        // Made before this part of the run, which `earlier` does not tell: it had no result.
        if (had) made++;
        if (had && had.state !== "pending") return say(`The wait is over: it is ${new Date().toISOString()} now. What you read before it may have changed.`);
        if (had) return waits({ kind: "timer", id: had.id, at: had.dueAt.toISOString() });
        const most = Math.floor((until.getTime() - RESERVE_MS - Date.now()) / MINUTE);
        if (made >= MAX_WAITS || most * MINUTE < MIN_TIMER_MS) return say("You cannot wait again in this run. Answer with what you have.", true);
        if (minutes > most) return say(`At most ${most} minutes: this run ends by then.`, true);
        const dueAt = new Date(Date.now() + minutes * MINUTE);
        // Its session is its own: those of a thread count how many wait there.
        made++;
        const { id } = await scheduleTimer(o.timers, tx, { key, sessionId: key, dueAt, purpose: RUN_TIMER, data: {} });
        return waits({ kind: "timer", id, at: dueAt.toISOString() });
      });
    },
  } satisfies AgentTool<any>);
}
