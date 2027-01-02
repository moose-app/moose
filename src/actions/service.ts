import type { Logger } from "pino";
import { CHANGED, LEASE_MS, NO_VERSION, UNRECORDED } from "../action-executor/protocol.js";
import type { ActionsConfig } from "../config/actions.js";
import { redact } from "../integrations/redact.js";
import { PERMANENT, platformError } from "../replies/slack.js";
import type { Json, Transactor, Tx } from "../store/index.js";
import type { WriteControls, WriteDecision, WriteTarget } from "../store/write-controls.js";
import { Refused, type WriteControlService } from "../write-controls/service.js";
import { cause, inFlow } from "../sessions/cause.js";
import type { SessionLog } from "../sessions/log.js";
import { slackPlace } from "../sessions/places.js";
import { sessionKey } from "../store/sessions.js";
import { factsText, MAX_FACTS, mention, optionKey, quoted, renderCard, who, type Card, type CardView } from "./card.js";
import { restartType, Retry, typedHash, type ActionType, type Mode, type Queued, type Result } from "./types.js";
import { poll, type Poller } from "../db/poll.js";
import { stepsOf, type WriteStep } from "./steps.js";
import { PgActions, type Action, type AuditEntry, type AuditEvent, type AuditFilter, type NewAction } from "./store.js";
import { DEPLOYMENT, NAMESPACE, paramsHash, resolveTarget, RESTART, type Catalogued, type Params } from "./targets.js";
import type { AlertRef } from "./verify.js";

// Action proposals and approvals (docs/actions.md). Code checks everything; a model can only reach `propose`. Every
// step writes its audit row in its own transaction: without the row, the step does not happen.

const MAX_REASON = 1000;
const SWEEP_MS = 60_000;
const SHOW_WAIT_MS = 3_000;
// With SHOW_WAIT_MS, inside the executor's 10 s wait for a claim: one answered later is taken and never run.
const RIGHTS_WAIT_MS = 3_000;
const BOT_MS = 2_000;
// A bot action ends this long before the sweep would call it unknown.
const BOT_MARGIN_MS = 60_000;
const NO_LONGER = "its type or route may no longer propose it";
/** Between two tries of a queue's action that could not run. */
const AGAIN_MS = 60_000;
/** At most this long, once its card says it waits. */
const HELD_MS = 15 * 60_000;

/** Ends the queueing transaction with nothing written. `held`: the action stays approved. */
class Dropped extends Error {
  constructor(
    reason: string,
    readonly held = false,
  ) {
    super(reason);
  }
}

/** Slack's refusals to post or rewrite a card that no later try can mend. */
const GONE = new Set([...PERMANENT, "message_not_found", "cant_update_message", "edit_window_closed"]);
const never = (err: unknown): boolean => GONE.has(platformError(err) ?? "");

/**
 * Whether redaction would change a string of the parameters, alone or by the name it stands under. Not of their JSON:
 * there an escaped newline or quote runs on into a value.
 */
const holdsSecret = (v: unknown, name = ""): boolean => {
  const changed = (s: string) => redact(s).text !== s;
  if (typeof v === "string") return changed(v) || changed(`${name}: ${v}`);
  if (typeof v === "number") return changed(`${name}: ${v}`);
  // An argv splits a flag from its value.
  if (Array.isArray(v)) return v.some((x) => holdsSecret(x, name)) || (v.every((x) => typeof x === "string") && changed(v.join(" ")));
  return !!v && typeof v === "object" && Object.entries(v).some(([k, x]) => changed(k) || holdsSecret(x, k));
};

export interface Cards {
  /** Returns the message's ts. */
  post(channel: string, threadTs: string | undefined, card: Card): Promise<string>;
  update(channel: string, ts: string, card: Card): Promise<void>;
  /** A line only `user` sees, in the thread. */
  notice(channel: string, threadTs: string | undefined, user: string, text: string): Promise<void>;
}

export interface ActionServiceOptions {
  cfg: ActionsConfig;
  db: Transactor;
  controls: WriteControls;
  exemptions: Pick<WriteControlService, "approveExemption">;
  catalog: Catalogued;
  cards: Cards;
  /** A Slack user group's members. */
  groupMembers: (id: string) => Promise<string[]>;
  /** The same for a claim, which cannot wait: give up within RIGHTS_WAIT_MS, without retries. */
  groupMembersNow?: (id: string) => Promise<string[]>;
  /** Who may read the audit log (writeControls.sre). */
  auditors: readonly string[];
  log: Pick<Logger, "info" | "warn" | "error">;
  /** With sessionLog.enabled: the steps of an action are written to its thread's session. */
  sessionLog?: SessionLog | undefined;
  store?: PgActions;
  /** The registered types beside the restart. */
  types?: readonly ActionType[];
  /** `routes.<name>.actions`: what each route may propose, and who approves it. */
  routes?: Record<string, { actions?: Record<string, { approvers?: string[] | undefined; mode?: Mode | undefined } | undefined> | undefined }>;
}

/** A proposal of any type but a restart. `route` is code's, never a model's. */
export interface TypedProposal {
  type: string;
  params: unknown;
  route: string;
  requester: string;
  reason: string;
  evidence?: Proposal["evidence"];
  channel: string;
  threadTs?: string | undefined;
  runCall?: string | undefined;
}

export interface Proposal {
  /** What proposes it; default `action`, the typed command. */
  route?: string | undefined;
  namespace: string;
  name: string;
  /** The cluster a person typed. */
  cluster?: string | undefined;
  /** The clusters an alert's labels name. */
  labelled?: readonly string[] | undefined;
  requester: string;
  reason: string;
  evidence?: { id: string; label: string; query?: string }[];
  channel: string;
  threadTs?: string | undefined;
  /** The alert the restart is for, checked after it. */
  alert?: AlertRef | undefined;
  /** The call of a run that proposed it; the same call made again returns this action. */
  runCall?: string | undefined;
}

/** `overturned`: the type's `accept` refused it, as after a contradiction. */
export type Proposed = { ok: true; action: Action; existing: boolean; posting?: boolean } | { ok: false; message: string; overturned?: true };
/** A step's answer; `message` is for the person who asked. */
export type Answer = { ok: boolean; message: string };

/** What an executor is handed: the parameters as stored, and the hash the approval was of. */
export interface Claimed extends Params {
  id: string;
  paramsHash: string;
  requester: string;
  approver: string;
  approvedAt: Date;
  expiresAt: Date;
  /** For an executor that checks it. */
  version?: string;
}

export type Outcome = "succeeded" | "failed" | "unknown";

/** The built-in routes that may propose a restart without an entry. */
export const RESTART_ROUTES: readonly string[] = ["triage", "action"];
type Decision = "approved" | "rejected" | "cancelled" | { choose: string };
const verbs = { approved: "approve", rejected: "reject", cancelled: "cancel" } as const;

const evidenceOf = (e: Proposal["evidence"]): Json => (e ?? []).map((x) => ({ id: x.id, label: redact(x.label).text, ...(x.query && { query: redact(x.query).text }) }));
const reasonOf = (r: string): string => redact(r.trim()).text.slice(0, MAX_REASON) || "no reason given";
const no = (message: string): Answer => ({ ok: false, message });

