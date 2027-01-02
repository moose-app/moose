import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import type { AgentDeliveries } from "../agents/deliveries.js";
import type { PostedEvent } from "../agents/match.js";
import { inboxRun, type Detached, type InboxRun } from "../inbox/context.js";
import { LINK_COMMAND } from "../identity/commands.js";
import { InboxWorker, type Batch, type Handler } from "../inbox/worker.js";
import type { Arrival } from "../peers/contract.js";
import { RELAYED_EVENT } from "../replies/relayed.js";
import type { SlackBody, SlackTarget } from "../replies/slack.js";
import { settle, TASK, type TaskPayload } from "../sessions/adding.js";
import { attach } from "../sessions/attach.js";
import { cause, Withdrawn, type Cause } from "../sessions/cause.js";
import { erasedNotice, type Going, type SessionLog } from "../sessions/log.js";
import { slackPlace } from "../sessions/places.js";
import type { Audience } from "../sessions/visibility.js";
import { WOKEN } from "../sessions/waiting.js";
import type { Config } from "../config/index.js";
import { LeaseLost, type Json, type Transactor, type Tx } from "../store/index.js";
import type { Inbox, InboxEvent } from "../store/inbox.js";
import type { Reply, ReplyOutbox } from "../store/replies.js";
import { sessionKey, type Sessions } from "../store/sessions.js";
import type { Notifier, Task } from "../task.js";
import { alertPosted, textPosted } from "../triage/agent-events.js";
import { firingKey, type AlertEvent } from "../triage/event.js";
import { type EventVia, type TriageService, type TriageSlack } from "../triage/service.js";
import type { AlertMessage } from "../triage/text.js";

// Slack mentions, DMs and alert posts through the event inbox (docs/design/019 §1): stored before Slack is answered,
// run from the inbox, replies written to the reply outbox. Switched per entry by config `inbox.slack` and
// `inbox.triage`; the handlers stay registered when a switch is off, so that stored events are still run.

const ALERT = "triage.alert";
const TEXT = "triage.message";
/** A triage or follow-up a mention asked for, run apart from its thread. */
const DETACHED = "triage.detached";
/** Another agent's answer to go on with (docs/design/031 §4). */
const ARRIVED = "agent.answer";
const FAILED = "Something went wrong handling that. It has been logged.";
/** Sessions held at once, by users' requests and by alerts each; the RunManager bounds the runs. */
const CONCURRENCY = 100;
/** Longest wait for a triage reply to be posted, so that it can be edited. */
const POSTED_WAIT_MS = 5 * 60_000;
/** Skip reason of the skipped reply-outbox row that claims a reply's peer images. */
const UPLOAD_CLAIM = "peer image upload claimed; not repeated on a rerun";

export interface DurableOptions {
  db: Transactor;
  inbox: Inbox;
  outbox: ReplyOutbox;
  sessions: Sessions;
  /** Delivers what was just written without waiting for the next poll. */
  wake(): void;
  holder: string;
  switches: { slack: boolean; triage: boolean };
  /** Read on each event: triage starts after the entry. */
  triage(): TriageService | undefined;
  /** With sessionLog.enabled: messages are written with their events, and what a deletion came after is left out. */
  sessionLog?: SessionLog | undefined;
  /** As `WorkerOptions.known`. */
  known?: Set<string>;
  /** With agents: alert posts are handed to those that subscribe to them, `triage` says which posts are alerts. */
  agents?: { deliveries: Pick<AgentDeliveries, "takes" | "mayStore" | "store">; triage: Config["triage"] } | undefined;
  log: Pick<Logger, "info" | "warn" | "error">;
  pollMs?: number;
  leaseMs?: number;
  backoffMs?: number[];
  concurrency?: number;
  /** Overrides POSTED_WAIT_MS; tests shorten it. */
  postedWaitMs?: number;
}

type AlertPayload = { alert: AlertEvent; via: EventVia; team: string };
type TextPayload = { message: AlertMessage; via: EventVia; team: string };
type ArrivedPayload = { arrival: Arrival; team: string };
type DetachedPayload = { work: Detached; reply: Task["reply"]; team: string };
/**
 * In a payload: the session keys it was asked under, by whom (null: an alert) and, when another event led to it, when
 * that one arrived. `first`: the key of the event that started the run which goes on in this one.
 */
