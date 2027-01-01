import { createHash } from "node:crypto";
import type { Config } from "../config/index.js";
import { storable } from "../db/json.js";
import { redact } from "../integrations/redact.js";
import type { Json } from "../store/index.js";
import { ALERT_EVENT_TYPE } from "./event.js";
import { messageText } from "./slack.js";

// O2 alerts posted without `o2_alert` metadata (an O2 http destination's posts through an incoming webhook): the bot
// reads what identity it can from the message text (docs/design/006-alert-triage.md §11, "Text alerts").

/** A top-level bot post in a channel: maybe an alert. */
export interface AlertMessage {
  channel: string;
  ts: string;
  botId: string;
  /** The alert's title: the first attachment's title or the first line, with markup and status tags removed. */
  title: string;
  /** Set when redaction changed the title: it keeps two alerts apart that differ only there. */
  fingerprint?: string;
  /** The post says the alert recovered. */
  resolved: boolean;
  /** The message as people read it. */
  text: string;
  /** Its http(s) links, in order, without duplicates. */
  links: string[];
  /** It carries `o2_alert` metadata: its metadata event triages it, exactly. */
  hasO2Metadata: boolean;
}

const TITLE_CHARS = 200;
const RESOLVED = /\bresolved\b|已恢复|已解决|\[OK\]/i;
const STATUS_RESOLVED = /(?:status|状态)\W{0,4}resolved\b/i;
const LINK = /https?:\/\/[^\s"'<>|\\)\]]+/g;

/** A title as people read it: link labels for links, no emoji codes, status tags or bold/strike/code markup. */
export function cleanTitle(s: string, max = TITLE_CHARS): string {
  return s
    .replace(/<([^|>]+)\|([^>]+)>/g, "$2")
    .replace(/<([^>]+)>/g, "$1")
    .replace(/:[a-z0-9_+'-]+:/gi, " ")
    .replace(/\[(?:FIRING|RESOLVED|ALERTING|OK|PENDING)(?::\s*\d+)?\]/gi, " ")
    .replace(/[*~`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

interface RawMessage {
  type?: unknown;
  subtype?: unknown;
  channel?: unknown;
  channel_type?: unknown;
  ts?: unknown;
  thread_ts?: unknown;
  bot_id?: unknown;
  text?: string;
  blocks?: Parameters<typeof messageText>[0]["blocks"];
  attachments?: (NonNullable<Parameters<typeof messageText>[0]["attachments"]>[number] & { pretext?: string; title_link?: string })[];
  metadata?: { event_type?: unknown };
}

/** Secrets of a known shape removed. Code matches on a post, and a model gets it redacted in full. */
const known = (s: string) => redact(s, { knownOnly: true }).text;

/**
 * The bot post in a Slack `message` event, or undefined when it is not one: a person's message, a thread reply, an
 * edit or deletion, a DM, or a post with no title to go by. What it returns is redacted and storable. Never throws.
 */
export function parseAlertMessage(event: unknown): AlertMessage | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const e = event as RawMessage;
  if (e.type !== "message" || (e.subtype !== undefined && e.subtype !== "bot_message")) return undefined;
  if (typeof e.channel !== "string" || typeof e.ts !== "string" || typeof e.bot_id !== "string") return undefined;
  if (e.channel_type === "im" || (e.thread_ts !== undefined && e.thread_ts !== e.ts)) return undefined;
  const text = messageText({ text: e.text, blocks: e.blocks, attachments: e.attachments });
  const first = e.attachments?.[0];
  const rawTitle = first?.title || first?.pretext || text.split("\n").find((l) => l.trim()) || "";
  // Redacted before the cut, which could leave half a secret that no pattern finds.
  const whole = cleanTitle(rawTitle, Infinity);
  const clean = known(whole);
  const title = clean.slice(0, TITLE_CHARS);
  if (!title) return undefined;
  const fingerprint = clean === whole ? undefined : `${title}#${createHash("sha256").update(whole.slice(0, TITLE_CHARS).toLowerCase()).digest("hex").slice(0, 8)}`;
  const links = linksOf(e).map(known);
  // After the title's cut, which may halve an emoji.
  return storable({
    channel: e.channel,
    ts: e.ts,
    botId: e.bot_id,
    title,
    ...(fingerprint && { fingerprint }),
    resolved: RESOLVED.test(rawTitle) || STATUS_RESOLVED.test(text.replace(/[*_]/g, "")),
    text: known(text),
    links,
    hasO2Metadata: e.metadata?.event_type === ALERT_EVENT_TYPE,
  }) as unknown as AlertMessage;
}

/** A message's http(s) links (text, blocks, attachments), in order, without duplicates. */
export const linksOf = (m: Pick<RawMessage, "text" | "blocks" | "attachments">): string[] => [...new Set(JSON.stringify([m.text, m.blocks, m.attachments]).match(LINK) ?? [])];

/**
 * The platform and org a text alert is queried in: its first link to a listed platform whose org is known (the
 * link's `org_identifier`, else the platform's only org); undefined when there is none.
 */
export function platformOf(platforms: Config["triage"]["platforms"], links: string[]): { baseUrl: string; org: string } | undefined {
  for (const link of links) {
    const p = platforms.find((q) => link === q.baseUrl || link.startsWith(`${q.baseUrl}/`) || link.startsWith(`${q.baseUrl}?`));
    if (!p) continue;
    let param: string | null = null;
    try {
      param = new URL(link).searchParams.get("org_identifier");
    } catch {
      // not a URL after all: the platform still matched
    }
    const orgs = Object.keys(p.orgs);
    const org = param && Object.hasOwn(p.orgs, param) ? param : orgs.length === 1 ? orgs[0] : undefined;
    if (org) return { baseUrl: p.baseUrl, org };
  }
  return undefined;
}
