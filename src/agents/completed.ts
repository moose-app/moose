import { inboxRun } from "../inbox/context.js";
import { toMrkdwn } from "../integrations/mrkdwn.js";
import type { RunResult } from "../runs/types.js";
import { cause } from "../sessions/cause.js";
import type { RunEnd } from "../sessions/run.js";
import type { Tx } from "../store/index.js";
import type { AgentDeliveries } from "./deliveries.js";
import type { PostedEvent } from "./match.js";

/** How long a thread or an agent's slot waits for its event to be stored. */
const SEND_WAIT_MS = 3_000;

/** A run in a Slack thread whose end other agents may follow. Never a private one (docs/design/033 §2). */
export interface EndingRun {
  /** The route or agent. */
  agent: string;
  /** Its name within what is handled (`RunSpec.name`). */
  name: string;
  channel: string;
  threadTs: string;
  /** What started it, and its depth. */
  event: { name: string; id?: string };
  depth: number;
  /** The agents before it in the chain. */
  by?: string[] | undefined;
  /** The alert that it is about. */
  alert?: PostedEvent["data"] | undefined;
  /** Its answer is for the record alone, so it may be empty. Else a run without one tells nobody. */
  recordOnly?: boolean;
  /** False if the run is not to count after all: asked in the transaction that stores its end. */
  stands?: ((tx: Tx) => Promise<boolean>) | undefined;
}

/**
 * Hands out the run's `run.completed` (docs/design/034 §4): with its result in the session log, else by `send`, which its
 * caller calls once the answer is given; what takes longer than SEND_WAIT_MS goes on in the background. Nothing of what the run said is in it.
 */
export function runEnd(d: Pick<AgentDeliveries, "matching" | "isReadable" | "store" | "send">, run: EndingRun): RunEnd & { send(r: RunResult): Promise<void> } {
  const eventOf = (r: RunResult): PostedEvent | undefined => {
    if (r.state !== "done" && r.state !== "budget_exhausted") return undefined;
    if (!run.recordOnly && !toMrkdwn(r.answer)) return undefined;
    const by = cause.getStore()?.event;
    // `primary` is asked of a triage's own event alone.
    const { primary: _, ...alert } = run.alert ?? {};
    const event: PostedEvent = {
      name: "run.completed",
      // The same when its event is handled again.
      key: `run.completed:${by ? `${by.key}:${run.name}` : r.id}`,
      at: new Date().toISOString(),
      channel: run.channel,
      threadTs: run.threadTs,
      data: { agent: run.agent, run: r.id, state: r.state, event: { ...run.event }, ...(run.alert && { alert }) },
      depth: run.depth + 1,
      by: [...(run.by ?? []), run.agent],
    };
    return d.matching(event).length ? event : undefined;
  };
  return {
    stored: false,
    async storing(r) {
      const event = eventOf(r);
      const team = inboxRun.getStore()?.team;
      // Of a private channel, or one that Slack does not describe in time, `send` takes care.
      if (!event || !team || !(await d.isReadable(event))) return undefined;
      return async (tx, keys) => {
        if (!run.stands || (await run.stands(tx))) await d.store(tx, event, { team, keys, by: cause.getStore()?.by });
      };
    },
    async send(r) {
      const event = !this.stored && eventOf(r);
      if (event) await Promise.race([d.send(event, { keys: cause.getStore()?.keys ?? [] }), new Promise<void>((r) => setTimeout(r, SEND_WAIT_MS).unref())]);
    },
  };
}
