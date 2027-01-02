import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { McpGuard } from "../src/guardrails/tools.js";
import { outputValidator } from "../src/runs/output.js";
import { mayKeep } from "../src/rule-tickets/index.js";
import { readRule, replayRule, stepsOf, type Replay } from "../src/rule-tickets/replay.js";
import { ruleKey } from "../src/rule-tickets/rules.js";
import { rulePart } from "../src/tickets/patterns.js";
import { FULL_SCHEMA, FULL_SCHEMA_RULE_FAULT } from "../src/triage/output.js";

// Tickets for faulty alert rules (docs/design/032), without a database: configuration, keys, schema and the replay.

describe("ruleTickets configuration", () => {
  const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", O2_AGENT_API_KEY: "k", MOOSE_CONFIG: "f", DATABASE_URL: "postgres://x" };
  const load = (ruleTickets: string, o: { database?: string; triage?: string; tools?: string } = {}) =>
    loadConfig(
      env,
      () => `
mcp: { servers: [ { name: o2, url: http://o2.test/mcp, ${o.tools ?? "allowTools: [PrometheusRangeQuery, tools_call], innerAllow: [GetAlert]"} } ] }
skillPacks: { packs: [p] }
o2Gateway: { enabled: true }
agent: { entries: { triage: [p] } }
jira: { projects: [OPS] }
${o.database ?? "database: { urlFromEnv: DATABASE_URL }"}
triage: { ${o.triage ?? "enabled: true"}, channels: [C1], platforms: [ { baseUrl: https://o2.example.com, orgs: { default: o2 } } ] }
${ruleTickets && `ruleTickets: ${ruleTickets}`}
`,
    );
  const rule = (over = "") => `{ mode: shadow, project: OPS, channels: [C1], rules: [ { id: r, orgs: [default], names: ["[*]_{rule}"] } ${over} ] }`;

  it("is off by default, and off checks nothing else", () => {
    expect(load("").ruleTickets).toEqual({ mode: "off", channels: [], rules: [] });
    expect(load("{ mode: off }", { database: "", tools: "allowTools: [SearchSQL]" }).ruleTickets.mode).toBe("off");
    expect(load(rule()).ruleTickets.mode).toBe("shadow");
  });

  it.each<[string, string, Parameters<typeof load>[1], RegExp]>([
    ["mode on", rule().replace("shadow", "on"), {}, /is not built yet: this version files no tickets/],
    ["no database", rule(), { database: "" }, /needs database: firings/],
    ["triage off", rule(), { triage: "enabled: false" }, /needs triage\.enabled/],
    ["no range queries", rule(), { tools: "allowTools: [tools_call], innerAllow: [GetAlert]" }, /must allow what the replay calls \(allowTools: PrometheusRangeQuery\)/],
    ["no tools_call", rule(), { tools: "allowTools: [PrometheusRangeQuery], innerAllow: [GetAlert]" }, /allowTools: tools_call/],
    ["no GetAlert", rule(), { tools: "allowTools: [PrometheusRangeQuery, tools_call]" }, /innerAllow: GetAlert/],
    ["no channels", "{ mode: shadow, project: OPS }", {}, /needs at least one channel/],
    ["a channel that is not triaged", "{ mode: shadow, project: OPS, channels: [C2] }", {}, /C2 is not one of triage\.channels/],
    ["no project", "{ mode: shadow, channels: [C1] }", {}, /"project"[\s\S]*is required/],
    ["a project jira does not list", rule().replace("OPS", "DEV"), {}, /DEV is not in jira\.projects/],
    ["an unknown org", rule(', { id: s, orgs: [other], names: ["{rule}"] }'), {}, /org other is not in triage\.platforms/],
    ["a repeated id", rule(', { id: r, orgs: [default], names: ["{rule}"] }'), {}, /is used twice/],
    ["a name without {rule}", rule(', { id: s, orgs: [default], names: ["x*"] }'), {}, /exactly one \{rule\}/],
    ["a name with two", rule(', { id: s, orgs: [default], names: ["{rule}{rule}"] }'), {}, /exactly one \{rule\}/],
    ["a later phase's setting", "{ mode: shadow, project: OPS, channels: [C1], maxPerDay: 5 }", {}, /maxPerDay/],
  ])("refuses %s", (_what, yaml, o, message) => {
    expect(() => load(yaml, o)).toThrow(message);
  });
});

