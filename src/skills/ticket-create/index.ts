import { randomUUID } from "node:crypto";
import { draftTicket } from "./draft.js";
import type { DraftStore, TicketDraft } from "./drafts.js";
import { JiraError, type JiraClient, type JiraIssueRef } from "../../integrations/jira.js";
import { redact } from "../../integrations/redact.js";
import { checkChannel } from "../channel-policy.js";
import { fitToBudget, prepare, transcriptOf } from "../kb-collect/prepare.js";
import type { Task } from "../../task.js";
import type { CodeSkill, SkillAction, SkillContext } from "../types.js";
import { isDeliberate, WriteRefused } from "../../write-controls/gate.js";

const NAME = "ticket-create";

/** What ticket-create needs beyond the common skill context; absent when jira.baseUrl is not set. */
export interface TicketDeps {
  jira: JiraClient;
  drafts: DraftStore;
  /** Project keys a ticket may go to; the first is the default. */
  projects: string[];
  issueTypes: { task: string; story: string; bug: string };
  /** Category label -> when to use it. */
  labels: Record<string, string>;
  createdBy: "requester" | "channel";
  maxDuplicates: number;
}

const MAX_SUMMARY = 200;
// The preview shows the whole description: what is not shown cannot be approved. The cap is on the raw text; escaping
// can only lengthen it a little, and the preview says so if it still has to cut.
const MAX_DESCRIPTION = 2000;
const SHOWN_DESCRIPTION = 2800;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Cuts at a line end (or where it is, with no line break) and closes a code fence left open, by the cut or by the model:
 * the footer is appended after it, and an open fence would swallow its link (Cloud) or unbalance the wiki markup
 * (Data Center).
 */
export function capDescription(text: string, max: number): string {
  let out = text;
  if (out.length > max) {
    const cut = out.slice(0, max);
    const nl = cut.lastIndexOf("\n");
    // A text with no line break in its first `max` characters is cut where it is rather than dropped.
    out = (nl > 0 ? cut.slice(0, nl) : cut).trimEnd();
  }
  // Also for an uncut text: a stray opening fence from the model would swallow the footer too.
  return (out.match(/^```/gm)?.length ?? 0) % 2 ? `${out}\n\`\`\`` : out;
}

/** The draft's Markdown as Slack mrkdwn, for the preview only (Jira gets the Markdown). */
function preview(md: string): string {
  return esc(md)
    .split("\n")
    .map((l) =>
      l
        .replace(/^#{1,6}\s+(.*)$/, "*$1*")
        .replace(/^\s*[-*]\s+/, "• ")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "<$2|$1>"),
    )
    .join("\n");
}

function shown(description: string): string {
  const p = preview(description);
  return p.length <= SHOWN_DESCRIPTION ? p : `${p.slice(0, SHOWN_DESCRIPTION)}…\n_${p.length - SHOWN_DESCRIPTION} more characters are not shown here; they would be created too._`;
}

function draftBlocks(id: string, d: TicketDraft, dupes: JiraIssueRef[], dupesChecked: boolean, redactions: number, permalink: string, isPrivate: boolean) {
  const head = [`*Draft ticket* in \`${d.project}\` · ${d.type}${d.labels.length ? ` · ${d.labels.map((l) => `\`${l}\``).join(" ")}` : ""}`, `*${esc(d.summary)}*`];
  const dup = dupes.length
    ? `:warning: *Open tickets that may be the same:*\n${dupes.map((t) => `• <${t.url}|${t.key}> ${esc(clip(t.summary, 100))} (${esc(t.status)})`).join("\n")}`
    : dupesChecked
      ? ""
      : "_The duplicate check failed, so look in Jira before creating._";
  const priv = isPrivate ? ":lock: _This thread is from a private channel. The ticket and its link are visible to everyone who can see the Jira project._" : "";
  return [
    { type: "section", text: { type: "mrkdwn", text: head.join("\n") } },
    { type: "section", text: { type: "mrkdwn", text: shown(d.description) } },
    ...(dup ? [{ type: "section", text: { type: "mrkdwn", text: dup } }] : []),
    ...(priv ? [{ type: "section", text: { type: "mrkdwn", text: priv } }] : []),
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: `Nothing is in Jira yet${redactions ? ` · ${redactions} secret(s) redacted` : ""} · <${permalink}|source thread>` }],
    },
    {
      type: "actions",
      elements: [
        { type: "button", action_id: `${NAME}:create`, value: id, text: { type: "plain_text", text: dupes.length ? "Create anyway" : "Create" }, style: "primary" },
        { type: "button", action_id: `${NAME}:cancel`, value: id, text: { type: "plain_text", text: "Cancel" } },
      ],
    },
  ];
}

