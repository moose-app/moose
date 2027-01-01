import type { Logger } from "pino";
import { CHANGED, LEASE_MS, NO_VERSION, UNRECORDED } from "../action-executor/protocol.js";
import type { ActionsConfig } from "../config/actions.js";
import { redact } from "../integrations/redact.js";
import type { Json, Transactor, Tx } from "../store/index.js";
import type { WriteControls, WriteDecision, WriteTarget } from "../store/write-controls.js";
import { Refused, type WriteControlService } from "../write-controls/service.js";
import { cause, inFlow } from "../sessions/cause.js";
import type { SessionLog } from "../sessions/log.js";
import { slackPlace } from "../sessions/places.js";
import { sessionKey } from "../store/sessions.js";
import { quoted, renderCard, who, type Card } from "./card.js";
import { stepsOf, type WriteStep } from "./steps.js";
import { PgActions, type Action, type AuditEntry, type AuditEvent, type AuditFilter } from "./store.js";
import { DEPLOYMENT, NAMESPACE, paramsHash, resolveTarget, RESTART, type Catalogued, type Params } from "./targets.js";
import type { AlertRef } from "./verify.js";

// Action proposals and approvals (docs/actions.md). Code checks everything; a model can only reach `propose`. Every
// step writes its audit row in its own transaction: without the row, the step does not happen.

const MAX_REASON = 1000;
const SWEEP_MS = 60_000;
const SHOW_WAIT_MS = 3_000;
// With SHOW_WAIT_MS, inside the executor's 10 s wait for a claim: one answered later is taken and never run.
const RIGHTS_WAIT_MS = 3_000;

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
}

export interface Proposal {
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

export type Proposed = { ok: true; action: Action; existing: boolean; posting?: boolean } | { ok: false; message: string };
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

const target = (a: Action): WriteTarget => ({ kind: "action", cluster: a.cluster, actionType: a.type, service: a.service, actionId: a.id });
const no = (message: string): Answer => ({ ok: false, message });

export class ActionService {
  private store: PgActions;
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> = Promise.resolve();
  /** A claim's group reads under way: one per group, however often claims ask. */
  private reading = new Map<string, Promise<string[]>>();

  constructor(private o: ActionServiceOptions) {
    this.store = o.store ?? new PgActions();
  }

  /** Sweeps expired actions until `stop`. */
  start(ms = SWEEP_MS): void {
    this.timer = setInterval(() => void (this.sweeping = this.sweep().catch((err) => this.o.log.error({ err }, "expired actions not swept"))), ms);
    this.timer.unref();
  }