describe("a channel's content", () => {
  it.each([
    ["public", true],
    ["private", false],
    ["dm", false],
    // What Slack's reader says without groups:read.
    ["unknown", false],
  ] as const)("of a %s channel is kept without slack.allowPrivateChannels: %s, always with it", async (kind, off) => {
    const slack = { channel: async (id: string) => ({ id, name: id, kind }) };
    expect(await mayKeep({ slack: { allowPrivateChannels: false } }, slack, "C1")).toBe(off);
    expect(await mayKeep({ slack: { allowPrivateChannels: true } }, slack, "C1")).toBe(true);
  });

  it("is not decided when Slack fails", async () => {
    const slack = { channel: async () => Promise.reject(new Error("down")) };
    await expect(mayKeep({ slack: { allowPrivateChannels: false } }, slack, "C1")).rejects.toThrow("down");
  });
});

describe("rule keys", () => {
  it.each<[string, string, string | undefined]>([
    ["[*]_{rule}", "[cluster-1]_DiskFull", "DiskFull"],
    // `*` takes the least, also after {rule}.
    ["[*]_{rule}", "[a]_b]_c", "b]_c"],
    ["{rule}-*", "a-b-c", "a-b"],
    ["{rule} (*) in *", "Disk full (a) in x", "Disk full"],
    ["*{rule}*", "abc", "abc"],
    ["{rule}", "any.name", "any.name"],
    // Not a regular expression.
    ["a.c{rule}", "abcd", undefined],
    ["[*]_{rule}", "DiskFull", undefined],
    ["[*]_{rule}", "[cluster-1]_", undefined],
    ["{rule}*x*x", "ax", undefined],
    ["ab{rule}ba", "aba", undefined],
  ])("%s on %s", (pattern, name, rule) => {
    expect(rulePart(pattern, name)).toBe(rule);
  });

  it("uses the first entry that matches the org and the name, else the alert alone", () => {
    const rules = [
      { id: "a", orgs: ["prod"], names: ["[*]_{rule}"] },
      { id: "b", orgs: ["prod", "dev"], names: ["x-{rule}", "{rule}"] },
    ];
    const key = (org: string, alertName: string) => ruleKey(rules, { baseUrl: "https://o2.example.com", org, alertName });
    expect(key("prod", "[c1]_DiskFull")).toBe("a/DiskFull");
    expect(key("prod", "[c2]_DiskFull")).toBe("a/DiskFull");
    expect(key("dev", "[c1]_DiskFull")).toBe("b/[c1]_DiskFull");
    expect(key("dev", "x-Y")).toBe("b/Y");
    expect(key("test", "[c1]_DiskFull")).toBe("https://o2.example.com/test/[c1]_DiskFull");
  });

  it("reads a hostile name of 512 characters in linear time", () => {
    // As a regular expression, ^.*?a.*?a…(.+).*?a.*?a…b$ backtracks for longer than the test may run.
    const pattern = `${"*a".repeat(20)}{rule}${"a*".repeat(20)}b`;
    const started = performance.now();
    for (let i = 0; i < 1000; i++) expect(rulePart(pattern, "a".repeat(512))).toBeUndefined();
    expect(rulePart(pattern, `${"a".repeat(511)}b`)).toBe("a".repeat(471));
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("the full run's schema", () => {
  it("requires rule_fault with ruleTickets on, and is the same bytes without", () => {
    const without = JSON.parse(JSON.stringify(FULL_SCHEMA_RULE_FAULT)) as { required: string[]; properties: Record<string, unknown> };
    without.required = without.required.filter((k) => k !== "rule_fault");
    delete without.properties.rule_fault;
    expect(JSON.stringify(without)).toBe(JSON.stringify(FULL_SCHEMA));
    expect(JSON.stringify(FULL_SCHEMA)).not.toContain("rule_fault");

    const out = {
      verdict: "false_positive",
      confidence: "high",
      urgency: "no_action",
      state: "s",
      summary: "s",
      problem: "p",
      cause: "c",
      impact: "i",
      actions: [],
      evidence: [{ id: "E1", label: "l" }],
      revision: "kept",
    };
    expect(outputValidator(FULL_SCHEMA)(out)).toBe(true);
    expect(outputValidator(FULL_SCHEMA)({ ...out, rule_fault: "defect" })).toBe(false);
    expect(outputValidator(FULL_SCHEMA_RULE_FAULT)(out)).toBe(false);
    expect(outputValidator(FULL_SCHEMA_RULE_FAULT)({ ...out, rule_fault: "defect" })).toBe(true);
    expect(outputValidator(FULL_SCHEMA_RULE_FAULT)({ ...out, rule_fault: "maybe" })).toBe(false);
  });
});

// A rule as O2 v1.3.0's GetAlert returns it.
const RULE = {
  id: "a1",
  name: "[cluster-1]_QueueStuck",
  org_id: "default",
  stream_type: "metrics",
  stream_name: "x",
  is_real_time: false,
  query_condition: {
    type: "promql",
    conditions: null,
    sql: null,
    promql: "min_over_time(x[10m])",
    promql_condition: { column: "value", operator: ">", value: 0, ignore_case: false },
    aggregation: null,
    vrl_function: null,
    search_event_type: null,
    multi_time_range: null,
  },
  trigger_condition: { period: 30, operator: ">=", threshold: 1, frequency: 5, cron: "", frequency_type: "minutes", silence: 0, timezone: "UTC", tolerance_in_secs: null, align_time: true },
  destinations: ["chat"],
  row_template: "",
  row_template_type: "String",
  description: "",
  enabled: true,
  tz_offset: 0,
  last_triggered_at: 1,
  last_satisfied_at: 1,
  owner: "a@example.com",
  updated_at: 1,
  last_edited_by: "a@example.com",
  creates_incident: false,
  pending_period_sec: 0,
  notify_on_recovery: false,
  recovery_destinations: [],
  warning_destinations: [],
  keep_firing_for: 0,
  suppress_repeats: false,
  version: 3,
  folder_id: "default",
  folder_name: "default",
};
type Rule = typeof RULE & Record<string, unknown>;
const rule = (over: object = {}, query: object = {}, trigger: object = {}, condition: object = {}): Rule =>
  ({
    ...RULE,
    ...over,
    query_condition: { ...RULE.query_condition, ...query, promql_condition: { ...RULE.query_condition.promql_condition, ...condition } },
    trigger_condition: { ...RULE.trigger_condition, ...trigger },
  }) as Rule;

describe("reading a rule", () => {
  it("covers a PromQL rule on a fixed frequency, whatever its other known settings", () => {
    const settings = { promql: "min_over_time(x[10m])", operator: ">", value: 0, multi: false, periodMin: 30, frequencyMin: 5 };
    expect(readRule(rule())).toEqual({ settings });
    // Left over from the form, and read by no PromQL rule.
    expect(readRule(rule({}, { sql: "SELECT 1", conditions: { and: [] } }, { cron: "* * * * *" }))).toEqual({ settings });
    expect(readRule(rule({}, { promql_multi_alert: true }, {}, { value: "0", operator: "=" }))).toEqual({ settings: { ...settings, multi: true, operator: "==" } });
  });

  it.each<[string, Rule, string, string]>([
    ["a SQL rule", rule({}, { type: "sql", sql: "SELECT 1", promql: null }), "query_type", "query_condition.type: sql"],
    ["a condition rule", rule({}, { type: "custom" }), "query_type", "custom"],
    ["a real-time rule", rule({ is_real_time: true }), "real_time", "is_real_time"],
    ["a disabled rule", rule({ enabled: false }), "disabled", "enabled"],
    ["a cron schedule", rule({}, {}, { frequency_type: "cron", cron: "0 * * * *", frequency: 0 }), "cron", "frequency_type"],
    ["a frequency longer than the period", rule({}, {}, { frequency: 31 }), "frequency", "trigger_condition.frequency"],
    ["no period", rule({}, {}, { period: 0 }), "period", "trigger_condition.period"],
    ["a count of several series", rule({}, {}, { threshold: 2 }), "series_count", "trigger_condition.operator"],
    ["fewer series than", rule({}, {}, { operator: "<=" }), "series_count", "trigger_condition.operator"],
    ["must last", rule({ pending_period_sec: 60 }), "pending_period", "pending_period_sec"],
    ["a warning count", rule({}, {}, { warning_threshold: 0 }), "warning_level", "trigger_condition.warning_threshold"],
    ["a warning value", rule({}, { promql_warning_value: 0 }), "warning_level", "query_condition.promql_warning_value"],
    ["VRL", rule({}, { vrl_function: "." }), "vrl", "query_condition.vrl_function"],
    ["presence without a threshold", rule({}, { promql_rule_mode: true }), "rule_mode", "query_condition.promql_rule_mode"],
    ["compared time ranges", rule({}, { multi_time_range: [{ offSet: "1d" }] }), "time_ranges", "query_condition.multi_time_range"],
    ["an operator Moose cannot compare", rule({}, {}, {}, { operator: "contains" }), "threshold", "query_condition.promql_condition"],
    ["a threshold that is no number", rule({}, {}, {}, { value: "high" }), "threshold", "query_condition.promql_condition"],
    ["an unknown setting", rule({ evaluate_twice: false }), "unknown_setting", "evaluate_twice"],
    ["an unknown query setting", rule({}, { lookback: null }), "unknown_setting", "query_condition.lookback"],
    ["an unknown trigger setting", rule({}, {}, { jitter: 0 }), "unknown_setting", "trigger_condition.jitter"],
    ["an unknown condition setting", rule({}, {}, {}, { any: 1 }), "unknown_setting", "query_condition.promql_condition.any"],
    ["an unknown schedule", rule({}, {}, { frequency_type: "daily" }), "unknown_setting", "trigger_condition.frequency_type: daily"],
    ["a redacted query", rule({}, { promql: 'x{token="[REDACTED]"}' }), "redacted", "redacted"],
  ])("refuses %s by name", (_what, r, code, named) => {
    expect(readRule(r)).toEqual({ refusals: [{ code, detail: expect.stringContaining(named) }] });
  });

  it("names every setting it refuses", () => {
    const got = readRule(rule({ pending_period_sec: 1, extra: 1 }, { vrl_function: "." }));
    expect("refusals" in got && got.refusals.map((r) => r.code)).toEqual(["unknown_setting", "pending_period", "vrl"]);
  });

  it("steps as O2 does: the larger of 1 s and period / 256", () => {
    expect([1, 4, 5, 30, 1440].map((p) => stepsOf(p).stepMs)).toEqual([1000, 1000, 1171, 7031, 337_500]);
    for (let p = 1; p <= 1440; p++) {
      const { stepMs, spanMs } = stepsOf(p);
      // Whole steps back from the end reach the period's start, never past it.
      expect(spanMs % stepMs).toBe(0);
      expect(p * MIN - spanMs).toBeGreaterThanOrEqual(0);
      expect(p * MIN - spanMs).toBeLessThan(230);
    }
  });
});

const MIN = 60_000;
/** The series starts here. */
const T0 = Date.parse("2026-12-01T00:00:00Z");
/** O2 evaluated the rule two minutes later, and fired. */
const ONSET = T0 + 2 * MIN;

/** One series: 1 for 30 seconds, then 0; a sample every 5 seconds. */
const sample = (t: number) => (t - T0 < 30_000 ? 1 : 0);
/** min_over_time(x[10m]) at `t`; undefined where the window holds no sample. */
function minOverTime(t: number): number | undefined {
  let min: number | undefined;
  for (let s = Math.max(T0, Math.floor((t - 10 * MIN) / 5000) * 5000 + 5000); s <= t; s += 5000) min = Math.min(min ?? Infinity, sample(s));
  return min;
}

const guard = (limits: object = {}, outputChars = 16_000) =>
  new McpGuard({
    servers: [{ name: "o2", allowTools: ["tools_call", "PrometheusRangeQuery"], innerAllow: ["GetAlert"], argAllow: {} }],
    maxArgChars: 20_000,
    outputChars,
    limits: { defaultRangeSec: 3600, maxRangeSec: 30 * 86_400, sqlDefaultLimit: 100, sqlMaxLimit: 1000, promMaxPoints: 1000, ...limits },
  });

interface Asked {
  query: string;
  start: string;
  end: string;
  step: string;
}

/** An answer with `isError`. */
class ToolError {
  constructor(readonly text: string) {}
}

/** O2 behind the real guard, evaluating each step of the asked range. `raw`: what a rule with one alert per series is asked for. */
function o2(o: { rule?: unknown; data?: (a: Asked, n: number) => unknown; guard?: McpGuard } = {}) {
  const g = o.guard ?? guard();
  const asked: Asked[] = [];
  const evaluate = (a: Asked) => {
    const values: [number, string][] = [];
    for (let t = Date.parse(a.start); t <= Date.parse(a.end); t += Number(/^\d+/.exec(a.step)![0]) * (a.step.endsWith("ms") ? 1 : 1000)) {
      const v = minOverTime(t);
      if (v !== undefined) values.push([t / 1000, String(a.query.startsWith("max(") ? Number(v > 0) : v)]);
    }
    return { status: "success", data: { resultType: "matrix", result: values.length ? [{ metric: {}, values }] : [] } };
  };
  const tool = (name: string, answer: (args: any) => unknown) => ({
    name,
    execute: async (_id: string, args: unknown) => {
      const got = answer(args);
      if (got instanceof ToolError) return { content: [{ type: "text", text: g.result(name, args, got.text, true).text }], isError: true };
      return { content: [{ type: "text", text: g.result(name, args, JSON.stringify(got), false).text }] };
    },
  });
  const tools = [
    tool("o2__tools_call", (args) => {
      expect(args).toMatchObject({ tool: "GetAlert", args: { alert_id: "a1" } });
      if (o.rule instanceof Error) throw o.rule;
      return o.rule ?? RULE;
    }),
    tool("o2__PrometheusRangeQuery", (a: Asked) => {
      asked.push(a);
      const data = (o.data ?? evaluate)(a, asked.length);
      if (data instanceof Error) throw data;
      return data;
    }),
  ];
  return { asked, evaluate, hub: { tools: () => tools, guard: g } as never };
}
const replay = (x: ReturnType<typeof o2>, over: Partial<Parameters<typeof replayRule>[1]> = {}, now = ONSET + 60 * MIN) =>
  replayRule({ hub: x.hub, captureContent: false, now: () => now }, { server: "o2", alertId: "a1", onset: new Date(ONSET), labels: {}, ...over });
const fired = (r: Replay) => ("checks" in r ? r.checks!.map((c) => c.fires) : undefined);

describe("the replay of a firing", () => {
  it("reproduces a value of 1 for 30 seconds that an instant query at the end does not see", async () => {
    // What the triage ran: the expression at one point.
    expect(minOverTime(ONSET)).toBe(0);
    const x = o2();
    const got = await replay(x);
    expect(got).toMatchObject({ outcome: "fires", settings: { promql: "min_over_time(x[10m])", periodMin: 30, frequencyMin: 5 } });
    expect(fired(got)).toEqual([false, true, true]);
    // At the onset and one frequency either side, each over the rule's whole period.
    expect(x.asked.map((a) => [a.start, a.end, a.step])).toEqual([
      ["2026-11-30T23:27:00.064Z", "2026-11-30T23:57:00.000Z", "7031ms"],
      ["2026-11-30T23:32:00.064Z", "2026-12-01T00:02:00.000Z", "7031ms"],
      ["2026-11-30T23:37:00.064Z", "2026-12-01T00:07:00.000Z", "7031ms"],
    ]);
  });

  // The live server's answers: silent before the onset, then six checks fire, then silent.
  it("fires from the onset for as long as the period still holds the value", async () => {
    const at: (boolean | undefined)[] = [];
    for (let k = -1; k <= 6; k++) {
      const got = await replay(o2(), { onset: new Date(ONSET + k * 5 * MIN) });
      at.push("checks" in got ? got.checks![1]!.fires : undefined);
    }
    expect(at).toEqual([false, true, true, true, true, true, true, false]);
  });

  it("does not reproduce a firing the data does not show", async () => {
    const got = await replay(o2(), { onset: new Date(ONSET + 8 * 5 * MIN) }, ONSET + 120 * MIN);
    expect(got).toMatchObject({ outcome: "does_not_fire" });
    expect(fired(got)).toEqual([false, false, false]);
  });

  it("judges a rule with one alert per series by the last sample", async () => {
    // The same data: the last sample of every check is 0, though steps before it are past the threshold.
    const x = o2({ rule: rule({}, { promql_multi_alert: true }) });
    expect(await replay(x)).toMatchObject({ outcome: "does_not_fire" });
    expect(x.asked[0]!.query).toBe("(min_over_time(x[10m])\n)");
    const series = (...values: string[]) => ({ data: { result: [{ metric: { pod: "a" }, values: values.map((v, i) => [T0 / 1000 + i, v]) }] } });
    const last = (...values: string[]) => replay(o2({ rule: rule({}, { promql_multi_alert: true }), data: () => series(...values) }), { labels: { pod: "a" } }).then((r) => r.outcome);
    expect(await last("0", "1")).toBe("fires");
    // Neither does O2 compare these.
    for (const v of ["+Inf", "-Inf", "NaN"])
      for (const operator of [">", "<", "!="]) {
        const r = rule({}, { promql_multi_alert: true }, {}, { operator });
        expect(await replay(o2({ rule: r, data: () => series("0", v) }), { labels: { pod: "a" } })).toMatchObject({ outcome: "does_not_fire" });
      }
    expect(await last("1", "NaN")).toBe("does_not_fire");
  });

  it("sees a sample just before the evaluation's end", async () => {
    // Up 50 ms before the onset, down at the next scrape.
    const up = (t: number) => t >= ONSET - 50 && t < ONSET + 15_000;
    for (const period of [5, 10, 30]) {
      const data = (a: Asked) => {
        const values: [number, string][] = [];
        for (let t = Date.parse(a.start); t <= Date.parse(a.end); t += parseInt(a.step)) values.push([t / 1000, up(t) ? "1" : "0"]);
        return { data: { result: [{ metric: {}, values }] } };
      };
      expect(fired(await replay(o2({ rule: rule({}, { promql_multi_alert: true }, { period }), data })))).toEqual([false, true, false]);
    }
  });

  it("does not replay for labels that could not be stored as they were", async () => {
    for (const labels of [{ pod: "a\ufffdb" }, { "a\ufffd": "b" }]) {
      const x = o2();
      expect(await replay(x, { labels: labels as never })).toEqual({ outcome: "refused", refusals: [{ code: "labels", detail: expect.stringContaining("cannot be stored") }] });
      expect(x.asked).toEqual([]);
    }
  });

  it("redacts what it repeats of O2's answers, before cutting it", async () => {
    const secret = `ghp_${"aB3".repeat(12)}`;
    expect(await replay(o2({ rule: new Error(`401 for ${secret}`) }))).toEqual({ outcome: "down", error: "the rule was not read: 401 for [REDACTED]" });
    // The rule is asked for as it is, and kept redacted.
    const token = "ab12".repeat(3);
    const x = o2({ rule: rule({}, { promql: `x{token="${token}"}` }) });
    expect(await replay(x)).toMatchObject({ settings: { promql: 'x{token="[REDACTED]"}' } });
    expect(x.asked[0]!.query).toContain(token);
    // The cut would leave too little of it to be recognised.
    const got = readRule(rule({ [`${"x".repeat(88)} ${secret}`]: 1 }, { type: `${"x".repeat(38)} ${secret}` }));
    expect("refusals" in got && got.refusals).toHaveLength(2);
    expect(JSON.stringify(got)).not.toContain("ghp_");
  });

  it("asks for the firing's group only", async () => {
    const x = o2({ data: () => ({ data: { result: [] } }) });
    await replay(x, { labels: { pod: 'a"b' } });
    expect(x.asked[0]!.query).toBe('max((((((min_over_time(x[10m])\n) < Inf > -Inf\n) and on (pod) label_replace(vector(1), "pod", "a\\"b", "", "")) >= -Inf) > bool 0))');
    const multi = o2({ rule: rule({}, { promql_multi_alert: true }), data: () => ({ data: { result: [] } }) });
    await replay(multi, { labels: { pod: "a" } });
    expect(multi.asked[0]!.query).toBe('((min_over_time(x[10m])\n) and on (pod) label_replace(vector(1), "pod", "a", "", ""))');
    expect(await replay(o2(), { labels: { "a b": "x" } })).toMatchObject({ outcome: "refused", refusals: [{ code: "labels" }] });
    // Another series' firing would pass for this one's.
    const other = { data: { result: [{ metric: { pod: "b" }, values: [[1, "1"]] }] } };
    expect(await replay(o2({ rule: rule({}, { promql_multi_alert: true }), data: () => other }))).toMatchObject({ outcome: "refused", refusals: [{ code: "labels" }] });
  });

  it("does not take O2 being down, or half an answer, for a rule that does not fire", async () => {
    expect(await replay(o2({ rule: new Error("timeout") }))).toEqual({ outcome: "down", error: "the rule was not read: timeout" });
    const x = o2();
    // The check that would fire is the one that fails.
    const broken = o2({ data: (a, n) => (n >= 2 ? new Error("503") : x.evaluate(a)) });
    expect(await replay(broken)).toEqual({ outcome: "down", error: "503" });
    const none = { status: "success", data: { result: [] } };
    expect(await replay(o2({ data: () => ({ ...none, warnings: ["a node did not answer"] }) }))).toMatchObject({ outcome: "down", error: expect.stringContaining("part of the data") });
    expect(await replay(o2({ data: () => ({ status: "error", error: "busy" }) }))).toMatchObject({ outcome: "down" });
    expect(await replay({ asked: [], hub: { tools: () => [], guard: guard() } } as never)).toMatchObject({ outcome: "down", error: expect.stringContaining("not available") });
    // One check that fires is enough.
    expect(await replay(o2({ data: (a, n) => (n === 1 ? new Error("503") : x.evaluate(a)) }))).toMatchObject({ outcome: "fires" });
  });

  it("refuses at once what the guard would refuse again, or has cut", async () => {
    const cut = await replay(o2({ rule: rule({ description: "x".repeat(20_000) }) }));
    expect(cut).toEqual({ outcome: "refused", refusals: [{ code: "cut", detail: expect.stringContaining("the rule is too long") }] });
    const points = await replay(o2({ guard: guard({ promMaxPoints: 100 }) }));
    expect(points).toMatchObject({ outcome: "refused", refusals: [{ code: "guard", detail: expect.stringContaining("points per series") }] });
    expect(await replay(o2(), { alertId: "../x" })).toMatchObject({ outcome: "refused", refusals: [{ code: "alert_id" }] });
    expect(await replay(o2({ rule: rule({ pending_period_sec: 60 }) }))).toEqual({ outcome: "refused", refusals: [{ code: "pending_period", detail: "pending_period_sec" }] });
  });

  // As O2 v1.3.0's MCP server passes on its API's errors: 400 for every range query that fails.
  const bad = (error: string) => `Error 400: ${JSON.stringify({ status: "error", errorType: "bad_data", error, trace_id: "t" })}`;

  it.each([
    ["a scalar expression", bad("comparisons between scalars must use BOOL modifier")],
    ["a scalar expression with a group", bad("set operator 'and' not allowed in binary scalar expression")],
    ["too many points", bad("too many points per series must be returned on the given, you can change the limit by ZO_METRICS_MAX_POINTS_PER_SERIES")],
    ["an unknown function", bad("unknown function with name 'f'")],
    ["another 4xx", "Error 422: no"],
  ])("refuses a query that O2 rejects for good: %s", async (_what, text) => {
    const got = await replay(o2({ data: () => new ToolError(text) }));
    expect(got).toMatchObject({ outcome: "refused", refusals: [{ code: "o2_rejected", detail: `a query's answer: ${text}`.slice(0, 317) }] });
  });

  it.each([
    ["a search timeout, which is a 400 too", bad("promql->search: search timeout")],
    ["no querier", bad("no querier node found")],
    ["an error that quotes the query", bad("node failed on: comparisons between scalars")],
    ["a request timeout", "Error 408: slow"],
    ["a rate limit", "Error 429: slow down"],
    ["a refused sign-in", "Error 401: Unauthorized"],
    ["no access", "Error 403: Forbidden"],
    ["a 5xx", "Error 503: busy"],
    ["no status", "Tool execution failed: the request timed out"],
  ])("tries again after %s", async (_what, text) => {
    expect(await replay(o2({ data: () => new ToolError(text) }))).toEqual({ outcome: "down", error: text });
  });

  it("refuses a rule that O2 no longer has, and tries again when its read fails", async () => {
    expect(await replay(o2({ rule: new ToolError('Error 404: {"code":404,"message":"alert a1 not found"}') }))).toMatchObject({
      outcome: "refused",
      refusals: [{ code: "o2_rejected", detail: expect.stringContaining("the rule: Error 404") }],
    });
    expect(await replay(o2({ rule: new ToolError("Error 500: db") }))).toEqual({ outcome: "down", error: "the rule was not read: Error 500: db" });
    // The status of the MCP endpoint itself, as src/mcp/hub.ts words it.
    expect(await replay(o2({ rule: new Error("Data source o2 answered HTTP 413: too large. Do not send the same call again") }))).toMatchObject({ outcome: "refused" });
    expect(await replay(o2({ rule: new Error("Data source o2 answered HTTP 400: no session. Do not send the same call again") }))).toMatchObject({ outcome: "down" });
  });

  it("reads a hostile error in linear time", async () => {
    const started = performance.now();
    await replay(o2({ data: () => new ToolError(`Error 400: ${'"error": '.repeat(100_000)}${" ".repeat(500_000)}`), guard: guard({}, 5_000_000) }));
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("replays a scalar expression with one alert per series, as O2 does", async () => {
    const x = o2({ rule: rule({}, { promql: "scalar(up)", promql_multi_alert: true }), data: () => ({ data: { result: [{ metric: {}, values: [[1, "1"]] }] } }) });
    expect(await replay(x)).toMatchObject({ outcome: "fires" });
    expect(x.asked[0]!.query).toBe("(scalar(up)\n)");
  });

  it("waits for the last check's time when the others are silent", async () => {
    const early = { onset: new Date(T0 - 2 * MIN) };
    expect(await replay(o2(), early, T0)).toEqual({ outcome: "early", until: new Date(T0 + 3 * MIN) });
    expect(await replay(o2(), early, T0 + 3 * MIN)).toMatchObject({ outcome: "fires" });
    expect(await replay(o2(), {}, ONSET)).toMatchObject({ outcome: "fires" });
  });
});
