import { readFileSync } from "node:fs";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { describe, expect, it, vi } from "vitest";
import { createDecide } from "../src/admission/decide.js";
import { createAdmission } from "../src/admission/handler.js";
import { AdmissionMetrics } from "../src/admission/metrics.js";
import { labelsSig } from "../src/admission/history.js";
import { AdmissionRequest } from "../src/admission/schema.js";
import { RedisAdmissionState } from "../src/admission/state.js";
import { loadConfig } from "../src/config/index.js";
import { PiLlmClient } from "../src/llm/client.js";
import { createLlmModels } from "../src/llm/models.js";
import { startTelemetry } from "../src/telemetry/index.js";

const exporter = new InMemorySpanExporter();
const telemetry = startTelemetry({ exporter })!;

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_JOB_KEY: "j", O2_ADMISSION_KEY: "a", LLM_MODEL: "m1" };
const cfgOf = (admission: string) =>
  loadConfig({ ...base, MOOSE_CONFIG: "f" }, () => `jobsApi: { enabled: true, callers: { job: { keyFromEnv: MOOSE_JOB_KEY } } }\nadmission: { enabled: true${admission ? `, ${admission}` : ""} }\n`);
const log = { info: () => {}, warn: () => {} } as never;
const history = { flappingGroups: async () => undefined, firingOnCluster: async () => undefined } as never;

const reply = (text: string) =>
  ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", model: "m1", usage: { input: 30, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 37 } }) as never;
const verdict = (assessment: string) => reply(JSON.stringify({ assessment, reason: "Looks like a known noisy exporter.", confidence: 0.8 }));

const request = (deadlineMs = 3000): AdmissionRequest => {
  const r = AdmissionRequest.parse(JSON.parse(readFileSync(new URL("./fixtures/admission/single-admit.request.json", import.meta.url), "utf8")));
  return { ...r, deadline_ms: deadlineMs, alert: { ...r.alert, name: "Rule", priority: 3 }, groups: [{ ...r.groups[0]!, labels: { cluster: "c1" } }] };
};

const model = "model: { enabled: true, minRemainingMs: 100 }, marginMs: 100";
const noHoldout = "policy: { holdout: { ratio: 0 } }";

function build(admission: string, complete: (signal: AbortSignal | undefined) => Promise<unknown>, extra: { history?: never; now?: () => number; policy?: never } = {}) {
  const cfg = cfgOf(admission.includes("model:") ? `marginMs: 100, ${admission}` : `${model}, ${admission}`);
  const { policy } = createLlmModels(cfg);
  const lease = { success: vi.fn(), failure: vi.fn(), release: vi.fn() };
  const step = policy.steps("gate")[0]!;
  const chat = vi.fn(async (_c: unknown, o: Record<string, unknown>) => complete(o.signal as AbortSignal | undefined));
  const llm = new PiLlmClient({ complete: chat as never, timeoutMs: 10_000, maxRetries: 1, sleep: async () => {}, policy: extra.policy ?? { pick: () => ({ step, lease }) } });
  const decide = createDecide({ cfg: cfg.admission, history: extra.history ?? history, state: new RedisAdmissionState(undefined, log), llm, log, ...(extra.now && { now: extra.now }) });
  const metrics = new AdmissionMetrics();
  const handle = createAdmission({ cfg: cfg.admission, metrics, log, decide });
  return { chat, lease, metrics, ask: (req: AdmissionRequest) => handle(async () => req) };
}

