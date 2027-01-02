import { App, ExpressReceiver, SocketModeReceiver } from "@slack/bolt";
import type { Logger } from "pino";
import type { Config } from "../config/index.js";
import { authorize } from "../guardrails/policy.js";
import { NOT_HERE, type Router } from "../router/index.js";
import { createSlackReader, type SlackReader, type SlackWebApi } from "../integrations/slack.js";
import { ALERT_EVENT_TYPE, alertEventIssue, parseAlertEvent, type AlertEvent } from "../triage/event.js";
import type { FollowUp } from "../triage/followup.js";
import { NOTE_VIEW } from "../triage/render.js";
import type { EventVia, TriageCommand } from "../triage/service.js";
import { parseAlertMessage, type AlertMessage } from "../triage/text.js";
import { redact } from "../integrations/redact.js";
import { redactMessage } from "../replies/slack.js";
import type { Json } from "../store/index.js";
import type { Notifier, ReplyTarget, Task } from "../task.js";
import { setTimeout as delay } from "node:timers/promises";
import { inboxRun } from "../inbox/context.js";
import { Withdrawn } from "../sessions/cause.js";
import { isCancel, type CancelHandler } from "../sessions/cancel.js";
import { erasedNotice, type Going } from "../sessions/log.js";
import { FOLLOW_UP_MISSING } from "../router/routes.js";
import { Dedupe, type EventDedupe } from "./dedupe.js";
import type { DurableEntries } from "./durable.js";
import { isDmMessage, type MaybeDm } from "./dm.js";
import { Inflight } from "./inflight.js";
import { stripMention } from "./mention.js";
import { boltLogger, superviseSocket } from "./socket.js";
import { parseCommand, type CommandHandler } from "../write-controls/commands.js";
import { isDeliberate, WriteRefused } from "../write-controls/gate.js";

/** Bolt's event types omit `files`, but a mention or DM posted with an upload carries them. */
const fileCount = (e: object) => (e as { files?: unknown[] }).files?.length ?? 0;

export interface SlackDeps {
  notifier: Notifier;
  slack: SlackReader;
}

/**
 * Alert triage's entry points (src/triage/service.ts); read on each event, since triage starts after the entry. The
 * entry calls the alert and rating ones; mentions reach `onCommand` and `onFollowUp` through the router's triage routes.
 */
export interface TriageHooks {
  onAlert(e: AlertEvent, via?: EventVia): Promise<void>;
  onMessage(m: AlertMessage, via?: EventVia): Promise<void>;
  onCommand(c: TriageCommand): Promise<void>;
  /** True when the thread has a triage and the follow-up was taken. */
  onFollowUp(f: FollowUp): Promise<boolean>;
  onRate(value: string, user: string, where: { channel: string; messageTs?: string }): Promise<string | undefined>;
  noteView(value: string, channel: string): object | undefined;
  onNote(metadata: string, user: string, note: string): Promise<void>;
  onSplit(value: string, user: string, where: { channel: string }): Promise<string | undefined>;
}

