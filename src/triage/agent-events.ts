import type { PostedEvent } from "../agents/match.js";
import type { Config } from "../config/index.js";
import type { Json } from "../store/index.js";
import { ALERT_EVENT_TYPE, type AlertEvent } from "./event.js";
import { platformOf, type AlertMessage } from "./text.js";

// Alert posts as the events that agents subscribe to (src/agents/events.ts), in any channel.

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

/** As for triage, a firing's first post alone is `posted`: not an edit of it or a repeat. */
export function alertPosted(e: AlertEvent): PostedEvent | undefined {
  const first = e.status === "firing" && !e.edited && e.refireCount === 0;
  if (!first && e.status !== "resolved") return undefined;
  return posted(first ? "alert.posted" : "alert.resolved", e, {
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
}

/** What `triage.textAlerts` counts as an alert. */
export function textPosted(cfg: Config["triage"], m: AlertMessage): PostedEvent | undefined {
  const { enabled, bots } = cfg.textAlerts;
  if (!enabled || m.hasO2Metadata || !(bots.includes("*") || bots.includes(m.botId))) return undefined;
  const where = platformOf(cfg.platforms, m.links);
  if (!where) return undefined;
  const text = m.text.length > TEXT_CHARS ? `${m.text.slice(0, TEXT_CHARS)}… (cut)` : m.text;
  const e = posted(m.resolved ? "alert.resolved" : "alert.posted", m, { identity: "text", org: where.org, name: m.title, url: where.baseUrl, text });
  // Its metadata event has a delivery of its own.
  return { ...e, key: `${e.key}:text`, unless: ALERT_EVENT_TYPE };
}
