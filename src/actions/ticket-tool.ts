import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Logger } from "pino";
import { KEPT, repeatable, type RunPart } from "../agent/parts.js";
import type { AgentDeliveries, AgentRun } from "../agents/deliveries.js";
import { isObj } from "../guardrails/tools.js";
import type { CreateTicketSettings } from "../config/create-ticket.js";
import type { CommandRun, RunInput } from "../runs/types.js";
import type { Json } from "../store/index.js";
import { listed, proposeTicket, type TicketEvent, type TicketParams, type TicketProposal } from "./create-ticket.js";
import type { ActionService } from "./service.js";
import type { ActionType } from "./types.js";

// `propose_ticket`: what the model of an agent with `actions.create_ticket` can do about a ticket. It gives the text;
// code gives the event, the platforms, the run's commands and everything else (docs/design/034 §5).

export const TICKET_TOOL = "propose_ticket";

/** `accept` of `create_ticket`: its alert's platform is still configured, and the conclusion it rests on still holds. */
export const acceptTicket =
  (deliveries: Pick<AgentDeliveries, "toActOn">, platforms: TicketProposal["platforms"]): NonNullable<ActionType<TicketParams>["accept"]> =>
  async (tx, p) => {
    if (p.alert && !listed(platforms, p.alert)) return "the alert's platform and org are not configured";
    return p.subject === undefined || (await deliveries.toActOn(tx, p.agent, p.subject)) ? undefined : "the conclusion it rests on no longer holds";
  };

/** What code knows of the event. A triage that someone asked for on a thread without an alert (`request`) names none. */
function ticketEvent({ key, data }: AgentRun["event"]): TicketEvent {
  const a = data.alert;
  if (!isObj(a) || a.identity === "request" || typeof a.url !== "string" || typeof a.org !== "string" || typeof a.name !== "string" || !a.name) return { id: key };
  return { id: key, alert: { baseUrl: a.url, org: a.org, alertName: a.name } };
}

export interface TicketRunOptions {
  agents: Record<string, CreateTicketSettings>;
  platforms: TicketProposal["platforms"];
  log: Pick<Logger, "info">;
}

/** The tool of one run of an agent, and what it keeps of that run's commands, also across a lost Pod. */
export function ticketRun(service: () => ActionService | undefined, o: TicketRunOptions, run: AgentRun): Pick<RunInput, "runTools" | "keep" | "commandRan"> {
  const settings = Object.hasOwn(o.agents, run.agent) ? o.agents[run.agent] : undefined;
  if (!settings) return {};
  /** In the order they ran. A list: a gateway may give two calls one id. */
  let commands: CommandRun[] = [];
  /** By call, until `keep` has saved it. */
  const unsaved = new Map<string, CommandRun>();
  let made = false;
  const tool = (part: RunPart): AgentTool<any> => {
    for (const c of part.earlier ?? []) {
      if (c.name !== TICKET_TOOL || !isObj(c.kept)) continue;
      if (c.kept.overturned) run.overturned();
      else made = true;
    }
    const reply = (text: string, isError = false, kept?: Json | undefined) => ({
      content: [{ type: "text" as const, text }],
      details: kept === undefined ? undefined : { [KEPT]: kept },
      ...(isError && { isError }),
    });
    return repeatable({
      name: TICKET_TOOL,
      label: "Propose a Jira ticket",
      // After the commands called before it.
      executionMode: "sequential",
      description:
        "Proposes one Jira ticket about the event that started you. Code decides whether it may be filed, in which project and with what labels, and may file nothing or only add to a ticket that is open. Never say that a ticket was filed.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["summary", "description"],
        properties: {
          summary: { type: "string", description: "The ticket's title, at most 200 characters." },
          description: { type: "string", description: "What is wrong and what shows it, at most 2000 characters." },
        },
      },
      execute: async (toolCallId: string, args: unknown) => {
        const a = (args ?? {}) as { summary?: unknown; description?: unknown };
        if (typeof a.summary !== "string" || typeof a.description !== "string") return reply("summary and description are required.", true);
        if (made) return reply("One proposal a run.", true);
        const actions = service();
        if (!actions) return reply("Tickets are unavailable.", true);
        const p = await proposeTicket(actions, {
          agent: run.agent,
          settings,
          platforms: o.platforms,
          event: ticketEvent(run.event),
          subject: run.subject,
          summary: a.summary,
          description: a.description,
          commands,
          channel: run.channel,
          threadTs: run.threadTs,
          runCall: part.runCall?.(toolCallId),
        });
        if (!p.ok) {
          if (p.overturned) run.overturned();
          o.log.info({ agent: run.agent, event: run.event.key, reason: p.message }, "ticket proposal refused");
          // Kept, so that a run that goes on still leaves its subject open.
          return reply(p.message, true, p.overturned && { overturned: true });
        }
        made = true;
        const { state, id } = p.action;
        const said: Partial<Record<string, string>> = { shadow: "recorded only: nothing will be filed", pending: "awaiting approval: nothing is filed", approved: "queued: not filed yet" };
        const at = said[state] ?? state;
        return reply(`${p.existing ? "Already proposed" : "Proposed"}: action ${id}, ${at}.`, false, { action: id });
      },
    });
  };
  return {
    runTools: (part) => [tool(part)],
    commandRan: (callId, command) => {
      commands.push(command);
      unsaved.set(callId, command);
    },
    keep: {
      // Once: a later call with the same id must not save it again, as the latest.
      save: (callId) => {
        const command = unsaved.get(callId);
        unsaved.delete(callId);
        return command as Json | undefined;
      },
      restore: (saved) => void (commands = [...(saved as unknown as CommandRun[])]),
    },
  };
}
