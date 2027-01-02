import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { Config } from "../config/index.js";
import { type LlmClient, ModelUnavailableError } from "../llm/client.js";
import type { TriageState } from "../triage/state.js";
import { admissionEvidenceEvent } from "../telemetry/spans.js";
import { type Case, matchCase } from "./cases.js";
import { collectionDown } from "./checks/collection-down.js";
import { duplicate } from "./checks/duplicate.js";
import { flapping } from "./checks/flapping.js";
import { recentlySent } from "./checks/recently-sent.js";
import { recovered } from "./checks/recovered.js";
import type { Check } from "./checks/types.js";
import type { LiveQueries, LiveQuery } from "../mcp/promql.js";
import { collapse, fixedPlan, followUpLine, followUpQueries, lowRule, MAX_QUERIES, rangeLine, thresholdOf } from "./live.js";
import { type Assessment, assess, type ModelResult, Slots } from "./model.js";
import { ROUND1_SYSTEM, ROUND2_SYSTEM } from "./prompts.js";
import { fingerprint, groupHash } from "./fingerprint.js";
import type { History } from "./history.js";
import { allowed, barred, decideByPolicy, type Hit, holdout } from "./policy.js";
import type { AdmissionRequest, Reason, Source, Verdict } from "./schema.js";
import { type AdmissionState, Storm, Tripwire } from "./state.js";

// The seam the checks, cases and model plug into (docs/design/013 §3): one group in, one decision out.

export type Group = AdmissionRequest["groups"][number];
export interface DecideContext {
  req: AdmissionRequest;
  /** Aborts at the request's deadline. */
  signal: AbortSignal;
  /** Epoch ms at which `signal` aborts. */
  deadlineAt?: number;
}
export interface Decision {
  verdict: Verdict;
  reason: Reason;
  note?: string;
  source: Source;
}
export type Decide = (group: Group, ctx: DecideContext) => Promise<Decision>;
/** A cached suppress, checked again against the markers and windows: the decision that replaces it, or undefined to keep it. */
export type Override = (group: Group, ctx: DecideContext, cached: Decision) => Promise<Decision | undefined>;

export const newId = (): string => `adm_${randomUUID().replaceAll("-", "")}`;

const isHold = (d: Decision): boolean => d.verdict === "suppress" && d.reason === "deferred";

export const decideAdmit: Decide = async () => ({ verdict: "admit", reason: "none", source: "default" });

export interface DecideOptions {
  cfg: Config["admission"];
  history: History;
  state: AdmissionState;
  cases?: readonly Case[];
  triage?: Pick<TriageState, "reported">;
  /** Needed for `cfg.model.enabled`. */
  llm?: Pick<LlmClient, "chat">;
  /** Needed for `cfg.model.liveCheck.enabled` and `cfg.checks.recovered.enabled`. */
  live?: LiveQueries;
  /** llm.outputTokens.admission: the live check's replies are longer, so it takes the larger of this and its own minimum. */
  outputTokens?: number;
  /** Called when the tripwire opens. */
  onTripwire?: () => void;
  log: Pick<Logger, "warn">;
  now?: () => number;
}

// Held back from a query budget so that a query that runs to its end still leaves the time the next step checks for.
const RESERVE_MS = 50;
// Round 1 may name 3 statements of 1000 characters; round 2 answers a verdict.
const ROUND1_MIN_TOKENS = 1200;
const ROUND2_MIN_TOKENS = 600;
const MAX_FOLLOW_UPS = 3;
const MAX_FOLLOW_UP_CHARS = 1000;

/** The statements of a round-1 reply that may run: strings, at most 3, none empty or long. */
function followUps(raw: unknown): string[] {
  const out = Array.isArray(raw) ? raw.filter((q): q is string => typeof q === "string").map((q) => q.trim()) : [];
  return [...new Set(out.filter((q) => q && q.length <= MAX_FOLLOW_UP_CHARS))].slice(0, MAX_FOLLOW_UPS);
}

