// One Pod of the Slack paths through the inbox, against a Slack kept in a table, for test/inbox-entries.test.ts: run
// directly it is a process the test kills.
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { webApi } from "@slack/bolt";
import type { RunPart } from "../../src/agent/parts.js";
import type { ArtifactStore } from "../../src/artifacts/index.js";
import { pino, type Logger } from "pino";
import { AgentDeliveries, type AgentDeliveriesOptions } from "../../src/agents/deliveries.js";
import { loadConfig } from "../../src/config/index.js";
import { Database, pgTx } from "../../src/db/index.js";
import { poll } from "../../src/db/poll.js";
import { bounded } from "../../src/app/extensions.js";
import type { ChannelKind, SlackMessage } from "../../src/integrations/slack.js";
import { Dedupe, type EventDedupe } from "../../src/entries/dedupe.js";
import { createDurableEntries } from "../../src/entries/durable.js";
import { createSlack } from "../../src/entries/slack.js";
import type { CommandHandler } from "../../src/write-controls/commands.js";
import { PgInbox } from "../../src/inbox/index.js";
import { startDelivery } from "../../src/replies/delivery.js";
import { slackReplySender, type ReplySlackApi } from "../../src/replies/slack.js";
import { PgReplyOutbox } from "../../src/replies/store.js";
import type { ReplyOutbox } from "../../src/store/replies.js";
import { createLlmModels } from "../../src/llm/models.js";
import { RunManager, type RunHandle, type SubmitOptions, type SubmitResult } from "../../src/runs/manager.js";
import { PiAgentRunner, type PiRunnerOptions } from "../../src/runs/pi-runner.js";
import type { RunInput, RunObserver, RunResult } from "../../src/runs/types.js";
import { SkillPackIndex } from "../../src/skillpacks/index.js";
import { agentRoute } from "../../src/router/agent.js";
import { createCancel, createCancelButton } from "../../src/sessions/cancel.js";
import { SessionLog, type Going, type RunsMode } from "../../src/sessions/log.js";
import { PgSessions, type NewEntry } from "../../src/sessions/pg.js";
import { Places } from "../../src/sessions/places.js";
import { woke } from "../../src/sessions/waiting.js";
import { fireDueTimers } from "../../src/timers/index.js";
import { PgTimers } from "../../src/timers/store.js";
import { RUN_TIMER, waitTool } from "../../src/timers/tool.js";
import type { Transactor, Tx } from "../../src/store/index.js";
import type { Notifier, Task } from "../../src/task.js";
import { PgIncidents } from "../../src/triage/incidents.js";
import { agentEvents, withPrimary } from "../../src/triage/agent-events.js";
import { observers } from "../../src/triage/observer.js";
import type { TriageOutput } from "../../src/triage/output.js";
import { PgTriageState } from "../../src/triage/pg-state.js";
import { TriageService } from "../../src/triage/service.js";
import { triageSlack, type TriageWebApi } from "../../src/triage/slack.js";
import { MemoryTriageState, type TriageState } from "../../src/triage/state.js";

export const BOT = "UBOT1";
export const BASE = "https://o2.example.com";
const silent = pino({ level: "silent" });

// Nothing leaves this process: Bolt verifies its token as the app is made.
webApi.WebClient.prototype.apiCall = async () => ({ ok: true, user_id: BOT, bot_id: "B1", team_id: "T1" });

export const FAKE_SLACK_SQL = "CREATE TABLE fake_slack (seq serial, ts text, channel text, thread_ts text, text text, blocks json, metadata json, edits int NOT NULL DEFAULT 0)";

const out = (summary: string): TriageOutput => ({
  verdict: "real",
  confidence: "high",
  urgency: "watch",
  state: "firing",
  summary,
  problem: "collector restarted [E1]",
  cause: "OOM [E1]",
  impact: "none",
  actions: [],
  evidence: [{ id: "E1", label: "events" }],
});

