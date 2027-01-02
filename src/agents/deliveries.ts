import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import type { Config } from "../config/index.js";
import { pgTx } from "../db/index.js";
import { poll, type Poller } from "../db/poll.js";
import { isObj } from "../guardrails/tools.js";
import { inboxRun } from "../inbox/context.js";
import type { PgInbox } from "../inbox/pg.js";
import { InboxWorker, type WorkerOptions } from "../inbox/worker.js";
import { toMrkdwn } from "../integrations/mrkdwn.js";
import type { ChannelKind, SlackMessage, SlackReader } from "../integrations/slack.js";
import { answerBlocks } from "../router/slack-blocks.js";
import type { RunManager } from "../runs/manager.js";
import type { DurableEntries } from "../entries/durable.js";
import type { RunInput } from "../runs/types.js";
import { attach } from "../sessions/attach.js";
import { cause, flow, inFlow, Withdrawn } from "../sessions/cause.js";
import type { SessionLog } from "../sessions/log.js";
import type { SkillPackIndex } from "../skillpacks/index.js";
import { slackPlace } from "../sessions/places.js";
import { startRun } from "../sessions/run.js";
import type { Json, Transactor, Tx } from "../store/index.js";
import type { InboxEvent } from "../store/inbox.js";
import { sessionKey, type Sessions } from "../store/sessions.js";
import type { Notifier } from "../task.js";
import { scheduleTimer, type TimerHandler } from "../timers/index.js";
import { PgTimers } from "../timers/store.js";
import { conclude, eventToActOn } from "./conclusions.js";
import { runEnd } from "./completed.js";
import { matches, whereMatches, type About, type PostedEvent } from "./match.js";
import { PgSubjects, type Given, type Stored } from "./subjects.js";

// Handing events out to the agents that subscribe to them (docs/design/034-platform-boundaries.md §4): a delivery per
// agent, each an inbox event of a kind of its own, which only a Pod that has loaded the agent claims. With `delayMinutes` a
// timer comes first. Of several conclusions about one subject there is one delivery: it names the subject, and its event is
// read when it runs.

/** An event of a run is one deeper than the run's own. */
export const MAX_DEPTH = 3;
/** A model or a gateway may be out for a while, and nobody waits. */
const DELIVERY_BACKOFF_MS = [60_000, 300_000, 1_800_000];
const KIND = "agent:";
/** Of a delivery that names a subject: a version that does not know these leaves them alone. */
const SUBJECT_KIND = "agent.subject:";
/** The agent in a kind of either, in SQL. */
const AGENT_IN = (kind: string) => `substring(${kind} from '^agent(?:\\.subject)?:(.*)$')`;
/** The timers of delayed deliveries. */
export const AGENT_TIMER = "agent";
/** Waits between the tries to store an event that nobody sends again. */
const SEND_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000];
/** How often a Pod says which agents it has, and looks for deliveries of those that no Pod has. */
const SWEEP_MS = 600_000;
/** Longer than any rollout. */
const GONE_HOURS = 24;
const KEEP_CHANNEL_MS = 60_000;
/** Slack wants its event acked within 3 s, and a try to store one is to end. */
const SLACK_WAIT_MS = 1_000;
/** Slack's errors for a message that was deleted. */
const DELETED = new Set<unknown>(["message_not_found", "thread_not_found"]);

export const deliveryKind = (agent: string) => `${KIND}${agent}`;
const agentOf = (kind: string) => kind.slice(kind.indexOf(":") + 1);
/** Each delivery has one of its own, so that none waits for another; those of one agent about one subject share it. */
const inboxSession = (agent: string, event: PostedEvent) => `${deliveryKind(agent)}:${event.about?.subject ?? event.key}`;

const clock = async (tx: Tx) => (await pgTx(tx).query<{ at: Date }>("SELECT clock_timestamp() AS at")).rows[0]!.at.toISOString();

type Agents = NonNullable<Config["agents"]>;
type Keys = Given["keys"];
/** `at`, when it was asked, only if the inbox event comes later than that. `by`: as `Cause.by`. */
type Payload = { event: PostedEvent; team: string; asked: { keys: Keys; by?: string | null; at?: string } };
/**
 * `for`: for `cancel` to find it. Not `asked`: whether that was deleted is asked of the subject's newest event, and so is
 * who asked (`Given.by`), since a later conclusion may take the delivery over.
 */