export class ActionService {
  private store: PgActions;
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> = Promise.resolve();
  private stopping = false;
  /** A claim's group reads under way: one per group, however often claims ask. */
  private reading = new Map<string, Promise<string[]>>();

  private types: Map<string, ActionType>;
  private bot: Poller | undefined;
  /** Waiting actions whose card this Pod has written, or Slack will never take. */
  private carded = new Set<string>();
  private proposals = new Map<string, number>();

  constructor(private o: ActionServiceOptions) {
    this.store = o.store ?? new PgActions();
    this.types = new Map([restartType, ...(o.types ?? [])].map((t) => [t.name, t]));
  }

  /** Sweeps expired actions, and runs the bot's approved ones, until `stop`. */
  start(ms = SWEEP_MS): void {
    this.timer = setInterval(() => void (this.sweeping = this.sweep().catch((err) => this.o.log.error({ err }, "expired actions not swept"))), ms);
    this.timer.unref();
    if (this.botTypes().length || this.queueTypes().length) {
      this.bot = poll(
        "bot actions",
        BOT_MS,
        async (stopped) => {
          // In turns: a queue that fails slowly is due again before it is drained.
          while (!stopped()) {
            const bot = await this.runOne();
            const queued = !stopped() && (await this.runQueued());
            if (!bot && !queued) break;
          }
        },
        this.o.log,
      );
    }
  }

  /** Whether a registered type takes a reaction: without one, no reaction event is listened for. */
  get takesReactions(): boolean {
    return [...this.types.values()].some((t) => t.reactions);
  }