export interface PodOptions {
  url: string;
  name: string;
  /** Which entries use the inbox. */
  on?: boolean;
  /** `hang`: runs never end. `die-after-post`: the process exits right after Slack takes a post. */
  mode?: "ok" | "hang" | "die-after-post";
  state?: TriageState;
  dedupe?: EventDedupe;
  said?: (line: string) => void;
  command?: CommandHandler;
  /** Stands in for the reply outbox, to make it fail. */
  outbox?: ReplyOutbox;
  concurrency?: number;
  /** slack.allowedUsers. */
  allowedUsers?: string[];
  burst?: { windowSec: number; quietSec: number };
  store?: ArtifactStore;
  /** With `triage.grouping`. */
  grouping?: boolean;
  /** The runs that end without an answer. */
  fails?: (input: RunInput) => boolean;
  /** Edits of a triage's final answer never end. */
  stuckAtFinal?: boolean;
  /** With the session log. */
  logged?: boolean;
  /** Private channels; the others are public. */
  privateChannels?: string[];
  /** Slack's answer to what a channel is, instead. */
  channelKind?: () => Promise<ChannelKind>;
  sendRetryMs?: number[];
  /** Slack's answer to a thread's messages, instead. */
  thread?: (ts: string) => Promise<{ ts: string; threadTs?: string }[]>;
  /** Before a run ends. */
  during?: (input: RunInput) => Promise<void>;
  /** `sessionLog.runs`. */
  runs?: RunsMode;
  /** Encrypts their messages; every Pod has the same unless it says otherwise. */
  key?: string;
  /** Real agent runs, on this model and these tools. */
  agent?: { model: NonNullable<PiRunnerOptions["streamFn"]>; tools: AgentTool<any>[]; concurrency?: number; maxSteps?: number };
  /** The Pod is lost once this entry is committed: nothing it does after reaches the database, nor is anything given back. */
  diesAfter?: (e: NewEntry) => boolean;
  /** The `agents` section. */
  agents?: Record<string, object>;
  /** The tools of the agents with `actions`. */
  actions?: AgentDeliveriesOptions["actions"];
  /** The skill packs that loaded, of `p` and `q`. */
  loaded?: string[];
  /** agent.concurrency.subscribed. */
  subscribed?: number;
  allowPrivateChannels?: boolean;
  /** Triage is off in the configuration. */
  noTriage?: boolean;
  log?: Logger;
  triageLog?: Logger;
  /** What the answers say besides, or instead. */
  says?: (input: RunInput) => Partial<TriageOutput>;
  /** What a run says that submits nothing, instead. */
  answers?: (input: RunInput) => string;
  /** `sessionLog.triage`. */
  triageRows?: boolean;
  /** Default: C1. */
  triageChannels?: string[];
  /** Slack gives the metadata of the alerts sent to this Pod, which `triage again` reads. */
  remembers?: boolean;
  /** The route `kb` is ephemeral. */
  ephemeral?: boolean;
  /** Mentions do not go through the inbox. */
  direct?: boolean;
  /** Before each transaction: throws as the database would. */
  database?: () => void;
  /** After each commit, with the entries it wrote: throws as the database does when nobody hears of it. */
  committed?: (wrote: NewEntry[]) => unknown;
  /** What is said in a thread is added to the run of the route `kb` there, but for what begins with `fix`. */
  adds?: boolean;
  /** The route `kb` has `waits`. */
  waits?: boolean;
  /** The skill packs of the route `kb`, for real runs; `loaded` says which are there. */
  packs?: string[];
  /** More tools of its runs, for real ones. */
  runTools?: (part: RunPart) => AgentTool<any>[];
  /** The route `kb` is not there to go on. */
  routeGone?: boolean;
  /** The messages of the thread that the route `kb` reads. */
  read?: () => SlackMessage[] | Promise<SlackMessage[]>;
}