type SubjectPayload = { event: Pick<PostedEvent, "name">; team: string; subject: string; for: { keys: Keys } };
/** What becomes an inbox event when a delay is over. */
type Waiting = { kind: string; payload: Payload | SubjectPayload };
/** Why an agent must not answer after all; null: its delivery ended already, and was counted unless the Pod or the commit's answer was lost. */
class Stopped extends Error {
  constructor(readonly outcome: Outcome | null) {
    super(`stopped: ${outcome}`);
  }
}
type Outcome = "done" | "failed" | "over_limit" | "private_channel" | "superseded" | "deleted" | "cancelled" | "removed" | "expired" | "overturned" | "unconfigured_platform";

const question = (reply: "none" | "thread") =>
  [
    "An event has started you; it is in <job_input>. Do your task on it, as your skill packs describe it.",
    "No person is asking, and nobody can answer a question.",
    reply === "thread" ? "Your answer is posted in the event's Slack thread." : "Your answer is only recorded; nobody is sent it.",
  ].join(" ");

/** A run of an agent that has `actions`, for the tools that propose them. */
export interface AgentRun {
  agent: string;
  event: PostedEvent;
  /** That of the conclusions, when the event is one: `toActOn` answers for it. */
  subject?: string | undefined;
  channel: string;
  threadTs: string;
  /** A proposal was refused because the conclusion no longer holds: the run then leaves its subject open. */
  overturned: () => void;
}

export interface AgentDeliveriesOptions {
  cfg: Pick<Config, "slack" | "agent" | "agents" | "triage">;
  /** What the run of an agent with `actions` gets besides: its tools, and what they keep of it. */
  actions?: (run: AgentRun) => Pick<RunInput, "runTools" | "keep" | "commandRan">;
  db: Transactor;
  inbox: PgInbox;
  /** Read on each delivery: they start after the entry. */
  runs: () => Pick<RunManager, "submit"> | undefined;
  notifier: () => Notifier;
  slack: () => Pick<SlackReader, "channel" | "thread"> | undefined;
  sessions: Sessions;
  sessionLog?: SessionLog | undefined;
  /** The workspace, for what is sent outside an inbox event. */
  team?: () => Promise<string | undefined>;
  /** The event's data with what can change after its conclusion, as it is now. */
  current?: (tx: Tx, event: PostedEvent) => Promise<PostedEvent["data"]>;
  sendRetryMs?: readonly number[];
  log: Pick<Logger, "info" | "warn" | "error">;
}

export class AgentDeliveries {
  private agents: Agents;
  private channels = new Map<string, { kind: Promise<ChannelKind>; until: number }>();
  private totals = new Map<string, number>();
  private subjects = new PgSubjects();
  private timers = new PgTimers();
  /** For the timers of AGENT_TIMER. */
  readonly delayed: TimerHandler = async (tx, t) => {
    const { kind, payload } = t.data as unknown as Waiting;
    if (t.state === "expired") return () => this.end(agentOf(kind), payload.event.name, "expired", { delivery: t.key });
    await this.o.inbox.add(tx, { source: "agent", dedupeKey: t.key, sessionId: t.sessionId, kind, payload: payload as unknown as Json });
  };

  /** What `retried` is at. */
  private open = new Map<Promise<void>, { about: object; what: string }>();
  private stopped = new AbortController();

  constructor(private o: AgentDeliveriesOptions) {
    this.agents = o.cfg.agents ?? {};
  }

  /** The agents that get `event`. */
  matching(event: PostedEvent): string[] {
    return this.knownSource(event) ? this.subscribers(event) : [];
  }

  /** For an entry, once per post: whether any agent gets it. Says which do not for its platform. */
  takes(event: PostedEvent): boolean {
    const names = this.subscribers(event);
    if (this.knownSource(event)) return names.length > 0;
    for (const name of names) this.end(name, event.name, "unconfigured_platform", { event: event.key });
    return false;
  }

