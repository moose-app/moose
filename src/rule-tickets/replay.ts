import { compare, OPERATORS, REDACTED, SAFE_ID } from "../actions/verify.js";
import { redact } from "../integrations/redact.js";
import { AnswerCut, askTool, CallRefused, groupExpr, pastExpr, rangeQuery, ToolFailed, type LiveOptions, type Series } from "../mcp/promql.js";

// Whether an alert's live rule reproduces a firing (docs/design/032 §3). Code reads the rule and judges it as O2 does:
// it steps through the rule's whole period, where an instant query sees the last point only. It only reads.

/** What of a rule decides when it fires. */
export interface RuleSettings {
  promql: string;
  operator: string;
  value: number;
  /** One alert per series (`promql_multi_alert`). */
  multi: boolean;
  periodMin: number;
  frequencyMin: number;
}

/** Why a rule cannot be replayed: a metric's label, so a fixed set. */
export type RefusalCode =
  | "alert_id"
  | "cut"
  | "cron"
  | "disabled"
  | "frequency"
  | "guard"
  | "labels"
  | "o2_rejected"
  | "pending_period"
  | "period"
  | "query_type"
  | "real_time"
  | "redacted"
  | "rule_mode"
  | "series_count"
  | "threshold"
  | "time_ranges"
  | "unknown_setting"
  | "vrl"
  | "warning_level";

export interface Refusal {
  code: RefusalCode;
  /** Names the setting. */
  detail: string;
}

/** One evaluation of the rule, over the period that ends at `end`. */
export interface Check {
  end: string;
  /** Undefined when it could not be run. */
  fires?: boolean;
  /** The first step past the threshold; for one alert per series, the last sample. */
  at?: string;
  error?: string;
}

export type Replay =
  | { outcome: "fires" | "does_not_fire"; settings: RuleSettings; checks: Check[] }
  | { outcome: "refused"; refusals: Refusal[]; settings?: RuleSettings; checks?: Check[] }
  /** O2 did not answer, or only in part: says nothing about the rule. */
  | { outcome: "down"; error: string }
  /** The last check's time is still to come. */
  | { outcome: "early"; until: Date };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// Every field of GetAlert's answer in O2 v1.3.0. The ones not judged below do not change when a PromQL rule fires.
const words = (s: string) => new Set(s.split(/\s+/));
const RULE = words(
  `id name org_id stream_type stream_name is_real_time query_condition trigger_condition destinations template context_attributes
   row_template row_template_type description enabled tz_offset last_triggered_at last_satisfied_at owner updated_at last_edited_by
   creates_incident priority tags oncall_team runbook_url incident_title_template workflows scheduler_job_present pending_period_sec
   notify_on_recovery recovery_destinations warning_destinations keep_firing_for suppress_repeats version locked_target_names
   folder_id folder_name`,
);
const QUERY = words(
  `type conditions sql promql promql_condition promql_warning_value promql_multi_alert promql_rule_mode aggregation vrl_function
   search_event_type multi_time_range slo_condition`,
);
const CONDITION = words("column operator value ignore_case case_insensitive");
const TRIGGER = words("period operator threshold warning_threshold notify_on_warning frequency cron frequency_type silence timezone tolerance_in_secs align_time");

const set = (v: unknown) => v !== undefined && v !== null && v !== "" && v !== false && !(Array.isArray(v) && !v.length);
const minutes = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : undefined);