export function createSlack(
  cfg: Config,
  log: Logger,
  makeRouter: (d: SlackDeps) => Router,
  dedupe: EventDedupe = new Dedupe(),
  triage: () => TriageHooks | undefined = () => undefined,
  /** `stop` / `resume` (src/write-controls/): its answer, or undefined for any other message. */
  command?: CommandHandler,
  durable?: DurableEntries,
  /** `cancel` (src/sessions/cancel.ts), likewise; with the session log. */
  cancel?: CancelHandler,
) {
  const health = (_req: unknown, res: { writeHead(c: number): unknown; end(b: string): unknown }) => {
    res.writeHead(200);
    res.end("ok");
  };
  const logger = boltLogger(log);
  let app: App;
  let socket: ReturnType<typeof superviseSocket> | undefined;
  let onFatal: (err: unknown) => void = () => {};
  if (cfg.slack.mode === "socket") {
    // Outbound WebSocket: Slack delivers events and interactivity over it, so nothing is exposed for them. The
    // receiver's HTTP server (installerOptions.port, started with the first connect) serves only /healthz.
    const receiver = new SocketModeReceiver({
      appToken: cfg.secrets.slackAppToken!,
      logger,
      // superviseSocket reconnects instead (see there); one try per attempt so its backoff is the only one, and a
      // timeout because apps.connections.open has none and a black-holed request would stall reconnecting.
      autoReconnectEnabled: false,
      installerOptions: { port: cfg.slack.port, clientOptions: { retryConfig: { retries: 0 }, timeout: 10_000 } },
      customRoutes: [{ path: "/healthz", method: ["GET"], handler: health }],
    });
    app = new App({ token: cfg.secrets.slackBotToken, receiver, logger });
    socket = superviseSocket({
      client: receiver.client,
      log,
      first: () => app.start(),
      onFatal: (err) => onFatal(err),
    });
  } else {
    const receiver = new ExpressReceiver({
      signingSecret: cfg.secrets.slackSigningSecret!,
      endpoints: "/slack/events",
      logger,
    });
    receiver.router.get("/healthz", (_req, res) => void res.status(200).send("ok"));
    app = new App({ token: cfg.secrets.slackBotToken, receiver, logger });
  }
  let started = false;
  let stopped = false;

  /** Slack's Web API code when it rejected the message's blocks or their size (only these errors retry as text). */
  const rejectedBlocks = (err: unknown): string | undefined => {
    const code = (err as { data?: { error?: unknown } } | undefined)?.data?.error;
    return typeof code === "string" &&
      (code === "invalid_blocks" || code === "invalid_blocks_format" || code === "msg_blocks_too_long" || code === "msg_too_long")
      ? code
      : undefined;
  };

  // As queued replies are before they are posted; their links came with the answer or were built by code.
  const cleaned = (text: string, blocks?: unknown[]) => redactMessage({ text, ...(blocks && { blocks: blocks as Json[] }), keepLinks: true });

  const direct: Notifier = {
    async reply(t: ReplyTarget, raw: string, rawBlocks?: unknown[], mark?: string) {
      const { text, blocks } = cleaned(raw, rawBlocks);
      const metadata = mark && { metadata: { event_type: mark, event_payload: {} } };
      if (blocks) {
        try {
          await app.client.chat.postMessage({ channel: t.channel, thread_ts: t.threadTs, text, blocks: blocks as never, ...metadata });
          return;
        } catch (err) {
          const code = rejectedBlocks(err);
          if (!code) throw err;
          log.warn({ err, code, what: "reply", channel: t.channel }, "slack rejected blocks; retrying as text");
        }
      }
      await app.client.chat.postMessage({ channel: t.channel, thread_ts: t.threadTs, text, ...metadata });
    },
    async ephemeral(t: ReplyTarget, user: string, raw: string, rawBlocks?: unknown[]) {
      const { text, blocks } = cleaned(raw, rawBlocks);
      if (blocks) {
        try {
          await app.client.chat.postEphemeral({ channel: t.channel, user, thread_ts: t.threadTs, text, blocks: blocks as never });
          return;
        } catch (err) {
          const code = rejectedBlocks(err);
          if (!code) throw err;
          log.warn({ err, code, what: "ephemeral", channel: t.channel }, "slack rejected blocks; retrying as text");
        }
      }
      await app.client.chat.postEphemeral({ channel: t.channel, user, thread_ts: t.threadTs, text });
    },
    async upload(t: ReplyTarget, file: { bytes: Uint8Array; name: string; title: string }) {
      if (!t.threadTs) throw new Error("upload needs a thread");
      await app.client.files.uploadV2({ channel_id: t.channel, thread_ts: t.threadTs, file: Buffer.from(file.bytes), filename: file.name, title: file.title });
    },
    async react(t: ReplyTarget, ts: string, emoji: string) {
      await app.client.reactions.add({ channel: t.channel, timestamp: ts, name: emoji });
    },
  };
  const notifier = durable?.notifier(direct) ?? direct;
  const slack = createSlackReader(app.client as unknown as SlackWebApi, { token: cfg.secrets.slackBotToken });
  const router = makeRouter({ notifier, slack });
  const inflight = new Inflight();

  /** Best-effort Slack call: log and swallow so one failed post never becomes an unhandled rejection. */
  const safely = async (what: string, fn: () => Promise<void>, ctx: object) => {
    try {
      await fn();
    } catch (err) {
      log.warn({ err, what, ...ctx }, "slack call failed");
    }
  };

  /** A message event ready to be authorized and routed: channel mention or 1:1 DM. */
  interface Incoming {
    eventId: string;
    user: string;
    channel: string;
    ts: string;
    threadTs?: string;
    text: string;
    files?: number;
    dm?: boolean;
    botUserId?: string;
    team: string;
    /** The Slack event, for one the inbox could not store. */
    body: object;
    /** Posted by an app, under a person's name or not. */
    viaApp?: boolean;
  }

  /** Events the inbox did not store: their ack is withheld, so that Slack sends them again. */
  const unstored = new WeakSet<object>();

  /** Stores an event in the inbox. Deduped there; the shared dedupe then covers a redelivery to the direct path. */
  const store = async (eventId: string, body: object, add: () => Promise<void>): Promise<boolean> => {
    try {
      await add();
    } catch (err) {
      log.error({ err, eventId }, "event not stored in the inbox");
      unstored.add(body);
      // A `stop`-like message was marked before it was stored.
      await dedupe.forget(eventId);
      return false;
    }
    await dedupe.isDuplicate(eventId);
    return true;
  };

  /** Routes a task, or has `route` go on with it; a failure is answered, except one that is to be tried again from the inbox. */
  const handleTask = async (task: Task, going?: Going) => {
    try {
      await router.handle(task, going);
    } catch (err) {
      const run = inboxRun.getStore();
      if (run && (run.failed !== undefined || run.signal.aborted)) throw err;
      // A stop or freeze is deliberate: keep it out of error alerts.
      if (isDeliberate(err)) log.info({ taskId: task.id, reason: err.reason }, "task refused");
      else if (err instanceof Withdrawn) log.info({ taskId: task.id, why: err.why }, "task left out: stopped, or its session's content was deleted");
      else log.error({ err, taskId: task.id }, "task failed");
      // Let a retry of this event run again instead of dropping it as a duplicate.
      if (!run) await dedupe.forget(task.id);
      // Whoever stopped it was told.
      if (err instanceof Withdrawn && err.why === "cancelled") return;
      await safely(
        "reply",
        () => notifier.reply(task.reply, err instanceof WriteRefused ? err.message : err instanceof Withdrawn ? erasedNotice(task.text) : "Something went wrong handling that. It has been logged."),
        { eventId: task.id },
      );
    }
  };

  /**
   * Shared pipeline for `app_mention` and DM `message` events. DMs skip the channel allowlist: each
   * user's DM has its own D-channel id, so `slack.allowedChannels` (channel ids) could never match.
   * The user allowlist applies to both.
   */
  const runTask = async (input: Incoming) => {
    const { eventId, user, channel, ts } = input;
    // Before a command or the inbox gets it. Code parses it, so only known shapes; a model gets it redacted in full.
    const text = redact(input.text, { knownOnly: true }).text;
    await inflight.track(
      (async () => {
        const reply: ReplyTarget = {
          kind: "slack",
          channel,
          threadTs: input.threadTs ?? ts,
        };
        const decision = authorize(
          { allowedChannels: input.dm ? [] : cfg.slack.allowedChannels, allowedUsers: cfg.slack.allowedUsers },
          channel,
          user,
        );
        // Before the router, and whatever the allowlists say of an SRE: no model is asked.
        const answer = await command?.(text, user, !!input.viaApp, decision.ok);
        if (answer !== undefined) {
          await safely("reply", () => notifier.reply(reply, answer), { eventId });
          return;
        }
        if (!decision.ok) {
          // Quiet 🚫 reaction instead of a public message: no channel noise, no hint to outsiders.
          log.info({ eventId, user, channel, reason: decision.reason, ...(input.dm && { dm: true }) }, "denied");
          await safely("react", () => notifier.react(reply, ts, "no_entry_sign"), { eventId });
          if (durable?.on.slack) await safely("record", () => durable.refused(input.team, channel, input.threadTs ?? ts, user), { eventId });
          return;
        }

        // Before the inbox, where it would wait behind what it is to stop.
        const cancelled = await cancel?.({ event: eventId, text: input.text, user, team: input.team, channel, threadTs: input.threadTs ?? ts, viaApp: !!input.viaApp });
        if (cancelled !== undefined) {
          await safely("reply", () => notifier.reply(reply, cancelled), { eventId });
          return;
        }

        const task: Task = {
          id: eventId,
          source: "slack",
          actor: { id: user },
          text,
          reply,
          triggerTs: ts,
          ...(input.threadTs && { thread: { ts: input.threadTs } }),
          ...(input.files && { files: input.files }),
          ...(input.dm && { dm: true }),
          ...(input.viaApp && { viaApp: true }),
          ...(input.botUserId && { botUserId: input.botUserId }),
        };
        log.info({ taskId: task.id, user, channel, ...(input.dm && { dm: true }) }, "task received");
        if (durable?.on.slack) await store(eventId, input.body, () => durable.storeTask(task, input.team));
        else await handleTask(task);
      })(),
    );
  };

  /** The inbox dedupes what it stores; `stop`, `resume` and `cancel` are answered before it. */
  const dedupedHere = (text: string) => !durable?.on.slack || parseCommand(text) !== undefined || (!!cancel && isCancel(text));

  app.event("app_mention", async ({ event, body, context }) => {
    // Bolt acks the request (HTTP response or socket envelope) itself; the work below runs after the 3s window is safe.
    const eventId = (body as { event_id?: string }).event_id ?? `${event.channel}:${event.ts}`;
    const user = event.user;
    if (!user || !context.botUserId) return;
    const text = stripMention(event.text, context.botUserId);
    if (dedupedHere(text) && (await dedupe.isDuplicate(eventId))) return;

    await runTask({
      eventId,
      user,
      channel: event.channel,
      ts: event.ts,
      ...(event.thread_ts && { threadTs: event.thread_ts }),
      text,
      files: fileCount(event),
      botUserId: context.botUserId,
      team: (body as { team_id?: string }).team_id ?? context.teamId ?? "",
      body,
      viaApp: !!event.bot_id,
    });
  });

  const teamOf = (body: object, context: { teamId?: string }) => (body as { team_id?: string }).team_id ?? context.teamId ?? "";

  /** Stores the deliveries of an alert post to agents, apart from any triage of it. Stored again they change nothing. */
  const handOut = async (eventId: string, body: object, add: () => Promise<void>) => {
    try {
      await add();
    } catch (err) {
      log.error({ err, eventId }, "alert not handed to agents; Slack is to send it again");
      unstored.add(body);
    }
  };

  /**
   * Stores an alert event. When the inbox can't, the thread is told that triage is off, and the event is acked: a
   * redelivery would add a triage under that notice. With `forAgents` Slack does send it again, for the agents alone.
   */
  const storeAlert = async (eventId: string, body: object, channel: string, ts: string, add: () => Promise<void>, forAgents?: () => Promise<void>, graceMs = 0) => {
    const untriaged = `untriaged:${eventId}`;
    if (forAgents) {
      if (await dedupe.isDuplicate(untriaged)) return handOut(eventId, body, forAgents);
      await dedupe.forget(untriaged);
    }
    if (await store(eventId, body, add)) return;
    if (forAgents) await dedupe.isDuplicate(untriaged);
    else unstored.delete(body);
    const notice = async () => {
      if (graceMs) {
        await delay(graceMs);
        if (await durable?.isExact({ channel, ts })) return;
      }
      const m = durable?.unavailable(channel);
      if (!m || (await dedupe.isDuplicate(`triage-unavailable:${channel}:${ts}`))) return;
      await safely("triage", () => app.client.chat.postMessage({ channel, thread_ts: ts, text: m.text, blocks: m.blocks as never }).then(() => {}), { eventId });
    };
    // Not awaited past the grace: the ack must not wait for it.
    if (graceMs) void inflight.track(notice());
    else await notice();
  };

  // An event for the inbox is acked once stored (docs/design/019 §1); Bolt itself acks before its listeners run.
  if (durable?.on.slack || durable?.on.triage) {
    const process = app.processEvent.bind(app);
    app.processEvent = async (event) => {
      const e = (event.body as { event?: { type?: string; channel_type?: string; user?: string; text?: string } }).event;
      // An SRE's `stop` / `resume` is never stored, and is acked at once.
      if (e?.user && cfg.writeControls.sre.includes(e.user) && parseCommand((e.text ?? "").replace(/<@[^>]*>/g, " ")) !== undefined) return process(event);
      const toInbox =
        e?.type === "app_mention" || (e?.type === "message" && e.channel_type === "im")
          ? durable.on.slack
          : (e?.type === "message" || e?.type?.startsWith("message_metadata_")) && durable.on.triage;
      if (!toInbox) return process(event);
      let ack: Parameters<typeof event.ack> | undefined;
      await process({ ...event, ack: async (...args) => void (ack = args) });
      // HTTP answers 500, socket mode leaves it unacked.
      if (unstored.has(event.body)) throw new Error("the event was not stored; Slack is to send it again");
      if (ack) await event.ack(...ack);
    };
  }

  // 1:1 messages to the app's Messages tab arrive as `message.im` (no @mention) and become tasks. Channel and group
  // messages (message.channels / .groups) never do: alert triage reads other bots' top-level posts (triage.textAlerts);
  // Bolt drops this app's own.
  app.event("message", async ({ event, body, context }) => {
    const e = event as unknown as MaybeDm;
    if (!isDmMessage(e)) {
      const hooks = triage();
      const alert = hooks || durable?.hasAgents ? parseAlertMessage(event) : undefined;
      if (!alert) return;
      const eventId = (body as { event_id?: string }).event_id ?? `message:${alert.channel}:${alert.ts}`;
      const via: EventVia = { type: "message", eventId, ...(context.retryNum !== undefined && { retry: context.retryNum }) };
      // Layer 1 of a triage's trail: Slack delivered the post. Only in triage channels: other bots' posts elsewhere
      // are no concern of triage.
      const inTriage = !!hooks && cfg.triage.channels.includes(alert.channel);
      if (inTriage) log.info({ ...via, channel: alert.channel, ts: alert.ts, botId: alert.botId }, "triage: slack event");
      const forAgents = durable?.textForAgents(alert, teamOf(body, context));
      if (durable?.on.triage && durable.expectsText(alert)) {
        // The post's metadata event may still arrive, and triage it: wait for it as onMessage does before saying not.
        await storeAlert(eventId, body, alert.channel, alert.ts, () => durable.storeText(alert, via, teamOf(body, context), !!forAgents), forAgents, cfg.triage.textAlerts.graceSec * 1000);
        return;
      }
      if (forAgents) await handOut(eventId, body, forAgents);
      if (!hooks) return;
      if (await dedupe.isDuplicate(eventId)) {
        if (inTriage) log.info({ ...via, channel: alert.channel, ts: alert.ts }, "triage: slack event delivered again");
        return;
      }
      await safely("triage", () => hooks.onMessage(alert, via), { eventId });
      return;
    }
    const eventId = (body as { event_id?: string }).event_id ?? `${e.channel}:${e.ts}`;
    if (dedupedHere(context.botUserId ? stripMention(e.text, context.botUserId) : e.text) && (await dedupe.isDuplicate(eventId))) return;

    await runTask({
      eventId,
      user: e.user,
      channel: e.channel,
      ts: e.ts,
      ...(e.thread_ts && { threadTs: e.thread_ts }),
      text: context.botUserId ? stripMention(e.text, context.botUserId) : e.text,
      files: fileCount(e),
      dm: true,
      viaApp: "bot_id" in event && !!event.bot_id,
      ...(context.botUserId && { botUserId: context.botUserId }),
      team: (body as { team_id?: string }).team_id ?? context.teamId ?? "",
      body,
    });
  });

  // O2's alert posts and their edits carry `o2_alert` message metadata (docs/design/006-alert-triage.md §2); the app
  // subscribes to that event type only. Not a task: triage posts its own reply (src/triage/), after its own checks.
  for (const type of ["message_metadata_posted", "message_metadata_updated"] as const) {
    app.event(type, async ({ event, body, context }) => {
      const hooks = triage();
      if (!hooks && !durable?.hasAgents) return;
      const raw = event as { channel_id?: string; message_ts?: string; metadata?: { event_type?: string } };
      // Only o2_alert events are ours; another app's metadata is no concern of the bot's.
      if (raw.metadata?.event_type !== ALERT_EVENT_TYPE) return;
      const eventId = (body as { event_id?: string }).event_id ?? `${type}:${raw.channel_id}:${raw.message_ts}`;
      const via: EventVia = { type, eventId, ...(context.retryNum !== undefined && { retry: context.retryNum }) };
      // Layer 1 of a triage's trail: Slack delivered the post's metadata event.
      log.info({ ...via, channel: raw.channel_id, ts: raw.message_ts }, "triage: slack event");
      const alert = parseAlertEvent(event);
      if (!alert) {
        log.warn({ ...via, channel: raw.channel_id, ts: raw.message_ts, issue: alertEventIssue(event) }, "triage: o2_alert event not read");
        return;
      }
      // Also of Moose's own app, which O2 may post with: nothing that Moose itself posts has this event type.
      const forAgents = durable?.alertForAgents(alert, teamOf(body, context));
      if (durable?.on.triage && (await durable.expects(alert))) {
        await storeAlert(eventId, body, alert.channel, alert.ts, () => durable.storeAlert(alert, via, teamOf(body, context), !!forAgents), forAgents);
        return;
      }
      if (forAgents) await handOut(eventId, body, forAgents);
      if (!hooks) return;
      if (await dedupe.isDuplicate(eventId)) {
        log.info({ ...via, channel: alert.channel, ts: alert.ts }, "triage: slack event delivered again");
        return;
      }
      await safely("triage", () => hooks.onAlert(alert, via), { eventId });
    });
  }

  /** A rating or its note: slack.allowedUsers only, since triage channels are listed apart from slack.allowedChannels. */
  const mayRate = (user: string) => {
    const decision = authorize({ allowedChannels: [], allowedUsers: cfg.slack.allowedUsers }, "", user);
    if (!decision.ok) log.info({ user, reason: decision.reason }, "triage rating denied");
    return decision;
  };

  // Triage rating buttons. Not `<skill>:<action>`: no skill behind them. Only in triage channels.
  app.action(/^triage\.rate\.(up|down|real|normal|wrong)$/, async ({ ack, action, body, respond }) => {
    await ack();
    const hooks = triage();
    const channel = (body as { channel?: { id?: string } }).channel?.id;
    if (!hooks || !channel || !cfg.triage.channels.includes(channel)) return;
    const messageTs = (body as { message?: { ts?: string } }).message?.ts;
    const value = (action as { value?: string }).value ?? "";
    const decision = mayRate(body.user.id);
    if (!decision.ok) {
      await safely("respond", () => respond({ response_type: "ephemeral", replace_original: false, text: `Sorry, ${decision.reason}.` }).then(() => {}), { action: "triage.rate" });
      return;
    }
    try {
      // Slack's trigger_id lasts 3 s. Not awaited before onRate: the client's retries would delay the label.
      const view = hooks.noteView(value, channel);
      const trigger = (body as { trigger_id?: string }).trigger_id;
      const opened = view && trigger ? safely("note", () => app.client.views.open({ trigger_id: trigger, view: view as never }).then(() => {}), { action: "triage.rate" }) : undefined;
      const text = await hooks.onRate(value, body.user.id, { channel, ...(messageTs && { messageTs }) });
      if (text) await safely("respond", () => respond({ response_type: "ephemeral", replace_original: false, text }).then(() => {}), { action: "triage.rate" });
      await opened;
    } catch (err) {
      log.error({ err }, "triage rating failed");
    }
  });

  app.view(NOTE_VIEW, async ({ ack, view, body }) => {
    const decision = mayRate(body.user.id);
    // The modal stays open and shows why.
    if (!decision.ok) return void (await ack({ response_action: "errors", errors: { note: `Sorry, ${decision.reason}.` } }));
    await ack();
    const note = view.state.values.note?.text?.value ?? "";
    try {
      await triage()?.onNote(view.private_metadata, body.user.id, note);
    } catch (err) {
      log.error({ err }, "triage note failed");
    }
  });

  // Splitting an alert out of its incident (src/triage/): the same allowlists as a mention.
  app.action(/^triage\.split(\.\d+)?$/, async ({ ack, action, body, respond }) => {
    await ack();
    const hooks = triage();
    const channel = (body as { channel?: { id?: string } }).channel?.id;
    if (!hooks || !channel) return;
    const decision = authorize({ allowedChannels: cfg.slack.allowedChannels, allowedUsers: cfg.slack.allowedUsers }, channel, body.user.id);
    try {
      const text = decision.ok ? await hooks.onSplit((action as { value?: string }).value ?? "", body.user.id, { channel }) : `Sorry, ${decision.reason}.`;
      if (text) await safely("respond", () => respond({ response_type: "ephemeral", replace_original: false, text }).then(() => {}), { action: "triage.split" });
    } catch (err) {
      log.error({ err }, "triage split failed");
      await safely("respond", () => respond({ response_type: "ephemeral", replace_original: false, text: "The split didn't work. It has been logged." }).then(() => {}), { action: "triage.split" });
    }
  });

  // Button clicks (e.g. Undo). Action ids are `<skill>:<action>`; the same allowlists apply.
  app.action(/^[a-z][a-z0-9-]*:[a-z0-9_-]+$/i, async ({ ack, action, body, respond }) => {
    await ack();
    const value = (action as { value?: string }).value ?? "";
    const actionId = (action as { action_id: string }).action_id;
    const channel = (body as { channel?: { id?: string } }).channel?.id;
    const user = body.user.id;
    if (!channel) return;
    // As for the request: in a DM the channels do not count.
    const decision = authorize(
      { allowedChannels: channel.startsWith("D") ? [] : cfg.slack.allowedChannels, allowedUsers: cfg.slack.allowedUsers },
      channel,
      user,
    );
    if (!decision.ok) {
      await safely("respond", () => respond({ response_type: "ephemeral", replace_original: false, text: `Sorry, ${decision.reason}.` }).then(() => {}), { actionId });
      return;
    }
    await inflight.track(
      (async () => {
        try {
          const text = await router.handleAction(actionId, value, { id: user }, channel);
          if (text) await safely("respond", () => respond({ replace_original: true, text }).then(() => {}), { actionId });
        } catch (err) {
          if (isDeliberate(err)) log.info({ actionId, reason: err.message }, "action refused");
          else log.error({ err, actionId }, "action failed");
          const failed = err instanceof WriteRefused ? err.message : "That didn't work. It has been logged.";
          await safely("respond", () => respond({ response_type: "ephemeral", replace_original: false, text: failed }).then(() => {}), { actionId });
        }
      })(),
    );
  });

  // A thumbs-up or check-mark on an approval card (docs/actions.md). Code finds the card; other messages are ignored.
  // Listened for only when an action type takes reactions: each one costs a route and a span with its user.
  const takeReactions = () =>
    app.event("reaction_added", async ({ event }) => {
      const { user, reaction, item } = event;
      if (item.type !== "message" || !/^(\+1|thumbsup|white_check_mark)(::skin-tone-[2-6])?$/.test(reaction)) return;
      if (!authorize({ allowedChannels: cfg.slack.allowedChannels, allowedUsers: cfg.slack.allowedUsers }, item.channel, user).ok) return;
      await inflight.track(
        router.handleAction("action:reaction", item.ts, { id: user }, item.channel).then(
          () => {},
          (err) => log.error({ err, channel: item.channel, user }, "reaction not handled"),
        ),
      );
    });

  /** The allowlists may have changed since the request. */
  const stillAllowed = (channel: string, user: string, dm: boolean | undefined) =>
    authorize({ allowedChannels: dm ? [] : cfg.slack.allowedChannels, allowedUsers: cfg.slack.allowedUsers }, channel, user).ok;

  durable?.handle(
    async (task) => {
      if (!stillAllowed(task.reply.channel, task.actor.id, task.dm)) return notifier.reply(task.reply, NOT_HERE);
      return handleTask(task, await durable.route());
    },
    async (work, reply) => {
      const hooks = triage();
      if (!hooks) return;
      if (!stillAllowed(reply.channel, ("command" in work ? work.command : work.followUp).user, false)) return notifier.reply(reply, NOT_HERE);
      if ("command" in work) return hooks.onCommand(work.command);
      if (!(await hooks.onFollowUp(work.followUp))) await notifier.reply(reply, FOLLOW_UP_MISSING);
    },
    async (id, a) => {
      const { asked, channel } = a.thread;
      return stillAllowed(channel, asked.user, asked.dm) && router.goOn(id, a);
    },
  );

  return {
    app,
    notifier,
    takeReactions,
    /**
     * Starts receiving. Socket mode does not wait for Slack: the connection is retried in the background (a Slack
     * outage must not hold up the process or the O2 entry), and `fatal` is called if Slack refuses the app token.
     */
    async start(fatal: (err: unknown) => void) {
      if (stopped) return;
      started = true;
      onFatal = fatal;
      if (socket) socket.start();
      else await app.start(cfg.slack.port);
    },
    /** Stops receiving new events; safe before start (a signal during startup). */
    async stop() {
      stopped = true;
      socket?.stop();
      if (started) await app.stop();
    },
    drain: (timeoutMs: number) => inflight.drain(timeoutMs),
  };
}