  /** Resolves once the sweep under way has ended. */
  stop(): Promise<void> {
    clearInterval(this.timer);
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

  /** Records a proposal and posts its card. Nothing runs. */
  async propose(p: Proposal): Promise<Proposed> {
    if (!NAMESPACE.test(p.namespace) || !DEPLOYMENT.test(p.name)) return { ok: false, message: "That is not a namespace and Deployment name." };
    const t = resolveTarget({ actions: this.o.cfg, catalog: this.o.catalog }, { namespace: p.namespace, name: p.name, chosen: p.cluster, labelled: p.labelled });
    if (!t.ok) {
      const choose = t.clusters.length ? ` Say which: \`restart cluster=<${t.clusters.join("|")}> namespace=${p.namespace} deployment=${p.name}\`.` : "";
      return { ok: false, message: `No proposal for \`${p.namespace}/${p.name}\`: ${t.why}.${choose}` };
    }
    if (!this.approvers(t.service).length) {
      return { ok: false, message: `No proposal for \`${p.namespace}/${p.name}\`: the service catalog names no one in Slack who could approve for ${t.service} (owners or oncall.slack).` };
    }
    const params: Params = { type: RESTART, cluster: t.cluster, namespace: p.namespace, name: p.name };
    const fields = {
      ...params,
      paramsHash: paramsHash(params),
      service: t.service,
      environment: t.environment,
      requester: p.requester,
      reason: redact(p.reason.trim()).text.slice(0, MAX_REASON) || "no reason given",
      evidence: (p.evidence ?? []).map((e) => ({ id: e.id, label: redact(e.label).text, ...(e.query && { query: redact(e.query).text }) })) as Json,
      channel: p.channel,
      threadTs: p.threadTs ?? null,
      runCall: p.runCall ?? null,
    };
    const log = this.o.sessionLog;
    const team = p.threadTs && (await log?.places.team());
    const at = team && { key: sessionKey.slack(team, p.channel, p.threadTs!), visibility: await log!.places.source(slackPlace(team, p.channel)) };
    const asked = cause.getStore();
    const keys = [...(asked?.keys ?? []), ...(at ? [at.key] : [])];
    const made = await this.o.db.transaction(async (tx) => {
      // First: it holds the sessions of what is handled and of the thread, for all that follows.
      if (!asked) await log?.hold(tx, keys);
      else if (log && !(await log.asked(tx, { ...asked, keys }))) return { refused: "this thread's stored content was deleted after that was asked" };
      const decision = await this.o.controls.check(tx, { kind: "action", cluster: t.cluster, actionType: RESTART, service: t.service });
      // A freeze holds execution, not the proposal: an exemption needs one to exist.
      if (!decision.allowed && decision.by !== "freeze") return { refused: decision.reason };
      await this.store.lockProposal(tx, fields);
      // A call made again after a lost Pod returns what it made the first time, whatever its state.
      const prior = p.runCall ? await this.store.byRunCall(tx, p.runCall) : undefined;
      if (prior) return { action: prior, existing: true };
      const open = await this.store.open(tx, fields);
      let voided: string | undefined;
      if (open) {
        // A stop since then has voided it, though no click or claim has recorded that yet. What runs is past that.
        const since = await this.o.controls.check(tx, target(open), open.createdAt);
        if (open.state === "executing" || since.allowed || since.by !== "stop") return { action: open, existing: true };
        await this.end(tx, await this.steps(tx, [open.id]), open, "void", "voided", p.requester, since.reason);
        voided = open.id;
      }
      const action = await this.store.insert(tx, fields, this.o.cfg.ttlMinutes);
      await this.store.audit(tx, action, "proposed", p.requester, fields.reason);
      if (at) await log!.proposed(tx, { ...params, id: action.id, event: "proposed", actor: p.requester, at: asked ? new Date(asked.at) : action.createdAt }, at);
      if (this.o.cfg.verify.enabled) await this.store.followUp(tx, action.id, (p.alert ?? null) as Json | null);
      return { action, existing: false, voided };
    });
    if ("refused" in made) return { ok: false, message: `No proposal: ${made.refused}.` };
    this.o.log.info({ actionId: made.action.id, requester: p.requester, cluster: t.cluster, namespace: p.namespace, name: p.name }, "action proposed");
    if (made.voided) await this.show(made.voided);
    const posted = await this.post(made.action.id);
    if (posted === "failed") return { ok: false, message: `I could not post the card of action \`${made.action.id}\`, so it is void. Ask again.` };
    return { ok: true, action: made.action, existing: made.existing, ...(posted === "posting" && { posting: true }) };
  }

  /** An Approve click. `user` is the platform's, from the signed event; `hash` is what the card carried. */
  async approve(id: string, hash: string, user: string, channel: string): Promise<Answer> {
    return this.decide(id, hash, user, channel, "approved");
  }

  async reject(id: string, hash: string, user: string, channel: string): Promise<Answer> {
    return this.decide(id, hash, user, channel, "rejected");
  }

  private async decide(id: string, hash: string, user: string, channel: string, to: "approved" | "rejected"): Promise<Answer> {
    const known = await this.o.db.transaction((tx) => this.store.get(tx, id));
    if (!known) return no("There is no such action.");
    return inFlow(known, () => this.decided(known, hash, user, channel, to));
  }

  private async decided(known: Action, hash: string, user: string, channel: string, to: "approved" | "rejected"): Promise<Answer> {
    const { id } = known;
    // Asked outside the transaction: a user group is a Slack call.
    const owner = await this.isApprover(user, known.service);
    const answer = await this.o.db.transaction(async (tx): Promise<Answer> => {
      const step = await this.steps(tx, [id]);
      const a = (await this.store.get(tx, id, true))!;
      const refuse = async (message: string) => {
        await step(a, "refused", user, message);
        return no(message);
      };
      if (channel !== a.channel || hash !== a.paramsHash || paramsHash(a) !== a.paramsHash) return refuse("That card's parameters do not match the action's.");
      // A requester may withdraw their own.
      if (!owner && !(to === "rejected" && user === a.requester)) return refuse(`Only an owner or on-call of ${a.service} can ${to === "approved" ? "approve" : "reject"} this.`);
      if (a.state !== "pending") return refuse(`That action is ${a.state} already.`);
      if (a.expired) {
        await this.store.set(tx, id, "expired");
        await step(a, "expired", user);
        return no("That proposal has expired. Propose it again.");
      }
      if (to === "rejected") {
        await this.store.set(tx, id, to, { approver: user });
        await step(a, to, user, undefined, user);
        return { ok: true, message: "Rejected." };
      }
      // Since the proposal: a stop voids it, resumed since or not.
      const decision = await this.o.controls.check(tx, target(a), a.createdAt);
      if (!decision.allowed && decision.by === "stop") {
        await this.store.set(tx, id, "void");
        await step(a, "voided", user, decision.reason);
        return no(`Not approved: ${decision.reason}. Propose it again after it is resumed.`);
      }
      if (!decision.allowed && decision.by === "unavailable") throw new Error(decision.reason);
      await this.store.set(tx, id, to, { approver: user });
      await step(a, to, user, decision.allowed ? undefined : `held: ${decision.reason}`, user);
      return { ok: true, message: "Approved." };
    });
    this.o.log.info({ actionId: id, user, decision: to, accepted: answer.ok, ...(!answer.ok && { reason: answer.message }) }, "action decision");
    await this.showAround(id);
    return answer;
  }

  /** Lets one action run during a change freeze: someone on call other than its requester (writeControls.onCall). */
  async exempt(user: string, id: string, reason: string): Promise<Answer> {
    const a = await this.o.db.transaction((tx) => this.store.get(tx, id));
    if (!a) return no("There is no such action.");
    if (a.expired || (a.state !== "pending" && a.state !== "approved")) return no(`That action is ${a.expired ? "expired" : a.state}: there is nothing to exempt.`);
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
    if (!(await this.isApprover(user, known.service))) return no(`Only an owner or on-call of ${known.service} can resolve this.`);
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
    const changed: string[] = [];
    try {
      return await this.take(cluster, executor, checksVersion, changed);
    } finally {
      // Also after a failed step: the earlier ones are recorded.
      await this.showSoon(changed);
    }
  }

  private async take(cluster: string, executor: string, checksVersion: boolean, changed: string[]): Promise<Claimed | undefined> {
    // Whether each approver still may approve: true, false, undefined when that cannot be read, or "later" when this
    // claim's time ran out first.
    const rights = new Map<string, boolean | undefined | "later">();
    const until = Date.now() + RIGHTS_WAIT_MS;
    for (;;) {
      const asks: Action[] = [];
      const claimed = await this.o.db.transaction(async (tx): Promise<Claimed | undefined> => {
        await this.store.lockCluster(tx, cluster);
        const ids = this.o.sessionLog && (await this.store.approvedIds(tx, cluster));
        const step = await this.steps(tx, ids ?? []);
        for (const a of await this.store.approved(tx, cluster, ids)) {
          const drop = async (state: "expired" | "void", reason?: string) => {
            await this.end(tx, step, a, state, state === "void" ? "voided" : state, executor, reason);
            changed.push(a.id);
          };
          if (a.expired) {
            await drop("expired");
            continue;
          }
          if ((await this.store.sameTarget(tx, a)).some((b) => b.state === "executing" || b.state === "unknown")) continue;
          const decision: WriteDecision = paramsHash(a) === a.paramsHash ? await this.o.controls.check(tx, target(a), a.decidedAt!) : { allowed: false, by: "stop", reason: "parameters do not match the approval" };
          if (!decision.allowed) {
            if (decision.by === "unavailable") throw new Error(decision.reason);
            // A freeze ends; a stop voids the approval for good.
            if (decision.by === "stop") await drop("void", decision.reason);
            continue;
          }
          // The executor has yet to record it.
          if (checksVersion && !a.version && a.versionDue) continue;
          if (!checksVersion && a.version) {
            await drop("void", "the cluster's executor can no longer check the Deployment's version (it is older)");
            continue;
          }
          // Asked outside the transaction: a user group is a Slack call.
          if (!rights.has(a.id)) {
            asks.push(a);
            continue;
          }
          const may = rights.get(a.id);
          if (may === false) await drop("void", `its approver is no longer an owner or on-call of ${a.service}`);
          else if (may === undefined && (await this.store.lastStep(tx, a.id))?.event !== "held") {
            await step(a, "held", executor, `the user groups of ${a.service} could not be read, so its approver was not confirmed`);
            inFlow(a, () => this.o.log.warn({ actionId: a.id, approver: a.approver, service: a.service }, "action held: its approver could not be checked"));
            changed.push(a.id);
          }
          if (may !== true) continue;
          await this.store.set(tx, a.id, "executing", { executor });
          const version = checksVersion ? (a.version ?? NO_VERSION) : undefined;
          const note = !checksVersion ? "the Deployment's version is not checked: the executor is older" : a.version ? undefined : "no version was recorded: the executor is to change nothing";
          await step(a, "claimed", executor, note);
          changed.push(a.id);
          const { id, type, namespace, name, requester, expiresAt } = a;
          return { id, type, cluster, namespace, name, paramsHash: a.paramsHash, requester, approver: a.approver!, approvedAt: a.decidedAt!, expiresAt, ...(version && { version }) };
        }
        return undefined;
      });
      if (claimed || !asks.length) return claimed;
      // At once, so that a group that hangs does not use up the others' time.
      await Promise.all(
        asks.map(async (a) => {
          const late = new Promise<"later">((r) => setTimeout(() => r("later"), Math.max(0, until - Date.now())).unref());
          rights.set(a.id, await Promise.race([this.isApprover(a.approver!, a.service, (g) => this.readNow(g)), late]));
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
      const voids = outcome === "failed" && (detail?.startsWith(CHANGED) || detail?.startsWith(UNRECORDED));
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
    return found.matched && found.owner.oncall.slack ? [found.owner.oncall.slack] : this.approvers(service);
  }

  /** The Slack users and user groups the catalog names for a service. */
  private approvers(service: string): string[] {
    const found = this.o.catalog.byService(service);
    return found.matched ? [...found.owner.owners.map((x) => x.slack), found.owner.oncall.slack].filter((x): x is string => !!x) : [];
  }

  /** An owner or on-call of the service, as the catalog has it now; undefined, not a yes, when a group cannot be read. */
  private async isApprover(user: string, service: string, members = this.o.groupMembers): Promise<boolean | undefined> {
    const listed = this.approvers(service);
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
  private async render(id: string): Promise<{ a: Action; card: Card }> {
    return this.o.db.transaction(async (tx) => {
      const a = (await this.store.get(tx, id))!;
      const notes: string[] = [];
      const last = a.state === "void" || a.state === "failed" || a.state === "approved" ? await this.store.lastStep(tx, id) : undefined;
      if (last?.detail && (a.state !== "approved" ? ["voided", "failed", "resolved"].includes(last.event) : last.event === "held" && !a.expired)) {
        notes.push(`${a.state === "approved" ? ":pause_button: *Held earlier:*" : "*Why:*"} ${quoted(last.detail, 500)}`);
      }
      if (!a.expired && (a.state === "pending" || a.state === "approved")) {
        const others = await this.store.sameTarget(tx, a);
        const decision = await this.o.controls.check(tx, target(a));
        // What runs first: the running or unknown one, else an approved one that `claim` takes before this: it skips a
        // held one, then goes by approval.
        let ahead = others.find((b) => b.state === "executing" || b.state === "unknown");
        for (const b of others.filter((b) => b.state === "approved").sort((x, y) => +x.decidedAt! - +y.decidedAt!)) {
          if (ahead) break;
          const free = (await this.o.controls.check(tx, target(b))).allowed;
          if (free === decision.allowed ? !a.decidedAt || b.decidedAt! < a.decidedAt : free) ahead = b;
        }
        if (ahead) {
          const why = { approved: "is approved and has not run; it may run first", executing: "is running", unknown: "has an unknown result, so the target is locked until a person checks it" }[ahead.state as "approved" | "executing" | "unknown"];
          // An approved one may yet be held, so no order is promised.
          const lead = ahead.state === "approved" ? "Also open" : a.state === "pending" ? "Will wait" : "Waiting";
          notes.push(`:lock: ${lead}: action \`${ahead.id}\` on the same Deployment ${why}.`);
        }
        if (!decision.allowed && decision.by === "freeze") {
          notes.push(`:snowflake: Held by a ${decision.reason}. Someone on call other than ${who(a.requester)} can exempt it: \`action exempt ${a.id} reason=<why it cannot wait>\`.`);
        }
      }
      return { a, card: renderCard(a, notes) };
    });
  }

  /**
   * Rewrites a posted card, and again while the record moves under it, so an older render landing late does not stay.
   * Best effort: the record is what counts.
   */
  private async show(id: string): Promise<void> {
    let known: Action | undefined;
    try {
      let { a, card } = await this.render(id);
      known = a;
      for (let i = 0; a.cardTs && i < 3; i++) {
        await this.o.cards.update(a.channel, a.cardTs, card);
        const next = await this.render(id);
        if (JSON.stringify(next.card) === JSON.stringify(card)) return;
        ({ a, card } = next);
      }
    } catch (err) {
      const say = () => this.o.log.error({ err, actionId: id }, "action card not shown");
      known ? inFlow(known, say) : say();
    }
  }

  /**
   * Posts the card unless it is posted or another request is posting it. One that cannot be posted or recorded voids the
   * action, so asking again starts over instead of leaving a proposal nobody can see.
   */
  private async post(id: string): Promise<"posted" | "posting" | "failed"> {
    const claim = await this.o.db.transaction(async (tx) => ({ mine: await this.store.claimCard(tx, id), a: (await this.store.get(tx, id))! }));
    if (!claim.mine) return claim.a.cardTs ? "posted" : "posting";
    let card: Card;
    let ts: string;
    try {
      ({ card } = await this.render(id));
      ts = await this.o.cards.post(claim.a.channel, claim.a.threadTs ?? undefined, card);
    } catch (err) {
      this.o.log.error({ err, actionId: id }, "action card not posted");
      await this.voidPending(id);
      return "failed";
    }
    try {
      await this.o.db.transaction((tx) => this.store.setCard(tx, id, ts));
    } catch (err) {
      // No later step can find this card: it is rewritten here, once.
      this.o.log.error({ err, actionId: id }, "action card not recorded");
      const voided = await this.voidPending(id);
      try {
        await this.o.cards.update(claim.a.channel, ts, (await this.render(id)).card);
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
