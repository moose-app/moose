import { createHash } from "node:crypto";
import type { AgentDeliveries } from "../agents/deliveries.js";
import type { PostedEvent } from "../agents/match.js";
import type { Config } from "../config/index.js";
import { pgTx } from "../db/index.js";
import { wellFormed } from "../db/json.js";
import { isObj } from "../guardrails/tools.js";
import { redact, redactJson } from "../integrations/redact.js";
import type { Json, Tx } from "../store/index.js";
import { sessionKey } from "../store/sessions.js";
import { withoutText } from "./code.js";
import { ALERT_EVENT_TYPE, firingKey, type AlertEvent } from "./event.js";
import { AGAINST, type Conclusion, type TriageObserver } from "./observer.js";
import { platformOf, type AlertMessage } from "./text.js";

// Alert posts, in any channel, and what triages conclude, as the events that agents subscribe to (src/agents/events.ts).

const TEXT_CHARS = 16_000;

const posted = (name: PostedEvent["name"], at: { channel: string; ts: string }, alert: { [key: string]: Json }): PostedEvent => ({
  name,
  // Of the post, not of what Slack sent: an edit brings the same alert again.
  key: `${name}:${at.channel}:${at.ts}`,
  at: new Date(Number(at.ts) * 1000).toISOString(),
  channel: at.channel,
  threadTs: at.ts,
  data: { alert },
  depth: 1,
});

const alertOf = (e: AlertEvent): { [key: string]: Json } => ({
  identity: e.identity,
  org: e.org,
  name: e.alertName,
  ...(e.priority !== null && { priority: e.priority }),
  id: e.alertId,
  group: e.groupKey,
  labels: e.groupLabels,
  firingStartedAt: new Date(e.firingStartedAt / 1000).toISOString(),
  url: e.baseUrl,
});

/** Names a firing. Hashed: a group key may be longer than an index takes. Two platforms may have an org of the same name. */
const firingId = (e: AlertEvent) => createHash("sha256").update(JSON.stringify([e.baseUrl, firingKey(e)])).digest("hex");

/**
 * As for triage, a firing's first post alone is `posted`: not an edit of it or a repeat. `resolved` comes once per firing
 * and channel: O2 also replies in the thread on a re-fire, and may mark each of these messages.
 */
export function alertPosted(e: AlertEvent): PostedEvent | undefined {
  const first = e.status === "firing" && !e.edited && e.refireCount === 0;
  if (!first && e.status !== "resolved") return undefined;
  const event = posted(first ? "alert.posted" : "alert.resolved", e, alertOf(e));
  if (first) return event;
  return { ...event, key: `alert.resolved:${e.channel}:${firingId(e)}`, maybeReply: true };
}

/** What `triage.textAlerts` counts as an alert. */
export function textPosted(cfg: Config["triage"], m: AlertMessage): PostedEvent | undefined {
  const { enabled, bots } = cfg.textAlerts;
  if (!enabled || m.hasO2Metadata || !(bots.includes("*") || bots.includes(m.botId))) return undefined;
  const where = platformOf(cfg.platforms, m.links);
  if (!where) return undefined;
  // Before the cut, which could leave half a secret that no pattern finds.
  const clean = redact(m.text).text;
  const text = clean.length > TEXT_CHARS ? `${wellFormed(clean.slice(0, TEXT_CHARS))}… (cut)` : clean;
  const e = posted(m.resolved ? "alert.resolved" : "alert.posted", m, { identity: "text", org: where.org, name: m.title, url: where.baseUrl, text });
  // Its metadata event has a delivery of its own.
  return { ...e, key: `${e.key}:text`, unless: ALERT_EVENT_TYPE };
}

/** A full run's conclusion, or an incident update's, about its alert's firing. Undefined for one that an older version kept. */
function completed({ event: e, record, run, out, unread, threads, asked, code }: Conclusion): PostedEvent | undefined {
  if (!run) return undefined;
  return {
    name: "run.completed",
    // Each conclusion has a run of its own. The same when a thread joins later.
    key: `run.completed:triage:${run.id}`,
    at: new Date(run.endedAt).toISOString(),
    channel: e.channel,
    threadTs: e.ts,
    data: { agent: "triage", run: run.id, state: run.state, complete: !unread, output: redactJson((code ? withoutText(out) : out) as unknown as Json), ...(code && { readCode: true }), alert: alertOf(e) },
    // One deeper than the alert's post, or than the request for it.
    depth: 2,
    by: ["triage"],
    about: {
      subject: firingId(e),
      ...(asked !== undefined && { asked: Math.round(asked * 1000) }),
      concluded: run.endedAt,
      threads: threads ?? [{ channel: e.channel, ts: e.ts }],
      answer: record,
      // A request is about no alert, so it is the primary of no incident.
      ...(e.identity !== "request" && { ref: firingKey(e) }),
    },
  };
}

/** Hands triage's conclusions to the agents. Both wait for the database and never throw. */
export const agentEvents = (to: Pick<AgentDeliveries, "send" | "ratedWrong">): TriageObserver => ({
  asksRuleFault: false,
  async concluded(c) {
    const e = completed(c);
    // By the alert alone: one of its threads may be in a private channel.
    if (e) await to.send(e, { keys: [sessionKey.alert(c.event.org, firingKey(c.event))] });
  },
  rated: async (record, rating) => void (AGAINST.has(rating) && (await to.ratedWrong(record))),
});

/** Of a triage's event, whether the alert is the primary of its incident now: a merge changes that. One in no incident is. */
export async function withPrimary(tx: Tx, { data, about }: PostedEvent): Promise<PostedEvent["data"]> {
  if (about?.ref === undefined || !isObj(data.alert)) return data;
  const { rowCount } = await pgTx(tx).query("SELECT 1 FROM alert_incident_members WHERE firing = $1 AND NOT is_primary", [about.ref]);
  return { ...data, alert: { ...data.alert, primary: !rowCount } };
}
