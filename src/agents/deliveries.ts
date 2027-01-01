import type { Logger } from "pino";
import type { Config } from "../config/index.js";
import { pgTx } from "../db/index.js";
import { poll, type Poller } from "../db/poll.js";
import { inboxRun } from "../inbox/context.js";
import type { PgInbox } from "../inbox/pg.js";
import { InboxWorker, type WorkerOptions } from "../inbox/worker.js";
import { toMrkdwn } from "../integrations/mrkdwn.js";
import type { SlackMessage, SlackReader } from "../integrations/slack.js";
import { answerBlocks } from "../router/slack-blocks.js";
import type { RunManager } from "../runs/manager.js";
import type { DurableEntries } from "../entries/durable.js";
import type { RunInput } from "../runs/types.js";
import { attach } from "../sessions/attach.js";
import { inFlow, SessionErased } from "../sessions/cause.js";
import type { SessionLog } from "../sessions/log.js";
import type { SkillPackIndex } from "../skillpacks/index.js";
import { slackPlace } from "../sessions/places.js";
import { startRun } from "../sessions/run.js";
import type { Json, Transactor, Tx } from "../store/index.js";
import type { InboxEvent } from "../store/inbox.js";
import { sessionKey, type Sessions } from "../store/sessions.js";
import type { Notifier } from "../task.js";
import { matches, type PostedEvent } from "./match.js";

// Handing events out to the agents that subscribe to them (docs/design/034-platform-boundaries.md §4): a delivery per
// agent, each an inbox event of a kind of its own, which only a Pod that has loaded the agent claims.

/** An event of a run is one deeper than the run's own. */
export const MAX_DEPTH = 3;
/** A model or a gateway may be out for a while, and nobody waits. */
const DELIVERY_BACKOFF_MS = [60_000, 300_000, 1_800_000];
const KIND = "agent:";
/** How often a Pod says which agents it has, and looks for deliveries of those that no Pod has. */
const SWEEP_MS = 600_000;
/** Longer than any rollout. */
const GONE_HOURS = 24;
const KEEP_CHANNEL_MS = 60_000;
/** Slack wants its event acked within 3 s. */
const CHANNEL_WAIT_MS = 1_000;
/** Slack's errors for a message that was deleted. */
const DELETED = new Set<unknown>(["message_not_found", "thread_not_found"]);

export const deliveryKind = (agent: string) => `${KIND}${agent}`;
const agentOf = (kind: string) => kind.slice(KIND.length);
/** Each delivery has one of its own, so that none waits for another; those of one agent about one `subject` would share it. */
const inboxSession = (agent: string, event: PostedEvent, subject?: string) => `${deliveryKind(agent)}:${subject ?? event.key}`;

type Agents = NonNullable<Config["agents"]>;
type Payload = { event: PostedEvent; team: string; asked: { keys: [string, ...string[]] } };
type Outcome = "done" | "failed" | "over_limit" | "private_channel" | "superseded" | "deleted" | "removed";

const question = (reply: "none" | "thread") =>
  [
    "An event has started you; it is in <job_input>. Do your task on it, as your skill packs describe it.",
    "No person is asking, and nobody can answer a question.",
    reply === "thread" ? "Your answer is posted in the event's Slack thread." : "Your answer is only recorded; nobody is sent it.",
  ].join(" ");

export interface AgentDeliveriesOptions {
  cfg: Pick<Config, "slack" | "agent" | "agents">;
  db: Transactor;
  inbox: PgInbox;
  /** Read on each delivery: they start after the entry. */
  runs: () => Pick<RunManager, "submit"> | undefined;
  notifier: () => Notifier;
  slack: () => Pick<SlackReader, "channel" | "thread"> | undefined;
  sessions: Sessions;
  sessionLog?: SessionLog | undefined;
  log: Pick<Logger, "info" | "warn" | "error">;
}

export class AgentDeliveries {
  private agents: Agents;
  private channels = new Map<string, { readable: Promise<boolean>; until: number }>();
  private totals = new Map<string, number>();

  constructor(private o: AgentDeliveriesOptions) {
    this.agents = o.cfg.agents ?? {};
  }

