import { slackText } from "../integrations/slack.js";
import type { Route } from "../router/routes.js";
import type { SkillAction } from "../skills/types.js";
import type { Notifier, Task } from "../task.js";
import { parseAlertEvent } from "../triage/event.js";
import { esc } from "../integrations/mrkdwn.js";
import { quoted, who } from "./card.js";
import type { ActionService, Answer } from "./service.js";
import type { AuditEntry } from "./store.js";

// The `action` route: `restart` and `action …` typed to the bot, and the card's buttons. Code reads them; the router's
// model is never offered this route.

// Without clusters: no restart to propose, and a freeze holds no registered type.
const ANY_USAGE = "`action resolve <id> succeeded|failed reason=<text>`, `action log [<id>] [user=<mention>] [cluster=<name>] [service=<name>]`.";
export const USAGE = `Usage: \`restart [cluster=<name>] namespace=<name> deployment=<name> [reason=<text>]\`, \`action exempt <id> reason=<text>\`, ${ANY_USAGE}`;

export const TRIGGERS = [/^\s*restart\s+(?:[^\s=]+=\S+\s+)*(?:cluster|namespace|deployment)=[\s\S]*$/i, /^\s*action\s+(?:exempt|resolve|log)(?![\w-])[\s\S]*$/i];

const LOG_LIMIT = 30;

export type ActionCommand =
  | { do: "restart"; namespace: string; deployment: string; cluster?: string; reason: string }
  | { do: "exempt"; id: string; reason: string }
  | { do: "resolve"; id: string; outcome: "succeeded" | "failed"; reason: string }
  | { do: "log"; actionId?: string; user?: string; cluster?: string; service?: string };

export function parseActionCommand(text: string): ActionCommand | undefined {
  // The reason is the rest of the message; before it, words and `key=value`.
  const at = /(^|\s)reason=/i.exec(text);
  const head = (at ? text.slice(0, at.index) : text).replace(/(?<![\s.!?])[\s.!?]+$/, "").replace(/`/g, " ");
  const reason = at ? slackText(text.slice(at.index + at[0].length)).trim() : "";
  const [verb, ...words] = head.trim().split(/\s+/);
  const pairs: Record<string, string> = {};
  const rest: string[] = [];
  for (const w of words) {
    const kv = /^([a-z]+)=(.+)$/i.exec(w);
    if (kv) pairs[kv[1]!.toLowerCase()] = kv[2]!;
    else rest.push(w);
  }
  const only = (...keys: string[]) => Object.keys(pairs).every((k) => keys.includes(k));
  if (verb?.toLowerCase() === "restart") {
    const { cluster, namespace, deployment } = pairs;
    if (rest.length || !namespace || !deployment || !only("cluster", "namespace", "deployment")) return undefined;
    return { do: "restart", namespace, deployment, ...(cluster && { cluster }), reason };
  }
  if (verb?.toLowerCase() !== "action") return undefined;
  const [sub, id, outcome] = rest.map((w, i) => (i === 0 ? w.toLowerCase() : w));
  if (sub === "exempt" && id && rest.length === 2 && only()) return { do: "exempt", id, reason };
  if (sub === "resolve" && id && (outcome === "succeeded" || outcome === "failed") && rest.length === 3 && only()) return { do: "resolve", id, outcome, reason };
  if (sub === "log" && rest.length <= 2 && !reason && only("user", "cluster", "service")) {
    const user = pairs.user && (/^<@([A-Z0-9]+)(?:\|[^>]*)?>$/.exec(pairs.user)?.[1] ?? pairs.user);
    return { do: "log", ...(id && { actionId: id }), ...(user && { user }), ...(pairs.cluster && { cluster: pairs.cluster }), ...(pairs.service && { service: pairs.service }) };
  }
  return undefined;
}

export function renderLog(entries: readonly AuditEntry[]): string {
  if (!entries.length) return "No matching action log entry.";
  return entries
    .map((e) => {
      const self = e.event === "approved" && e.selfApproved ? " (self-approved)" : "";
      const evidence = (e.evidence as { id: string }[]).map((x) => x.id).join(",");
      return `• ${e.at.toISOString()} \`${e.actionId}\` *${e.event}*${self} by ${who(e.actor)} · requester ${who(e.requester)}${e.approver ? ` · approver ${who(e.approver)}` : ""} · ${e.type}${[e.cluster, e.namespace, e.name].some(Boolean) ? ` ${[e.cluster, e.namespace, e.name].filter(Boolean).map(esc).join("/")}` : ""}${e.service ? ` (${esc(e.service)})` : ""} · params \`${e.paramsHash.slice(0, 12)}\`${evidence ? ` · evidence ${esc(evidence)}` : ""}${e.detail ? ` · ${quoted(e.detail, 300)}` : ""}`;
    })
    .join("\n");
}

