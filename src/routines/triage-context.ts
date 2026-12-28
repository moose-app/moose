import type { Logger } from "pino";
import type { ArtifactStore } from "../artifacts/index.js";
import { isObj } from "../guardrails/tools.js";
import { SHOWN_CHARS } from "../triage/output.js";
import { sanitizeAlertId } from "../triage/service.js";

// The triage digest a pipeline routine with `classify.context: [triage]` reads from the store triage records live
// in (triage/<day>/<alertId>-<hash>/run.json and its feedback/). Compact: no evidence, only what a classify run and
// its render step need to trust or re-check a triage. Read failures and caps become notes, never a failed period.

/** Contract B: the `classify.after` step's `triageLookup`. */
export interface TriageLookupAlert {
  org: string;
  alertId: string;
}

export interface TriageLookup {
  from: string;
  to: string;
  alerts: TriageLookupAlert[];
}

export interface TriageRuleAtTriage {
  query_condition?: unknown;
  trigger_condition?: unknown;
}

export interface TriageDigestEntry {
  record: string;
  firingStartedAt: string;
  phase: "full" | "first_look";
  verdict: string;
  confidence: string;
  urgency: string;
  summary: string;
  cause: string;
  rule?: string;
  actions: { action: string; who: string }[];
  threads: { channel: string; ts: string }[];
  ratings: { up: number; down: number };
  /** The latest reason label a person gave (triage.feedback). */
  label?: string;
  ruleAtTriage?: TriageRuleAtTriage;
}

export interface TriageDigestAlert {
  org: string;
  alertId: string;
  records: number;
  verdicts: Record<string, number>;
  latest: TriageDigestEntry[];
}

/** Contract C: the digest handed to the classify run and to every later step's in.json. */
export interface TriageDigest {
  from: string;
  to: string;
  alerts: TriageDigestAlert[];
  notes: string[];
}

/** Most objects read for one digest: run.json and feedback together. */
export const TRIAGE_CONTEXT_MAX_GETS = 400;
/** Records read at once. */
const CONCURRENCY = 8;
/** Newest records kept per alert. */
const MAX_LATEST = 3;
/** Feedback objects read per record, the latest. */
const MAX_RATINGS = 20;
/** Actions kept per record. */
const MAX_ACTIONS = 5;
/** `ruleAtTriage` serialized size limit. */
const MAX_RULE_CHARS = 4000;
/** Evidence outputs are kept up to this many characters plus a trailing `…` (src/runs/pi-runner.ts). */
const OBSERVED_OUTPUT_CHARS = 4000;
/** Contract B: the longest lookup window. */
const MAX_LOOKUP_DAYS = 8;
/** Contract B: the most alerts in one lookup. */
const MAX_LOOKUP_ALERTS = 50;
const DAY_MS = 86_400_000;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Contract B validation of a `triageLookup`: `{from, to, alerts: [{org, alertId}]}`, `from < to`, at most 8 days,
 * at most 50 alerts. Returns the parsed lookup or why it is malformed.
 */
export function parseTriageLookup(raw: unknown): TriageLookup | string {
  if (!isObj(raw)) return "must be an object";
  if (typeof raw.from !== "string" || !Number.isFinite(Date.parse(raw.from))) return "from is not an ISO time";
  if (typeof raw.to !== "string" || !Number.isFinite(Date.parse(raw.to))) return "to is not an ISO time";
  const from = Date.parse(raw.from);
  const to = Date.parse(raw.to);
  if (!(from < to)) return "from must be before to";
  if (to - from > MAX_LOOKUP_DAYS * DAY_MS) return `to - from is over ${MAX_LOOKUP_DAYS} days`;
  if (!Array.isArray(raw.alerts)) return "alerts is not an array";
  if (raw.alerts.length > MAX_LOOKUP_ALERTS) return `alerts has more than ${MAX_LOOKUP_ALERTS} entries`;
  const alerts: TriageLookupAlert[] = [];
  for (const [i, a] of raw.alerts.entries()) {
    if (!isObj(a)) return `alerts[${i}] is not an object`;
    if (typeof a.org !== "string" || a.org.length === 0) return `alerts[${i}].org is not a non-empty string`;
    if (typeof a.alertId !== "string" || a.alertId.length === 0) return `alerts[${i}].alertId is not a non-empty string`;
    alerts.push({ org: a.org, alertId: a.alertId });
  }
  return { from: raw.from, to: raw.to, alerts };
}