  private subscribers(event: PostedEvent): string[] {
    if (event.depth > MAX_DEPTH) return [];
    return Object.entries(this.agents)
      .filter(([name, a]) => !event.by?.includes(name) && a.on.some((on) => matches(on, event)))
      .map(([name]) => name);
  }

  /** An alert from a platform or org that `triage.platforms` does not list may be anyone's: it starts no agent. */
  private knownSource({ data }: PostedEvent): boolean {
    const alert = data.alert;
    return !isObj(alert) || this.o.cfg.triage.platforms.some((p) => p.baseUrl === alert.url && typeof alert.org === "string" && Object.hasOwn(p.orgs, alert.org));
  }

  /** False when its channel is private and not for agents: then none of it is stored. If Slack does not say in time, `run` asks. */
  async mayStore(event: PostedEvent): Promise<boolean> {
    const may = (await this.isReadable(event)) ?? true;
    if (!may) for (const name of this.matching(event)) this.end(name, event.name, "private_channel", { event: event.key });
    return may;
  }

  /** Whether the channel's content may go to an agent; undefined if Slack does not say in time. */
  async isReadable(event: Pick<PostedEvent, "name" | "channel">): Promise<boolean | undefined> {
    return this.inTime(this.readable(event)).catch(() => undefined);
  }