/** The alert's clusters, when the thread's first message is an O2 alert: the same hint triage gets from it. */
function threadClusters(payload: unknown): string[] {
  const cluster = (payload as { group_labels?: { cluster?: unknown } } | undefined)?.group_labels?.cluster;
  return typeof cluster === "string" ? [cluster] : [];
}

const UNAVAILABLE = "Production actions are unavailable: Moose could not start them. Ask an operator to check its logs.";

/**
 * `configured`: `actions.clusters` is set, so the route answers even when the service could not start. Without it, the
 * route answers where registered types made a service.
 */
export function actionRoute(service: () => ActionService | undefined, notifier: Notifier, configured: boolean): Route {
  const usage = configured ? USAGE : `Usage: ${ANY_USAGE}`;
  const tell = async (task: Task, text: string) => {
    if (task.dm) return notifier.reply(task.reply, text);
    // Slack drops an ephemeral posted to a thread that has no replies.
    const { threadTs, ...channel } = task.reply;
    await notifier.ephemeral?.(task.thread ? task.reply : channel, task.actor.id, text);
  };
  return {
    name: "action",
    kind: "code",
    description: `${configured ? "Propose restarting a Deployment, for an owner or on-call to approve" : "Resolve or look up approval actions"}: ${usage}`,
    triggers: TRIGGERS,
    available: () => configured || !!service(),
    offered: () => false,
    async run(task, c) {
      const s = service();
      if (!s) return tell(task, UNAVAILABLE);
      const cmd = parseActionCommand(task.text);
      if (!cmd) return tell(task, usage);
      if (cmd.do === "restart") {
        // A DM has no one else to approve there, and its card would be seen by the requester alone.
        if (task.dm) return tell(task, "Ask in a channel, where the service's owners can see the card.");
        const first = c.alertRoot ? c.messages[0] : undefined;
        const root = first?.metadata?.event_payload;
        const alert = first && parseAlertEvent({ type: "message_metadata_posted", channel_id: task.reply.channel, message_ts: first.ts, metadata: first.metadata });
        const made = await s.propose({
          route: "action",
          namespace: cmd.namespace,
          name: cmd.deployment,
          cluster: cmd.cluster,
          labelled: threadClusters(root),
          requester: task.actor.id,
          reason: cmd.reason,
          channel: task.reply.channel,
          threadTs: task.reply.threadTs,
          ...(alert && { alert: { org: alert.org, baseUrl: alert.baseUrl, alertId: alert.alertId, name: alert.alertName, groups: [alert.groupLabels] } }),
        });
        if (!made.ok) return tell(task, made.message);
        if (made.existing) {
          const at = made.posting ? "its card is being posted" : made.action.state === "pending" ? "awaiting approval" : made.action.state === "approved" ? "approved, not run yet" : "running";
          return tell(task, `That is proposed already: action \`${made.action.id}\`, ${at}.`);
        }
        return;
      }
      if (cmd.do === "log") {
        const found = await s.audit(task.actor.id, { ...cmd, limit: LOG_LIMIT });
        return tell(task, Array.isArray(found) ? renderLog(found) : found.message);
      }
      if (task.viaApp) return tell(task, "That has to be typed by you in Slack, not posted by an app.");
      const answer: Answer = cmd.do === "exempt" ? await s.exempt(task.actor.id, cmd.id, cmd.reason) : await s.resolve(task.actor.id, cmd.id, cmd.outcome, cmd.reason);
      return tell(task, answer.message);
    },
    async onAction({ id, value, actor, channel }: SkillAction) {
      const s = service();
      const [actionId = "", hash = "", key = ""] = value.split("|");
      const option = /^choose-[0-4]$/.test(id);
      // A reaction on any message comes here, with the message's ts: silent unless it is a card's.
      if (id === "reaction") {
        await s?.react(channel, value, actor.id);
        return undefined;
      }
      if (id !== "approve" && id !== "reject" && id !== "cancel" && !option) return undefined;
      if (!s) {
        await notifier.ephemeral?.({ kind: "slack", channel }, actor.id, UNAVAILABLE);
        return undefined;
      }
      const answer = !option ? await s[id as "approve" | "reject" | "cancel"](actionId, hash, actor.id, channel) : await s.choose(actionId, hash, key, actor.id, channel);
      // The card is rewritten from the record; a refusal is for the clicker alone.
      if (!answer.ok) await s.tell(actionId, actor.id, answer.message);
      return undefined;
    },
  };
}
