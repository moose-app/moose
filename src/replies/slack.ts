import type { Logger } from "pino";
import { redact } from "../integrations/redact.js";
import type { Json } from "../store/index.js";
import type { Receipt, Reply } from "../store/replies.js";
import { sessionKey } from "../store/sessions.js";
import { SendError, type ReplySender } from "./sender.js";

// Slack replies and cards. The marker is message metadata naming the reply's idempotency key.

export type SlackTarget = { kind: "slack"; team: string; channel: string; threadTs?: string };
/** `metadata` replaces the marker event's type; the marker's key joins its payload. */
/** `keepLinks`: redaction leaves URLs openable (redact's keepUrls). */
/** `rendered`: triage's message, redacted before it was rendered. */
export type SlackBody = { text: string; keepLinks?: boolean; rendered?: boolean; blocks?: Json[]; metadata?: { event_type: string; event_payload: { [key: string]: Json } } };

export const MARKER_EVENT = "moose_reply";

/** Slack cuts a message's text at 40,000 characters. */
const MAX_TEXT_CHARS = 38_000;
/** How far the Pod's and Slack's clocks may differ when looking for a marker. */
const CLOCK_SLACK_MS = 5 * 60_000;
const PAGE = 200;
const MAX_PAGES = 20;

interface Message {
  ts?: string;
  metadata?: { event_type?: string; event_payload?: unknown };
}
interface Page {
  messages?: Message[];
  response_metadata?: { next_cursor?: string };
}

/** What delivery needs of Slack's Web API. Its client must not retry or wait out a rate limit on its own. */
export interface ReplySlackApi {
  chat: {
    postMessage(a: {
      channel: string;
      thread_ts?: string;
      text: string;
      blocks?: unknown[];
      metadata: { event_type: string; event_payload: Record<string, unknown> & { key: string } };
      unfurl_links: false;
      unfurl_media: false;
    }): Promise<{ ts?: string }>;
    getPermalink(a: { channel: string; message_ts: string }): Promise<{ permalink?: string }>;
  };
  conversations: {
    replies(a: { channel: string; ts: string; oldest: string; limit: number; include_all_metadata: true; cursor?: string }): Promise<Page>;
    history(a: { channel: string; oldest: string; limit: number; include_all_metadata: true; cursor?: string }): Promise<Page>;
  };
}

/** Block Kit keys that hold identifiers, not text people read; redaction would break a button's. */
const IDENTIFIERS = new Set(["type", "action_id", "block_id", "value"]);

/** In a rendered message: links, citation numbers, marks (also cut short) and the short word before a cut. */
const KEPT = /(<[^<>]*>|\[\d\]|\[R[EDACT]{0,8}(?:\]|…)|[^\s<>=:"']{0,5}…)/;

/** Redacts around what {@link KEPT} matches: a second pass over it would break a link or lengthen a text past Slack's limit. */
const redactRendered = (s: string, keepUrls: boolean) =>
  s
    .split(KEPT)
    .map((part, i) => (i % 2 ? part : redact(part, { names: true, keepUrls }).text))
    .join("");

function redactStrings(v: Json, clean: (s: string) => string): Json {
  if (typeof v === "string") return clean(v);
  if (Array.isArray(v)) return v.map((x) => redactStrings(x, clean));
  if (v === null || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, IDENTIFIERS.has(k) ? x : redactStrings(x, clean)]));
}

