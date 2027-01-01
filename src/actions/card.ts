import { createHash } from "node:crypto";
import { esc } from "../integrations/mrkdwn.js";
import type { Action } from "./store.js";
import type { ActionCard, ActionType, Option } from "./types.js";

// The approval card: one action. Code writes every word; values, the reason and evidence labels are shown as text.

export interface Card {
  text: string;
  blocks: unknown[];
}

export interface CardView {
  card: ActionCard;
  by: ActionType["run"]["by"];
  /** Who may answer, in mrkdwn. */
  approvers: string;
  options?: Option[];
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const who = (actor: string): string => (/^[UW][A-Z0-9]+$/.test(actor) ? `<@${actor}>` : esc(actor));
/** A configured approver: a user, or a user group. */
export const mention = (id: string): string => (id.startsWith("S") ? `<!subteam^${id}>` : who(id));
/** Control, invisible and text-direction characters, shown so that no value can disguise itself. */
const visible = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
const oneLine = (s: string) => visible(s.replace(/\s+/g, " ").trim()).replace(/`/g, "'");
/** Untrusted text as one code span, so it cannot draw lines or links of its own. */
export const quoted = (s: string, n: number): string => `\`${esc(cut(oneLine(s), n))}\``;
const at = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text: cut(text, MAX_FACTS) } });
const context = (text: string) => ({ type: "context", elements: [{ type: "mrkdwn", text: cut(text, 2000) }] });

/** What a button carries of its option: a Pod that lists the options in another order still records the one clicked. */
export const optionKey = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 16);

/** As much as a card's section holds. */
export const MAX_FACTS = 3000;

/** The facts, uncut: a proposal whose facts do not fit is refused, since what is not shown cannot be approved. */
export const factsText = (c: ActionCard): string =>
  [`*${c.title}*${c.subject ? ` ${quoted(c.subject, Infinity)}` : ""}`, ...c.facts.map(([label, value]) => `*${label}:* ${quoted(value, Infinity)}`)].join("\n");

function status(a: Action, v: CardView): string {
  const by = a.approver ? `${who(a.approver)}${a.approver === a.requester ? " (their own request)" : ""}` : "";
  const approved = by && ` Approved by ${by}.`;
  switch (a.state) {
    case "shadow":
      return ":memo: Recorded only: nothing is done.";
    case "waiting":
      return `:arrows_counterclockwise: Being filed.${approved}`;
    case "pending":
      return a.expired
        ? ":hourglass: Expired. Propose it again if it is still needed."
        : `:raised_hand: Awaiting ${v.by === "nobody" ? "an answer from" : "approval by"} ${v.approvers}. Expires ${at(a.expiresAt)}.`;
    case "approved":
      return a.expired
        ? `:hourglass:${by ? ` Approved by ${by}, expired` : " Expired"} before it ran. Propose it again if it is still needed.`
        : `:white_check_mark:${approved} Not run yet${v.by === "executor" ? ": waiting for the cluster's executor" : ""}.${a.approver ? ` Expires ${at(a.expiresAt)}.` : ""}`;
    case "rejected":
      return `:x: Rejected by ${by}.`;
    case "expired":
      return ":hourglass: Expired. Propose it again if it is still needed.";
    case "void":
      return ":no_entry: Void: it will not run. Propose it again if it is still needed.";
    case "executing":
      return `:arrows_counterclockwise: Running. Approved by ${by}.`;
    case "succeeded":
      if (v.by === "nobody") return `:white_check_mark: ${by} answered ${quoted(v.options?.find((o) => o.value === a.choice)?.label ?? a.choice ?? "", 200)}.`;
      return `:white_check_mark: Done.${approved}`;
    case "failed":
      return `:warning: Failed.${approved}`;
    case "unknown":
      // A queue's action locks no target.
      if (v.by === "queue") return `:grey_question: *Result unknown.*${approved}`;
      return `:grey_question: *Result unknown.* The target stays locked until a person checks it: \`action resolve ${a.id} succeeded|failed reason=<what you saw>\`.`;
  }
}

/** `notes`: what holds it up, written by code. */
export function renderCard(a: Action, v: CardView, notes: readonly string[] = []): Card {
  const where = a.environment && `${a.environment.toUpperCase()}${a.cluster && ` · cluster ${a.cluster}`}`;
  const evidence = (a.evidence as { id: string; label: string }[]).map((e) => `• [${esc(e.id)}] ${quoted(e.label, 200)}`);
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: cut(where ? `${a.production ? "🔴" : "🟡"} ${where}` : v.card.title, 150) } },
    { ...section(factsText(v.card)), expand: true },
    section(`*Requested by* ${who(a.requester)}\n*Reason:* ${quoted(a.reason, 800)}${evidence.length ? `\n*Evidence:*\n${evidence.join("\n")}` : ""}`),
    section([status(a, v), ...notes].join("\n")),
    context(`Action \`${a.id}\` · parameters \`${a.paramsHash.slice(0, 12)}\``),
  ];
  const value = `${a.id}|${a.paramsHash}`;
  const button = (action: string, label: string, val = value, style?: "danger") => ({
    type: "button",
    action_id: `action:${action}`,
    ...(style && { style }),
    text: { type: "plain_text", text: cut(visible(label), 75) },
    value: val,
  });
  // What nobody approved, nobody cancels.
  if (!a.expired && (a.state === "pending" || (a.state === "approved" && a.approver))) {
    const answers =
      a.state === "approved"
        ? [button("cancel", "Cancel")]
        : v.by === "nobody"
          ? [...(v.options ?? []).map((o, i) => button(`choose-${i}`, o.label, `${value}|${optionKey(o.value)}`)), button("reject", "Reject")]
          : [button("approve", "Approve", value, "danger"), button("reject", "Reject")];
    blocks.push({ type: "actions", elements: answers });
  }
  const summary = v.card.summary ?? `${v.card.title}${v.card.subject ? ` ${v.card.subject}` : ""}`;
  return { text: `${esc(visible(summary))}${where && ` on ${where}`}: ${a.state}`, blocks };
}