type Asked = { asked?: { keys: string[]; by?: string | null; at?: string }; first?: string };
/** What a stored event writes to the session log. */
type Said = { key: string; dedupeKey: string; channel: string; body: { [key: string]: Json } };

const json = (v: unknown) => v as Json;

/** Whom and when an event is for. */
function causeOf(e: InboxEvent): Cause {
  const { asked, first } = e.payload as Asked;
  return {
    keys: asked?.keys ?? [],
    by: asked?.by,
    at: asked?.at ?? e.createdAt.toISOString(),
    event: { id: e.id, key: first ?? `${e.source}:${e.dedupeKey}`, ...(first !== undefined && { woken: true }) },
  };
}

export function createDurableEntries(o: DurableOptions) {
  const worker = new InboxWorker({
    db: o.db,
    inbox: o.inbox,
    holder: o.holder,
    log: o.log,
    // A reply must not wait for a merge window.
    settleMs: 0,
    concurrency: o.concurrency ?? CONCURRENCY,
    // Each event is completed as its run ends: a later one's failure neither repeats it nor is charged to the rest.
    maxEvents: 1,
    ...(o.known && { known: o.known }),
    ...(o.pollMs !== undefined && { pollMs: o.pollMs }),
    ...(o.leaseMs !== undefined && { leaseMs: o.leaseMs }),
    ...(o.backoffMs && { backoffMs: o.backoffMs }),
  });

  const threadKey = (team: string, channel: string, ts: string) => sessionKey.slack(team, channel, ts);

  async function addReply(tx: Tx, key: string, team: string, channel: string, threadTs: string | undefined, body: SlackBody) {
    // A top-level post has no thread yet: its session is the reply's own.
    const { sessionId } = await o.sessions.resolve(tx, threadKey(team, channel, threadTs ?? key));
    const target: SlackTarget = { kind: "slack", team, channel, ...(threadTs && { threadTs }) };
    // The links in these replies were built by code or came with the answer: redaction leaves them openable.
    const added = await o.outbox.add(tx, { idempotencyKey: key, sessionId, target, body: json({ keepLinks: true, ...body }) });
    return { ...added, sessionId };
  }

  /** A write of the run's; after one fails, all do, so that no later reply takes a failed one's place. */
  async function written<T>(run: InboxRun, fn: () => Promise<T>): Promise<T> {
    if (run.failed !== undefined) throw run.failed;
    try {
      return await fn();
    } catch (err) {
      run.failed = err;
      throw err;
    }
  }

  type RunState = {
    lastReply?: { sessionId: string; key: string };
    /** The claim for the images following one reply: taken once per run, then shared by its later images. */
    uploadClaim?: { key: string; claimed: Promise<boolean> };
    /** The wait for a reply to be posted, shared by every image of the run that follows it. */
    postWaits?: Map<string, Promise<string>>;
  };
  /** Per inbox run: the reply it queued last, and the peer images' claim and waits for that run. */
  const runState = new WeakMap<InboxRun, RunState>();

  function stateOf(run: InboxRun) {
    let s = runState.get(run);
    if (!s) runState.set(run, (s = {}));
    return s;
  }

  /** The one wait for `key` shared by this run's images, so a set does not wait out its timeout once per image. */
  function waitPosted(run: InboxRun, sessionId: string, key: string): Promise<string> {
    const state = stateOf(run);
    const id = `${sessionId}:${key}`;
    state.postWaits ??= new Map();
    let p = state.postWaits.get(id);
    if (!p) {
      p = posted(run, sessionId, key, false);
      state.postWaits.set(id, p);
    }
    return p;
  }

  function notifier(direct: Notifier): Notifier {
    const upload = direct.upload;
    const n: Notifier = {
      ...direct,
      async reply(t, text, blocks, mark) {
        const run = inboxRun.getStore();
        if (!run) return direct.reply(t, text, blocks, mark);
        const key = `slack:${run.owner}:${run.replies++}`;
        const added = await written(run, () =>
          run.write(async (tx) => {
            // Stopped since its run ended: here, a stop has either come before the reply or finds it given.
            if (!run.wrote && (await o.sessionLog?.withdrawn(tx)) === "cancelled") return undefined;
            const reply = await addReply(tx, key, run.team, t.channel, t.threadTs, {
              text,
              ...(blocks && { blocks: blocks as Json[] }),
              ...(mark && { metadata: { event_type: mark, event_payload: {} } }),
            });
            // Not when an earlier try of the event has replied: this answer is not posted.
            if (run.answers && !reply.duplicate) await settle(tx, run.answers);
            return reply;
          }),
        );
        if (!added) throw new Withdrawn("cancelled");
        stateOf(run).lastReply = { sessionId: added.sessionId, key };
        o.wake();
      },
    };
    if (upload) {
      // Inside an inbox run a reply is only queued, so a file must wait until the run's last reply is posted (a failed
      // reply means no answer to follow, and none is uploaded); and a rerun after a lost lease must not upload again.
      // The claim is a skipped reply-outbox row: its unique idempotency key is the store's existing way to remember
      // something across a rerun, and a skipped row is never delivered.
      n.upload = async (t, file) => {
        const run = inboxRun.getStore();
        if (!run) return upload.call(direct, t, file);
        const state = stateOf(run);
        // An image is best effort: a reply that failed or timed out, or a claim that cannot be written, throws for
        // this image alone and never sets `run.failed`, which would repeat the already-answered event.
        if (state.lastReply) await waitPosted(run, state.lastReply.sessionId, state.lastReply.key);
        // One claim per reply's set of images, keyed by the reply so that a rerun (which runs the agent again, with
        // perhaps other images) finds the same row. Later images of the same run reuse the claim it took.
        const key = state.lastReply ? `upload:${run.owner}:${state.lastReply.key}` : `upload:${run.owner}`;
        if (!state.uploadClaim || state.uploadClaim.key !== key) {
          const claim = run.write(async (tx) => {
            const sessionId = state.lastReply?.sessionId ?? (await o.sessions.resolve(tx, threadKey(run.team, t.channel, t.threadTs ?? key))).sessionId;
            const target: SlackTarget = { kind: "slack", team: run.team, channel: t.channel, ...(t.threadTs && { threadTs: t.threadTs }) };
            const added = await o.outbox.add(tx, { idempotencyKey: key, sessionId, target, body: {}, skip: UPLOAD_CLAIM });
            return !added.duplicate;
          });
          const entry = { key, claimed: claim };
          state.uploadClaim = entry;
          // Not remembered after a failure: the next image of this set tries the claim again. A lost lease still fails
          // the run, stopping it.
          claim.catch((err: unknown) => {
            if (err instanceof LeaseLost) run.failed ??= err;
            if (state.uploadClaim === entry) state.uploadClaim = undefined;
          });
        }
        const claimed = await state.uploadClaim!.claimed;
        if (!claimed) return;
        await upload.call(direct, t, file);
      };
    }
    return n;
  }

  /**
   * Waits for a reply to be posted and returns its ts. `poison` (default true) marks the run failed when the wait
   * times out, so the event runs again; a reply that ended `failed` or `unknown` throws without marking the run, and
   * a lost lease always marks it, stopping the run.
   */
  async function posted(run: InboxRun, sessionId: string, key: string, poison = true): Promise<string> {
    const deadline = Date.now() + (o.postedWaitMs ?? POSTED_WAIT_MS);
    for (let wait = 20; ; wait = Math.min(wait * 2, 500)) {
      o.wake();
      await delay(wait);
      if (run.signal.aborted) throw (run.failed = new LeaseLost(`reply ${key}`));
      if (run.failed !== undefined) throw run.failed;
      // A read that fails is tried again: the reply is queued whatever this sees.
      const r: Reply | undefined = await o.db
        .transaction(async (tx) => (await o.outbox.list(tx, sessionId)).find((x) => x.idempotencyKey === key))
        .catch((err: unknown) => void o.log.warn({ err: (err as Error).message, key }, "inbox: reply state not read"));
      if (r?.state === "sent" && r.receipt?.ts) return r.receipt.ts;
      if (r?.state === "failed" || r?.state === "unknown") throw new Error(`reply ${r.state}: ${r.error}`);
      if (Date.now() > deadline) {
        const err = new Error(`reply ${key} not posted in time`);
        throw poison ? (run.failed = err) : err;
      }
    }
  }

  /** Triage's Slack for a run from the inbox: new replies go through the outbox; edits and notices are direct. */
  function triageSlack(direct: TriageSlack): TriageSlack {
    return {
      ...direct,
      async reply(channel, threadTs, m, metadata, claim) {
        const run = inboxRun.getStore();
        if (!run) return direct.reply(channel, threadTs, m, metadata, claim);
        const p = metadata.event_payload as { firing?: string; followup?: boolean };
        const key = p.followup ? `followup:${run.owner}:${channel}/${threadTs}` : `triage:${p.firing}:${channel}/${threadTs}:${claim}`;
        const body: SlackBody = { text: m.text, blocks: m.blocks as Json[], rendered: true, metadata: metadata as NonNullable<SlackBody["metadata"]> };
        const added = await written(run, () => run.write((tx) => addReply(tx, key, run.team, channel, threadTs, body)));
        const ts = await posted(run, added.sessionId, key);
        // Added before: bring it to what is shown now. A follow-up's pending text would undo its answer.
        if (added.duplicate && !p.followup) await direct.update(channel, ts, m, metadata);
        return ts;
      },
      async update(channel, ts, m, metadata) {
        // Another Pod has the event: the reply is its to edit.
        if (inboxRun.getStore()?.signal.aborted) return;
        await direct.update(channel, ts, m, metadata);
      },
    };
  }

  /**
   * Runs each event with its own InboxRun and waits for what it started. With `erased`, one asked before its session's
   * content was deleted is not run, and that is told instead; without, it sees to that itself. Nor is one that a person
   * stopped: `cancelled` counts it. `pending`: whether it has a pending reply up from an earlier try, which `run` changes.
   */
  const handler = (
    run: (e: InboxEvent) => Promise<void>,
    dead: (tx: Tx, e: InboxEvent) => Promise<unknown>,
    {
      detaches = false,
      pending,
      erased,
      cancelled,
    }: { detaches?: boolean; pending?: (tx: Tx, e: InboxEvent) => Promise<boolean>; erased?: (tx: Tx, e: InboxEvent) => Promise<unknown>; cancelled?: (e: InboxEvent) => void } = {},
  ): Handler => ({
    async run(batch: Batch) {
      for (const e of batch.events) {
        const ctx: InboxRun = {
          owner: e.dedupeKey,
          team: (e.payload as { team: string }).team,
          signal: batch.signal,
          write: batch.write,
          replies: 0,
          pending: new Set(),
        };
        if (detaches) ctx.detach = (work) => written(ctx, () => ctx.write((tx) => addDetached(tx, e, work)));
        const c = causeOf(e);
        await cause.run(c, () =>
          inboxRun.run(ctx, async () => {
            const log = o.sessionLog;
            const why = log && erased && (await ctx.write((tx) => log.withdrawn(tx, c)));
            if (why && !(why === "cancelled" && pending && (await ctx.write((tx) => pending(tx, e))))) {
              o.log.info({ kind: e.kind, dedupeKey: e.dedupeKey, why }, "inbox: event left out; stopped, or its session's content was deleted after it arrived");
              // Whoever stopped it was told.
              if (why === "erased") await ctx.write((tx) => erased(tx, e));
              else cancelled?.(e);
              return o.wake();
            }
            await run(e).catch((err: unknown) => {
              // Stopped, and whoever stopped it was told: the event is done.
              if (!(err instanceof Withdrawn && err.why === "cancelled")) throw err;
            });
            // More may be added while waiting.
            for (let n = -1; n !== ctx.pending.size;) {
              n = ctx.pending.size;
              await Promise.allSettled([...ctx.pending]);
            }
          }),
        );
        if (ctx.failed !== undefined) throw ctx.failed;
        if (batch.signal.aborted) return;
      }
      return async (tx) => {
        for (const e of batch.events) await o.sessionLog?.done(tx, e.id);
      };
    },
    async dead(tx, events) {
      for (const e of events) await dead(tx, e);
      // Last: `dead` may take sessions, which come before runs.
      for (const e of events) await o.sessionLog?.dead(tx, e.id);
    },
  });

  async function addDetached(tx: Tx, e: InboxEvent, work: Detached): Promise<void> {
    const key = `${"command" in work ? "command" : "followup"}:${e.dedupeKey}`;
    const { task, team } = e.payload as unknown as TaskPayload;
    const { keys, at } = causeOf(e);
    await o.inbox.add(tx, {
      source: "slack",
      dedupeKey: key,
      sessionId: key,
      kind: DETACHED,
      payload: json({ work, reply: task.reply, team, ...(o.sessionLog && { asked: { keys, by: task.actor.id, at } }) }),
    });
  }

  /** The notice for a person whose request a deletion came after, as the event's first reply. */
  const tellErased = (tx: Tx, e: InboxEvent, team: string, to: Task["reply"], request: string) =>
    addReply(tx, `slack:${e.dedupeKey}:0`, team, to.channel, to.threadTs, { text: erasedNotice(request) });

  const unavailableReply = (tx: Tx, e: InboxEvent, channel: string, ts: string) => {
    const t = o.triage();
    if (!t) return Promise.resolve();
    const m = t.unavailable(channel);
    return addReply(tx, `dead:${e.dedupeKey}`, (e.payload as { team: string }).team, channel, ts, { text: m.text, blocks: m.blocks as Json[] });
  };

  /** Posts an agent's words where no run went on with them. As the event's first reply: not after one it has already. */
  const relay = async (tx: Tx, e: InboxEvent): Promise<void> => {
    if (o.sessionLog && !(await o.sessionLog.asked(tx, causeOf(e)))) return;
    const { arrival, team } = e.payload as unknown as ArrivedPayload;
    const { channel, threadTs } = arrival.thread;
    await addReply(tx, `slack:${e.dedupeKey}:0`, team, channel, threadTs, { text: arrival.post, keepLinks: false, metadata: { event_type: RELAYED_EVENT, event_payload: {} } });
  };

  /** Stores an event and, with `forAgents`, its deliveries; without `event` only those. */
  async function add(
    event: { kind: string; id: string; lease: string; payload: TaskPayload | AlertPayload | TextPayload } | undefined,
    team: string,
    keys: [string, ...string[]],
    said: Said,
    forAgents?: PostedEvent,
  ): Promise<void> {
    const log = o.sessionLog;
    const posted = forAgents && (await o.agents!.deliveries.mayStore(forAgents)) ? forAgents : undefined;
    if (!event && !posted) return;
    // Asked of Slack before the transaction.
    const visibility = await log?.places.source(slackPlace(team, said.channel));
    await o.db.transaction(async (tx) => {
      await log?.hold(tx, keys);
      const { sessionId } = await attach(tx, o.sessions, keys);
      const by = event && "task" in event.payload ? event.payload.task.actor.id : null;
      const added =
        event &&
        (await o.inbox.add(tx, {
          source: "slack",
          dedupeKey: event.id,
          sessionId: event.lease || sessionId,
          kind: event.kind,
          payload: json({ ...event.payload, ...(log && { asked: { keys, by } }) }),
        }));
      const id = posted ? await o.agents!.deliveries.store(tx, posted, { team, keys, by: null, stored: added?.id }) : added?.id;
      if (log && id !== undefined && !added?.duplicate) await log.message(tx, { event: id, key: said.key, dedupeKey: said.dedupeKey, body: said.body, visibility: visibility! });
    });
  }

  const alertOf = (alert: AlertEvent, team: string): { keys: [string, ...string[]]; said: Said } => {
    const { channel, ts, alertName, status, priority, org, groupLabels: labels } = alert;
    const key = threadKey(team, channel, ts);
    // Its post stays with its thread when the alert is grouped with another.
    return { keys: [sessionKey.alert(org, firingKey(alert)), key], said: { key, channel, dedupeKey: `post:${key}`, body: { alert: alertName, status, priority, org, labels, ts } } };
  };
  const textOf = (message: AlertMessage, team: string): { keys: [string, ...string[]]; said: Said } => {
    const { channel, ts, botId, title, text } = message;
    const key = threadKey(team, channel, ts);
    return { keys: [key], said: { key, channel, dedupeKey: `post:${key}`, body: { alert: title, from: botId, text, ts } } };
  };
  /** The event of a post, if an agent gets it. */
  const wanted = (e: PostedEvent | undefined) => (e && o.agents?.deliveries.takes(e) ? e : undefined);
  const postedAlert = (a: AlertEvent) => (o.agents ? wanted(alertPosted(a)) : undefined);
  const postedText = (m: AlertMessage) => (o.agents ? wanted(textPosted(o.agents.triage, m)) : undefined);

  return {
    on: o.switches,
    worker,
    handler,
    /** Alert posts are handed to agents. */
    hasAgents: !!o.agents,
    /** What stores an alert post's deliveries alone, without its triage; undefined when no agent gets it. */
    alertForAgents(alert: AlertEvent, team: string): (() => Promise<void>) | undefined {
      const e = postedAlert(alert);
      const { keys, said } = alertOf(alert, team);
      return e && (() => add(undefined, team, keys, said, e));
    },
    textForAgents(message: AlertMessage, team: string): (() => Promise<void>) | undefined {
      const e = postedText(message);
      const { keys, said } = textOf(message, team);
      return e && (() => add(undefined, team, keys, said, e));
    },
    expects: async (e: AlertEvent) => (await o.triage()?.expects(e)) ?? false,
    expectsText: (m: AlertMessage) => o.triage()?.expectsText(m) ?? false,
    unavailable: (channel: string) => o.triage()?.unavailable(channel),
    /**
     * Records that the allowlists refused a mention or DM, once per thread and user. Only on a thread that has a
     * session: an outsider makes none.
     */
    async refused(team: string, channel: string, threadTs: string, user: string): Promise<void> {
      await o.db.transaction(async (tx) => {
        const sessionId = await o.sessions.find(tx, threadKey(team, channel, threadTs));
        if (!sessionId) return;
        const target: SlackTarget = { kind: "slack", team, channel, threadTs };
        const key = `skip:denied:${team}:${channel}:${threadTs}:${user}`;
        await o.outbox.add(tx, { idempotencyKey: key, sessionId, target, body: {}, skip: "the allowlists refuse this user or channel" });
      });
    },
    /**
     * The route that has the stored request already, and goes on with it (`SessionLog.route`). The request of a run that
     * was woken is no new one, whatever becomes of the run.
     */
    route: async (): Promise<Going | undefined> => (await o.sessionLog?.route()) ?? (cause.getStore()?.event?.woken && { waited: true, goesOn: true }),
    isExact: async (thread: { channel: string; ts: string }) => (await o.triage()?.isExact(thread)) ?? false,
    notifier,
    triageSlack,
    /**
     * Registers what runs stored events; `task` routes a mention or DM, `detached` runs what a mention handed on,
     * `arrived` goes on with another agent's answer and says whether it replied. Call before `worker.start`. Users'
     * requests and alerts have sessions of their own to hold, so that neither waits for the other.
     */
    handle(task: (t: Task) => Promise<void>, detached: (work: Detached, reply: Task["reply"]) => Promise<void>, arrived: (id: string, a: Arrival) => Promise<boolean>): void {
      const asked = handler(
        (e) => task((e.payload as unknown as TaskPayload).task),
        (tx, e) => {
          const { task: t, team } = e.payload as unknown as TaskPayload;
          return addReply(tx, `dead:${e.dedupeKey}`, team, t.reply.channel, t.reply.threadTs, { text: FAILED });
        },
        {
          detaches: true,
          erased: (tx, e) => {
            const { task: t, team } = e.payload as unknown as TaskPayload;
            return tellErased(tx, e, team, t.reply, t.text);
          },
        },
      );
      worker.handle(TASK, asked);
      // Only a mention's or DM's run can wait.
      worker.handle(WOKEN, asked);
      worker.handle(
        DETACHED,
        handler(
          async (e) => {
            const { work, reply } = e.payload as unknown as DetachedPayload;
            await detached(work, reply);
          },
          (tx, e) => {
            const { work, reply, team } = e.payload as unknown as DetachedPayload;
            // A dead triage keeps its claim: only `triage again` runs, and the notice says so.
            if ("command" in work) return unavailableReply(tx, e, reply.channel, work.command.threadTs);
            return addReply(tx, `dead:${e.dedupeKey}`, team, reply.channel, reply.threadTs, { text: FAILED });
          },
          {
            // Whatever became of the try: a Pod that drains gives its try back.
            pending: async (tx, e) => {
              const { work, reply, team } = e.payload as unknown as DetachedPayload;
              const command = "command" in work;
              // A split or merge has none.
              if (command && work.command.group) return false;
              const sessionId = await o.sessions.find(tx, threadKey(team, reply.channel, command ? work.command.threadTs : work.followUp.threadTs));
              if (!sessionId) return false;
              return (await o.outbox.list(tx, sessionId)).some((r) =>
                command ? r.createdAt >= e.createdAt && r.idempotencyKey.startsWith("triage:") : r.idempotencyKey.startsWith(`followup:${e.dedupeKey}:`),
              );
            },
            erased: (tx, e) => {
              const { work, reply, team } = e.payload as unknown as DetachedPayload;
              return tellErased(tx, e, team, reply, "followUp" in work ? work.followUp.text : "");
            },
          },
        ),
      );
      worker.handle(
        ARRIVED,
        handler(
          async (e) => {
            const run = inboxRun.getStore()!;
            if (await arrived(e.dedupeKey, (e.payload as unknown as ArrivedPayload).arrival)) return;
            await written(run, () => run.write((tx) => relay(tx, e)));
            o.wake();
          },
          relay,
          // Nobody waits for it any more.
          { erased: async () => {} },
        ),
      );
      worker.handle(
        ALERT,
        handler(
          async (e) => {
            const { alert, via } = e.payload as unknown as AlertPayload;
            await o.triage()?.onAlert(alert, via);
          },
          (tx, e) => {
            const { alert } = e.payload as unknown as AlertPayload;
            return unavailableReply(tx, e, alert.channel, alert.ts);
          },
        ),
        "alerts",
      );
      worker.handle(
        TEXT,
        handler(
          async (e) => {
            const { message, via } = e.payload as unknown as TextPayload;
            await o.triage()?.onMessage(message, via);
          },
          (tx, e) => {
            const { message } = e.payload as unknown as TextPayload;
            return unavailableReply(tx, e, message.channel, message.ts);
          },
        ),
        "alerts",
      );
    },
    /**
     * Stores another agent's answer in `tx`, to be gone on with between the thread's messages. `at`: when it was asked
     * for; `visibility`: the thread's. With the log, the caller holds the thread's session (`SessionLog.asked`).
     */
    async storeArrival(tx: Tx, a: { key: string; team: string; arrival: Arrival; at?: string; visibility?: Audience }): Promise<void> {
      const { from, text, thread } = a.arrival;
      const key = threadKey(a.team, thread.channel, thread.threadTs);
      const { sessionId } = await attach(tx, o.sessions, [key]);
      const dedupeKey = `arrived:${a.key}`;
      const asked = a.at && { keys: [key], by: thread.asked.user, at: a.at };
      const added = await o.inbox.add(tx, { source: "slack", dedupeKey, sessionId, kind: ARRIVED, payload: json({ arrival: a.arrival, team: a.team, ...(asked && { asked }) }) });
      if (o.sessionLog && a.at && a.visibility && !added.duplicate) {
        await o.sessionLog.message(tx, { event: added.id, key, dedupeKey: `slack:${dedupeKey}`, body: { agent: from, text }, visibility: a.visibility, askedAt: new Date(a.at) });
      }
    },
    /** Stores a mention or DM. A thread's messages run one at a time. */
    storeTask(task: Task, team: string): Promise<void> {
      const { channel, threadTs } = task.reply;
      const key = threadKey(team, channel, threadTs ?? task.id);
      const text = LINK_COMMAND.test(task.text) ? "identity link" : task.text;
      return add({ kind: TASK, id: task.id, lease: "", payload: { task, team } }, team, [key], {
        key,
        channel,
        dedupeKey: `slack:${task.id}`,
        body: { from: task.actor.id, text, ...(task.triggerTs && { ts: task.triggerTs }), ...(task.viaApp && { viaApp: true }) },
      });
    },
    /** Stores an alert event, and for agents its deliveries, under a lease of its own, so that questions in its thread don't wait for its triage. */
    storeAlert(alert: AlertEvent, via: EventVia, team: string, forAgents: boolean): Promise<void> {
      const id = via.eventId ?? `${via.type}:${alert.channel}:${alert.ts}`;
      const { keys, said } = alertOf(alert, team);
      return add({ kind: ALERT, id, lease: `alert:${alert.channel}:${alert.ts}`, payload: { alert, via, team } }, team, keys, said, forAgents ? postedAlert(alert) : undefined);
    },
    storeText(message: AlertMessage, via: EventVia, team: string, forAgents: boolean): Promise<void> {
      const { channel, ts } = message;
      const id = via.eventId ?? `message:${channel}:${ts}`;
      const { keys, said } = textOf(message, team);
      // Not the alert's lease: this one waits for the post's metadata event. The post is written once, by whichever comes first.
      return add({ kind: TEXT, id, lease: `text:${channel}:${ts}`, payload: { message, via, team } }, team, keys, said, forAgents ? postedText(message) : undefined);
    },
  };
}

export type DurableEntries = ReturnType<typeof createDurableEntries>;
