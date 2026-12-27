import { esc } from "../triage/render.js";
import type { Action } from "./store.js";

// The approval card: one action, one cluster. Code writes every word; the reason and evidence labels are shown as text.

export interface Card {
  text: string;
  blocks: unknown[];
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const who = (actor: string): string => (/^[UW][A-Z0-9]+$/.test(actor) ? `<@${actor}>` : esc(actor));
/** Untrusted text as one code span, so it cannot draw lines or links of its own. */
export const quoted = (s: string, n: number): string => `\`${esc(cut(s.replace(/\s+/g, " ").trim().replace(/`/g, "'"), n))}\``;
const at = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text: cut(text, 3000) } });
const context = (text: string) => ({ type: "context", elements: [{ type: "mrkdwn", text: cut(text, 2000) }] });

function status(a: Action): string {
  const by = a.approver ? `${who(a.approver)}${a.approver === a.requester ? " (their own request)" : ""}` : "";
  switch (a.state) {
    case "pending":
      return a.expired ? ":hourglass: Expired. Propose it again if it is still needed." : `:raised_hand: Awaiting approval by an owner or on-call of *${esc(a.service)}*. Expires ${at(a.expiresAt)}.`;
    case "approved":
      return a.expired
        ? `:hourglass: Approved by ${by}, expired before it ran. Propose it again if it is still needed.`
        : `:white_check_mark: Approved by ${by}. Not run yet: waiting for the cluster's executor. Expires ${at(a.expiresAt)}.`;
    case "rejected":
      return `:x: Rejected by ${by}.`;
    case "expired":
      return ":hourglass: Expired. Propose it again if it is still needed.";
    case "void":
      return ":no_entry: Void: a write stop passed over it, or its card could not be recorded. Propose it again.";
    case "executing":
      return `:arrows_counterclockwise: Running. Approved by ${by}.`;
    case "succeeded":
      return `:white_check_mark: Done. Approved by ${by}.`;
    case "failed":
      return `:warning: Failed. Approved by ${by}.`;
    case "unknown":
      return `:grey_question: *Result unknown.* The target stays locked until a person checks it: \`action resolve ${a.id} succeeded|failed reason=<what you saw>\`.`;
  }
}

/** `notes`: what holds it up, written by code. */
export function renderCard(a: Action, notes: readonly string[] = []): Card {
  const where = `${a.environment.toUpperCase()} · cluster ${a.cluster}`;
  const evidence = (a.evidence as { id: string; label: string }[]).map((e) => `• [${esc(e.id)}] ${quoted(e.label, 200)}`);
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: cut(`${a.environment === "production" ? "🔴" : "🟡"} ${where}`, 150) } },
    section(`*Restart Deployment* \`${esc(a.name)}\`\n*Cluster:* \`${esc(a.cluster)}\`   *Environment:* *${esc(a.environment)}*\n*Namespace:* \`${esc(a.namespace)}\`   *Service:* ${esc(a.service)}`),
    section(`*Requested by* ${who(a.requester)}\n*Reason:* ${quoted(a.reason, 800)}${evidence.length ? `\n*Evidence:*\n${evidence.join("\n")}` : ""}`),
    section([status(a), ...notes].join("\n")),
    context(`Action \`${a.id}\` · parameters \`${a.paramsHash.slice(0, 12)}\``),
  ];
  if (a.state === "pending" && !a.expired) {
    const value = `${a.id}|${a.paramsHash}`;
    blocks.push({
      type: "actions",
      elements: [
        { type: "button", action_id: "action:approve", style: "danger", text: { type: "plain_text", text: "Approve" }, value },
        { type: "button", action_id: "action:reject", text: { type: "plain_text", text: "Reject" }, value },
      ],
    });
  }
  return { text: `Restart Deployment ${a.namespace}/${a.name} on ${where}: ${a.state}`, blocks };
}