export function createTicketCreate(): CodeSkill {
  return {
    name: NAME,
    description:
      "Draft a Jira ticket from the current Slack thread, for the requester to review and create (e.g. 'create a ticket', 'file a jira for this', '建单'). Only for requests made inside a thread.",

    async run(task: Task, ctx: SkillContext) {
      const reply = (text: string, blocks?: unknown[]) => ctx.notifier.reply(task.reply, text, blocks);
      const t = ctx.tickets;
      if (!t) return reply("Jira is not configured for me yet.");
      if (!task.thread) return reply("I draft a ticket from a *thread*, so mention me in a reply inside the thread you want ticketed.");

      const channel = task.reply.channel;
      // What is drafted goes to a Jira project whose readers are not this channel's members, so a thread leaves its
      // channel only where kb-collect would copy it: never from a DM or a channel the bot can't see, and from a
      // private channel only with slack.allowPrivateChannels.
      const check = await checkChannel(ctx, channel, "threads", "make tickets from");
      if (!check.ok) return reply(check.message);
      const { isPrivate } = check;
      const raw = (await ctx.slack.thread(channel, task.thread.ts)).filter((m) => m.ts !== task.triggerTs);
      const budgetChars = ctx.maxInputTokens * ctx.charsPerToken;
      const prepared = fitToBudget(prepare(raw), budgetChars);
      if (prepared.msgs.length === 0) return reply("There is nothing in this thread to make a ticket from yet.");

      const out = await draftTicket(ctx.llm, { projects: t.projects, labels: t.labels }, transcriptOf(prepared.msgs), redact(task.text).text);
      if (!out.ticket) {
        return reply(out.reason.trim() || "I couldn't tell what work this thread should become. Tell me what the ticket is for, e.g. `create a ticket to onboard cluster X`.");
      }

      // The model proposes; configuration decides. A project, label or type outside it never reaches Jira.
      const summaryR = redact(
        out.summary
          .split("\n")[0]!
          .replace(/\s+/g, " ")
          .replace(/^\[[^\]]*\]\s*/, "")
          .replace(/\.$/, "")
          .trim(),
      );
      const descR = redact(capDescription(out.description.trim(), MAX_DESCRIPTION));
      if (!summaryR.text || !descR.text) return reply("I couldn't draft a ticket from this thread. Add a line on what it should be, e.g. `create a ticket to ...`.");

      const [permalink, requestedBy] = await Promise.all([ctx.slack.permalink(channel, task.thread.ts), ctx.slack.userName(task.actor.id)]);
      const project = t.projects.includes(out.project) ? out.project : t.projects[0]!;
      const draft: TicketDraft = {
        requester: task.actor.id,
        channel,
        threadTs: task.thread.ts,
        project,
        type: t.issueTypes[out.type],
        summary: clip(summaryR.text, MAX_SUMMARY),
        description: `${descR.text}\n\nCreated from a [Slack thread](${permalink}) at the request of ${requestedBy}.`,
        labels: Object.hasOwn(t.labels, out.label) ? [out.label] : [],
      };

      let dupes: JiraIssueRef[] = [];
      let checked = t.maxDuplicates === 0;
      if (!checked) {
        try {
          dupes = await t.jira.findOpen(project, out.search || draft.summary, t.maxDuplicates);
          checked = true;
        } catch (err) {
          ctx.log.warn({ err, taskId: task.id }, "ticket duplicate check failed");
        }
      }

      const id = randomUUID();
      await t.drafts.put(id, draft);
      ctx.log.info({ taskId: task.id, draftId: id, project, type: draft.type, duplicates: dupes.length, redactions: prepared.redactions + summaryR.count + descR.count }, "ticket drafted");
      await reply(`Draft ticket: ${draft.summary}`, draftBlocks(id, draft, dupes, checked, prepared.redactions + summaryR.count + descR.count, permalink, isPrivate));
    },

    async onAction(action: SkillAction, ctx: SkillContext) {
      const t = ctx.tickets;
      if (!t) return "Jira is not configured.";
      if (action.id !== "create" && action.id !== "cancel") return "Unknown action.";
      const gone = "This draft has expired or was already used. Mention me again to draft it.";
      const draft = await t.drafts.peek(action.value);
      if (!draft) return gone;

      const tell = (text: string) => ctx.notifier.ephemeral?.({ kind: "slack", channel: draft.channel, threadTs: draft.threadTs }, action.actor.id, text);
      if (t.createdBy === "requester" && action.actor.id !== draft.requester) {
        await tell(`Only <@${draft.requester}>, who asked for this ticket, can ${action.id} it. Ask me again to draft your own.`);
        return undefined;
      }
      // Consuming the draft is the guard against a double click or two Pods creating the ticket twice.
      const taken = await t.drafts.take(action.value);
      if (!taken) return gone;
      if (action.id === "cancel") {
        ctx.log.info({ draftId: action.value, by: action.actor.id }, "ticket draft cancelled");
        return `Ticket draft cancelled by <@${action.actor.id}>. Nothing was created in Jira.`;
      }
      try {
        const issue = await t.jira.create({ project: taken.project, type: taken.type, summary: taken.summary, description: taken.description, labels: taken.labels });
        ctx.log.info({ key: issue.key, project: taken.project, by: action.actor.id, requester: taken.requester }, "ticket created");
        // The link goes to the thread as its own reply, so everyone in it is told; the draft message becomes a receipt.
        // The ticket exists by now: a failed reply must not turn into an error or a second Create.
        try {
          await ctx.notifier.reply({ kind: "slack", channel: taken.channel, threadTs: taken.threadTs }, `Created ${issue.key}: ${issue.url}`, [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `:ticket: Created <${issue.url}|${issue.key}>: ${esc(taken.summary)}\n_Requested by <@${taken.requester}>${action.actor.id === taken.requester ? "" : `, created by <@${action.actor.id}>`}._`,
              },
            },
          ]);
        } catch (err) {
          ctx.log.warn({ err, key: issue.key }, "ticket created but the thread reply failed");
        }
        return `:white_check_mark: Ticket ${issue.key} created by <@${action.actor.id}>: ${esc(taken.summary)}`;
      } catch (err) {
        // Nothing reached Jira.
        if (err instanceof WriteRefused) {
          if (isDeliberate(err)) ctx.log.info({ project: taken.project, reason: err.reason }, "ticket creation refused");
          else ctx.log.error({ err, project: taken.project }, "ticket creation failed");
          await t.drafts.put(action.value, taken);
          await tell(`${err.message} The draft is still there; try Create again later.`);
          return undefined;
        }
        ctx.log.error({ err, project: taken.project }, "ticket creation failed");
        // Only a refusal (4xx) is known not to have created the ticket, so only then can Create be tried again. After a
        // timeout, a dropped connection or a 5xx Jira may have created it, and a retry would file it twice.
        if (err instanceof JiraError && err.status !== undefined && err.status >= 400 && err.status < 500) {
          await t.drafts.put(action.value, taken);
          await tell(`Jira refused the ticket: ${err.message}. The draft is still there; try Create again, or ask the bot's owner.`);
        } else {
          await tell(
            `I couldn't confirm that Jira created the ticket (${err instanceof JiraError ? err.message : "unexpected error"}). It may exist: search ${taken.project} for "${taken.summary}" before drafting it again.`,
          );
        }
        return undefined;
      }
    },
  };
}
