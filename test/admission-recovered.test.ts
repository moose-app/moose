import { readFileSync } from "node:fs";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { describe, expect, it, vi } from "vitest";
import { createDecide } from "../src/admission/decide.js";
import { createAdmission } from "../src/admission/handler.js";
import type { LiveQueries, LiveQuery, Series } from "../src/mcp/promql.js";
import { AdmissionMetrics } from "../src/admission/metrics.js";
import { AdmissionRequest } from "../src/admission/schema.js";
import { RedisAdmissionState } from "../src/admission/state.js";
import { loadConfig } from "../src/config/index.js";
import { startTelemetry } from "../src/telemetry/index.js";

const exporter = new InMemorySpanExporter();
const telemetry = startTelemetry({ exporter })!;

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_JOB_KEY: "j", O2_ADMISSION_KEY: "a", LLM_MODEL: "m1" };
const cfgOf = (admission: string) =>
  loadConfig({ ...base, MOOSE_CONFIG: "f" }, () => `jobsApi: { enabled: true, callers: { job: { keyFromEnv: MOOSE_JOB_KEY } } }\nadmission: { enabled: true${admission ? `, ${admission}` : ""} }\n`)
    .admission;
const log = { info: () => {}, warn: () => {} } as never;
const history = { flappingGroups: async () => undefined, firingOnCluster: async () => undefined } as never;

const on = "checks: { recovered: { enabled: true } }, policy: { holdout: { ratio: 0 } }";
const PROMQL = "queue_depth";
/** A series still there gives its current value; one gone within 60 min counts only if it breached. */
const statement = (b: string) => `max(${b} or (max_over_time(${b}[60m:1m]) > 0))`;
const cycles = (b: string) => `max(resets(${b}[60m:1m]))`;

const points = (...values: string[]): Series[] => [{ metric: {}, values: values.map((v, i) => [i, v]) }];

const request = (edit: (r: AdmissionRequest) => void = () => {}): AdmissionRequest => {
  const r = AdmissionRequest.parse(JSON.parse(readFileSync(new URL("./fixtures/admission/single-admit.request.json", import.meta.url), "utf8")));
  const out: AdmissionRequest = {
    ...r,
    alert: { ...r.alert, name: "Rule", priority: 3, promql: PROMQL, threshold: { operator: ">", value: 10 } },
    groups: [{ ...r.groups[0]!, labels: {}, value: 20 }],
  };
  edit(out);
  return out;
};

function build(answer: (promql: string) => Series[] | undefined = () => points("0", "0"), admission = on, now?: () => number) {
  const cfg = cfgOf(admission);
  const queries: LiveQuery[] = [];
  const options: { budgetMs: number; limit?: number }[] = [];
  const live: LiveQueries = {
    run: async (_req, qs, o) => {
      queries.push(...qs);
      options.push(o);
      return new Map(qs.map((q) => [q.id, answer(q.promql)]));
    },
  };
  const onTripwire = vi.fn();
  const decide = createDecide({ cfg, history, state: new RedisAdmissionState(undefined, log), live, log, onTripwire, ...(now && { now }) });
  const handle = createAdmission({ cfg, metrics: new AdmissionMetrics(), log, decide });
  return {
    onTripwire,
    queries,
    options,
    ask: async (req: AdmissionRequest) => {
      exporter.reset();
      const out = await handle(async () => req);
      await telemetry.flush();
      const events = exporter
        .getFinishedSpans()
        .flatMap((s) => s.events)
        .filter((e) => e.name === "admission.evidence");
      return { results: out.results, evidence: events.map((e) => String(e.attributes?.evidence)).join(" ") };
    },
  };
}