interface StoredRun {
  alert?: { org?: unknown; alertId?: unknown; firingStartedAt?: unknown };
  threads?: unknown;
  phases?: {
    firstLook?: { output?: unknown; evidence?: unknown };
    full?: { output?: unknown; evidence?: unknown };
  };
}

interface StoredFeedback {
  label?: unknown;
  rating?: unknown;
  user?: unknown;
}

/** The UTC days whose record keys could hold firings in [from, to): `from`'s day through `to`'s day (a record's day is its firing start day). */
export function lookupDays(fromMs: number, toMs: number): string[] {
  const utcDay = (ms: number) => {
    const d = new Date(ms);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  };
  const days: string[] = [];
  for (let t = utcDay(fromMs); t <= utcDay(toMs); t += DAY_MS) days.push(new Date(t).toISOString().slice(0, 10));
  return days;
}

/** Runs `fn` over `items` with at most `limit` in flight, results in input order. */
async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Build the triage digest for `lookup` from the artifact store. Never throws: list/get failures, unreadable records
 * and the get cap become `notes` (and a warn log). Without a store the digest is null.
 */
export async function buildTriageDigest(o: {
  store?: Pick<ArtifactStore, "get" | "list">;
  lookup: TriageLookup;
  log: Pick<Logger, "warn">;
  /** Most objects read; TRIAGE_CONTEXT_MAX_GETS when unset. */
  maxGets?: number;
}): Promise<TriageDigest | null> {
  const { store, lookup, log } = o;
  if (!store) return null;
  const maxGets = o.maxGets ?? TRIAGE_CONTEXT_MAX_GETS;
  const notes: string[] = [];
  const note = (msg: string) => {
    notes.push(msg);
    log.warn({ step: "triage-context", note: msg }, "triage digest: note");
  };
  const fromMs = Date.parse(lookup.from);
  const toMs = Date.parse(lookup.to);
  const fromUs = fromMs * 1000;
  const toUs = toMs * 1000;
  const days = lookupDays(fromMs, toMs);

  let gets = 0;
  let skipped = 0;
  /** Read one object under the total get cap; `{skipped}` when the cap is hit. */
  const getOne = async (key: string): Promise<{ body?: string; skipped?: boolean }> => {
    if (gets >= maxGets) {
      skipped++;
      return { skipped: true };
    }
    gets++;
    try {
      const got = await store.get(key);
      return { body: got?.body };
    } catch (err) {
      note(`could not read ${key}: ${err instanceof Error ? err.message : String(err)}`);
      return {};
    }
  };

  // Candidates: every record prefix triage/<day>/<sanitized alertId>-*/ under any requested alert's prefixes, newest
  // days first so the get cap drops the oldest records. Listings run with the same bounded concurrency.
  const prefixes = lookup.alerts.flatMap((alert) => {
    const id = sanitizeAlertId(alert.alertId);
    return [...days].reverse().map((day) => `triage/${day}/${id}-`);
  });
  const listed = await mapPool(prefixes, CONCURRENCY, async (prefix) => {
    try {
      return await store.list(prefix, { delimiter: "/" });
    } catch (err) {
      return { error: `could not list ${prefix}: ${err instanceof Error ? err.message : String(err)}` } as const;
    }
  });
  const candidates = new Set<string>();
  for (const [i, got] of listed.entries()) {
    const prefix = prefixes[i]!;
    if ("error" in got) {
      note(got.error);
      continue;
    }
    for (const p of got.prefixes) {
      const key = p.endsWith("/") ? p.slice(0, -1) : p;
      if (key.startsWith(prefix)) candidates.add(key);
    }
  }

  // Read every candidate run.json once (bounded concurrency), newest first; keep the ones that are triage run records.
  const records = await mapPool([...candidates].sort().reverse(), CONCURRENCY, async (record) => {
    const got = await getOne(`${record}/run.json`);
    if (got.skipped || got.body === undefined) return undefined;
    let run: StoredRun;
    try {
      const parsed = JSON.parse(got.body) as unknown;
      if (!isObj(parsed) || !isObj(parsed.alert) || !isObj(parsed.phases)) {
        note(`run record ${record} is not readable`);
        return undefined;
      }
      run = parsed as StoredRun;
    } catch {
      note(`run record ${record} is not readable`);
      return undefined;
    }
    const a = run.alert!;
    if (typeof a.alertId !== "string" || typeof a.org !== "string" || typeof a.firingStartedAt !== "number") {
      note(`run record ${record} has no alert identity`);
      return undefined;
    }
    return { record, run, org: a.org, alertId: a.alertId, firingStartedAt: a.firingStartedAt };
  });

  const matched = records.filter((r): r is NonNullable<typeof r> => r !== undefined && r.firingStartedAt >= fromUs && r.firingStartedAt < toUs);

  // Ratings: read the feedback objects of matched records (last 20 per record, last click per user counts).
  const ratings = new Map<string, { up: number; down: number }>();
  const labels = new Map<string, string>();
  await mapPool(matched, CONCURRENCY, async (r) => {
    const base = `${r.record}/feedback/`;
    let keys: string[];
    try {
      keys = (await store.list(base, { delimiter: "/" })).keys.filter((k) => k.endsWith(".json"));
    } catch (err) {
      note(`could not list ${base}: ${err instanceof Error ? err.message : String(err)}`);
      ratings.set(r.record, { up: 0, down: 0 });
      return;
    }
    const msOf = (k: string) => {
      const name = k.slice(base.length);
      const ms = Number(name.slice(0, name.indexOf("-")));
      return Number.isFinite(ms) ? ms : 0;
    };
    keys.sort((a, b) => msOf(a) - msOf(b) || (a < b ? -1 : a > b ? 1 : 0));
    if (keys.length > MAX_RATINGS) note(`record ${r.record}: ${keys.length} ratings, the latest ${MAX_RATINGS} read`);
    const last = new Map<string, "up" | "down">();
    let label: string | undefined;
    for (const key of keys.slice(-MAX_RATINGS)) {
      const got = await getOne(key);
      if (got.skipped || got.body === undefined) continue;
      let fb: StoredFeedback;
      try {
        const parsed = JSON.parse(got.body) as unknown;
        if (!isObj(parsed)) continue;
        fb = parsed as StoredFeedback;
      } catch {
        continue;
      }
      if (fb.label === "real" || fb.label === "normal" || fb.label === "wrong") label = fb.label;
      if (fb.rating !== "up" && fb.rating !== "down") continue;
      last.set(typeof fb.user === "string" ? fb.user : "", fb.rating);
    }
    const count = { up: 0, down: 0 };
    for (const v of last.values()) count[v]++;
    ratings.set(r.record, count);
    if (label) labels.set(r.record, label);
  });

  const alerts: TriageDigestAlert[] = lookup.alerts.map((lookupAlert) => {
    const own = matched.filter((r) => r.org === lookupAlert.org && r.alertId === lookupAlert.alertId);
    const newestFirst = [...own].sort((a, b) => b.firingStartedAt - a.firingStartedAt || (a.record < b.record ? 1 : a.record > b.record ? -1 : 0));
    const verdicts: Record<string, number> = {};
    const entries: TriageDigestEntry[] = [];
    for (const r of newestFirst) {
      const phases = r.run.phases!;
      const shown = isObj(phases.full?.output)
        ? ({ phase: "full", output: phases.full.output, evidence: phases.full.evidence } as const)
        : isObj(phases.firstLook?.output)
          ? ({ phase: "first_look", output: phases.firstLook.output, evidence: phases.firstLook.evidence } as const)
          : undefined;
      if (!shown) continue;
      const out = shown.output as Record<string, unknown>;
      const verdict = typeof out.verdict === "string" ? out.verdict : "";
      verdicts[verdict] = (verdicts[verdict] ?? 0) + 1;
      const actions = Array.isArray(out.actions)
        ? out.actions
            .filter(isObj)
            .slice(0, MAX_ACTIONS)
            .map((a) => ({ action: cut(typeof a.action === "string" ? a.action : "", SHOWN_CHARS.action), who: cut(typeof a.who === "string" ? a.who : "", SHOWN_CHARS.who) }))
        : [];
      const threads = Array.isArray(r.run.threads)
        ? r.run.threads.filter(isObj).flatMap((t) => (typeof t.channel === "string" && typeof t.ts === "string" ? [{ channel: t.channel, ts: t.ts }] : []))
        : [];
      const rule = ruleOf(shown.evidence, lookupAlert.alertId);
      if (rule.note && entries.length < MAX_LATEST) note(`ruleAtTriage unavailable for ${r.record}: ${rule.note}`);
      const ruleAtTriage = rule.rule;
      entries.push({
        record: r.record,
        firingStartedAt: new Date(Math.floor(r.firingStartedAt / 1000)).toISOString(),
        phase: shown.phase,
        verdict,
        confidence: typeof out.confidence === "string" ? out.confidence : "",
        urgency: typeof out.urgency === "string" ? out.urgency : "",
        summary: cut(typeof out.summary === "string" ? out.summary : "", SHOWN_CHARS.summary),
        cause: cut(typeof out.cause === "string" ? out.cause : "", SHOWN_CHARS.cause),
        ...(typeof out.rule === "string" && out.rule.length > 0 && { rule: cut(out.rule, SHOWN_CHARS.rule) }),
        actions,
        threads,
        ratings: ratings.get(r.record) ?? { up: 0, down: 0 },
        ...(labels.has(r.record) && { label: labels.get(r.record) }),
        ...(ruleAtTriage && { ruleAtTriage }),
      });
    }
    return { org: lookupAlert.org, alertId: lookupAlert.alertId, records: own.length, verdicts, latest: entries.slice(0, MAX_LATEST) };
  });

  if (skipped > 0) note(`get limit reached (${maxGets} objects): ${skipped} objects were not read`);

  return { from: lookup.from, to: lookup.to, alerts, notes };
}