/** The last pass over a message before Slack, queued or direct: secrets out, the text cut to Slack's limit. */
export function redactMessage(body: Pick<SlackBody, "text" | "blocks" | "keepLinks" | "rendered">): { text: string; blocks?: Json[] } {
  const keepUrls = body.keepLinks === true;
  const clean = (s: string) => (body.rendered === true ? redactRendered(s, keepUrls) : redact(s, { names: true, keepUrls }).text);
  const text = clean(body.text);
  return {
    text: text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n…` : text,
    ...(body.blocks && { blocks: redactStrings(body.blocks, clean) as Json[] }),
  };
}

function parse(reply: Reply): { target: SlackTarget; body: SlackBody } {
  const t = reply.target;
  const b = reply.body as Partial<SlackBody> | null;
  if (typeof t.channel !== "string" || typeof t.team !== "string" || (t.threadTs !== undefined && typeof t.threadTs !== "string")) {
    throw new SendError("a Slack target needs team, channel and, in a thread, threadTs", "rejected");
  }
  if (typeof b?.text !== "string" || (b.blocks !== undefined && !Array.isArray(b.blocks))) throw new SendError("a Slack body needs text", "rejected");
  return { target: t as SlackTarget, body: b as SlackBody };
}

/** Errors Slack answers with that do not say the call had no effect. */
const UNSURE = new Set(["internal_error", "fatal_error", "request_timeout", "service_unavailable"]);
const BAD_BLOCKS = new Set(["invalid_blocks", "invalid_blocks_format", "msg_blocks_too_long", "msg_too_long"]);
const RATE_LIMITED = new Set(["ratelimited", "rate_limited", "message_limit_exceeded"]);
/** Errors that trying again cannot mend. Any other (a token being rotated, a workspace moving) is retried. */
export const PERMANENT = new Set([
  ...BAD_BLOCKS,
  "channel_not_found",
  "is_archived",
  "not_in_channel",
  "thread_not_found",
  "cannot_reply_to_message",
  "no_text",
  "invalid_arguments",
  "invalid_metadata_format",
  "invalid_metadata_schema",
  "metadata_too_large",
  "restricted_action",
  "restricted_action_read_only_channel",
  "restricted_action_thread_only_channel",
  "restricted_action_non_threadable_channel",
]);

export const platformError = (err: unknown): string | undefined => {
  const e = err as { code?: unknown; data?: { error?: unknown } };
  return e.code === "slack_webapi_platform_error" && typeof e.data?.error === "string" ? e.data.error : undefined;
};

function sendError(method: string, err: unknown): SendError {
  const e = err as { code?: unknown; retryAfter?: number; message?: string };
  const code = platformError(err);
  if (e.code === "slack_webapi_rate_limited_error" || RATE_LIMITED.has(code ?? "")) return new SendError(`${method}: rate limited`, "rate_limited", (e.retryAfter ?? 30) * 1000);
  const outcome = code === undefined || UNSURE.has(code) ? "unsure" : PERMANENT.has(code) ? "rejected" : "retry";
  return new SendError(`${method}: ${code ?? e.message ?? String(err)}`, outcome);
}

export function slackReplySender(api: ReplySlackApi, log: Pick<Logger, "warn">): ReplySender {
  async function receipt(target: SlackTarget, ts: string): Promise<Receipt> {
    const url = await api.chat.getPermalink({ channel: target.channel, message_ts: ts }).then(
      (r) => r.permalink,
      (err: unknown) => void log.warn({ err, channel: target.channel }, "chat.getPermalink failed"),
    );
    // A top-level post starts its own thread.
    return { ts, discussionId: target.threadTs ?? ts, ...(url && { url }) };
  }

  return {
    lane: (reply) => `slack:${parse(reply).target.channel}`,

    async find(reply, onPage) {
      const { target, body } = parse(reply);
      const event = body.metadata?.event_type ?? MARKER_EVENT;
      const oldest = ((reply.createdAt.getTime() - CLOCK_SLACK_MS) / 1000).toFixed(6);
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const q = { channel: target.channel, oldest, limit: PAGE, include_all_metadata: true as const, ...(cursor && { cursor }) };
        if (page) await onPage?.();
        let r: Page;
        try {
          r = target.threadTs ? await api.conversations.replies({ ...q, ts: target.threadTs }) : await api.conversations.history(q);
        } catch (err) {
          throw sendError("marker search", err);
        }
        const found = r.messages?.find((m) => m.metadata?.event_type === event && (m.metadata.event_payload as { key?: unknown } | undefined)?.key === reply.idempotencyKey);
        if (found?.ts) return receipt(target, found.ts);
        cursor = r.response_metadata?.next_cursor || undefined;
        if (!cursor) return undefined;
      }
      return "unsure";
    },

    async send(reply) {
      const { target, body } = parse(reply);
      const { text, blocks: redacted } = redactMessage(body);
      const message = {
        channel: target.channel,
        ...(target.threadTs && { thread_ts: target.threadTs }),
        text,
        metadata: { event_type: body.metadata?.event_type ?? MARKER_EVENT, event_payload: { ...body.metadata?.event_payload, key: reply.idempotencyKey } },
        unfurl_links: false as const,
        unfurl_media: false as const,
      };
      const post = async (blocks?: unknown[]) => {
        const r = await api.chat.postMessage({ ...message, ...(blocks && { blocks }) });
        if (!r.ts) throw new Error("no ts in the answer");
        return r.ts;
      };
      let ts: string;
      try {
        ts = await post(redacted).catch((err: unknown) => {
          if (!body.blocks || !BAD_BLOCKS.has(platformError(err) ?? "")) throw err;
          log.warn({ err, channel: target.channel }, "slack rejected blocks; retrying as text");
          return post();
        });
      } catch (err) {
        throw sendError("chat.postMessage", err);
      }
      return receipt(target, ts);
    },

    sessionKeys(reply, { discussionId }) {
      const { target } = parse(reply);
      return discussionId ? [sessionKey.slack(target.team, target.channel, discussionId)] : [];
    },
  };
}
