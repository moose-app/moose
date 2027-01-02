import type { AgentTool } from "@earendil-works/pi-agent-core";
import { KEPT, repeatable, type RunPart } from "../agent/parts.js";
import type { Json } from "../store/index.js";
import { type Evidence, isObserved } from "../triage/ledger.js";
import type { ActionService } from "./service.js";
import type { AlertRef } from "./verify.js";

// `propose_restart`: the one thing a model can do about an action. It names a Deployment and why; code picks the
// cluster, posts the card and waits for a person.

export const PROPOSE_TOOL = "propose_restart";
const MAX_PROPOSALS = 2;

export const PROPOSE_NOTE =
  "If restarting a Deployment is the right next step and your evidence supports it, you may propose it with propose_restart. That only posts an approval card: an owner or on-call decides, and nothing has run. Never say it was restarted or will be.";

export interface ProposalRun {
  channel: string;
  threadTs: string;
  /** The person who asked for the triage, else "triage". */
  requester: string;
  /** The `cluster` labels of the alert's groups. */
  clusters: readonly string[];
  ledger: { get(id: string): Evidence | undefined };
  /** What of a reason may be shown. */
  clean?: (text: string) => string;
  /** The alert under triage, checked after a restart; absent when the thread has none. */
  alert?: AlertRef | undefined;
}

export function proposeTool(service: ActionService, run: ProposalRun, part?: Pick<RunPart, "earlier" | "runCall">): AgentTool<any> {
  let made = (part?.earlier ?? []).filter((call) => call.name === PROPOSE_TOOL && call.kept !== undefined).length;
  const reply = (text: string, isError = false, kept?: Json) => ({
    content: [{ type: "text" as const, text }],
    details: kept === undefined ? undefined : { [KEPT]: kept },
    ...(isError && { isError }),
  });
  const tool: AgentTool<any> = repeatable({
    name: PROPOSE_TOOL,
    label: "Propose a Deployment restart",
    executionMode: "sequential",
    description:
      "Proposes restarting one Kubernetes Deployment, for a person to approve. It does not restart anything. You do not choose the cluster: code takes it from the alert and the service catalog.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["namespace", "deployment", "reason", "evidence"],
      properties: {
        namespace: { type: "string" },
        deployment: { type: "string" },
        reason: { type: "string", description: "One or two sentences: why a restart helps, from the evidence." },
        evidence: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", pattern: "^E[0-9]{1,3}$" }, description: "Evidence ids of results you got in this run." },
      },
    },
    execute: async (toolCallId, args: unknown) => {
      const a = (args ?? {}) as { namespace?: unknown; deployment?: unknown; reason?: unknown; evidence?: unknown };
      if (typeof a.namespace !== "string" || typeof a.deployment !== "string" || typeof a.reason !== "string") return reply("namespace, deployment and reason are required.", true);
      if (made >= MAX_PROPOSALS) return reply(`At most ${MAX_PROPOSALS} proposals a run.`, true);
      const evidence = (Array.isArray(a.evidence) ? a.evidence : []).flatMap((id) => {
        const e = typeof id === "string" ? run.ledger.get(id) : undefined;
        const query = e?.sql?.request_body.query.sql ?? e?.promql?.query;
        return e ? [{ id: e.id, label: `${e.server} ${e.tool}${query ? `: ${query}` : ""}`, ...(query && { query }) }] : [];
      });
      if (!evidence.length) return reply("Cite the id of a result you got in this run.", true);
      // A peer agent's answer is a claim, and code says what could happen: neither can carry a proposal alone.
      if (!evidence.some((e) => isObserved(run.ledger.get(e.id)!))) return reply("Cite at least one result you observed yourself, not only another agent's answer or source code.", true);
      made++;
      const p = await service.propose({
        route: "triage",
        namespace: a.namespace,
        name: a.deployment,
        labelled: run.clusters,
        requester: run.requester,
        reason: run.clean?.(a.reason) ?? a.reason,
        evidence,
        channel: run.channel,
        threadTs: run.threadTs,
        alert: run.alert,
        runCall: part?.runCall?.(toolCallId),
      });
      if (!p.ok) return reply(p.message, true, {});
      const { state } = p.action;
      const waits = state === "pending" ? "awaiting approval" : state === "approved" && state;
      // Another state: a call made again after a lost Pod, and the action has ended meanwhile.
      const at = waits ? `${waits}. Nothing has run.` : state === "executing" ? "running now." : `${state}.`;
      return reply(`${p.existing ? "Already proposed" : "Proposed"}: action ${p.action.id} on cluster ${p.action.cluster}, ${at}`, false, { action: p.action.id });
    },
  });
  return tool;
}