/** The settings of a rule the replay covers, else everything in it that it does not cover. */
export function readRule(rule: Obj): { settings: RuleSettings } | { refusals: Refusal[] } {
  const q = isObj(rule.query_condition) ? rule.query_condition : {};
  const t = isObj(rule.trigger_condition) ? rule.trigger_condition : {};
  const c = isObj(q.promql_condition) ? q.promql_condition : {};
  // The guard redacts what a tool answers, so a rewritten query is not the alert's rule.
  if (JSON.stringify([q, t]).includes(REDACTED)) return { refusals: [{ code: "redacted", detail: "part of the rule is redacted" }] };
  const refusals: Refusal[] = [];
  const no = (code: RefusalCode, detail: string) => refusals.push({ code, detail });
  for (const [prefix, part, known] of [
    ["", rule, RULE],
    ["query_condition.", q, QUERY],
    ["query_condition.promql_condition.", c, CONDITION],
    ["trigger_condition.", t, TRIGGER],
  ] as const) {
    for (const k of Object.keys(part)) if (!known.has(k)) no("unknown_setting", `${prefix}${said(k, 100)}`);
  }
  if (rule.is_real_time) no("real_time", "is_real_time");
  if (rule.enabled === false) no("disabled", "enabled: false");
  if (set(rule.pending_period_sec) && rule.pending_period_sec !== 0) no("pending_period", "pending_period_sec");
  const promql = q.type === "promql" && typeof q.promql === "string" ? q.promql.trim() : "";
  if (!promql) no("query_type", `query_condition.type: ${said(q.type, 50)}`);
  if (set(q.vrl_function)) no("vrl", "query_condition.vrl_function");
  if (set(q.promql_rule_mode)) no("rule_mode", "query_condition.promql_rule_mode");
  if (set(q.multi_time_range)) no("time_ranges", "query_condition.multi_time_range");
  if (set(q.slo_condition)) no("query_type", "query_condition.slo_condition");
  if (set(q.promql_warning_value)) no("warning_level", "query_condition.promql_warning_value");
  if (set(t.warning_threshold)) no("warning_level", "trigger_condition.warning_threshold");
  if (t.frequency_type === "cron") no("cron", "trigger_condition.frequency_type: cron");
  else if (set(t.frequency_type) && t.frequency_type !== "minutes") no("unknown_setting", `trigger_condition.frequency_type: ${said(t.frequency_type, 50)}`);
  const periodMin = minutes(t.period);
  const frequencyMin = minutes(t.frequency);
  if (!periodMin) no("period", "trigger_condition.period");
  if (!frequencyMin && t.frequency_type !== "cron") no("frequency", "trigger_condition.frequency");
  else if (periodMin && frequencyMin && frequencyMin > periodMin) no("frequency", "trigger_condition.frequency is longer than its period");
  // O2 compares the number of matching series with this too: covered only where one is enough.
  const count = OPERATORS[String(t.operator)];
  if ((count !== ">" && count !== ">=") || typeof t.threshold !== "number" || !compare(1, count, t.threshold)) no("series_count", "trigger_condition.operator and threshold");
  const operator = OPERATORS[String(c.operator)];
  const value = typeof c.value === "number" || (typeof c.value === "string" && c.value.trim()) ? Number(c.value) : NaN;
  if (promql && (!operator || !Number.isFinite(value))) no("threshold", "query_condition.promql_condition");
  if (refusals.length) return { refusals };
  return { settings: { promql, operator: operator!, value, multi: q.promql_multi_alert === true, periodMin: periodMin!, frequencyMin: frequencyMin! } };
}

/**
 * O2 evaluates at the larger of 1 s and period / 256, in microseconds; its query API takes whole milliseconds. The
 * steps are counted back from the end, so the first one is up to 0.23 s after the period's start, never before it.
 */
export function stepsOf(periodMin: number): { stepMs: number; spanMs: number } {
  const periodMs = periodMin * 60_000;
  const stepMs = Math.max(1000, Math.floor(periodMs / 256));
  return { stepMs, spanMs: Math.floor(periodMs / stepMs) * stepMs };
}

const CALL_TIMEOUT_MS = 30_000;

export interface ReplayOptions extends Pick<LiveOptions, "hub" | "captureContent"> {
  now?: () => number;
}

export interface ReplayedFiring {
  /** The MCP server of the alert's platform and org. */
  server: string;
  alertId: string;
  onset: Date;
  /** The firing's group; `{}` for a rule without groups. */
  labels: Record<string, string>;
}