  /** The agents that get `event`. */
  matching(event: PostedEvent): string[] {
    if (event.depth > MAX_DEPTH) return [];
    return Object.entries(this.agents)
      .filter(([name, a]) => name !== event.by && a.on.some((on) => matches(on, event)))
      .map(([name]) => name);
  }

  /** False when its channel is private and not for agents: then none of it is stored. If Slack does not say in time, `run` asks. */
  async mayStore(event: PostedEvent): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<true>((r) => (timer = setTimeout(r, CHANNEL_WAIT_MS, true)));
    const may = await Promise.race([this.readable(event.channel).catch(() => true), late]).finally(() => clearTimeout(timer));
    if (!may) for (const name of this.matching(event)) this.end(name, event.name, "private_channel", { event: event.key });
    return may;
  }

  /**
   * Stores a delivery for each agent that gets the event, in the transaction that stores the event. `keys`: the sessions
   * it belongs to, its thread's too. `stored`: the event's own id in the inbox; without one the first delivery stands for
   * it. Returns that id, if any.
   */
  async store(tx: Tx, event: PostedEvent, o: { team: string; keys: [string, ...string[]]; stored?: string | undefined }): Promise<string | undefined> {
    let id = o.stored;
    const payload = { event, team: o.team, asked: { keys: o.keys } } satisfies Payload as unknown as Json;
    for (const name of this.matching(event)) {
      const add = () => this.o.inbox.add(tx, { source: "agent", dedupeKey: `${event.key}:${name}`, sessionId: inboxSession(name, event), kind: deliveryKind(name), payload });
      const added = await (id === undefined ? add() : inFlow({ flowId: id }, add));
      id ??= added.id;
    }
    return id;
  }

  /**
   * What claims deliveries, those of agents whose packs are all loaded: the others wait for a Pod where they are. A
   * worker of its own, so that a delivery is claimed only for a free slot, and takes none of triage's or Slack's.
   */
  worker(packs: Pick<SkillPackIndex, "get">, handler: DurableEntries["handler"], holder: string, o: Partial<WorkerOptions> = {}): InboxWorker {
    const { cfg, db, inbox, log } = this.o;
    const n = cfg.agent.concurrency.subscribed;
    const worker = new InboxWorker({ db, inbox, holder, log, settleMs: 0, concurrency: n, total: n, maxEvents: 1, pollMs: 1000, ...o });
    const handles = handler((e) => this.run(e), async (_tx, e) => this.dead(e), { erased: async (_tx, e) => this.erased(e) });
    for (const [name, a] of Object.entries(this.agents)) {
      // A step pack is for the routine engine alone.
      const missing = a.packs.filter((p) => packs.get(p)?.body === undefined || packs.get(p)?.pipeline);
      if (missing.length) log.error({ agent: name, packs: missing }, "agent is off: these skill packs did not load. Its events wait for a Pod where they do");
      else worker.handle(deliveryKind(name), { ...handles, backoffMs: o.backoffMs ?? DELIVERY_BACKOFF_MS }, name);
    }
    return worker;
  }

  /** Runs the agent on a delivery, as the inbox run that is set. Throws to have it tried again. */
  async run(e: InboxEvent): Promise<void> {
    const name = agentOf(e.kind);
    const a = this.agents[name]!;
    const { event, team, asked } = e.payload as unknown as Payload;
    const { channel } = event;
    const end = (outcome: Outcome) => this.end(name, event.name, outcome, { event: event.key });
    if (!(await this.readable(channel))) return end("private_channel");
    // Undefined: the message was deleted. Asked of Slack at most once.
    let asking: ReturnType<typeof this.threadOf> | undefined;
    const thread = () => (asking ??= this.threadOf(channel, event.threadTs));
    if (event.unless !== undefined && (await thread())?.[0]?.metadata?.event_type === event.unless) return end("superseded");
    if (!(await inboxRun.getStore()!.write((tx) => this.admit(tx, name, a.maxRunsPerDay, e.id)))) return end("over_limit");
    // Its answer could not be placed.
    if (a.reply === "thread" && !(await thread())) return end("deleted");
    const threadTs = event.maybeReply ? await this.rootOf(event, (await thread()) ?? [], team, asked.keys) : event.threadTs;

    const runs = this.o.runs();
    if (!runs) throw new Error("agent runs are not started");
    const given = { id: event.key, name: event.name, at: event.at, channel, thread: threadTs, ...event.data };
    const input: RunInput = {
      source: "event",
      sessionId: inboxSession(name, event),
      userLabel: name,
      question: question(a.reply),
      jobInput: JSON.stringify(given),
      event: given,
      packs: a.packs,
      mcp: { only: a.mcp },
      commands: a.workspace === "command",
      ...(a.chain && { chain: a.chain }),
      ...(a.budget && { budget: { ...(a.budget.maxSteps && { maxSteps: a.budget.maxSteps }), ...(a.budget.wallClockSec && { wallClockSec: a.budget.wallClockSec }) } }),
    };
    try {
      const started = await startRun({
        runs,
        log: this.o.sessionLog,
        spec: { name: await this.runName(e), work: "chat", route: name, key: sessionKey.slack(team, channel, threadTs), place: slackPlace(team, channel), private: false },
        input,
      });
      if (!started.ok) throw new Error(started.message);
      const r = await started.result;
      // Its answer is then a notice that code wrote.
      if (r.state !== "done" && r.state !== "budget_exhausted") throw new Error(`the run ${r.state}: ${r.reason ?? r.errorType ?? "no reason given"}`);
      if (a.reply === "thread") await this.reply({ kind: "slack", channel, threadTs }, r.answer);
      end("done");
    } catch (err) {
      if (!(err instanceof SessionErased)) throw err;
      end("deleted");
    }
  }

  private threadOf(channel: string, ts: string): Promise<SlackMessage[] | undefined> {
    return this.o.slack()!.thread(channel, ts).catch((err: { data?: { error?: unknown } }) => {
      if (DELETED.has(err.data?.error)) return undefined;
      throw err;
    });
  }

  /** The thread that the event's message is in. Its session becomes the delivery's, unless it has one. */
  private async rootOf({ channel, threadTs: ts }: PostedEvent, thread: SlackMessage[], team: string, asked: Payload["asked"]["keys"]): Promise<string> {
    // Slack answers a reply's ts with the reply alone or with the whole thread, whose first message names no thread.
    const root = thread[0]?.threadTs ?? thread[0]?.ts ?? ts;
    if (root === ts) return ts;
    const keys: typeof asked = [...asked, sessionKey.slack(team, channel, root)];
    await inboxRun.getStore()!.write(async (tx) => {
      await this.o.sessionLog?.hold(tx, keys);
      await attach(tx, this.o.sessions, keys);
    });
    return root;
  }

  /** The thread's stored content was deleted while the delivery waited. */
  erased(e: InboxEvent): void {
    const { event } = e.payload as unknown as Payload;
    this.end(agentOf(e.kind), event.name, "deleted", { event: event.key });
  }

  /** Given up on; the inbox worker has logged why. */
  dead(e: InboxEvent): void {
    this.end(agentOf(e.kind), (e.payload as unknown as Payload).event.name, "failed");
  }

  /** Also without agents: the deliveries of those removed have to end. */
  start(): Poller {
    return poll("agents", SWEEP_MS, () => this.sweep(), this.o.log);
  }

  /**
   * Records this Pod's agents, loaded or not, then drops the deliveries of those that no Pod has had for a day. Forgets
   * which ended deliveries were counted: none is tried again.
   */
  async sweep(): Promise<void> {
    const dropped = await this.o.db.transaction(async (tx) => {
      const db = pgTx(tx);
      const names = Object.keys(this.agents).sort();
      if (names.length) await db.query("INSERT INTO agents (name) SELECT unnest($1::text[]) ON CONFLICT (name) DO UPDATE SET seen_at = clock_timestamp()", [names]);
      const { rows } = await db.query<{ kind: string }>(
        `SELECT e.kind FROM inbox_events e LEFT JOIN agents a ON a.name = substr(e.kind, $2)
         WHERE e.state IN ('queued', 'claimed') AND starts_with(e.kind, $1)
         GROUP BY e.kind, a.seen_at HAVING coalesce(a.seen_at, max(e.created_at)) <= clock_timestamp() - make_interval(hours => $3)`,
        [KIND, KIND.length + 1, GONE_HOURS],
      );
      const gone = rows.length ? await this.o.inbox.drop(tx, rows.map((r) => r.kind), `dropped: no Pod has had this agent in its configuration for ${GONE_HOURS} hours`) : [];
      await db.query(
        `DELETE FROM agent_runs WHERE delivery IN (
           SELECT r.delivery FROM agent_runs r JOIN inbox_events e ON e.id = r.delivery WHERE e.state IN ('done', 'dead') FOR UPDATE OF r SKIP LOCKED)`,
      );
      return gone;
    });
    for (const e of dropped) inFlow(e, () => this.end(agentOf(e.kind), (e.payload as unknown as Payload).event.name, "removed", { delivery: e.id }));
  }

  render(): string[] {
    return [
      "# HELP moose_agent_deliveries_total Events handed to agents that subscribe to them, by how they ended.",
      "# TYPE moose_agent_deliveries_total counter",
      ...[...this.totals].map(([labels, n]) => `moose_agent_deliveries_total{${labels}} ${n}`),
    ];
  }

  /** Counts it; `about` has one that no run answered logged. */
  private end(agent: string, event: string, outcome: Outcome, about?: object): void {
    const labels = `agent="${agent}",event="${event}",outcome="${outcome}"`;
    this.totals.set(labels, (this.totals.get(labels) ?? 0) + 1);
    if (about && outcome !== "done") this.o.log.info({ agent, outcome, ...about }, "agent delivery dropped");
  }

  /** Whether the channel's content may go to an agent. A kind that Slack does not tell counts as private. */
  private async readable(channel: string): Promise<boolean> {
    if (this.o.cfg.slack.allowPrivateChannels) return true;
    const kept = this.channels.get(channel);
    if (kept && kept.until > Date.now()) return kept.readable;
    const readable = this.o.slack()!.channel(channel).then((c) => c.kind === "public");
    this.channels.set(channel, { readable, until: Date.now() + KEEP_CHANNEL_MS });
    readable.catch(() => this.channels.delete(channel));
    return readable;
  }

  /** Whether the delivery may run today (UTC), by what all Pods have started. */
  private async admit(tx: Tx, name: string, max: number, delivery: string): Promise<boolean> {
    const db = pgTx(tx);
    if ((await db.query("SELECT 1 FROM agent_runs WHERE delivery = $1", [delivery])).rowCount) return true;
    await db.query("INSERT INTO agents (name) VALUES ($1) ON CONFLICT DO NOTHING", [name]);
    const today = "(clock_timestamp() AT TIME ZONE 'UTC')::date";
    await db.query(`UPDATE agents SET day = ${today}, runs = 0, dropped = 0 WHERE name = $1 AND day IS DISTINCT FROM ${today}`, [name]);
    if ((await db.query("UPDATE agents SET runs = runs + 1 WHERE name = $1 AND runs < $2", [name, max])).rowCount) {
      await db.query("INSERT INTO agent_runs (delivery) VALUES ($1)", [delivery]);
      return true;
    }
    const { rows } = await db.query<{ dropped: number }>("UPDATE agents SET dropped = dropped + 1 WHERE name = $1 RETURNING dropped", [name]);
    if (rows[0]?.dropped === 1) this.o.log.warn({ agent: name, maxRunsPerDay: max }, "agent over maxRunsPerDay: its further events of today (UTC) are dropped");
    return false;
  }

  /**
   * The run's name within its delivery. After a lost Pod the same, so that the run goes on; after one that failed another,
   * or the session log would give back that failure.
   */
  private async runName(e: InboxEvent): Promise<string> {
    if (e.lastError === undefined) return "answer";
    const failed = await this.o.db.transaction(async (tx) => (await pgTx(tx).query("SELECT 1 FROM runs WHERE event_id = $1 AND state = 'failed'", [e.id])).rowCount);
    return failed ? `answer:${failed + 1}` : "answer";
  }

  private async reply(to: { kind: "slack"; channel: string; threadTs: string }, answer: string): Promise<void> {
    const text = toMrkdwn(answer);
    if (!text) throw new Error("the run gave no answer");
    let blocks: unknown[] | undefined;
    try {
      blocks = answerBlocks(answer);
    } catch (err) {
      this.o.log.warn({ err, channel: to.channel }, "answer blocks failed; sending text only");
    }
    await this.o.notifier().reply(to, text, blocks);
  }
}