describe("admission model step", () => {
  it("config: off by default, 1500 ms of remaining time, no model-only suppress, 200 output tokens", () => {
    const c = cfgOf("").admission;
    expect(c.model).toEqual({
      enabled: false,
      minRemainingMs: 1500,
      maxGroupsPerRequest: 20,
      concurrency: 8,
      liveCheck: { enabled: false, queryBudgetMs: 5000, followUpBudgetMs: 3000, followUpMinRemainingMs: 5000 },
    });
    expect(c.policy.modelOnlySuppress).toBe(false);
    expect(loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y" }).llm.outputTokens.admission).toBe(200);
  });

  it("does not call the model when too little of the deadline is left", async () => {
    const cfg = cfgOf("marginMs: 100, model: { enabled: true, minRemainingMs: 1500 }");
    const chat = vi.fn(async () => ({ text: "", usage: { promptTokens: 0, completionTokens: 0 } }));
    const decide = createDecide({ cfg: cfg.admission, history, state: new RedisAdmissionState(undefined, log), llm: { chat }, log });
    const out = await createAdmission({ cfg: cfg.admission, metrics: new AdmissionMetrics(), log, decide })(async () => request(1000)); // budget 900 ms
    expect(chat).not.toHaveBeenCalled();
    expect(out.results[0]).toMatchObject({ verdict: "admit", reason: "none", source: "default" });
  });

  it("does not call the model when it is disabled", async () => {
    const cfg = cfgOf("");
    const chat = vi.fn(async () => ({ text: "", usage: { promptTokens: 0, completionTokens: 0 } }));
    const decide = createDecide({ cfg: cfg.admission, history, state: new RedisAdmissionState(undefined, log), llm: { chat }, log });
    const out = await createAdmission({ cfg: cfg.admission, metrics: new AdmissionMetrics(), log, decide })(async () => request());
    expect(chat).not.toHaveBeenCalled();
    expect(out.results[0]!.verdict).toBe("admit");
  });

  it("a model timeout answers inside the deadline from the earlier steps and leaves the breaker alone", async () => {
    const { ask, lease } = build("", (signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("The operation was aborted")))));
    const out = await ask(request(700)); // budget 600 ms; a call that ran to the deadline would be answered busy
    expect(out.results[0]).toMatchObject({ verdict: "admit", reason: "none", source: "default" });
    expect(lease.failure).not.toHaveBeenCalled();
    expect(lease.success).not.toHaveBeenCalled();
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("likely_false only annotates while policy.modelOnlySuppress is false", async () => {
    const { ask, chat } = build(noHoldout, async () => verdict("likely_false"));
    const out = await ask(request());
    expect(out.results[0]).toMatchObject({ verdict: "annotate", reason: "model", source: "model" });
    expect(out.results[0]!.note).toContain("known noisy exporter");
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it("likely_false suppresses with modelOnlySuppress, but never a priority 1 alert", async () => {
    const { ask } = build("policy: { modelOnlySuppress: true, holdout: { ratio: 0 } }", async () => verdict("likely_false"));
    expect((await ask(request())).results[0]).toMatchObject({ verdict: "suppress", reason: "model", source: "model" });
    const p1 = request();
    p1.alert.priority = 1;
    p1.alert.id = "other";
    expect((await ask(p1)).results[0]).toMatchObject({ verdict: "annotate", reason: "model" });
  });

  it("likely_real and unknown admit", async () => {
    for (const a of ["likely_real", "unknown"]) {
      const { ask } = build(noHoldout, async () => verdict(a));
      expect((await ask(request())).results[0]).toMatchObject({ verdict: "admit", reason: "none", source: "default" });
    }
  });

  it("a reply that is not valid JSON, or not the schema, reads as unknown", async () => {
    for (const text of ["not json at all", JSON.stringify({ assessment: "definitely_false", reason: "x", confidence: 1 }), JSON.stringify({ assessment: "likely_false" })]) {
      const { ask, chat } = build("policy: { modelOnlySuppress: true }", async () => reply(text));
      expect((await ask(request())).results[0]).toMatchObject({ verdict: "admit", reason: "none" });
      expect(chat).toHaveBeenCalled();
    }
  });

  it("an error from the model reads as unknown", async () => {
    const { ask } = build(noHoldout, async () => {
      throw new Error("400 bad request");
    });
    expect((await ask(request())).results[0]).toMatchObject({ verdict: "admit", reason: "none" });
  });

  it("is not asked when a known case already decides", async () => {
    const cfg = cfgOf(model);
    const chat = vi.fn(async () => ({ text: "", usage: { promptTokens: 0, completionTokens: 0 } }));
    const cases = [{ id: "k", status: "active" as const, match: { alert: "Rule", labels: { cluster: "c1" } }, note: "Known." }];
    const decide = createDecide({ cfg: cfg.admission, history, state: new RedisAdmissionState(undefined, log), llm: { chat }, cases, log });
    await createAdmission({ cfg: cfg.admission, metrics: new AdmissionMetrics(), log, decide })(async () => request());
    expect(chat).not.toHaveBeenCalled();
  });

  it("the model's conclusion is cached with the verdict: the next ask does not call the model", async () => {
    const { ask, chat } = build(noHoldout, async () => verdict("likely_false"));
    await ask(request());
    const second = await ask(request());
    expect(chat).toHaveBeenCalledTimes(1);
    expect(second.results[0]).toMatchObject({ verdict: "annotate", reason: "model", source: "cache" });
  });

  it("a model-driven annotate is not a suppress for the tripwire", async () => {
    const { ask } = build("policy: { tripwire: { minSamples: 2, maxSuppressRatio: 0.5 }, holdout: { ratio: 0 } }", async () => verdict("likely_false"));
    for (let i = 0; i < 4; i++) {
      const r = request();
      r.alert.id = `a${i}`;
      expect((await ask(r)).results[0]!.verdict).toBe("annotate");
    }
  });

  it("the prompt carries the alert, its priority, the threshold and the labels, cut", async () => {
    const seen: string[] = [];
    const cfg = cfgOf(model);
    const llm = {
      chat: async (m: { content: string }[]) => (
        seen.push(m.map((x) => x.content).join("\n")),
        { text: JSON.stringify({ assessment: "unknown", reason: "r", confidence: 0 }), usage: { promptTokens: 1, completionTokens: 1 } }
      ),
    };
    const decide = createDecide({ cfg: cfg.admission, history, state: new RedisAdmissionState(undefined, log), llm, log });
    const r = request();
    r.groups[0]!.labels = { cluster: "c1", long: "x".repeat(500) };
    await createAdmission({ cfg: cfg.admission, metrics: new AdmissionMetrics(), log, decide })(async () => r);
    expect(seen[0]).toContain("Rule");
    expect(seen[0]).toContain("priority");
    expect(seen[0]).toContain("cluster");
    expect(seen[0]).toContain("> 0");
    expect(seen[0]).not.toContain("x".repeat(200));
  });

  describe("model input", () => {
    const quiet = { flappingGroups: async () => new Map(), firingOnCluster: async () => 0 } as never;
    async function input(edit: (r: AdmissionRequest) => void, o: { history?: never; triage?: { reported: () => Promise<boolean> } } = {}) {
      const seen: string[] = [];
      const cfg = cfgOf(model);
      const llm = {
        chat: async (m: { content: string }[]) => (
          seen.push(m[1]!.content),
          { text: JSON.stringify({ assessment: "unknown", reason: "r", confidence: 0 }), usage: { promptTokens: 1, completionTokens: 1 } }
        ),
      };
      const decide = createDecide({ cfg: cfg.admission, history: o.history ?? quiet, state: new RedisAdmissionState(undefined, log), llm, log, ...(o.triage && { triage: o.triage }) });
      const r = request();
      edit(r);
      await createAdmission({ cfg: cfg.admission, metrics: new AdmissionMetrics(), log, decide })(async () => r);
      return seen[0]!;
    }
    const withGroup = (r: AdmissionRequest, g: Partial<AdmissionRequest["groups"][number]>) => void (r.groups[0] = { ...r.groups[0]!, ...g });

    it("gives the description, the condition with the current value, how long it fires, and the checks as sentences", async () => {
      const text = await input((r) => {
        r.alert.description = "Case is open.";
        r.alert.threshold = { operator: ">", value: 0 };
        r.evaluation.end_time = 1796956140000000;
        withGroup(r, { value: 1, firing_started_at: 1796956140000000 - 24 * 3600 * 1e6 });
      });
      expect(text).toBe(
        [
          "alert: Rule",
          "description: Case is open.",
          "priority: 3",
          "condition: value > 0, current value 1",
          "firing for: 24 h",
          "labels: cluster=c1",
          "checks: fewer than 3 recoveries in the last 6 h; no collection alert fired on this cluster in the last 10 min",
        ].join("\n"),
      );
    });

    it("a group with some recoveries below the threshold still reads as fewer than the threshold, and is not a hit", async () => {
      const history = { flappingGroups: async () => new Map([[labelsSig({ cluster: "c1" }), 4]]), firingOnCluster: async () => 0 } as never;
      expect(await input(() => {}, { history })).toContain("fewer than 3 recoveries in the last 6 h");
    });

    it("leaves out the description, the value and the duration when they are missing", async () => {
      const text = await input((r) => {
        delete r.alert.description;
        delete r.alert.threshold;
        withGroup(r, { value: null, firing_started_at: null });
      });
      expect(text).not.toMatch(/description|condition|firing for/);
    });

    it("writes the group's threshold in the condition when it has one", async () => {
      const text = await input((r) => ((r.alert.threshold = { operator: ">", value: 9 }), withGroup(r, { value: 1, threshold: { operator: ">=", value: 0.5 } })));
      expect(text).toContain("condition: value >= 0.5, current value 1");
    });

    it("writes the condition with the value alone, or the threshold alone", async () => {
      expect(await input((r) => (delete r.alert.threshold, withGroup(r, { value: 2.5 })))).toContain("condition: current value 2.5");
      expect(await input((r) => ((r.alert.threshold = { operator: ">", value: 0 }), withGroup(r, { value: null })))).toContain("condition: value > 0\n");
    });

    it("collapses whitespace in the description and cuts a long one", async () => {
      const text = await input((r) => void (r.alert.description = "line one\n\n  line two\tend"));
      expect(text).toContain("description: line one line two end\n");
      const long = await input((r) => void (r.alert.description = "d".repeat(2000)));
      expect(long).not.toContain("d".repeat(1100));
    });

    it("writes short durations in minutes", async () => {
      const text = await input((r) => {
        r.evaluation.end_time = 1796956140000000;
        withGroup(r, { firing_started_at: 1796956140000000 - 5 * 60 * 1e6 });
      });
      expect(text).toContain("firing for: 5 min");
    });

    it("does not give the reported state, and writes no checks line without evidence", async () => {
      const unreported = await input(() => {}, { triage: { reported: async () => false } });
      expect(unreported).not.toContain("reported");
      const none = await input(() => {}, { history: { flappingGroups: async () => undefined, firingOnCluster: async () => undefined } as never });
      expect(none).not.toMatch(/checks|no evidence/);
    });

    it("the system prompt says what a false alarm is and what is no sign of one", async () => {
      const seen: string[] = [];
      const cfg = cfgOf(model);
      const llm = {
        chat: async (m: { content: string }[]) => (
          seen.push(m[0]!.content),
          { text: JSON.stringify({ assessment: "unknown", reason: "r", confidence: 0 }), usage: { promptTokens: 1, completionTokens: 1 } }
        ),
      };
      const decide = createDecide({ cfg: cfg.admission, history: quiet, state: new RedisAdmissionState(undefined, log), llm, log });
      await createAdmission({ cfg: cfg.admission, metrics: new AdmissionMetrics(), log, decide })(async () => request());
      expect(seen[0]).toMatch(/does not exist/);
      expect(seen[0]).toMatch(/environment.*not evidence/i);
      expect(seen[0]).toMatch(/unless the facts show that the data is wrong/);
      expect(seen[0]).toMatch(/never answer "likely_false"/);
    });
  });

  it("the chat span is a child of the admission root span", async () => {
    exporter.reset();
    const { ask } = build(noHoldout, async () => verdict("unknown"));
    await ask(request());
    await telemetry.flush();
    const spans = exporter.getFinishedSpans();
    const chat = spans.find((s) => s.name === "chat m1")!;
    expect(chat).toBeDefined();
    const parent = spans.find((s) => s.spanContext().spanId === chat.parentSpanContext?.spanId);
    expect(parent?.name).toBe("invoke_agent admission");
    expect(parent?.attributes["gen_ai.agent.name"]).toBe("admission");
    expect(chat.attributes).toMatchObject({ "moose.llm.purpose": "admission", "moose.llm.chain": "gate" });
  });

  it("reads the clock again after the checks: a slow check leaves too little time for the model", async () => {
    let skew = 0;
    const slow = { flappingGroups: async () => ((skew += 800), undefined), firingOnCluster: async () => undefined } as never;
    const { ask, chat } = build("model: { enabled: true, minRemainingMs: 1500 }", async () => verdict("likely_false"), { history: slow, now: () => Date.now() + skew });
    const out = await ask(request(2100)); // budget 2000 ms, 800 ms spent in the checks
    expect(chat).not.toHaveBeenCalled();
    expect(out.results[0]).toMatchObject({ verdict: "admit", reason: "none" });
  });

  it("cuts the call off before the deadline by the time the checks took", async () => {
    let skew = 0;
    const slow = { flappingGroups: async () => ((skew += 300), undefined), firingOnCluster: async () => undefined } as never;
    const { ask } = build("", (signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")))), { history: slow, now: () => Date.now() + skew });
    const started = performance.now();
    await ask(request(700)); // budget 600 ms: the call gets about 200 ms
    expect(performance.now() - started).toBeLessThan(400);
  });

  it("skips the model for a request with more groups than model.maxGroupsPerRequest, and says why", async () => {
    exporter.reset();
    const { ask, chat } = build("model: { enabled: true, minRemainingMs: 100, maxGroupsPerRequest: 1 }", async () => verdict("likely_false"));
    const r = request();
    r.groups = [r.groups[0]!, { ...r.groups[0]!, group_key: "g2", labels: { cluster: "c2" } }];
    const out = await ask(r);
    expect(chat).not.toHaveBeenCalled();
    expect(out.results.map((x) => x.verdict)).toEqual(["admit", "admit"]);
    await telemetry.flush();
    const events = exporter
      .getFinishedSpans()
      .flatMap((s) => s.events)
      .filter((e) => e.name === "admission.evidence");
    expect(events.map((e) => e.attributes?.evidence).join()).toContain("model=skipped:groups");
  });

  it("a group that gets no model slot before its deadline skips the model", async () => {
    const { ask, chat } = build("model: { enabled: true, minRemainingMs: 1500, concurrency: 1 }", () => new Promise((r) => setTimeout(() => r(verdict("likely_real")), 800)));
    const r = request(2100); // budget 2000 ms: a group waits at most 500 ms for a slot
    r.groups = [r.groups[0]!, { ...r.groups[0]!, group_key: "g2", labels: { cluster: "c2" } }];
    const out = await ask(r);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(out.results.map((x) => x.verdict)).toEqual(["admit", "admit"]);
  });

  it("answers degraded, uncached, when every model of the chain is unavailable", async () => {
    const { ModelUnavailableError } = await import("../src/llm/client.js");
    const { ask, chat, metrics } = build(noHoldout, async () => verdict("unknown"), { policy: { pick: () => undefined, steps: () => [] } as never });
    expect(chat).not.toHaveBeenCalled();
    const first = await ask(request());
    expect(first.results[0]).toMatchObject({ verdict: "admit", reason: "degraded", source: "default" });
    expect(metrics.render().join("\n")).toContain('moose_admission_shed_total{reason="degraded"} 1');
    const again = await ask(request());
    expect(again.results[0]).toMatchObject({ reason: "degraded", source: "default" }); // not served from the cache
    expect(ModelUnavailableError).toBeDefined();
  });

  it("config: model is not a suppressReasons entry; modelOnlySuppress is the one switch", () => {
    expect(() => cfgOf("policy: { suppressReasons: [flapping, model] }")).toThrow(/modelOnlySuppress/);
    expect(cfgOf("").admission.model).toMatchObject({ maxGroupsPerRequest: 20, concurrency: 8 });
  });

  it("does not ask the model while the policy holds the group back (defer)", async () => {
    exporter.reset();
    const { ask, chat } = build("policy: { defer: { enabled: true } }", async () => verdict("likely_false"));
    const out = await ask(request());
    expect(out.results[0]).toMatchObject({ verdict: "suppress", reason: "deferred" });
    expect(chat).not.toHaveBeenCalled();
    await telemetry.flush();
    const events = exporter
      .getFinishedSpans()
      .flatMap((s) => s.events)
      .filter((e) => e.name === "admission.evidence");
    expect(events.map((e) => e.attributes?.evidence).join()).toContain("model=skipped:defer");
  });
});