/** Runs the live rule at the onset and one frequency either side: the evaluation that fired ended about then. */
export async function replayRule(o: ReplayOptions, f: ReplayedFiring): Promise<Replay> {
  const now = o.now ?? Date.now;
  const id = `replay-${now()}`;
  if (!SAFE_ID.test(f.alertId)) return { outcome: "refused", refusals: [{ code: "alert_id", detail: "the alert's id cannot be used in a call" }] };
  // store.ts wrote it for a character that PostgreSQL does not hold: these are not the alert's own labels.
  if (JSON.stringify(f.labels).includes("\ufffd")) return { outcome: "refused", refusals: [{ code: "labels", detail: "a group label holds a character that cannot be stored" }] };
  let rule: Obj;
  try {
    const args = { tool: "GetAlert", args: { alert_id: f.alertId }, detail: "full" };
    rule = await askTool(o, { id: `${id}-rule`, name: `${f.server}__tools_call`, args }, parseRule, AbortSignal.timeout(CALL_TIMEOUT_MS));
  } catch (err) {
    const refusal = refusalOf(err, "the rule");
    return refusal ? { outcome: "refused", refusals: [refusal] } : { outcome: "down", error: `the rule was not read: ${message(err)}` };
  }
  const read = readRule(rule);
  if ("refusals" in read) return { outcome: "refused", refusals: read.refusals };
  const { settings: s } = read;
  // What is stored and logged of it.
  const settings = { ...s, promql: redact(s.promql, { names: true }).text };
  // One alert per series is judged by its series' last samples, any other rule by whether any step is past.
  // A value that is not finite never fires in O2: it becomes null in JSON before it is compared.
  const promql = s.multi ? groupExpr(s.promql, f.labels) : pastExpr(`(${s.promql}\n) < Inf > -Inf`, f.labels, s.operator, s.value);
  if (!promql) return { outcome: "refused", refusals: [{ code: "labels", detail: "a group label's name cannot be written in a query" }], settings };

  const frequencyMs = s.frequencyMin * 60_000;
  const ends = [-frequencyMs, 0, frequencyMs].map((d) => f.onset.getTime() + d);
  const { stepMs, spanMs } = stepsOf(s.periodMin);
  const due = ends.filter((end) => end <= now());
  const refusals: Refusal[] = [];
  const checks = await Promise.all(
    due.map(async (endMs, i): Promise<Check> => {
      const end = new Date(endMs).toISOString();
      const range = { start: (endMs - spanMs) / 1000, end: endMs / 1000, step: `${stepMs}ms` };
      try {
        const got = await rangeQuery(o, { id: `${id}-${i}`, server: f.server, promql: s.multi ? promql : `max(${promql})`, ...range }, AbortSignal.timeout(CALL_TIMEOUT_MS));
        if (got.partial) throw new Error("O2 answered from part of the data only");
        const past = s.multi ? lastPast(got.series, s) : got.series.flatMap((x) => x.values).find(([, v]) => Number(v) === 1);
        // Without the group's labels, another series' firing would pass for this one's.
        if (s.multi && past && !Object.keys(f.labels).length && got.series.some((x) => Object.keys(x.metric).some((l) => l !== "__name__"))) {
          refusals.push({ code: "labels", detail: "the alert names no group of a rule with one alert per series" });
        }
        return { end, fires: !!past, ...(past && { at: new Date(past[0] * 1000).toISOString() }) };
      } catch (err) {
        const refusal = refusalOf(err, "a query's answer");
        if (refusal) refusals.push(refusal);
        return { end, error: message(err) };
      }
    }),
  );
  const refused = refusals.filter((r, i) => refusals.findIndex((x) => x.code === r.code) === i);
  if (refused.some((r) => r.code === "labels")) return { outcome: "refused", refusals: refused, settings, checks };
  if (checks.some((c) => c.fires)) return { outcome: "fires", settings, checks };
  if (refused.length) return { outcome: "refused", refusals: refused, settings, checks };
  const failed = checks.find((c) => c.error);
  if (failed) return { outcome: "down", error: failed.error! };
  if (due.length < ends.length) return { outcome: "early", until: new Date(ends[due.length]!) };
  return { outcome: "does_not_fire", settings, checks };
}

/** The last sample of the first series whose last one is past the threshold. O2 leaves out one that is not finite. */
function lastPast(series: Series[], s: RuleSettings): [number, string] | undefined {
  return series.map((x) => x.values.at(-1)).find((p) => p && Number.isFinite(Number(p[1])) && compare(Number(p[1]), s.operator, s.value));
}

function parseRule(text: string): Obj | undefined {
  try {
    const v: unknown = JSON.parse(text);
    return isObj(v) && isObj(v.trigger_condition) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Text from O2 as it is stored and logged: redacted before it is cut, since half a secret passes. */
const said = (v: unknown, max: number) => redact(String(v)).text.slice(0, max);
const answerOf = (err: unknown) => (err instanceof ToolFailed ? err.answer : err instanceof Error ? err.message : String(err));
const message = (err: unknown) => said(answerOf(err), 300);

// O2's MCP server answers "Error <status>: <body>", the hub "... answered HTTP <status>: <body>".
const STATUS = /^(?:Error|Data source \S+ answered HTTP) (4\d\d): /;
/** Say nothing about the call: O2's sign-in, a timeout, a rate limit. */
const RETRIED = new Set(["401", "403", "408", "429"]);
/**
 * O2 v1.3.0 answers 400 to any range query that fails, its own timeouts too, so only what it says tells them apart: these
 * are its PromQL parser's errors and its limits. One that is not listed is tried again. A rule whose expression is a scalar
 * is here ("comparisons between scalars"): O2 cannot evaluate it either, unless it has one alert per series.
 */
const BAD_QUERY =
  /"error":\s*"(?:comparisons between scalars|set operator '|binary expression must contain|vector matching only allowed|expected type |expected (?:at least |at most )?\d+ argument|unknown function with name|no expression found in input|invalid expression type|unclosed left parenthesis|unexpected (?:character|identifier|right|left)|subquery evaluates \d+ steps|too many points per series)/;

function rejected(answer: string): boolean {
  const status = STATUS.exec(answer)?.[1];
  return !!status && (status === "400" ? BAD_QUERY.test(answer) : !RETRIED.has(status));
}

/** Asking again would not help. */
function refusalOf(err: unknown, what: string): Refusal | undefined {
  if (err instanceof AnswerCut) return { code: "cut", detail: `${what} is too long (agent.toolOutputChars)` };
  if (err instanceof CallRefused) return { code: "guard", detail: message(err) };
  if (rejected(answerOf(err))) return { code: "o2_rejected", detail: `${what}: ${message(err)}` };
  return undefined;
}