/**
 * The rule as the triage saw it: the phase's GetAlert evidence for this alert, whose output starts with the tool's
 * citation line and then the alert JSON. Only query_condition and trigger_condition, verbatim; omitted when absent,
 * unparseable, or over the size limit. `note` says why a matching GetAlert's rule was unavailable.
 */
function ruleOf(evidence: unknown, alertId: string): { rule?: TriageRuleAtTriage; note?: string } {
  if (!Array.isArray(evidence)) return {};
  let found: TriageRuleAtTriage | undefined;
  let note: string | undefined;
  for (const e of evidence) {
    if (!isObj(e)) continue;
    if (e.tool !== "GetAlert") continue;
    const args = isObj(e.args) ? e.args : undefined;
    if (e.alertId !== alertId && args?.alert_id !== alertId) continue;
    if (typeof e.output !== "string") continue;
    if (e.output.length > OBSERVED_OUTPUT_CHARS && e.output.endsWith("…")) {
      note ??= "GetAlert output truncated";
      continue;
    }
    const nl = e.output.indexOf("\n");
    if (nl < 0) {
      note ??= "GetAlert output has no citation line";
      continue;
    }
    try {
      const parsed = JSON.parse(e.output.slice(nl + 1).trim()) as unknown;
      if (!isObj(parsed)) {
        note ??= "GetAlert output is not a JSON object";
        continue;
      }
      const picked: TriageRuleAtTriage = {
        ...(parsed.query_condition !== undefined && { query_condition: parsed.query_condition }),
        ...(parsed.trigger_condition !== undefined && { trigger_condition: parsed.trigger_condition }),
      };
      if (picked.query_condition === undefined && picked.trigger_condition === undefined) continue;
      if (JSON.stringify(picked).length > MAX_RULE_CHARS) continue;
      found = picked;
    } catch {
      note ??= "GetAlert output is not parseable JSON";
    }
  }
  return found ? { rule: found } : note ? { note } : {};
}