  /** No further sweep or claim. Resolves once the bot's action under way has ended. */
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    await this.bot?.stop();
  }

  /** The sweep under way. Not part of `stop`: one cut short leaves no action unknown. */
  get swept(): Promise<void> {
    return this.sweeping;
  }

  /**
   * Records what expired unclicked or unclaimed, and what an executor took and never reported on (unknown, not run
   * again), and rewrites their cards.
   */
  async sweep(): Promise<void> {
    const lapsed = await this.o.db.transaction(async (tx) => {
      const ids = this.o.sessionLog && (await this.store.overdueIds(tx, LEASE_MS));
      const step = await this.steps(tx, ids ?? []);
      const rows = await this.store.lapsed(tx, ids);
      for (const a of rows) await this.end(tx, step, a, "expired", "expired", "system");
      const lost = await this.store.lost(tx, LEASE_MS, ids);
      for (const a of lost) await this.end(tx, step, a, "unknown", "unknown", "system", "no result from the executor");
      return [...rows, ...lost];
    });
    for (const a of lapsed) await this.showAround(a.id);
  }

  /** Answers a click to the clicker alone, in the card's thread. */
  async tell(id: string, user: string, text: string): Promise<void> {
    const a = await this.o.db.transaction((tx) => this.store.get(tx, id));
    if (a) await this.o.cards.notice(a.channel, a.threadTs ?? undefined, user, text);
  }

  /** Proposes a restart: records it and posts its card. Nothing runs. */
  async propose(p: Proposal): Promise<Proposed> {
    return this.counted(restartType, p.route ?? "action", await this.proposeRestart(p));
  }

  private counted(type: ActionType, route: string, made: Proposed): Proposed {
    this.count(type.name, this.modeOf(route, type), !made.ok ? "refused" : made.existing ? "existing" : "proposed");
    return made;
  }

  private async proposeRestart(p: Proposal): Promise<Proposed> {
    // With registered types alone there is no cluster, and there may be no catalog.
    if (!Object.keys(this.o.cfg.clusters).length) return { ok: false, message: "No proposal: restarts are not configured (actions.clusters)." };
    if (!NAMESPACE.test(p.namespace) || !DEPLOYMENT.test(p.name)) return { ok: false, message: "That is not a namespace and Deployment name." };
    const t = resolveTarget({ actions: this.o.cfg, catalog: this.o.catalog }, { namespace: p.namespace, name: p.name, chosen: p.cluster, labelled: p.labelled });
    if (!t.ok) {
      const choose = t.clusters.length ? ` Say which: \`restart cluster=<${t.clusters.join("|")}> namespace=${p.namespace} deployment=${p.name}\`.` : "";
      return { ok: false, message: `No proposal for \`${p.namespace}/${p.name}\`: ${t.why}.${choose}` };
    }
    const params: Params = { type: RESTART, cluster: t.cluster, namespace: p.namespace, name: p.name };
    const route = p.route ?? "action";
    const fields = {
      ...params,
      route,
      params: { cluster: t.cluster, namespace: p.namespace, name: p.name, service: t.service, environment: t.environment },
      targets: restartType.targets({ ...params, service: t.service, environment: t.environment }),
      production: t.environment === "production",
      paramsHash: paramsHash(params),
      service: t.service,
      environment: t.environment,
      requester: p.requester,
      reason: reasonOf(p.reason),
      evidence: evidenceOf(p.evidence),
      channel: p.channel,
      threadTs: p.threadTs ?? null,
      runCall: p.runCall ?? null,
    };
    // A production restart needs both: the catalog's people, and the route's where it names them.
    const lists = this.lists(fields);
    if (!lists?.length || lists.some((l) => !l.length)) {
      return { ok: false, message: `No proposal for \`${p.namespace}/${p.name}\`: the service catalog names no one in Slack who could approve for ${t.service} (owners or oncall.slack).` };
    }
    return this.create(fields, p.alert);
  }

  /** One proposal, for `moose_actions_total`. `type` is code's. */
  count(type: string, mode: Mode, outcome: "proposed" | "existing" | "refused"): void {
    const labels = `type="${type}",mode="${mode}",outcome="${outcome}"`;
    this.proposals.set(labels, (this.proposals.get(labels) ?? 0) + 1);
  }

  metrics(): string[] {
    return [
      "# HELP moose_actions_total Proposals of actions, by what became of them at once.",
      "# TYPE moose_actions_total counter",
      ...[...this.proposals].map(([labels, n]) => `moose_actions_total{${labels}} ${n}`),
    ];
  }

  /** Proposes any other registered type. Nothing runs. */
  async proposeAction(p: TypedProposal): Promise<Proposed> {
    const made = await this.proposeTyped(p);
    const type = this.types.get(p.type);
    return type ? this.counted(type, p.route, made) : made;
  }

  private async proposeTyped(p: TypedProposal): Promise<Proposed> {
    const refuse = (why: string): Proposed => ({ ok: false, message: `No proposal: ${why}.` });
    const type = this.types.get(p.type);
    if (!type || type.run.by === "executor") return refuse(`${p.type} is no type that can be proposed this way`);
    if (!this.mayPropose(p.route, p.type)) return refuse(`the route ${p.route} may not propose ${p.type}`);
    const parsed = type.params.safeParse(p.params);
    if (!parsed.success) return refuse(`those are not the parameters of ${p.type}`);
    const json = JSON.stringify(parsed.data);
    if (holdsSecret(parsed.data)) return refuse("its parameters hold what looks like a secret");
    const params = JSON.parse(json) as Json;
    const scope = type.scope(parsed.data);
    const card = type.card(parsed.data);
    if (factsText(card).length > MAX_FACTS) return refuse("its facts do not fit on a card");
    const mode = this.modeOf(p.route, type);
    if (mode !== "ask" && !type.unattended) return refuse(`${type.name} needs a person's approval`);
    if (mode === "auto" && scope.production) return refuse("a production action is never done without a person");
    if (type.run.by === "nobody") {
      const options = type.run.options(parsed.data);
      if (options.length < 1 || options.length > 5 || new Set(options.map((o) => o.value)).size !== options.length) return refuse("a question has one to five different options");
    }
    const typed = {
      type: type.name,
      route: p.route,
      params,
      environment: scope.environment,
      production: scope.production,
      service: type.approvers.from === "catalog" ? type.approvers.service(parsed.data) : (scope.service ?? ""),
    };
    const fields = {
      ...typed,
      cluster: "",
      namespace: "",
      name: "",
      // The queue's name first, so no type's target is a cluster's.
      targets: type.run.by === "bot" ? type.targets(parsed.data).map((t) => `bot:${t}`) : [],
      paramsHash: typedHash(typed, this.fixedApprover({ ...typed, requester: p.requester })),
      requester: p.requester,
      reason: reasonOf(p.reason),
      evidence: evidenceOf(p.evidence),
      channel: p.channel,
      threadTs: p.threadTs ?? null,
      runCall: p.runCall ?? null,
    };
    const lists = this.lists(fields);
    if (mode === "ask" && (!lists?.length || lists.some((l) => !l.length))) return refuse("no one in Slack could approve it");
    return this.create(fields, undefined, mode, type.accept && ((tx) => type.accept!(tx, parsed.data)), type.once?.(parsed.data));
  }

  private async create(fields: NewAction, alert?: AlertRef, mode: Mode = "ask", accept?: (tx: Tx) => Promise<string | undefined>, once?: Record<string, string>): Promise<Proposed> {
    const { type, cluster, namespace, name, channel, requester, service } = fields;
    const runCall = fields.runCall ?? undefined;
    const threadTs = fields.threadTs ?? undefined;
    const log = this.o.sessionLog;
    const team = threadTs && (await log?.places.team());
    const at = team && { key: sessionKey.slack(team, channel, threadTs!), visibility: await log!.places.source(slackPlace(team, channel)) };
    const asked = cause.getStore();
    const keys = [...(asked?.keys ?? []), ...(at ? [at.key] : [])];
    let voided: string | undefined;
    const made = await this.o.db.transaction(async (tx) => {
      // A stop set since a card was posted has voided it, though no click or claim has recorded that yet.
      const dropIfStopped = async (a: Action): Promise<boolean> => {
        const target = mode === "ask" ? this.writeTarget(a) : undefined;
        const since = target && (await this.o.controls.check(tx, target, a.createdAt));
        if (a.state === "executing" || a.state === "waiting" || !since || since.allowed || since.by !== "stop") return false;
        await this.end(tx, await this.steps(tx, [a.id]), a, "void", "voided", requester, since.reason);
        voided = a.id;
        return true;
      };
      // First: it holds the sessions of what is handled and of the thread, for all that follows.
      if (!asked) await log?.hold(tx, keys);
      const why = asked && (await log?.withdrawn(tx, { ...asked, keys }));
      if (why) return { refused: why === "erased" ? "this thread's stored content was deleted after that was asked" : "a person cancelled that" };
      // A call made again after a lost Pod returns what it made the first time: nothing below may refuse it.
      const made = runCall ? await this.store.byRunCall(tx, runCall) : undefined;
      if (made) return { action: made, existing: true };
      const same = once && (await this.store.proposed(tx, type, fields.route, once));
      if (same && !(same.state === "pending" && (await dropIfStopped(same)))) return { action: same, existing: true, answered: same.state !== "pending" };
      const gone = await accept?.(tx);
      if (gone) return { refused: gone, overturned: true as const };
      // A stop holds what nobody approves; \`shadow\` writes nothing.
      const stopped = mode === "ask" ? this.writeTarget({ type, cluster, service, production: fields.production }) : undefined;
      if (stopped) {
        const decision = await this.o.controls.check(tx, stopped);
        // A freeze holds execution, not the proposal: an exemption needs one to exist.
        if (!decision.allowed && decision.by !== "freeze") return { refused: decision.reason };
      }
      await this.store.lockProposal(tx, fields);
      // Again under the lock: the same call may be under way elsewhere.
      const prior = runCall ? await this.store.byRunCall(tx, runCall) : undefined;
      if (prior) return { action: prior, existing: true };
      const open = await this.store.open(tx, fields);
      if (open && !(await dropIfStopped(open))) return { action: open, existing: true };
      const action = await this.store.insert(tx, fields, this.o.cfg.ttlMinutes, mode === "ask" ? "pending" : mode === "auto" ? "approved" : "shadow");
      await this.store.audit(tx, action, "proposed", requester, fields.reason);
      if (at) await log!.proposed(tx, { type, cluster, namespace, name, id: action.id, event: "proposed", actor: requester, at: asked ? new Date(asked.at) : action.createdAt }, at);
      if (type === RESTART && this.o.cfg.verify.enabled) await this.store.followUp(tx, action.id, (alert ?? null) as Json | null);
      return { action, existing: false };
    });
    // Before any refusal: what was voided stays voided.
    if (voided) await this.show(voided);
    if ("refused" in made) return { ok: false, message: `No proposal: ${made.refused}.`, ...("overturned" in made && { overturned: true as const }) };
    this.o.log.info({ actionId: made.action.id, type, route: made.action.route, requester, ...(cluster && { cluster, namespace, name }) }, "action proposed");
    // \`shadow\` says nothing; the queue's worker posts the card of an \`auto\` action.
    // Nor is a card posted for an earlier proposal that is past asking.
    if (mode !== "ask" || ("answered" in made && made.answered)) return { ok: true, action: made.action, existing: made.existing };
    const posted = await this.post(made.action.id);
    if (posted === "failed" || posted === "never") return { ok: false, message: `I could not post the card of action \`${made.action.id}\`, so it is void. Ask again.` };
    return { ok: true, action: made.action, existing: made.existing, ...(posted === "posting" && { posting: true }) };
  }

  /** An Approve click. `user` is the platform's, from the signed event; `hash` is what the card carried. */
  async approve(id: string, hash: string, user: string, channel: string): Promise<Answer> {
    return this.decide(id, hash, user, channel, "approved");
  }

  async reject(id: string, hash: string, user: string, channel: string): Promise<Answer> {
    return this.decide(id, hash, user, channel, "rejected");
  }

  /** Withdraws an approval that has not run. */
  async cancel(id: string, hash: string, user: string, channel: string): Promise<Answer> {
    return this.decide(id, hash, user, channel, "cancelled");
  }

  /** The answer to a question: the option whose `optionKey` the button carried. */
  async choose(id: string, hash: string, key: string, user: string, channel: string): Promise<Answer> {
    return this.decide(id, hash, user, channel, { choose: key });
  }

  /**
   * A thumbs-up or check-mark on the message `ts`: Approve, where it is the card of a pending action whose type allows
   * it. Anything else is no answer and is ignored.
   */
  async react(channel: string, ts: string, user: string): Promise<void> {
    if (![...this.types.values()].some((t) => t.reactions)) return;
    const known = await this.o.db.transaction((tx) => this.store.byCard(tx, channel, ts));
    if (!known || known.state !== "pending" || !this.types.get(known.type)?.reactions || this.types.get(known.type)!.run.by === "nobody") return;
    const answer = await inFlow(known, () => this.decided(known, known.paramsHash, user, channel, "approved", true));
    // A refusal is for the one who reacted alone; an empty one was said already, or is none of theirs.
    if (!answer.ok && answer.message) await this.tell(known.id, user, answer.message);
  }

  private async decide(id: string, hash: string, user: string, channel: string, to: Decision): Promise<Answer> {
    const known = await this.o.db.transaction((tx) => this.store.get(tx, id));
    if (!known) return no("There is no such action.");
    return inFlow(known, () => this.decided(known, hash, user, channel, to));
  }

  private async decided(known: Action, hash: string, user: string, channel: string, to: Decision, reaction = false): Promise<Answer> {
    const { id } = known;
    // Asked outside the transaction: a user group is a Slack call.
    const may = await this.mayAnswer(user, known);
    // Not recorded: a reaction that could not be checked is not one refused.
    if (reaction && may === undefined) return no("I could not read the approvers' user group, so your reaction does not count. Use the Approve button.");
    let stale = false;
    const answer = await this.o.db.transaction(async (tx): Promise<Answer> => {
      const step = await this.steps(tx, [id]);
      // Before the row is locked, as at the proposal.
      const accepts = this.types.get(known.type);
      const asked = to === "approved" && accepts?.accept ? accepts.params.safeParse(known.params) : undefined;
      const gone = asked?.success ? await accepts!.accept!(tx, asked.data) : undefined;
      const a = (await this.store.get(tx, id, true))!;
      // A reaction counts on a pending card only, and a refused one never again.
      if (reaction && (a.state !== "pending" || (await this.store.refusedReaction(tx, id, user)))) {
        stale = true;
        return no("");
      }
      const refuse = async (message: string) => {
        await step(a, "refused", user, reaction ? `by reaction: ${message}` : message);
        return no(message);
      };
      if (channel !== a.channel || hash !== a.paramsHash || this.hashOf(a) !== a.paramsHash) return refuse("That card's parameters do not match the action's.");
      const verb = typeof to === "object" ? "answer" : verbs[to];
      // A requester may withdraw their own.
      if (!may && !((to === "rejected" || to === "cancelled") && user === a.requester)) return refuse(`Only ${this.approversText(a)} can ${verb} this.`);
      if (to === "cancelled" ? a.state !== "approved" : a.state !== "pending") return refuse(`That action is ${a.state}${a.state === "pending" ? ", not approved" : " already"}.`);
      if (a.expired) {
        await this.store.set(tx, id, "expired");
        await step(a, "expired", user);
        return no("That proposal has expired. Propose it again.");
      }
      if (to === "cancelled") {
        await this.store.set(tx, id, "void");
        await step(a, "voided", user, "cancelled");
        return { ok: true, message: "Cancelled." };
      }
      if (to === "rejected") {
        await this.store.set(tx, id, to, { approver: user });
        await step(a, to, user, undefined, user);
        return { ok: true, message: "Rejected." };
      }
      const type = this.types.get(a.type);
      if (!type) return refuse("That action's type is not registered, so it cannot be approved.");
      if ((type.run.by === "nobody") !== (typeof to === "object")) return refuse("That is no answer to this action.");
      if (type.run.by === "nobody" && typeof to === "object") {
        const parsed = type.params.safeParse(a.params);
        const option = parsed.success ? type.run.options(parsed.data).find((o) => optionKey(o.value) === to.choose) : undefined;
        if (!option) return refuse("That is no option of this question.");
        await this.store.set(tx, id, "succeeded", { approver: user, choice: option.value });
        await step(a, "succeeded", user, `choice: ${option.value}`, user);
        return { ok: true, message: "Answered." };
      }
      // Since the proposal: a stop voids it, resumed since or not.
      const decision = await this.o.controls.check(tx, this.writeTarget(a)!, a.createdAt);
      if (!decision.allowed && decision.by === "stop") {
        await this.store.set(tx, id, "void");
        await step(a, "voided", user, decision.reason);
        return no(`Not approved: ${decision.reason}. Propose it again after it is resumed.`);
      }
      if (!decision.allowed && decision.by === "unavailable") throw new Error(decision.reason);
      if (gone) {
        await this.store.set(tx, id, "void");
        await step(a, "voided", user, gone);
        return no(`Not approved: ${gone}.`);
      }
      await this.store.set(tx, id, "approved", { approver: user });
      if (type.run.by === "queue") await this.store.due(tx, id);
      await step(a, "approved", user, [reaction ? "by reaction" : "", decision.allowed ? "" : `held: ${decision.reason}`].filter(Boolean).join("; ") || undefined, user);
      return { ok: true, message: "Approved." };
    });
    if (stale) return answer;
    this.o.log.info({ actionId: id, user, decision: to, ...(reaction && { via: "reaction" }), accepted: answer.ok, ...(!answer.ok && { reason: answer.message }) }, "action decision");
    await this.showAround(id);
    return answer;
  }

  /** Lets one action run during a change freeze: someone on call other than its requester (writeControls.onCall). */
  async exempt(user: string, id: string, reason: string): Promise<Answer> {
    const a = await this.o.db.transaction((tx) => this.store.get(tx, id));
    if (!a) return no("There is no such action.");
    if (a.expired || (a.state !== "pending" && a.state !== "approved")) return no(`That action is ${a.expired ? "expired" : a.state}: there is nothing to exempt.`);
    if (this.types.get(a.type)?.run.by !== "executor") return no("A change freeze does not hold that action.");
    try {
      // The record's id: the typed one may differ in case, and the control compares text.
      await this.o.exemptions.approveExemption(user, { actionId: a.id, requester: a.requester, reason }, async (tx) => (await this.steps(tx, [a.id]))(a, "exempted", user, redact(reason).text));
    } catch (err) {
      if (err instanceof Refused) return no(err.message);
      throw err;
    }
    await this.showAround(a.id);
    return { ok: true, message: `Action \`${a.id}\` is exempt from change freezes.` };
  }

  /** A person says what an unknown result was; the target's lock ends. */
  async resolve(user: string, id: string, outcome: "succeeded" | "failed", reason: string): Promise<Answer> {
    const known = await this.o.db.transaction((tx) => this.store.get(tx, id));
    if (!known) return no("There is no such action.");
    const may = await this.mayAnswer(user, known);
    // Where the approvers cannot answer, an SRE frees the lock.
    if (!may && !(this.o.auditors.includes(user) && (await this.orphaned(known)))) {
      // Where nobody is named, an SRE can.
      const sres = this.lists(known)?.length === 0 && this.o.auditors.length ? `the SREs ${this.o.auditors.map(mention).join(" ")}` : undefined;
      return no(`Only ${sres ?? this.approversText(known)} can resolve this.`);
    }
    if (!reason.trim()) return no("Say what you checked: `reason=<text>`.");
    const answer = await this.o.db.transaction(async (tx): Promise<Answer> => {
      const step = await this.steps(tx, [id]);
      const a = (await this.store.get(tx, id, true))!;
      if (a.state !== "unknown") return no(`That action is ${a.state}, not unknown.`);
      await this.store.set(tx, id, outcome);
      await step(a, "resolved", user, `${outcome}: ${redact(reason).text}`);
      return { ok: true, message: `Recorded as ${outcome}; the target is free.` };
    });
    if (answer.ok) await this.showAround(id);
    return answer;
  }

  /** The cluster's proposals whose Deployment version its executor is to record. */
  async inspect(cluster: string): Promise<Pick<Action, "id" | "namespace" | "name">[]> {
    return this.o.db.transaction((tx) => this.store.unversioned(tx, cluster));
  }

  /** What `cluster`'s executor saw the Deployment run; false when that is not awaited. */
  async recordVersion(id: string, cluster: string, executor: string, version: string): Promise<boolean> {
    return this.o.db.transaction(async (tx) => {
      const a = await this.store.get(tx, id, true);
      if (!a || a.cluster !== cluster || (a.state !== "pending" && a.state !== "approved") || a.expired || a.version || !a.versionDue) return false;
      await this.store.setVersion(tx, a.id, version);
      await this.store.audit(tx, a, "recorded", executor, `Pod template ${version.slice(0, 12)}`);
      return true;
    });
  }

  /**
   * For the cluster's executor: takes the first approved action of `cluster` that may run now and marks it
   * running. The caller has authenticated the executor and bound it to `cluster`. Claimed once: never handed out again.
   * `checksVersion`: the executor compares the Deployment's version with the recorded one.
   */
  async claim(cluster: string, executor: string, { checksVersion = false } = {}): Promise<Claimed | undefined> {
    if (!cluster) return undefined;
    const changed: string[] = [];
    let a: Action | undefined;
    try {
      a = await this.take(cluster, [RESTART], executor, checksVersion, changed);
    } finally {
      // Also after a failed step: the earlier ones are recorded.
      await this.showSoon(changed);
    }
    if (!a) return undefined;
    const version = checksVersion ? (a.version ?? NO_VERSION) : undefined;
    const { id, namespace, name, requester, expiresAt } = a;
    return { id, type: RESTART, cluster, namespace, name, paramsHash: a.paramsHash, requester, approver: a.approver!, approvedAt: a.decidedAt!, expiresAt, ...(version && { version }) };
  }

  private botTypes(): string[] {
    return [...this.types.values()].filter((t) => t.run.by === "bot").map((t) => t.name);
  }

  private queueTypes(): string[] {
    return [...this.types.values()].filter((t) => t.run.by === "queue").map((t) => t.name);
  }

  /** Runs or shows one due action of a queue type; false when none is due. */
  async runQueued(): Promise<boolean> {
    const types = this.queueTypes();
    if (!types.length || this.stopping) return false;
    const a = await this.o.db.transaction((tx) => this.store.claimDue(tx, types, AGAIN_MS));
    if (!a) return false;
    await inFlow(a, async () => {
      try {
        if (a.state === "approved") {
          await this.queue(a);
          // Still waiting, and its card says so: tried less often the longer it has. A no-op if anything set it since. An
          // approved one expires, and keeps being tried each minute.
          const ms = Math.min(Math.max(Date.now() - a.decidedAt!.getTime(), AGAIN_MS), HELD_MS);
          if (this.carded.has(a.id) && !a.approver) await this.o.db.transaction((tx) => this.store.later(tx, a.id, a.lease, ms));
        } else {
          this.carded.delete(a.id);
          // Due again until its card is written, or never can be.
          const posted = await this.post(a.id);
          if (posted === "never" || (posted === "posted" && (await this.show(a.id)))) await this.o.db.transaction((tx) => this.store.settled(tx, a.id, a.lease));
        }
      } catch (err) {
        this.o.log.error({ err, actionId: a.id }, "queued action not run; tried again");
      }
    });
    return true;
  }

  private async queue(a: Action): Promise<void> {
    // The sweep records it.
    if (a.expired) return;
    const drop = async (reason: string) => {
      await this.o.db.transaction(async (tx) => {
        const step = await this.steps(tx, [a.id]);
        const now = (await this.store.get(tx, a.id, true))!;
        if (now.state !== "approved") return;
        await this.end(tx, step, now, "void", "voided", "bot", reason);
        await this.store.due(tx, a.id);
      });
    };
    const type = this.types.get(a.type)!;
    const run = type.run as Extract<ActionType["run"], { by: "queue" }>;
    const parsed = type.params.safeParse(a.params);
    if (!parsed.success) return drop("this version does not know its parameters");
    if (!this.mayPropose(a.route, a.type)) return drop(NO_LONGER);
    const mode = this.modeOf(a.route, type);
    // Also one that a person approved: `shadow` writes nothing.
    if (mode === "shadow") return drop("its mode is shadow now");
    if (!a.approver && (mode !== "auto" || a.production)) return drop("it may no longer be done without a person");
    if (a.approver) {
      const may = await this.mayAnswer(a.approver, a);
      if (may === false) return drop("its approver may no longer approve it");
      if (may === undefined) return this.hold(a, "the user groups of its approvers could not be read, so its approver was not confirmed");
    }
    try {
      const commit = await run.prepare(parsed.data, a.id);
      await this.o.db.transaction(async (tx) => {
        // The ticket's rows first, then the action's, as \`settle\` takes them.
        const q: Queued = await commit(tx);
        const step = await this.steps(tx, [a.id]);
        const gone = await type.accept?.(tx, parsed.data);
        const now = (await this.store.get(tx, a.id, true))!;
        if (now.state !== "approved" || now.expired) throw new Retry();
        // One that a person approved is theirs by now.
        if (!a.approver && a.flowId && (await this.o.sessionLog?.stopped(tx, a.flowId, a.createdAt))) throw new Dropped("a person cancelled what asked for it");
        if (gone) throw new Dropped(gone);
        const decision = await this.o.controls.check(tx, this.writeTarget(a)!, a.approver ? a.decidedAt! : undefined);
        if (!decision.allowed) throw new Dropped(decision.reason, !a.approver || decision.by !== "stop");
        if (q.ticketId) await this.store.setTicket(tx, a.id, q.ticketId);
        await this.end(tx, step, now, q.state, q.state === "waiting" ? "claimed" : q.state, "bot", q.detail && redact(q.detail).text.slice(0, MAX_REASON));
        await this.store.due(tx, a.id);
      });
    } catch (err) {
      if (err instanceof Retry) return this.o.db.transaction((tx) => this.store.due(tx, a.id));
      if (err instanceof Dropped && !err.held) return drop(err.message);
      if (err instanceof Dropped) return this.hold(a, err.message);
      this.o.log.warn({ err, actionId: a.id }, "queued action could not run; tried again");
      // So the thread learns that it waits.
      await this.waits(a.id);
    }
  }

  /** Records why a queue's action waits, once, and says so on its card. */
  private async hold(a: Action, why: string): Promise<void> {
    const held = await this.o.db.transaction(async (tx) => {
      const step = await this.steps(tx, [a.id]);
      const now = (await this.store.get(tx, a.id, true))!;
      if (now.state !== "approved") return false;
      if ((await this.store.lastStep(tx, a.id))?.event !== "held") {
        await step(now, "held", "bot", why);
        this.carded.delete(a.id);
      }
      return true;
    });
    if (held) await this.waits(a.id);
  }

  /** Writes a waiting action's card, once. */
  private async waits(id: string): Promise<void> {
    if (this.carded.has(id)) return;
    const posted = await this.post(id);
    if (posted === "never" || (posted === "posted" && (await this.show(id)))) this.carded.add(id);
  }

  /**
   * In the transaction that records a ticket's outcome (\`OnSettled\` of src/tickets/): ends the actions that wait for it.
   * The queue's worker then rewrites their cards.
   */
  async settle(tx: Tx, ticketId: string, result: Result): Promise<void> {
    const ids = await this.store.waitingOn(tx, ticketId);
    const step = await this.steps(tx, ids);
    for (const id of ids) {
      const a = (await this.store.get(tx, id, true))!;
      if (a.state !== "waiting") continue;
      await this.end(tx, step, a, result.outcome, result.outcome, "bot", result.detail && redact(result.detail).text.slice(0, MAX_REASON));
      await this.store.due(tx, id);
    }
  }

  /** Runs one approved action of the bot's; false when none may run. */
  async runOne(): Promise<boolean> {
    const types = this.botTypes();
    if (!types.length) return false;
    const changed: string[] = [];
    let a: Action | undefined;
    try {
      a = await this.take("", types, "bot", false, changed);
    } finally {
      await this.showSoon(changed);
    }
    if (!a) return false;
    await inFlow(a, () => this.run(a));
    return true;
  }

  private async run(a: Action): Promise<void> {
    const type = this.types.get(a.type)!;
    const run = type.run as Extract<ActionType["run"], { by: "bot" }>;
    const parsed = type.params.safeParse(a.params);
    let result: Result = { outcome: "failed", detail: "nothing was done: this version does not know its parameters" };
    if (parsed.success) {
      const deadline = new Date(Date.now() + LEASE_MS - BOT_MARGIN_MS);
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<Result>((r) => (timer = setTimeout(() => r({ outcome: "unknown", detail: "it did not end in time" }), deadline.getTime() - Date.now())));
      try {
        result = await Promise.race([run.do(parsed.data, { actionId: a.id, deadline }), late]);
      } catch (err) {
        this.o.log.error({ err, actionId: a.id }, "action failed");
        result = { outcome: "unknown", detail: `it stopped with an error: ${(err as Error)?.message ?? String(err)}` };
      } finally {
        clearTimeout(timer);
      }
    }
    // Not recorded: the sweep calls it unknown.
    await this.finish(a.id, "bot", result.outcome, result.detail);
  }

  /** One loop for both queues: `cluster` is empty for the bot's. */
  private async take(cluster: string, types: string[], executor: string, checksVersion: boolean, changed: string[]): Promise<Action | undefined> {
    // Whether each approver still may approve: true, false, undefined when that cannot be read, or "later" when this
    // claim's time ran out first.
    const rights = new Map<string, boolean | undefined | "later">();
    const until = Date.now() + RIGHTS_WAIT_MS;
    for (;;) {
      const asks: Action[] = [];
      const claimed = await this.o.db.transaction(async (tx): Promise<Action | undefined> => {
        await this.store.lockQueue(tx, cluster || "bot");
        const ids = this.o.sessionLog && (await this.store.approvedIds(tx, cluster, types));
        const step = await this.steps(tx, ids ?? []);
        for (const a of await this.store.approved(tx, cluster, types, ids)) {
          const drop = async (state: "expired" | "void", reason?: string) => {
            await this.end(tx, step, a, state, state === "void" ? "voided" : state, executor, reason);
            changed.push(a.id);
          };
          if (a.expired) {
            await drop("expired");
            continue;
          }
          if ((await this.store.sameTarget(tx, a)).some((b) => b.state === "executing" || b.state === "unknown")) continue;
          const decision: WriteDecision =
            this.hashOf(a) === a.paramsHash ? await this.o.controls.check(tx, this.writeTarget(a)!, a.decidedAt!) : { allowed: false, by: "stop", reason: "parameters do not match the approval" };
          if (!decision.allowed) {
            if (decision.by === "unavailable") throw new Error(decision.reason);
            // A freeze ends; a stop voids the approval for good.
            if (decision.by === "stop") await drop("void", decision.reason);
            continue;
          }
          const restart = a.type === RESTART;
          // The executor has yet to record it.
          if (restart && checksVersion && !a.version && a.versionDue) continue;
          if (restart && !checksVersion && a.version) {
            await drop("void", "the cluster's executor can no longer check the Deployment's version (it is older)");
            continue;
          }
          // Asked outside the transaction: a user group is a Slack call.
          if (!rights.has(a.id)) {
            asks.push(a);
            continue;
          }
          const may = rights.get(a.id);
          if (may === false) await drop("void", this.catalogOnly(a) ? `its approver is no longer an owner or on-call of ${a.service}` : "its approver may no longer approve it");
          else if (may === undefined && (await this.store.lastStep(tx, a.id))?.event !== "held") {
            await step(a, "held", executor, `the user groups of ${a.service || "its approvers"} could not be read, so its approver was not confirmed`);
            inFlow(a, () => this.o.log.warn({ actionId: a.id, approver: a.approver, service: a.service }, "action held: its approver could not be checked"));
            changed.push(a.id);
          }
          if (may !== true) continue;
          // Stopped while this claim was under way: the approval stays for another Pod.
          if (this.stopping) return undefined;
          await this.store.set(tx, a.id, "executing", { executor });
          const note = !restart
            ? undefined
            : !checksVersion
              ? "the Deployment's version is not checked: the executor is older"
              : a.version
                ? undefined
                : "no version was recorded: the executor is to change nothing";
          await step(a, "claimed", executor, note);
          changed.push(a.id);
          return a;
        }
        return undefined;
      });
      if (claimed || !asks.length) return claimed;
      // At once, so that a group that hangs does not use up the others' time.
      await Promise.all(
        asks.map(async (a) => {
          const late = new Promise<"later">((r) => setTimeout(() => r("later"), Math.max(0, until - Date.now())).unref());
          rights.set(a.id, await Promise.race([this.mayAnswer(a.approver!, a, (g) => this.readNow(g)), late]));
        }),
      );
    }
  }

  private readNow(group: string): Promise<string[]> {
    let read = this.reading.get(group);
    if (!read) {
      read = (this.o.groupMembersNow ?? this.o.groupMembers)(group).finally(() => this.reading.delete(group));
      this.reading.set(group, read);
    }
    return read;
  }

  /**
   * The executor's result of what it claimed; false when it is not running under `executor`. `unknown` (lost contact,
   * no clear answer) keeps the target locked until `resolve`.
   */
  async finish(id: string, executor: string, outcome: Outcome, detail?: string): Promise<boolean> {
    const done = await this.o.db.transaction(async (tx) => {
      const step = await this.steps(tx, [id]);
      const a = await this.store.get(tx, id, true);
      if (!a || a.state !== "executing" || a.executor !== executor) return false;
      const voids = a.type === RESTART && outcome === "failed" && (detail?.startsWith(CHANGED) || detail?.startsWith(UNRECORDED));
      await this.end(tx, step, a, voids ? "void" : outcome, voids ? "voided" : outcome, executor, detail && redact(detail).text.slice(0, MAX_REASON));
      return true;
    });
    if (done) await this.showSoon([id]);
    return done;
  }

  /** The audit log, for `writeControls.sre`. */
  async audit(user: string, filter: AuditFilter): Promise<AuditEntry[] | Answer> {
    if (!this.o.auditors.includes(user)) return no("Only the SREs configured in writeControls.sre can read the action log.");
    return this.o.db.transaction((tx) => this.store.log(tx, filter));
  }

  private steps(tx: Tx, ids: readonly string[]): Promise<WriteStep> {
    return stepsOf(tx, this.store, this.o.sessionLog, ids);
  }

  private async end(tx: Tx, step: WriteStep, a: Action, state: Action["state"], event: AuditEvent, actor: string, detail?: string): Promise<void> {
    await this.store.set(tx, a.id, state);
    await step(a, event, actor, detail);
  }

  /** Whom to tell that a service got worse: its on-call, else its owners. */
  onCall(service: string): string[] {
    const found = this.o.catalog.byService(service);
    return found.matched && found.owner.oncall.slack ? [found.owner.oncall.slack] : this.owners(service);
  }

  /** The Slack users and user groups the catalog names for a service. */
  private owners(service: string): string[] {
    // Absent when only types that need none are registered; a restart left from before then has no approver.
    const found = this.o.catalog?.byService(service);
    return found?.matched ? [...found.owner.owners.map((x) => x.slack), found.owner.oncall.slack].filter((x): x is string => !!x) : [];
  }

  private mayPropose(route: string, type: string): boolean {
    const routes = this.o.routes;
    if (routes && Object.hasOwn(routes, route) && Object.hasOwn(routes[route]!.actions ?? {}, type)) return true;
    return type === RESTART && RESTART_ROUTES.includes(route);
  }

  private modeOf(route: string, type: ActionType): Mode {
    const entry = this.o.routes && Object.hasOwn(this.o.routes, route) ? this.o.routes[route]!.actions?.[type.name] : undefined;
    return entry?.mode ?? (type.unattended ? "shadow" : "ask");
  }

  /** The people of the action's route, as the configuration has them now. */
  private named(a: Pick<Action, "route" | "type">): string[] | undefined {
    return this.mayPropose(a.route, a.type) ? this.o.routes?.[a.route]?.actions?.[a.type]?.approvers : undefined;
  }

  private catalogOnly(a: Pick<Action, "route" | "type">): boolean {
    return this.types.get(a.type)?.approvers.from === "catalog" && !this.named(a);
  }

  private fixedApprover(a: Pick<Action, "type" | "params" | "requester">): string | undefined {
    const type = this.types.get(a.type);
    if (type?.approvers.from !== "fixed") return undefined;
    const parsed = type.params.safeParse(a.params);
    return parsed.success ? type.approvers.user(parsed.data, a.requester) : undefined;
  }

  private hashOf(a: Action): string {
    return a.type === RESTART ? paramsHash(a as Action & Params) : typedHash(a, this.fixedApprover(a));
  }

  /**
   * Whether the lists leave an unknown result to nobody: one is empty or has a user group that cannot be read, or no
   * user is in all of them.
   */
  private async orphaned(a: Action): Promise<boolean> {
    const lists = this.lists(a);
    if (!lists?.length) return true;
    try {
      const [first, ...rest] = await Promise.all(lists.map(async (l) => new Set((await Promise.all(l.map(async (x) => (x.startsWith("S") ? this.o.groupMembers(x) : [x])))).flat())));
      return ![...first!].some((user) => rest.every((list) => list.has(user)));
    } catch (err) {
      this.o.log.warn({ err, actionId: a.id }, "approvers not read; an SRE may resolve");
      return true;
    }
  }

  /**
   * An answer needs a place in every list: one, or for a production action whose route narrows the catalog's people,
   * both. Undefined when the type or route may not propose it any more.
   */
  private lists(a: Pick<Action, "type" | "route" | "params" | "service" | "production" | "requester">): string[][] | undefined {
    const type = this.types.get(a.type);
    if (!type || !this.mayPropose(a.route, a.type)) return undefined;
    const from = type.approvers;
    if (from.from === "fixed") {
      const parsed = type.params.safeParse(a.params);
      return parsed.success ? [[from.user(parsed.data, a.requester)]] : undefined;
    }
    const named = this.named(a);
    const lists = named ? [named] : [];
    if (from.from === "catalog" && (!named || a.production)) lists.push(this.owners(a.service));
    return lists;
  }

  /** Who may answer a pending action, as its card says it. */
  awaits(a: Action): string {
    return this.approversText(a);
  }

  /** Who may answer, for a person: plain for the catalog's words, mentions for configured people. */
  private approversText(a: Action, bold = (s: string) => s): string {
    const type = this.types.get(a.type);
    const lists = this.lists(a);
    if (!type || !lists) return `nobody (${NO_LONGER})`;
    if (!lists.length) return "nobody (its route names no approvers)";
    const catalog = `an owner or on-call of ${bold(a.service)}`;
    if (type.approvers.from === "fixed") return lists[0]!.map(mention).join(" ");
    const named = this.named(a);
    if (!named) return catalog;
    return `${named.map(mention).join(" ")}${lists.length > 1 ? ` (only as ${catalog})` : ""}`;
  }

  /** True when `user` is in every list; undefined, not a yes, when a user group that could tell cannot be read. */
  private async mayAnswer(user: string, a: Action, members = this.o.groupMembers): Promise<boolean | undefined> {
    const lists = this.lists(a);
    if (!lists?.length) return false;
    const each = await Promise.all(lists.map((l) => this.listed(user, l, a.service, members)));
    return each.includes(false) ? false : each.includes(undefined) ? undefined : true;
  }

  private async listed(user: string, listed: string[], service: string, members: (group: string) => Promise<string[]>): Promise<boolean | undefined> {
    if (listed.includes(user)) return true;
    let unread = false;
    // One group that says yes is enough; only a no waits for all of them.
    return new Promise((answer) => {
      const read = listed
        .filter((x) => x.startsWith("S"))
        .map(async (group) => {
          try {
            if ((await members(group)).includes(user)) answer(true);
          } catch (err) {
            unread = true;
            this.o.log.warn({ err, group, service }, "user group not read; its members cannot approve");
          }
        });
      void Promise.all(read).then(() => answer(unread ? undefined : false));
    });
  }

  private writeTarget(a: { type: string; cluster: string; service: string; production: boolean; id?: string }): WriteTarget | undefined {
    const by = this.types.get(a.type)?.run.by;
    // A question writes nothing; what the bot does is a write like any of its own.
    if (by === "nobody") return undefined;
    if (by === "bot" || by === "queue") return { kind: "write", actionType: a.type, ...(a.service && { service: a.service }), ...(a.production && { production: true }) };
    return { kind: "action", cluster: a.cluster, actionType: a.type, service: a.service, ...(a.id && { actionId: a.id }) };
  }

  /** What the type shows, from the frozen parameters; undefined when this version does not know it. */
  private view(a: Action): CardView | undefined {
    const type = this.types.get(a.type);
    const parsed = type?.params.safeParse(a.params);
    if (!type || !parsed?.success) return undefined;
    return {
      card: type.card(parsed.data),
      by: type.run.by,
      approvers: this.approversText(a, (s) => `*${s}*`),
      ...(type.run.by === "nobody" && { options: type.run.options(parsed.data) }),
    };
  }

  /** Rewrites cards, but an executor's answer does not wait long for Slack: it gives up after 10 s. */
  private async showSoon(ids: string[]): Promise<void> {
    const shown = (async () => {
      for (const id of ids) await this.showAround(id);
    })();
    await Promise.race([shown, new Promise((r) => setTimeout(r, SHOW_WAIT_MS).unref())]);
  }

  /** The card, and those of the other actions on the same target. */
  private async showAround(id: string): Promise<void> {
    const others = await this.o.db.transaction(async (tx) => this.store.sameTarget(tx, (await this.store.get(tx, id))!)).catch(() => []);
    for (const i of [id, ...others.map((a) => a.id)]) await this.show(i);
  }

  /** The card as the record stands. */
  private async render(id: string): Promise<{ a: Action; card: Card | undefined }> {
    return this.o.db.transaction(async (tx) => {
      const a = (await this.store.get(tx, id))!;
      const view = this.view(a);
      if (!view) return { a, card: undefined };
      const notes: string[] = [];
      // What the bot did is said on the card; an executor's success needs no words.
      const ran = (view.by === "bot" || view.by === "queue") && (a.state === "succeeded" || a.state === "unknown");
      const last = ran || a.state === "void" || a.state === "failed" || a.state === "approved" ? await this.store.lastStep(tx, id) : undefined;
      if (last?.detail && (a.state !== "approved" ? ["voided", "failed", "resolved", ...(ran ? ["succeeded", "unknown"] : [])].includes(last.event) : last.event === "held" && !a.expired)) {
        notes.push(`${a.state === "approved" ? ":pause_button: *Held earlier:*" : a.state === "succeeded" ? "*Result:*" : "*Why:*"} ${quoted(last.detail, 500)}`);
      }
      const target = this.writeTarget(a);
      if (target && !a.expired && (a.state === "pending" || a.state === "approved")) {
        const others = await this.store.sameTarget(tx, a);
        const decision = await this.o.controls.check(tx, target);
        // What runs first: the running or unknown one, else an approved one that `claim` takes before this: it skips a
        // held one, then goes by approval.
        let ahead = others.find((b) => b.state === "executing" || b.state === "unknown");
        for (const b of others.filter((b) => b.state === "approved").sort((x, y) => +x.decidedAt! - +y.decidedAt!)) {
          if (ahead) break;
          const free = (await this.o.controls.check(tx, this.writeTarget(b)!)).allowed;
          if (free === decision.allowed ? !a.decidedAt || b.decidedAt! < a.decidedAt : free) ahead = b;
        }
        if (ahead) {
          const why = { approved: "is approved and has not run; it may run first", executing: "is running", unknown: "has an unknown result, so the target is locked until a person checks it" }[
            ahead.state as "approved" | "executing" | "unknown"
          ];
          // An approved one may yet be held, so no order is promised.
          const lead = ahead.state === "approved" ? "Also open" : a.state === "pending" ? "Will wait" : "Waiting";
          notes.push(`:lock: ${lead}: action \`${ahead.id}\` on the same ${a.type === RESTART ? "Deployment" : "target"} ${why}.`);
        }
        if (!decision.allowed && decision.by === "freeze") {
          notes.push(`:snowflake: Held by a ${decision.reason}. Someone on call other than ${who(a.requester)} can exempt it: \`action exempt ${a.id} reason=<why it cannot wait>\`.`);
        }
      }
      return { a, card: renderCard(a, view, notes) };
    });
  }

  /**
   * Rewrites a posted card, and again while the record moves under it, so an older render landing late does not stay.
   * Best effort: the record is what counts. False when a later try may still write it.
   */
  private async show(id: string): Promise<boolean> {
    let known: Action | undefined;
    try {
      let { a, card } = await this.render(id);
      known = a;
      // A type of a newer version: its card stays as it is.
      for (let i = 0; a.cardTs && card && i < 3; i++) {
        await this.o.cards.update(a.channel, a.cardTs, card);
        const next = await this.render(id);
        if (JSON.stringify(next.card) === JSON.stringify(card)) return true;
        ({ a, card } = next);
      }
      return !(a.cardTs && card);
    } catch (err) {
      const say = () => this.o.log.error({ err, actionId: id }, "action card not shown");
      known ? inFlow(known, say) : say();
      return never(err);
    }
  }

  /**
   * Posts the card unless it is posted or another request is posting it. One that cannot be posted or recorded voids the
   * action, so asking again starts over instead of leaving a proposal nobody can see. `never`: Slack will not take it.
   */
  private async post(id: string): Promise<"posted" | "posting" | "failed" | "never"> {
    const claim = await this.o.db.transaction(async (tx) => ({ mine: await this.store.claimCard(tx, id), a: (await this.store.get(tx, id))! }));
    if (!claim.mine) return claim.a.cardTs ? "posted" : "posting";
    let card: Card;
    let ts: string;
    try {
      const rendered = (await this.render(id)).card;
      // A type or parameters of another version: nothing to show.
      if (!rendered) {
        await this.voidPending(id);
        return "never";
      }
      card = rendered;
      ts = await this.o.cards.post(claim.a.channel, claim.a.threadTs ?? undefined, card);
    } catch (err) {
      this.o.log.error({ err, actionId: id }, "action card not posted");
      await this.voidPending(id);
      return never(err) ? "never" : "failed";
    }
    try {
      await this.o.db.transaction((tx) => this.store.setCard(tx, id, ts));
    } catch (err) {
      // No later step can find this card: it is rewritten here, once.
      this.o.log.error({ err, actionId: id }, "action card not recorded");
      const voided = await this.voidPending(id);
      try {
        await this.o.cards.update(claim.a.channel, ts, (await this.render(id)).card!);
      } catch (err) {
        this.o.log.error({ err, actionId: id }, "action card not shown");
      }
      return voided ? "failed" : "posted";
    }
    try {
      // What changed while it was posting found no card to rewrite.
      if (JSON.stringify((await this.render(id)).card) !== JSON.stringify(card)) await this.show(id);
    } catch (err) {
      this.o.log.error({ err, actionId: id }, "action card not shown");
    }
    return "posted";
  }

  private async voidPending(id: string): Promise<boolean> {
    return this.o.db.transaction(async (tx) => {
      const step = await this.steps(tx, [id]);
      const a = (await this.store.get(tx, id, true))!;
      if (a.state !== "pending") return false;
      await this.end(tx, step, a, "void", "voided", "system", "its card could not be posted or recorded");
      return true;
    });
  }
}