export function pod(o: PodOptions) {
  const mode = o.mode ?? "ok";
  const said = o.said ?? (() => {});
  const on = o.on ?? true;
  const real = new Database({ url: o.url, poolSize: 8, queryTimeoutMs: 1000, log: silent });
  let life: "alive" | "dying" | "lost" = "alive";
  const wrote = new WeakMap<Tx, NewEntry[]>();
  const db: Transactor = {
    async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      if (life !== "lost") {
        o.database?.();
        let entries: NewEntry[] = [];
        const result = await real.transaction((tx) => {
          wrote.set(tx, (entries = []));
          return fn(tx);
        });
        if (life === "dying") life = "lost";
        await o.committed?.(entries);
        if (life !== "lost") return result;
      }
      return new Promise<never>(() => {});
    },
  };
  class Sessions extends PgSessions {
    override async insert(tx: Tx, e: NewEntry) {
      const seq = await super.insert(tx, e);
      wrote.get(tx)?.push(e);
      if (o.diesAfter?.(e)) life = "dying";
      return seq;
    }
  }
  const q = <R extends object>(text: string, values?: unknown[]) => db.transaction(async (tx) => (await pgTx(tx).query<R>(text, values)).rows);
  const messages = (channel: string, threadTs?: string) =>
    q<{ ts: string; text: string; metadata: unknown; thread_ts: string }>("SELECT ts, text, metadata, thread_ts, $3::text AS \"user\" FROM fake_slack WHERE channel = $1 AND ($2::text IS NULL OR thread_ts = $2) ORDER BY seq", [channel, threadTs ?? null, BOT]);
  const posts = new Map<string, unknown>();
  const ephemerals: { user: string; text: string; thread_ts?: string }[] = [];
  const reactions: { timestamp: string; name: string }[] = [];
  const api = {
    chat: {
      async postMessage(a: { channel: string; thread_ts?: string; text: string; blocks?: unknown[]; metadata?: unknown }) {
        const [row] = await q<{ ts: string }>(
          "INSERT INTO fake_slack (ts, channel, thread_ts, text, blocks, metadata) VALUES ('1796549800.' || lpad(nextval('fake_slack_seq_seq')::text, 6, '0'), $1, $2, $3, $4, $5) RETURNING ts",
          [a.channel, a.thread_ts ?? null, a.text, JSON.stringify(a.blocks ?? null), JSON.stringify(a.metadata ?? null)],
        );
        said("posted");
        if (mode === "die-after-post") process.kill(process.pid, "SIGKILL");
        return { ts: row!.ts };
      },
      async update(a: { channel: string; ts: string; text: string; blocks?: unknown[]; metadata?: unknown }) {
        if (o.stuckAtFinal && a.text.includes("summary from full")) return new Promise<void>(() => {});
        await q("UPDATE fake_slack SET text = $3, blocks = $4, metadata = coalesce($5, metadata), edits = edits + 1 WHERE channel = $1 AND ts = $2", [a.channel, a.ts, a.text, JSON.stringify(a.blocks ?? null), a.metadata ? JSON.stringify(a.metadata) : null]);
      },
      async postEphemeral(a: { user: string; text: string; thread_ts?: string }) {
        ephemerals.push(a);
      },
      async getPermalink(a: { channel: string; message_ts: string }) {
        return { permalink: `https://example.slack.com/archives/${a.channel}/p${a.message_ts}` };
      },
    },
    conversations: {
      async history(a: { channel: string; latest?: string; oldest?: string }) {
        const metadata = posts.get(`${a.channel}/${a.latest ?? a.oldest}`);
        return { messages: [{ text: "*[obs]_CollectorRestarted* is firing", ...(o.remembers && { metadata }) }] };
      },
      async replies(a: { channel: string; ts: string }) {
        return { messages: await messages(a.channel, a.ts) };
      },
    },
    reactions: {
      async add(a: { timestamp: string; name: string }) {
        reactions.push(a);
      },
    },
    users: { async info() {
      return { user: { name: "someone" } };
    } },
  };

  const cfg = loadConfig({ SLACK_BOT_TOKEN: "xoxb-1", SLACK_SIGNING_SECRET: "y", O2_AGENT_API_KEY: "k", JIRA_EMAIL: "bot@example.com", JIRA_API_TOKEN: "t", MOOSE_CONFIG: "f", DATABASE_URL: o.url }, () => `
database: { urlFromEnv: DATABASE_URL }
inbox: { slack: ${on && !o.direct}, triage: ${on} }
slack: { port: 0, allowPrivateChannels: ${!!o.allowPrivateChannels}, allowedUsers: ${JSON.stringify(o.allowedUsers ?? [])} }
mcp: { servers: [{ name: o2, url: "http://o2.example.com/mcp", allowTools: [SearchSQL] }] }
skillPacks: { packs: [p, q] }
jira: { baseUrl: "https://jira.example.com", projects: [OPS] }
agents: ${JSON.stringify(o.agents ?? {})}
routes: { kb: { description: d, packs: [p] } }
o2Gateway: { enabled: true }
agent: { entries: { triage: [p] }, concurrency: { subscribed: ${o.subscribed ?? 2} } }
triage: { enabled: ${!o.noTriage}, textAlerts: { enabled: true, bots: ["*"], graceSec: 1 }, channels: ${JSON.stringify(o.triageChannels ?? ["C1"])}, platforms: [{ baseUrl: "${BASE}", orgs: { default: o2 } }], burst: ${o.burst ? JSON.stringify(o.burst) : "{ enabled: false, quietSec: 0 }"}, grouping: { enabled: ${!!o.grouping} } }
`);

  const slack = {
    channel: async (id: string) => ({ id, name: id, kind: o.channelKind ? await o.channelKind() : o.privateChannels?.includes(id) ? ("private" as const) : ("public" as const) }),
    botWorkspace: async () => ({ teamId: "T1" }),
    thread: async (channel: string, ts: string) => (o.thread ? await o.thread(ts) : await q<{ ts: string; threadTs: string | null; metadata: { event_type: string } | null }>("SELECT ts, thread_ts AS \"threadTs\", metadata FROM fake_slack WHERE channel = $1 AND ts = $2", [channel, ts])) as never,
  };
  const sessionLog = o.logged ? new SessionLog({ db, places: new Places({ slack: () => slack, log: silent }), log: silent, retryMs: [1], watchMs: 100, sessions: new Sessions(), ...(o.runs && { runs: o.runs }), key: o.key ?? "k".repeat(32) }) : undefined;

  let runCount = 0;
  const inputs: RunInput[] = [];
  const packs = (o.packs ?? []).filter((n) => (o.loaded ?? ["p"]).includes(n));
  const index = new SkillPackIndex(new Map(packs.map((n) => [n, { name: n, description: n, body: `Instructions of ${n}.`, refs: new Map() }])));
  const agent = o.agent && new RunManager({
    runner: new PiAgentRunner({ jobOnly: [], llmModels: createLlmModels(loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => "llm: { baseUrl: http://gw.test/v1, model: m }")), index, botName: "moose", entries: {}, firstTokenTimeoutMs: 20_000, maxRetries: 0, charsPerToken: 4, streamFn: o.agent.model, tools: o.agent.tools }),
    concurrency: o.agent.concurrency ?? 4,
    perUserPerHour: 100,
    maxSteps: o.agent.maxSteps ?? 10,
    maxInputTokens: 100_000,
    wallClockSec: { slack: 60, triage: 60, o2: 60, job: 60, event: 60 },
    finalReserveSec: 5,
  });
  const more = o.runTools;
  const runs = (agent && more ? { submit: (input: RunInput, ...rest: [RunObserver?, SubmitOptions?]) => agent.submit({ ...input, runTools: (part) => [...(input.runTools?.(part) ?? []), ...more(part)] }, ...rest) } : agent) ?? {
    submit(input: RunInput): SubmitResult {
      const id = `run${++runCount}`;
      inputs.push(input);
      input.annotateTool?.({ id: "q1", name: "o2__SearchSQL", args: { request_body: { query: { sql: 'SELECT 1 FROM "t"', start_time: 1, end_time: 2 } } }, isError: false });
      const failed = !!o.fails?.(input);
      const result: RunResult = { id, sessionId: input.sessionId, state: failed ? "failed" : "done", answer: failed ? "" : o.answers?.(input) ?? `answer to ${input.question.slice(0, 40)}`, ...(input.outputSchema && !failed && { output: { ...out(`summary from ${input.phase}`), ...o.says?.(input) } }), steps: 1, toolCalls: 1, usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1000 };
      if (mode === "hang") said("running");
      return { ok: true, run: { id, sessionId: input.sessionId, state: "done", result: mode === "hang" ? new Promise(() => {}) : Promise.resolve(o.during?.(input)).then(() => result) } as unknown as RunHandle };
    },
  };

  const delivery = startDelivery({ db, outbox: new PgReplyOutbox(), senders: { slack: slackReplySender(api as unknown as ReplySlackApi, silent) }, sessions: new PgSessions(), holder: o.name, log: silent, leaseMs: 1500, laneGapMs: 0 });
  let triage: TriageService | undefined;
  const log = o.log ?? silent;
  const deliveries = new AgentDeliveries({ cfg, db, team: async () => "T1", current: withPrimary, ...(o.actions && { actions: o.actions }), sendRetryMs: o.sendRetryMs ?? [50, 50], inbox: new PgInbox(), runs: () => runs, notifier: () => slackEntry.notifier, slack: () => slack, sessions: new PgSessions(), sessionLog, log });
  const durable = createDurableEntries({ ...(o.agents && { agents: { deliveries, triage: cfg.triage } }), db, inbox: new PgInbox(), outbox: o.outbox ?? new PgReplyOutbox(), sessions: new PgSessions(), wake: () => delivery.wake(), holder: o.name, switches: cfg.inbox, triage: () => triage, sessionLog, log: silent, pollMs: 50, leaseMs: 1000, backoffMs: [50], ...(o.concurrency && { concurrency: o.concurrency }) });
  const routed: Task[] = [];
  const goings: (Going | undefined)[] = [];
  let notifier: Notifier;
  const cancelling = sessionLog && { db, sessionLog, cfg: { identity: { admins: ["UADMIN"] }, writeControls: { sre: [] } }, log: silent };
  let ask!: ReturnType<typeof agentRoute>;
  const slackEntry = createSlack(
    cfg,
    silent,
    (d) => {
      notifier = d.notifier;
      ask = agentRoute(
        "kb",
        { description: "d", ...(o.waits && { waits: true }), packs: o.packs ?? [], mcp: [], triggers: [], allowedChannels: [], allowedDmUsers: [], ephemeral: !!o.ephemeral, linkHosts: [], requester: false },
        { runs: () => runs as never, notifier, log: silent, sessionLog, ...(o.agents && { deliveries }), ...(o.adds && { free: (t) => !t.text.startsWith("fix") }), ...(cancelling && { waiting: { tool: (part) => waitTool({ db, timers: new PgTimers() }, part), cancel: createCancelButton(cancelling) } }) },
      );
      return {
        goOn: async () => false,
        async handle(task: Task, going?: Going) {
          routed.push(task);
          goings.push(going);
          if (going?.waited && (o.routeGone || going.route !== "kb")) return notifier.reply(task.reply, "not here any more");
          if (task.text === "triage" || task.text === "triage again") {
            await triage!.onCommand({ channel: task.reply.channel, threadTs: task.thread!.ts, ts: task.triggerTs!, user: task.actor.id, again: task.text.endsWith("again") });
            return;
          }
          if (task.text === "why?") {
            await triage!.onFollowUp({ channel: task.reply.channel, threadTs: task.thread!.ts, ts: task.triggerTs!, user: task.actor.id, text: task.text, botUserId: BOT });
            return;
          }
          if (task.text === "look into this") {
            await triage!.onCommand({ channel: task.reply.channel, threadTs: task.thread!.ts, ts: task.triggerTs!, user: task.actor.id, again: false });
            return;
          }
          if (task.text.startsWith("ask") || going?.route === "kb") {
            return ask.run(task, { channel: task.reply.channel, dm: task.dm ?? false, user: task.actor.id, messages: (await o.read?.()) ?? [], files: 0, triageChannel: false, boundTriage: false, alertRoot: false, ...(going?.goesOn && { goesOn: true }) });
          }
          if (task.text === "slow") await new Promise(() => {});
          await notifier.reply(task.reply, `re: ${task.text}`);
          if (mode === "hang") {
            said("running");
            await new Promise(() => {});
          }
        },
      } as never;
    },
    o.dedupe ?? new Dedupe(),
    () => (o.noTriage ? undefined : triage),
    o.command,
    durable,
    cancelling && createCancel(cancelling),
  );
  Object.assign(slackEntry.app.client.chat, api.chat);
  Object.assign(slackEntry.app.client.reactions, api.reactions);
  (slackEntry.app as unknown as { authorize: () => Promise<unknown> }).authorize = async () => ({ botUserId: BOT, botId: "B1", botToken: "xoxb-1", teamId: "T1" });
  const state = o.state ?? new MemoryTriageState();
  triage = new TriageService({ cfg, runs, slack: durable.triageSlack(triageSlack(api as unknown as TriageWebApi, 0)), state: o.triageRows ? new PgTriageState(real, state, silent) : state, ...(o.grouping && { incidents: new PgIncidents(db, new PgSessions()) }), ...(o.agents && { observer: observers([agentEvents(deliveries)]) }), ...(o.store && { store: o.store }), sessionLog, log: o.triageLog ?? silent });
  durable.worker.start();
  const loaded = o.loaded ?? ["p", "q"];
  const agentWorker = o.agents && deliveries.worker({ get: (n) => (loaded.includes(n) ? ({ body: "b" } as never) : undefined) }, durable.handler, o.name, { pollMs: 50, leaseMs: 1000, backoffMs: [50, 50] });
  agentWorker?.start();
  const firing = o.waits ? poll("timers", 50, (stopped) => fireDueTimers({ db, timers: new PgTimers(), handlers: { [RUN_TIMER]: (tx, t) => woke(tx, { kind: "timer", id: t.id }) }, log: silent }, stopped), silent) : undefined;

  const send = async (eventId: string, event: Record<string, unknown>) => {
    let acked = false;
    if (event.metadata) posts.set(`${event.channel_id}/${event.message_ts}`, event.metadata);
    await slackEntry.app.processEvent({ body: { type: "event_callback", team_id: "T1", event_id: eventId, event }, ack: async () => void (acked = true) } as never);
    return acked;
  };

  return {
    db,
    /** This Pod no longer reaches the database. */
    lose: () => void (life = "lost"),
    agent,
    app: slackEntry.app,
    /** A bot's post that links to the platform, without O2's metadata. */
    text: (eventId: string, ts: string) => send(eventId, { type: "message", subtype: "bot_message", bot_id: "B9", channel: "C1", ts, text: `*[obs]_DiskFull* is firing <${BASE}/web/alerts|view>` }),
    /** Sees the direct posts instead of the table. */
    onPost(seen: (a: { thread_ts?: string; text: string }) => void) {
      Object.assign(slackEntry.app.client.chat, { postMessage: async (a: { thread_ts?: string; text: string }) => (seen(a), { ts: "1.000001" }) });
    },
    durable,
    deliveries,
    cfg,
    triage,
    routed,
    sessionLog: sessionLog!,
    /** What each run was given. */
    inputs,
    ephemerals,
    reactions,
    /** The run that each routed request had already. */
    goings,
    /** A click on the button of a message that the route `kb` posted: what replaces the message. */
    click: (user: string, button: { action_id: string; value: string }) => ask.onAction!({ id: button.action_id.split(":")[1]!, value: button.value, actor: { id: user }, channel: "C1" }),
    send,
    mention: (eventId: string, ts: string, text: string, threadTs?: string, channel = "C1") => send(eventId, { type: "app_mention", user: "U7", channel, ts, ...(threadTs && { thread_ts: threadTs }), text: `<@${BOT}> ${text}` }),
    alert: (eventId: string, ts: string, over: Record<string, unknown> = {}) =>
      send(eventId, {
        type: "message_metadata_posted",
        channel_id: "C1",
        message_ts: ts,
        metadata: {
          event_type: "o2_alert",
          event_payload: { v: 1, org: "default", alert_id: "a1", alert_name: "[obs]_CollectorRestarted", group_key: "g", group_labels: {}, firing_started_at: 1796549774980630, status: "firing", priority: 3, refire_count: 0, base_url: BASE, ...over },
        },
      }),
    /** Stops at once, handing back what runs, as at the end of a drain timeout. */
    async stop(drainMs = 10) {
      void firing?.stop();
      if (life === "lost") return real.close();
      void agent?.drain(drainMs);
      await durable.worker.drain(drainMs);
      await agentWorker?.drain(drainMs);
      await delivery.stop(1000);
      await triage!.drain(100);
      await bounded(deliveries.settled(), drainMs);
      deliveries.unfinished();
      await real.close();
    },
  };
}

if (process.argv[1]?.endsWith("inbox-pod.ts")) {
  const [mode, kind] = [process.argv[2] as PodOptions["mode"], process.argv[3]];
  const p = pod({ url: process.env.DATABASE_URL!, name: "killed", mode, said: (l) => process.stdout.write(`${l}\n`) });
  if (kind === "alert") await p.alert("Ev1", "1796549775.000001");
  else await p.mention("Ev1", "1796549775.000001", "hello");
  setInterval(() => {}, 1000);
}