describe("recovered check", () => {
  it.each([
    [">", ">", 20],
    [">=", ">=", 10],
    ["<", "<", 5],
    ["<=", "<=", 10],
    ["=", "==", 10],
    ["==", "==", 10],
    ["!=", "!=", 11],
  ])("operator %s: recovered when no series is past the threshold, not when one is", async (operator, promop, value) => {
    const req = request((r) => {
      r.alert.threshold = { operator, value: 10 };
      r.groups[0]!.value = value;
    });
    const back = build();
    const out = await back.ask(req);
    const b = `(((queue_depth\n) >= -Inf) ${promop} bool 10)`;
    expect(back.queries.map((q) => q.promql)).toEqual([statement(b), cycles(b)]);
    expect(out.results[0]).toMatchObject({ verdict: "suppress", reason: "recovered", source: "check", note: "The value is back within the threshold." });
    expect(out.evidence).toContain("recovered=true");

    const still = await build(() => points("0", "1")).ask(req);
    expect(still.results[0]).toMatchObject({ verdict: "admit", reason: "none" });
    expect(still.evidence).toContain("recovered=false");
  });

  it("uses checks.queryTimeoutMs and no statement limit", async () => {
    const t = build(undefined, `checks: { queryTimeoutMs: 123, recovered: { enabled: true } }`);
    await t.ask(request());
    expect(t.options).toEqual([expect.objectContaining({ budgetMs: 123 })]);
    expect(t.options[0]!.limit).toBeUndefined();
  });

  it("takes the group's threshold over the alert's", async () => {
    const t = build();
    await t.ask(request((r) => void (r.groups[0]!.threshold = { operator: ">=", value: 3 })));
    expect(t.queries[0]!.promql).toContain(">= bool 3)");
  });

  it.each<[string, string, (r: AdmissionRequest) => void]>([
    ["no promql", "noquery", (r) => void delete r.alert.promql],
    ["a label name that cannot be written in a query", "noquery", (r) => void (r.groups[0]!.labels = { "a)b": "x" })],
    ["no threshold", "threshold", (r) => void delete r.alert.threshold],
    ["another operator", "threshold", (r) => void (r.alert.threshold = { operator: "contains", value: 1 })],
    ["no value", "value", (r) => void (r.groups[0]!.value = null)],
    ["a value not past the threshold", "value", (r) => void (r.groups[0]!.value = 10)],
    ["more than 30 groups", "groups", (r) => void (r.groups = Array.from({ length: 31 }, (_, i) => ({ ...r.groups[0]!, group_key: `g${i}` })))],
  ])("does not judge with %s", async (_name, why, edit) => {
    const t = build();
    const out = await t.ask(request(edit));
    expect(t.queries).toEqual([]);
    expect(out.results[0]).toMatchObject({ verdict: "admit", reason: "none" });
    expect(out.evidence).toContain(`recovered=skipped:${why}`);
  });

  it.each<[string, Series[] | undefined]>([
    ["a failed or late query", undefined],
    ["no series", []],
    ["no points", points()],
    ["a point that is not a number", points("0", "NaN")],
  ])("does not read %s as recovered", async (_name, series) => {
    const out = await build(() => series).ask(request());
    expect(out.results[0]).toMatchObject({ verdict: "admit", reason: "none" });
    expect(out.evidence).toContain("recovered=skipped:nodata");
  });

  it.each<[string, Series[] | undefined, string, string]>([
    ["no recovery", points("0"), "suppress", "true"],
    ["one recovery", points("1"), "suppress", "true"],
    ["two recoveries", points("2"), "admit", "skipped:cycles"],
    ["two recoveries at any point", points("0", "2", "1"), "admit", "skipped:cycles"],
    ["a failed count query", undefined, "admit", "skipped:nodata"],
    ["no count", [], "admit", "skipped:nodata"],
    ["a count that is not a number", points("NaN"), "admit", "skipped:nodata"],
  ])("with the value back and %s", async (_name, count, verdict, evidence) => {
    const t = build((q) => (q.startsWith("max(resets(") ? count : points("0")));
    const out = await t.ask(request());
    expect(out.results[0]).toMatchObject({ verdict });
    expect(out.evidence).toContain(`recovered=${evidence}`);
    expect(t.options).toHaveLength(1);
  });

  it("narrows the rule to the group's series, label values escaped", async () => {
    const t = build();
    await t.ask(request((r) => void (r.groups[0]!.labels = { job: "node", path: 'a"b\\c$1' })));
    const b = `((((queue_depth\n) and on (job, path) label_replace(label_replace(vector(1), "job", "node", "", ""), "path", "a\\"b\\\\c$$1", "", "")) >= -Inf) > bool 10)`;
    expect(t.queries.map((q) => q.promql)).toEqual([statement(b), cycles(b)]);
  });

  it("judges each group on its own", async () => {
    const t = build((q) => points(q.includes('"a"') ? "0" : "1"));
    const out = await t.ask(
      request((r) => {
        r.groups = ["a", "b"].map((job) => ({ ...r.groups[0]!, group_key: job, labels: { job } }));
      }),
    );
    expect(out.results.map((r) => [r.group_key, r.verdict, r.reason])).toEqual([
      ["a", "suppress", "recovered"],
      ["b", "admit", "none"],
    ]);
  });

  it("is judged again on the next ask, not read from the cache", async () => {
    let now = "0";
    const t = build(() => points(now));
    expect((await t.ask(request())).results[0]).toMatchObject({ verdict: "suppress", reason: "recovered" });
    now = "1";
    expect((await t.ask(request())).results[0]).toMatchObject({ verdict: "admit", reason: "none" });
    expect(t.queries).toHaveLength(4);
  });

  it("is off by default and then asks nothing", async () => {
    const t = build(undefined, "");
    expect((await t.ask(request())).results[0]).toMatchObject({ verdict: "admit", reason: "none" });
    expect(t.queries).toEqual([]);
    expect(cfgOf("").policy.suppressReasons).toContain("recovered");
    expect(cfgOf("").policy.p1.suppressReasons).not.toContain("recovered");
  });

  it("only annotates when suppressReasons leaves it out", async () => {
    const out = await build(undefined, `${on.replace("policy: {", "policy: { suppressReasons: [flapping],")}`).ask(request());
    expect(out.results[0]).toMatchObject({ verdict: "annotate", reason: "recovered" });
  });

  describe("tripwire", () => {
    const tripping = `checks: { recovered: { enabled: true } }, policy: { holdout: { ratio: 0 }, tripwire: { windowSec: 600, minSamples: 3 } }`;
    const group = (job: string) => request((r) => void (r.groups[0]!.labels = { job }));

    it("counts a group once however often it is asked about", async () => {
      const t = build(undefined, tripping);
      for (let i = 0; i < 6; i++) expect((await t.ask(group("a"))).results[0]).toMatchObject({ verdict: "suppress", reason: "recovered" });
      expect(t.onTripwire).not.toHaveBeenCalled();
    });

    it("still opens when many groups are held back", async () => {
      const t = build(undefined, tripping);
      for (const job of ["a", "b", "c"]) await t.ask(group(job));
      expect(t.onTripwire).toHaveBeenCalledTimes(1);
    });

    it("counts the group again after the window", async () => {
      let at = Date.now();
      const t = build(undefined, tripping.replace("minSamples: 3", "minSamples: 2"), () => at);
      await t.ask(group("a"));
      at += 601_000;
      await t.ask(group("a"));
      expect(t.onTripwire).not.toHaveBeenCalled();
      await t.ask(group("b"));
      expect(t.onTripwire).toHaveBeenCalledTimes(1);
    });
  });
});