  /** Slack's client may wait out a rate limit for minutes. A later try gets what this one did not wait for. */
  private async inTime<T>(asked: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("Slack does not answer in time")), SLACK_WAIT_MS)));
    return Promise.race([asked, late]).finally(() => clearTimeout(timer));
  }

  /**
   * Stores a delivery for each agent that gets the event, in the transaction that stores the event. `keys`: the sessions
   * it belongs to, its thread's too. `stored`: the event's own id in the inbox; without one the first delivery stands for
   * it. `by`: as `Cause.by`; what a person's run leads to is theirs to stop. Returns that id, if any; a random one while
   * the delivery waits for its time.
   */
  async store(tx: Tx, event: PostedEvent, o: { team: string; keys: Keys; by: string | null | undefined; stored?: string | undefined }): Promise<string | undefined> {
    let id = o.stored;
    const { by } = o;
    for (const name of this.matching(event)) {
      const add = () => this.deliver(tx, name, event, `${event.key}:${name}`, { kind: deliveryKind(name), payload: { event, team: o.team, asked: { keys: o.keys, ...(by !== undefined && { by }) } } });
      const added = await (id === undefined || flow.getStore() !== undefined ? add() : inFlow({ flowId: id }, add));
      id ??= added;
    }
    return id;
  }

  /** Adds a delivery, or the timer that will. */
  private async deliver(tx: Tx, name: string, event: PostedEvent, key: string, { kind, payload }: Waiting): Promise<string> {
    const sessionId = inboxSession(name, event);
    const minutes = this.agents[name]!.on.find((on) => matches(on, event))?.delayMinutes;
    if (minutes === undefined) return (await this.o.inbox.add(tx, { source: "agent", dedupeKey: key, sessionId, kind, payload: payload as unknown as Json })).id;
    const asked = "asked" in payload && { asked: { ...payload.asked, at: await clock(tx) } };
    const data = { kind, payload: { ...payload, ...asked } } as unknown as Json;
    const id = randomUUID();
    const schedule = () => scheduleTimer(this.timers, tx, { key, sessionId, dueAt: new Date(Date.now() + minutes * 60_000), purpose: AGENT_TIMER, data });
    await (flow.getStore() === undefined ? inFlow({ flowId: id }, schedule) : schedule());
    return id;
  }

  /**
   * Hands out an event that nobody sends again. It tries for two minutes, and is safe to send twice. Never throws: what it
   * is about has happened. It may outlast the inbox event being handled, so it uses nothing of its lease. Nothing is stored
   * of a channel that is private and not for agents. `keys`: the sessions it
   * belongs to besides its threads', such as the alert's.
   */
  async send(event: PostedEvent, { keys, team: of }: { team?: string; keys: string[] }): Promise<void> {
    if (!this.concerned(event).length) return;
    await this.retried({ event: event.key }, "event", "no agent gets it", async () => {
      const team = of ?? inboxRun.getStore()?.team ?? (this.o.team && (await this.inTime(this.o.team())));
      if (team === undefined) throw new Error("Slack does not say which workspace this is");
      const all = event.about?.threads ?? [{ channel: event.channel, ts: event.threadTs }];
      const readable = await Promise.all(all.map((t) => this.inTime(this.readable({ name: event.name, channel: t.channel }))));
      const threads = all.filter((_, i) => readable[i]);
      this.stopped.signal.throwIfAborted();
      const send = async () => {
        const r = await this.o.db.transaction((tx) => this.sent(tx, event, threads, { team, keys }));
        for (const name of r.overturned) this.end(name, event.name, "overturned", { event: event.key });
        return r.data;
      };
      const data = await (flow.getStore() === undefined ? inFlow({ flowId: randomUUID() }, send) : send());
      if (threads.length < all.length) {
        const gets = (name: string, of: typeof all) => of.some((t) => this.agents[name]!.on.some((on) => matches(on, { ...event, data, channel: t.channel })));
        for (const name of this.concerned(event)) if (gets(name, all) && !gets(name, threads)) this.end(name, event.name, "private_channel", { event: event.key });
      }
    });
  }

  /** Tries for two minutes what nobody asks for again. Never throws. */
  private async retried(about: object, what: string, so: string, work: () => Promise<void>): Promise<void> {
    if (this.stopped.signal.aborted) return this.o.log.warn(about, `${what} not stored before this Pod stopped`);
    const trying = this.tries(about, `${what} not stored`, so, work);
    this.open.set(trying, { about, what });
    await trying.finally(() => this.open.delete(trying));
  }

  /** Once all that is being stored is, or is given up. */
  async settled(): Promise<void> {
    await Promise.all(this.open.keys());
  }

  /** Ends the tries before the database closes, and logs what they leave. A transaction under way may still commit. */
  unfinished(): void {
    this.stopped.abort();
    for (const { about, what } of this.open.values()) this.o.log.warn(about, `${what} may not be stored: this Pod stopped`);
  }

  private async tries(about: object, failed: string, so: string, work: () => Promise<void>): Promise<void> {
    const waits = this.o.sendRetryMs ?? SEND_RETRY_MS;
    for (let n = 0; ; n++) {
      try {
        return await work();
      } catch (err) {
        if (this.stopped.signal.aborted) return;
        if (n >= waits.length) return this.o.log.error({ err, ...about }, `${failed}: ${so}`);
        this.o.log.warn({ err: (err as Error).message, ...about }, `${failed}; trying again`);
        await delay(waits[n], undefined, { signal: this.stopped.signal }).catch(() => {});
        if (this.stopped.signal.aborted) return;
      }
    }
  }

  /** Returns the event's data as of now, and the agents whose delivery it ended. */
  private async sent(tx: Tx, event: PostedEvent, threads: About["threads"], { team, keys }: { team: string; keys: string[] }): Promise<{ data: PostedEvent["data"]; overturned: string[] }> {
    const overturned: string[] = [];
    const data = (await this.o.current?.(tx, event)) ?? event.data;
    // Without the other threads: some may be in private channels.
    const about = event.about && { about: { ...event.about, threads: [] } };
    // A deletion in a thread that is not named here is found by the alert's key, which its session has too.
    const kept = (key: string) => !key.startsWith("slack:") || threads.some((t) => key.startsWith(sessionKey.slack(team, t.channel, "")));
    const at = (t: About["threads"][number]): Given => ({
      event: { ...event, ...about, data, channel: t.channel, threadTs: t.ts },
      team,
      by: cause.getStore()?.by,
      keys: [...new Set([sessionKey.slack(team, t.channel, t.ts), ...keys.filter(kept)])] as Keys,
    });
    if (!event.about) {
      const g = threads[0] && at(threads[0]);
      if (g && (await this.asked(tx, g.keys))) await this.store(tx, g.event, { ...g, by: g.by });
      return { data, overturned };
    }
    const givens = threads.map(at);
    if (!(await this.asked(tx, [...new Set([...keys, ...givens.flatMap((g) => g.keys)])]))) return { data, overturned };
    // In one order, for the locks.
    for (const name of this.concerned(event).sort()) if (await this.conclude(tx, name, { ...event, data }, givens)) overturned.push(name);
    return { data, overturned };
  }

  /** Whether none of the sessions was deleted since what is handled was asked. */
  private async asked(tx: Tx, keys: string[]): Promise<boolean> {
    return (await this.o.sessionLog?.asked(tx, { keys, at: cause.getStore()?.at ?? (await clock(tx)) })) ?? true;
  }

  /** The agents for which the event counts, also as one that does not match. */
  private concerned(event: PostedEvent): string[] {
    if (event.depth > MAX_DEPTH) return [];
    const from = event.data.agent;
    return Object.entries(this.agents)
      .filter(([name, a]) => !event.by?.includes(name) && a.on.some(({ event: e, where }) => e === event.name && (where.agent === undefined || where.agent === from)))
      .map(([name]) => name);
  }

  /** Takes a conclusion into what the agent keeps about its subject, and changes its delivery by it. True: it ended that. */
  private async conclude(tx: Tx, name: string, event: PostedEvent, threads: Given[]): Promise<boolean> {
    const { subject, asked, concluded } = event.about!;
    const { on } = this.agents[name]!;
    const given = threads.find((t) => on.some((x) => matches(x, t.event)));
    // In a channel of another entry, whose `where` it then fails, it contradicts.
    const heard = () => threads.some((t) => on.some((x) => matches({ ...x, where: x.where.agent === undefined ? {} : { agent: x.where.agent } }, t.event)));
    const fits = given !== undefined || (on.some((x) => x.event === event.name && whereMatches(x.where, event.data)) && !heard());

    const s = await this.subjects.load(tx, name, subject);
    const { subject: next, delivery } = conclude(s, { ...(asked !== undefined && { asked }), concluded, matches: fits, listed: given !== undefined, event: event.key });
    if (next === s) return false;
    const now: Stored = { ...s, ...next };
    if (next.askedLast!.event === undefined) delete now.given;
    // The same one again, shown in another thread: the first stays.
    else if (next.askedLast!.event === event.key && s.given?.event.key !== event.key) now.given = { ...given!, at: await clock(tx) };
    if (delivery === "start") {
      const key = `${inboxSession(name, event)}:${++now.deliveries}`;
      const { team, keys } = now.given!;
      await this.deliver(tx, name, now.given!.event, key, { kind: `${SUBJECT_KIND}${name}`, payload: { event: { name: event.name }, team, subject, for: { keys } } });
      now.delivery = key;
    } else if (delivery === "end") {
      for (const t of await this.timers.pending(tx, inboxSession(name, event))) if (t.key === s.delivery) await this.timers.cancel(tx, t.id);
      // One in the inbox finds that it is no longer the subject's.
      delete now.delivery;
    }
    await this.subjects.save(tx, name, subject, now);
    return delivery === "end";
  }

  /**
   * The event on which the agent may act now about the subject, with its data as of now: the conclusions that count still
   * match, and nobody rated the answer as wrong. Holds the subject. Undefined: it must not act. For the transaction in which
   * it acts: when a delivery runs and ends, and when a proposal is accepted.
   */
  async toActOn(tx: Tx, name: string, subject: string): Promise<Given | undefined> {
    return this.stillGiven(tx, name, await this.subjects.load(tx, name, subject));
  }

  private async stillGiven(tx: Tx, name: string, s: Stored): Promise<Given | undefined> {
    const { given } = s;
    if (eventToActOn(s) === undefined || !given) return undefined;
    const data = (await this.o.current?.(tx, given.event)) ?? given.event.data;
    const event = { ...given.event, data };
    if (!this.agents[name]?.on.some((on) => matches(on, event))) return undefined;
    return (await this.subjects.ratedWrong(tx, event.about!.answer)) ? undefined : { ...given, event };
  }

  /** A person rated the answer as wrong: nothing acts on it any more. Tried as `send` is. */
  async ratedWrong(answer: string): Promise<void> {
    await this.retried({ answer }, "rating", "agents may still act on the answer", () => this.o.db.transaction((tx) => this.subjects.rateWrong(tx, answer)));
  }

  /**
   * What claims deliveries, those of agents whose packs are all loaded: the others wait for a Pod where they are. A
   * worker of its own, so that a delivery is claimed only for a free slot, and takes none of triage's or Slack's.
   */
  worker(packs: Pick<SkillPackIndex, "get">, handler: DurableEntries["handler"], holder: string, o: Partial<WorkerOptions> = {}): InboxWorker {
    const { cfg, db, inbox, log } = this.o;
    const n = cfg.agent.concurrency.subscribed;
    const worker = new InboxWorker({ db, inbox, holder, log, settleMs: 0, concurrency: n, total: n, maxEvents: 1, pollMs: 1000, ...o });
    const handles = handler(
      (e) => this.run(e),
      async (_tx, e) => this.dead(e),
      {
        erased: async (_tx, e) => this.withdrawn(e, "deleted"),
        cancelled: (e) => this.withdrawn(e, "cancelled"),
      },
    );
    const onAlerts = Object.keys(this.agents).filter((name) => this.agents[name]!.on.some((on) => on.event.startsWith("alert.")));
    if (onAlerts.length && !cfg.triage.platforms.length) log.warn({ agents: onAlerts }, "no alert starts these agents: triage.platforms lists no platform");
    for (const [name, a] of Object.entries(this.agents)) {
      // A step pack is for the routine engine alone.
      const missing = a.packs.filter((p) => packs.get(p)?.body === undefined || packs.get(p)?.pipeline);
      const changed = (a.actions?.create_ticket?.requires ?? [])
        .filter((r) => packs.get(r.pack)?.digest !== r.digest)
        .map((r) => ({ pack: r.pack, pinned: r.digest, digest: packs.get(r.pack)?.digest }));
      if (missing.length) log.error({ agent: name, packs: missing }, "agent is off: these skill packs did not load. Its events wait for a Pod where they do");
      else if (changed.length)
        log.error({ agent: name, changed }, "agent is off: these skill packs have another digest than `requires` pins. Its events wait; review the pack, then change the digest");
      else for (const kind of [deliveryKind(name), `${SUBJECT_KIND}${name}`]) worker.handle(kind, { ...handles, backoffMs: o.backoffMs ?? DELIVERY_BACKOFF_MS }, name);
    }
    return worker;
  }

  /** Runs the agent on a delivery, as the inbox run that is set. Throws to have it tried again. */
  async run(e: InboxEvent): Promise<void> {
    const name = agentOf(e.kind);
    if (e.kind.startsWith(SUBJECT_KIND)) return this.runAbout(e, name);
    const { event, team, asked } = e.payload as unknown as Payload;
    const outcome = await this.act(e, name, { event, team, keys: asked.keys });
    this.end(name, event.name, outcome as Outcome, { event: event.key });
  }

  /** The same for a delivery that names a subject. */
  private async runAbout(e: InboxEvent, name: string): Promise<void> {
    const { subject, event } = e.payload as unknown as SubjectPayload;
    const { write } = inboxRun.getStore()!;
    const check = async (tx: Tx): Promise<{ s: Stored; given: Given }> => {
      const s = await this.subjects.load(tx, name, subject);
      if (s.delivery !== e.dedupeKey) throw new Stopped(null);
      if (s.ended) throw new Stopped("superseded");
      const given = await this.stillGiven(tx, name, s);
      if (!given) throw new Stopped("overturned");
      return { s, given };
    };
    // A proposal refused for its conclusion leaves the subject open: a newer one that matches starts the wait again. Any
    // other refusal ends it, as an answer does.
    let refused = false;
    const ending = async (tx: Tx) => {
      const { delivery: _, ...s } = (await check(tx)).s;
      await this.subjects.save(tx, name, subject, { ...s, ended: !refused });
    };
    let outcome: Outcome | null;
    try {
      const { given } = await write(check);
      // Deleted or not, by when the event itself was stored: it may be newer than the delivery.
      const stands = (tx: Tx) =>
        check(tx).then(
          () => true,
          (err: unknown) => {
            if (err instanceof Stopped) return false;
            throw err;
          },
        );
      outcome = await cause.run({ ...cause.getStore()!, keys: given.keys, by: given.by, at: given.at! }, () =>
        this.act(e, name, given, { stands, ending, subject, overturned: () => void (refused = true) }),
      );
    } catch (err) {
      if (!(err instanceof Stopped)) throw err;
      outcome = err.outcome;
    }
    if (outcome === null) return;
    if (outcome !== "done")
      await write(async (tx) => {
        const s = await this.subjects.load(tx, name, subject);
        if (s.delivery === e.dedupeKey) delete s.delivery;
        await this.subjects.save(tx, name, subject, s);
      });
    this.end(name, event.name, outcome, { delivery: e.dedupeKey });
  }

  /**
   * How it ended. `ending` is written with the answer, and throws if that is not to be given after all; `stands` is false
   * then.
   */
  private async act(
    e: InboxEvent,
    name: string,
    { event, team, keys }: Given,
    { stands, ending, subject, overturned = () => {} }: { stands?: (tx: Tx) => Promise<boolean>; ending?: (tx: Tx) => Promise<void>; subject?: string; overturned?: () => void } = {},
  ): Promise<Outcome> {
    const a = this.agents[name]!;
    const { channel } = event;
    // Also for one stored before its platform left the configuration.
    if (!this.knownSource(event)) return "unconfigured_platform";
    if (!(await this.readable(event))) return "private_channel";
    // Undefined: the message was deleted. Asked of Slack at most once.
    let asking: ReturnType<typeof this.threadOf> | undefined;
    const thread = () => (asking ??= this.threadOf(channel, event.threadTs));
    if (event.unless !== undefined && (await thread())?.[0]?.metadata?.event_type === event.unless) return "superseded";
    if (!(await inboxRun.getStore()!.write((tx) => this.admit(tx, name, a.maxRunsPerDay, e.id)))) return "over_limit";
    // Its answer could not be placed.
    if (a.reply === "thread" && !(await thread())) return "deleted";
    const threadTs = event.maybeReply ? await this.rootOf(event, (await thread()) ?? [], team, keys) : event.threadTs;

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
      ...(a.actions && this.o.actions?.({ agent: name, event, subject, channel, threadTs, overturned })),
    };
    const run = await this.runName(e, event);
    const by = cause.getStore()?.by;
    const end = runEnd(this, {
      agent: name,
      name: run,
      channel,
      threadTs,
      event: { name: event.name, id: event.key },
      depth: event.depth,
      by: event.by,
      alert: isObj(event.data.alert) ? event.data.alert : undefined,
      recordOnly: a.reply === "none",
      stands,
    });
    try {
      const started = await startRun({
        runs,
        log: this.o.sessionLog,
        spec: { name: run, work: "chat", route: name, ...(by !== null && { askedBy: by ?? "" }), key: sessionKey.slack(team, channel, threadTs), place: slackPlace(team, channel), private: false },
        input,
        end,
      });
      if (!started.ok) throw new Error(started.message);
      const r = await started.result;
      // Its answer is then a notice that code wrote.
      if (r.state !== "done" && r.state !== "budget_exhausted") throw new Error(`the run ${r.state}: ${r.reason ?? r.errorType ?? "no reason given"}`);
      const handled = inboxRun.getStore()!;
      if (a.reply === "none") await (ending && handled.write(ending));
      else {
        // The notifier stores the reply with the run's `write`. `ending` comes last: sessions are locked before subjects.
        const write: typeof handled.write = (fn) =>
          handled.write(async (tx) => {
            const stored = await fn(tx);
            // Nothing when a person stopped it: the subject has no answer then.
            if (stored !== undefined) await ending?.(tx);
            return stored;
          });
        await inboxRun.run({ ...handled, write }, () => this.reply({ kind: "slack", channel, threadTs }, r.answer));
      }
      await end.send(r);
      return "done";
    } catch (err) {
      if (!(err instanceof Withdrawn)) throw err;
      return err.why === "erased" ? "deleted" : "cancelled";
    }
  }

  private threadOf(channel: string, ts: string): Promise<SlackMessage[] | undefined> {
    return this.o
      .slack()!
      .thread(channel, ts)
      .catch((err: { data?: { error?: unknown } }) => {
        if (DELETED.has(err.data?.error)) return undefined;
        throw err;
      });
  }

  /** The thread that the event's message is in. Its session becomes the delivery's, unless it has one. */
  private async rootOf({ channel, threadTs: ts }: PostedEvent, thread: SlackMessage[], team: string, asked: Keys): Promise<string> {
    // Slack answers a reply's ts with the reply alone or with the whole thread, whose first message names no thread.
    const root = thread[0]?.threadTs ?? thread[0]?.ts ?? ts;
    if (root === ts) return ts;
    const keys: Keys = [...asked, sessionKey.slack(team, channel, root)];
    await inboxRun.getStore()!.write(async (tx) => {
      await this.o.sessionLog?.hold(tx, keys);
      await attach(tx, this.o.sessions, keys);
    });
    return root;
  }

  /** The thread's stored content was deleted while the delivery waited, or a person stopped it. */
  private withdrawn(e: InboxEvent, outcome: "deleted" | "cancelled"): void {
    const { event } = e.payload as unknown as Payload;
    this.end(agentOf(e.kind), event.name, outcome, { event: event.key });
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
        `SELECT e.kind FROM inbox_events e LEFT JOIN agents a ON a.name = ${AGENT_IN("e.kind")}
         WHERE e.state IN ('queued', 'claimed') AND ${AGENT_IN("e.kind")} IS NOT NULL
         GROUP BY e.kind, a.seen_at HAVING coalesce(a.seen_at, max(e.created_at)) <= clock_timestamp() - make_interval(hours => $1)`,
        [GONE_HOURS],
      );
      const gone = rows.length
        ? await this.o.inbox.drop(
            tx,
            rows.map((r) => r.kind),
            `dropped: no Pod has had this agent in its configuration for ${GONE_HOURS} hours`,
          )
        : [];
      const timers = await db.query<{ id: string; data: Waiting; flow_id: string | null }>(
        `UPDATE timers t SET state = 'cancelled' FROM agents a
         WHERE t.state = 'pending' AND t.purpose = $1 AND a.name = ${AGENT_IN("t.data->>'kind'")} AND a.seen_at <= clock_timestamp() - make_interval(hours => $2)
         RETURNING t.id, t.data, t.flow_id`,
        [AGENT_TIMER, GONE_HOURS],
      );
      await db.query(
        `DELETE FROM agent_runs WHERE delivery IN (
           SELECT r.delivery FROM agent_runs r JOIN inbox_events e ON e.id = r.delivery WHERE e.state IN ('done', 'dead') FOR UPDATE OF r SKIP LOCKED)`,
      );
      return [...gone, ...timers.rows.map(({ id, data, flow_id }) => ({ id, ...data, flowId: flow_id }))];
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

  /**
   * Whether the channel's content may go to an agent. Of a run in a DM, a group's too, nothing does, whatever the
   * configuration. A kind that Slack does not tell may be any.
   */
  private async readable({ name, channel }: Pick<PostedEvent, "name" | "channel">): Promise<boolean> {
    const { allowPrivateChannels } = this.o.cfg.slack;
    if (allowPrivateChannels && name !== "run.completed") return true;
    const kind = await this.kindOf(channel);
    return kind === "public" || (allowPrivateChannels && kind === "private");
  }

  private kindOf(channel: string): Promise<ChannelKind> {
    const kept = this.channels.get(channel);
    if (kept && kept.until > Date.now()) return kept.kind;
    const kind = this.o
      .slack()!
      .channel(channel)
      .then((c) => c.kind);
    this.channels.set(channel, { kind, until: Date.now() + KEEP_CHANNEL_MS });
    kind.catch(() => this.channels.delete(channel));
    return kind;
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
  private async runName(e: InboxEvent, event: PostedEvent): Promise<string> {
    // Another event may have taken the place of the one that the last try had.
    const answer = event.about ? `answer:${event.key}` : "answer";
    if (e.lastError === undefined) return answer;
    const failed = await this.o.db.transaction(async (tx) => (await pgTx(tx).query("SELECT 1 FROM runs WHERE event_id = $1 AND state = 'failed'", [e.id])).rowCount);
    return failed ? `${answer}:${failed + 1}` : answer;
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