const CHECKS: [keyof Config["admission"]["checks"] & ("flapping" | "collectionDown" | "duplicate" | "recentlySent" | "recovered"), Check][] = [
  ["flapping", flapping],
  ["collectionDown", collectionDown],
  ["duplicate", duplicate],
  ["recentlySent", recentlySent],
  // Last: its verdict is not cached, so a lasting reason goes first.
  ["recovered", recovered],
];

/** Known case, then the checks, then the policy. */
export function createDecide(o: DecideOptions): Decide & { override: Override } {
  const { cfg } = o;
  const now = o.now ?? Date.now;
  const slots = new Slots(cfg.model.concurrency);
  const tripwire = new Tripwire(cfg.policy.tripwire);
  const storm = new Storm(cfg.policy.storm);
  // liveCheck: one slot per group for both rounds, taken after the round-1 queries (they do not hold it).
  async function live(group: Group, ctx: DecideContext, sentences: string[]): Promise<{ evidence: string; hit?: ModelResult; down?: true }> {
    const { req } = ctx;
    const { alert } = req;
    const lc = cfg.model.liveCheck;
    const minLeft = cfg.model.minRemainingMs;
    const left = () => ctx.deadlineAt! - now();
    if (!alert.promql || !o.live || !o.llm) return { evidence: "model=skipped:noquery" };
    const budget = Math.min(lc.queryBudgetMs, left() - minLeft - RESERVE_MS);
    if (budget <= 0) return { evidence: "model=skipped:time" };
    const plan = fixedPlan(alert.promql, group.labels, lowRule(alert.promql, thresholdOf(group, alert)?.operator), Math.floor(req.evaluation.end_time / 1e6));
    const got = await o.live.run(req, plan.queries, { budgetMs: budget, signal: ctx.signal, limit: MAX_QUERIES });
    if (![...got.values()].some(Boolean)) return { evidence: "model=skipped:nodata" };
    // Past the request's statement limit this group has only the rule's shared results.
    const own = plan.queries.filter((q) => !plan.shared.has(q.id));
    if (own.length && !own.some((q) => got.has(q.id))) return { evidence: "model=skipped:limit" };
    if (left() < minLeft) return { evidence: "model=skipped:time" };
    const release = await slots.acquire(left() - minLeft);
    if (!release) return { evidence: "model=skipped:busy" };
    let round1: Assessment | undefined;
    try {
      const base = { llm: o.llm, alert, group, endTime: req.evaluation.end_time, checks: sentences, signal: ctx.signal, deadlineAt: ctx.deadlineAt! };
      const lines = plan.render(got);
      const a = await assess({ ...base, live: { system: ROUND1_SYSTEM, lines, maxTokens: Math.max(o.outputTokens ?? 0, ROUND1_MIN_TOKENS) }, now: now() });
      if (a.assessment === "likely_real" || a.failed) return { evidence: `model=${a.assessment}` };
      round1 = a.assessment;
      const skip = (why: string) => ({ evidence: `model=${a.assessment},round2=skipped:${why}` });
      if (left() < lc.followUpMinRemainingMs) return skip("time");
      const asks = followUps(a.queries);
      if (!asks.length) return skip("noquery");
      const qs = asks.flatMap((promql, i) => followUpQueries(`f${i}`, promql));
      const budget2 = Math.min(lc.followUpBudgetMs, left() - minLeft - RESERVE_MS);
      if (budget2 <= 0) return skip("time");
      const got2 = await o.live.run(req, qs, { budgetMs: budget2, signal: ctx.signal });
      if (![...got2.values()].some(Boolean)) return skip("nodata");
      if (left() < minLeft) return skip("time");
      const more = [
        `first assessment: ${a.assessment}: ${a.reason.replace(/^Model: /, "")}`,
        ...asks.flatMap((q, i) => [
          `follow-up query: ${q.replace(/\s+/g, " ")}`,
          ...followUpLine("follow-up result", got2, `f${i}`, group.labels),
          ...rangeLine("follow-up result", got2.get(`f${i}:min`), got2.get(`f${i}:max`)),
        ]),
      ];
      const b = await assess({ ...base, live: { system: ROUND2_SYSTEM, lines: [...lines, ...more], maxTokens: Math.max(o.outputTokens ?? 0, ROUND2_MIN_TOKENS) }, now: now() });
      if (b.failed) return skip("error");
      if (b.assessment !== "likely_false") return { evidence: `model=${a.assessment},round2=${b.assessment}` };
      // A rename is believed only when code saw the new value appear as the old one vanished.
      const renamed = b.cause === "renamed" && typeof b.renamedTo === "string" && plan.candidates(got).includes(collapse(b.renamedTo));
      if (b.cause !== "test_rule" && !renamed) return { evidence: `model=${a.assessment},round2=unverified` };
      return { evidence: `model=${a.assessment},round2=likely_false`, hit: b };
    } catch (err) {
      if (!(err instanceof ModelUnavailableError)) throw err;
      // Only a round-1 failure means the chain is down; round 2 failing is a skipped round.
      return round1 ? { evidence: `model=${round1},round2=skipped:error` } : { evidence: "model=unavailable", down: true };
    } finally {
      release();
    }
  }

  // Per cluster: whether it is in a storm, worked out once per request so every group of it gets the same answer.
  const stormOf = new WeakMap<AdmissionRequest, Map<string, boolean>>();

  function stormy(req: AdmissionRequest): Map<string, boolean> {
    let m = stormOf.get(req);
    if (m) return m;
    m = new Map();
    const byCluster = new Map<string, string[]>();
    for (const g of req.groups) {
      const c = g.labels.cluster;
      if (c) byCluster.set(c, [...(byCluster.get(c) ?? []), fingerprint(req.org, req.alert.id, req.alert.updated_at, g.labels)]);
    }
    for (const [c, fps] of byCluster) m.set(c, storm.add(c, fps, now()));
    stormOf.set(req, m);
    return m;
  }

  // Sends are recorded only where the configuration lets duplicate suppress: elsewhere nothing reads the marker.
  const reminds = (alert: AdmissionRequest["alert"]) => cfg.checks.duplicate.enabled && o.triage !== undefined && allowed("duplicate", alert, cfg.policy);
  // Not awaited: a slow Redis must not hold the answer.
  const markSent = (alert: AdmissionRequest["alert"], d: Decision, fp: string, t: number) => {
    if (d.verdict !== "suppress" && reminds(alert)) void o.state.markSent(fp, cfg.checks.duplicate.remindSec * 1000, t);
  };

  // With group_key: the caller truncates labels, so two groups can share a fingerprint. With the rule: the caller sends
  // no updated_at, so this is how an edit is seen.
  const recentKey = (fp: string, group: Group, { alert: { promql, threshold, priority }, destinations }: AdmissionRequest) => {
    const rule = [promql ?? null, threshold ? [threshold.operator, threshold.value] : null, priority, [...destinations].sort()];
    return `${fp}:${groupHash(group.group_key)}:${groupHash(JSON.stringify(rule))}`;
  };
  // A send the check hit is not recorded, so the limit never slides, annotate-only or not.
  const markRecent = (req: AdmissionRequest, group: Group, d: Decision, hits: Hit[], fp: string, t: number) => {
    const { enabled, retriggerSec } = cfg.checks.recentlySent;
    if (!enabled || d.verdict === "suppress" || hits.some((h) => h.reason === "recently_sent")) return;
    // The check never reads it without all of these.
    if (!group.threshold || group.firing_started_at === null || !Object.keys(group.labels).length) return;
    const ttlMs = Math.max(retriggerSec, cfg.checks.duplicate.remindSec) * 1000;
    void o.state.markRecent(recentKey(fp, group, req), { at: t, firing: group.firing_started_at, ...group.threshold }, ttlMs);
  };

  // What may overturn a cached suppress: markers, tripwire, storm. Defer is left out: it has no cached verdict to extend.
  const overridePolicy = {
    ...cfg.policy,
    defer: { ...cfg.policy.defer, enabled: false },
    rules: Object.fromEntries(Object.entries(cfg.policy.rules).map(([k, r]) => [k, { ...r, defer: { enabled: false } }])),
  };

  const override: Override = async (group, ctx, cached) => {
    const { req } = ctx;
    const t = now();
    const fp = fingerprint(req.org, req.alert.id, req.alert.updated_at, group.labels);
    const inStorm = group.labels.cluster ? (stormy(req).get(group.labels.cluster) ?? false) : false;
    const [released, off, tripped] = await Promise.all([o.state.released(fp), o.state.off(req.alert.name), o.state.tripwire()]);
    const hit: Hit = { reason: cached.reason, note: cached.note ?? "", source: cached.source === "case" || cached.source === "model" ? cached.source : "check" };
    const d = decideByPolicy({ hits: [hit], alert: req.alert, cfg: overridePolicy, state: { now: t, released, off, tripwire: tripped, storm: inStorm, firstAskedAt: t } });
    const h = holdout(d, fp, t, cfg.policy.holdout.ratio);
    markSent(req.alert, h, fp, t);
    return h.verdict === "suppress" ? undefined : h;
  };

  const decide: Decide = async (group, ctx) => {
    const { req } = ctx;
    const { org, alert } = req;
    const fp = fingerprint(org, alert.id, alert.updated_at, group.labels);
    const t = now();
    const judged = { ...alert, ungrouped: Object.keys(group.labels).length === 0 };
    const defer = { ...cfg.policy.defer, ...cfg.policy.rules[alert.name]?.defer };
    const inStorm = group.labels.cluster ? (stormy(req).get(group.labels.cluster) ?? false) : false;
    // Held per firing: without firing_started_at there is no firing to hold, so no marker and no defer for this ask.
    const [released, off, tripped, sent, first] = await Promise.all([
      o.state.released(fp),
      o.state.off(alert.name),
      o.state.tripwire(),
      reminds(alert) ? o.state.sent(fp, t) : false,
      defer.enabled && group.firing_started_at !== null ? o.state.firstAsked(`${fp}:${group.firing_started_at}`, (Math.max(defer.maxSec, alert.frequency_sec + 60) + 3600) * 1000, t) : undefined,
    ]);
    const policy = first ? cfg.policy : overridePolicy;
    const hits: Hit[] = [];
    const evidence: string[] = [];
    const sentences: string[] = [];
    const known = matchCase(o.cases ?? [], alert.name, group.labels, t);
    if (known) {
      hits.push({ reason: "known_case", note: known.note, source: "case" });
      evidence.push(`case=${known.id}`);
    } else {
      const query = o.live && ((qs: LiveQuery[]) => o.live!.run(req, qs, { budgetMs: cfg.checks.queryTimeoutMs, signal: ctx.signal }));
      const checkCtx = {
        org,
        alert,
        groups: req.groups.length,
        cfg: cfg.checks,
        history: o.history,
        ...(o.triage && { triage: o.triage }),
        ...(query && { query }),
        lastSend: { now: t, read: () => o.state.recent(recentKey(fp, group, req), t) },
      };
      const results = await Promise.all(CHECKS.filter(([name]) => cfg.checks[name].enabled).map(([, check]) => check(group, checkCtx)));
      for (const r of results) {
        if (!r) continue;
        evidence.push(r.evidence);
        if (r.sentence) sentences.push(r.sentence);
        if (r.hit) hits.push({ reason: r.reason, note: r.note, source: "check" });
      }
    }

    // Only when nothing decided yet and nothing overrides it anyway.
    let modelDown = false;
    if (cfg.model.enabled && o.llm && !hits.length && !released && !tripped) {
      const left = ctx.deadlineAt === undefined ? 0 : ctx.deadlineAt - now();
      if (req.groups.length > cfg.model.maxGroupsPerRequest) evidence.push("model=skipped:groups");
      else if (left < cfg.model.minRemainingMs) evidence.push("model=skipped:time");
      // The hold overrides whatever the model says.
      else if (isHold(decideByPolicy({ hits, alert: judged, cfg: policy, state: { now: t, released, off, tripwire: tripped, storm: inStorm, reminderDue: !sent, firstAskedAt: first?.at ?? t } })))
        evidence.push("model=skipped:defer");
      else if (cfg.model.liveCheck.enabled) {
        const r = await live(group, ctx, sentences);
        evidence.push(r.evidence);
        if (r.hit) hits.push({ reason: "model", note: r.hit.reason, source: "model" });
        modelDown = r.down === true;
      } else {
        const release = await slots.acquire(left - cfg.model.minRemainingMs);
        if (!release) evidence.push("model=skipped:busy");
        else {
          try {
            // The clock again: the checks and the wait for a slot took time.
            const m = await assess({ llm: o.llm, alert, group, endTime: req.evaluation.end_time, checks: sentences, signal: ctx.signal, deadlineAt: ctx.deadlineAt!, now: now() });
            evidence.push(`model=${m.assessment}`);
            if (m.assessment === "likely_false") hits.push({ reason: "model", note: m.reason, source: "model" });
          } catch (err) {
            if (!(err instanceof ModelUnavailableError)) throw err;
            modelDown = true;
            evidence.push("model=unavailable");
          } finally {
            release();
          }
        }
      }
    }

    let decision = decideByPolicy({ hits, alert: judged, cfg: policy, state: { now: t, released, off, tripwire: tripped, storm: inStorm, reminderDue: !sent, firstAskedAt: first?.at ?? t } });
    // Not cached (the resolver skips degraded): the model may be back on the next ask.
    if (modelDown && decision.reason === "none") decision = { ...decision, reason: "degraded" };
    // Samples: a hold counts once, as non-suppressed, on the ask that makes its marker; asks inside the hold and the
    // annotate after it do not count again. Decisions made while the tripwire is open (admits by rule) are not samples.
    // Nor are suppressed repeats (duplicate, recently_sent): they are asked about at every evaluation, so a few would fill the window.
    // A suppressed recovered group is asked about again too: once per window, so a faulty check still trips.
    // A group that can never be held would dilute the ratio.
    const held = isHold(decision);
    const repeat = decision.verdict === "suppress" && decision.reason === "recovered" && !tripped && !tripwire.once(fp, t);
    const counted =
      !tripped &&
      !barred(alert, cfg.policy) &&
      !repeat &&
      !(decision.verdict === "suppress" && (decision.reason === "duplicate" || decision.reason === "recently_sent")) &&
      (held ? first?.created === true : decision.reason !== "deferred");
    if (counted && tripwire.record(decision.verdict === "suppress" && !held, t)) {
      await o.state.openTripwire(cfg.policy.tripwire.windowSec * 1000);
      o.onTripwire?.();
      o.log.warn({ org, windowSec: cfg.policy.tripwire.windowSec }, "admission tripwire opened: too many suppressed decisions; everything is admitted until it expires");
    }
    admissionEvidenceEvent({ group_key: groupHash(group.group_key), source: decision.source, reason: decision.reason, hits: hits.length, evidence: evidence.join(",") });
    const final = holdout(decision, fp, t, cfg.policy.holdout.ratio);
    markSent(alert, final, fp, t);
    markRecent(req, group, final, hits, fp, t);
    return final;
  };

  return Object.assign(decide, { override });
}
