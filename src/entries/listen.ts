import type { Config } from "../config/index.js";
import { quietFor } from "../config/apis.js";
import type { Logger } from "pino";
import type { SlackMessage, SlackReader } from "../integrations/slack.js";
import type { Task } from "../task.js";

/** A configured route that serves its channels without being mentioned (`routes.<name>.listen`). */
export interface ListenRoute {
  name: string;
  channels: readonly string[];
  /** Users and groups whose reply hands the thread over until the bot is mentioned again. */
  quietFor: readonly string[];
}

/** The routes with `listen`, in config order. Built-in routes never have it (config validation refuses it). */
export function listenRoutes(cfg: Pick<Config, "routes">): ListenRoute[] {
  const out: ListenRoute[] = [];
  for (const [name, r] of Object.entries(cfg.routes)) {
    if (r.listen === undefined) continue;
    out.push({ name, channels: r.allowedChannels, quietFor: quietFor(r) });
  }
  return out;
}

/** A Slack `message` event, as much as listening needs (Bolt's union is wide). */
export interface ListenEvent {
  channel: string;
  ts: string;
  user?: string;
  text?: string;
  thread_ts?: string;
  /** Of a reply: who started its thread. */
  parent_user_id?: string;
  bot_id?: string;
  subtype?: string;
  channel_type?: string;
}

export interface Listener {
  /** Whether it is a person's message in a listening route's channel: only then can `take` give a route. */
  hears(event: Partial<ListenEvent> | undefined): event is ListenEvent;
  /** The route that takes this `message` event, or undefined. */
  take(event: ListenEvent, botUserId: string | undefined): Promise<string | undefined>;
  /** A quietFor person replied in the task's thread after the last mention: post nothing. */
  quiet(task: Pick<Task, "reply" | "thread" | "triggerTs" | "botUserId">): Promise<boolean>;
}

/** A message with files, and a reply that is also shown in the channel. Any other subtype is an edit or a notice. */
const PEOPLES = new Set<string | undefined>([undefined, "file_share", "thread_broadcast"]);
/** A reply under a fresh post is taken while its run may still be working. */
const FRESH_MS = 10 * 60_000;
/** Group membership changes rarely; a cache keeps thread reads quick. */
const GROUP_TTL_MS = 5 * 60_000;

const tsMs = (ts: string): number => Number(ts) * 1000;
const hasBotMention = (text: string, botUserId: string): boolean => {
  const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`<@${escaped}(\\|[^>]*)?>`).test(text);
};

/**
 * Watches the channels of routes with `listen` (docs/design/024-api-operations.md §3): people's new posts and the
 * first author's replies while the bot handles the thread. Bots, edits, mentions and quietFor people are refused,
 * and a quietFor reply hands the thread over until the bot is mentioned again.
 */
export function createListener(o: {
  routes: ListenRoute[];
  slack: Pick<SlackReader, "thread">;
  groupMembers: (id: string) => Promise<string[]>;
  log: Pick<Logger, "info" | "warn">;
  now?: () => number;
}): Listener | undefined {
  if (!o.routes.length) return undefined;
  const now = o.now ?? Date.now;
  const byChannel = new Map<string, ListenRoute>();
  for (const r of o.routes) for (const c of r.channels) if (!byChannel.has(c)) byChannel.set(c, r);
  const groups = new Map<string, { at: number; members: Promise<string[]> }>();

  /** The group's members; a failure is not cached. */
  const members = (group: string): Promise<string[]> => {
    const hit = groups.get(group);
    if (hit && now() - hit.at < GROUP_TTL_MS) return hit.members;
    const p = o.groupMembers(group);
    groups.set(group, { at: now(), members: p });
    p.catch(() => void groups.delete(group));
    return p;
  };

  /** Whether `user` is one of the route's quietFor people. Yes when a group cannot be read: rather silent than in their way. */
  const isQuietPerson = async (route: ListenRoute, user: string): Promise<boolean> => {
    if (route.quietFor.includes(user)) return true;
    for (const group of route.quietFor.filter((id) => id.startsWith("S"))) {
      try {
        if ((await members(group)).includes(user)) return true;
      } catch (err) {
        o.log.warn({ err, group, route: route.name }, "listener: user group not read; staying quiet");
        return true;
      }
    }
    return false;
  };

  /** Whether a quietFor person replied after the last mention of the bot. */
  const handedOver = async (route: ListenRoute, messages: SlackMessage[], botUserId: string | undefined): Promise<boolean> => {
    const mentioned = messages.findLastIndex((m) => !!botUserId && !!m.mentions?.includes(botUserId));
    // The first message is the request, whoever wrote it.
    for (const m of messages.slice(Math.max(mentioned, 0) + 1)) {
      if (m.userId && !m.bot && (await isQuietPerson(route, m.userId))) return true;
    }
    return false;
  };

  const hears = (e: Partial<ListenEvent> | undefined): e is ListenEvent =>
    !!e?.channel && byChannel.has(e.channel) && e.channel_type !== "im" && e.channel_type !== "mpim" && !!e.user && e.text !== undefined && !e.bot_id && PEOPLES.has(e.subtype);

  return {
    hears,

    async take(event, botUserId) {
      const route = byChannel.get(event.channel);
      if (!route || !hears(event) || !event.user || event.text === undefined) return undefined;
      // Slack also delivers a mention as app_mention; it belongs to the router, not here.
      if (!botUserId || hasBotMention(event.text, botUserId)) return undefined;
      // Checked again below; here it saves reading the thread for everybody else's replies.
      if (event.parent_user_id && event.parent_user_id !== event.user) return undefined;
      if (await isQuietPerson(route, event.user)) return undefined;

      const rootTs = event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : undefined;
      if (!rootTs) return route.name;

      let messages: SlackMessage[];
      try {
        messages = await o.slack.thread(event.channel, rootTs);
      } catch (err) {
        o.log.warn({ err, channel: event.channel, ts: event.ts }, "listener: thread not read; not taking the reply");
        return undefined;
      }
      const root = messages[0];
      // Only the thread's first author, and only a person: anyone else has to mention the bot.
      if (!root || root.bot || root.userId !== event.user) return undefined;
      if (await handedOver(route, messages, botUserId)) return undefined;
      const botInThread = messages.some((m) => !!botUserId && m.userId === botUserId);
      if (botInThread) return route.name;
      return now() - tsMs(root.ts) < FRESH_MS ? route.name : undefined;
    },

    async quiet(task) {
      const route = byChannel.get(task.reply.channel);
      if (!route) return false;
      const threadTs = task.thread?.ts ?? task.triggerTs;
      if (!threadTs) return false;
      let messages: SlackMessage[];
      try {
        messages = await o.slack.thread(task.reply.channel, threadTs);
      } catch (err) {
        o.log.warn({ err, channel: task.reply.channel, triggerTs: task.triggerTs }, "listener: thread not read; staying quiet");
        return true;
      }
      return handedOver(route, messages, task.botUserId);
    },
  };
}
