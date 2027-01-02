import { readFileSync } from "node:fs";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { describe, expect, it } from "vitest";
import type { Case } from "../src/admission/cases.js";
import { createDecide } from "../src/admission/decide.js";
import { createAdmission } from "../src/admission/handler.js";
import { AdmissionMetrics } from "../src/admission/metrics.js";
import { holdout, inHoldout } from "../src/admission/policy.js";
import { AdmissionRequest } from "../src/admission/schema.js";
import { RedisAdmissionState } from "../src/admission/state.js";
import { loadConfig } from "../src/config/index.js";
import { startTelemetry } from "../src/telemetry/index.js";

const exporter = new InMemorySpanExporter();
const telemetry = startTelemetry({ exporter })!;

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_JOB_KEY: "j", O2_ADMISSION_KEY: "a" };
const cfgFor = (admission = "") =>
  loadConfig({ ...base, MOOSE_CONFIG: "f" }, () => `jobsApi: { enabled: true, callers: { job: { keyFromEnv: MOOSE_JOB_KEY } } }\nadmission: { enabled: true${admission ? `, ${admission}` : ""} }\n`)
    .admission;
const log = { info: () => {}, warn: () => {} } as never;
const single = () => AdmissionRequest.parse(JSON.parse(readFileSync(new URL("./fixtures/admission/single-admit.request.json", import.meta.url), "utf8")));

// A known case makes the policy suppress this request's group.
const request = (folder?: string): AdmissionRequest => {
  const r = single();
  return { ...r, alert: { ...r.alert, name: "Rule", ...(folder && { folder_id: folder }) }, groups: [{ ...r.groups[0]!, labels: { cluster: "c1" } }] };
};
const known: Case[] = [{ id: "k", status: "active", match: { alert: "Rule", labels: { cluster: "c1" } }, note: "Known noisy." }];
const history = { flaps: async () => undefined, firing: async () => undefined } as never;

function build(admission: string, ratio?: number) {
  const cfg = cfgFor(admission);
  const used = ratio === undefined ? cfg : { ...cfg, policy: { ...cfg.policy, holdout: { ratio } } };
  const decide = createDecide({ cfg: used, history, state: new RedisAdmissionState(undefined, log), cases: known, log, now: () => Date.parse("2026-12-01T12:00:00Z") });
  const metrics = new AdmissionMetrics();
  return { metrics, ask: (req: AdmissionRequest) => createAdmission({ cfg: used, metrics, log, decide })(async () => req) };
}

describe("holdout sampling", () => {
  it("config: default 0.02, range 0 to 0.05", () => {
    expect(cfgFor().policy.holdout.ratio).toBe(0.02);
    expect(cfgFor("policy: { holdout: { ratio: 0.05 } }").policy.holdout.ratio).toBe(0.05);
    expect(() => cfgFor("policy: { holdout: { ratio: 0.06 } }")).toThrow();
    expect(() => cfgFor("policy: { holdout: { ratio: -0.1 } }")).toThrow();
  });

  it("ratio 0 never samples, ratio 1 always does", () => {
    for (let i = 0; i < 200; i++) {
      expect(inHoldout(`fp${i}`, 0, 0)).toBe(false);
      expect(inHoldout(`fp${i}`, 0, 1)).toBe(true);
    }
  });

  it("is stable for a fingerprint on one UTC day and spread across fingerprints", () => {
    const day = Date.parse("2026-12-01T00:00:01Z");
    const late = Date.parse("2026-12-01T23:59:59Z");
    let hits = 0;
    for (let i = 0; i < 2000; i++) {
      const a = inHoldout(`fp${i}`, day, 0.05);
      expect(inHoldout(`fp${i}`, late, 0.05)).toBe(a);
      if (a) hits++;
    }
    expect(hits).toBeGreaterThan(50);
    expect(hits).toBeLessThan(150);
  });

  it("turns a sampled suppress into annotate: same reason, prefixed note, source holdout", () => {
    const d = holdout({ verdict: "suppress", reason: "flapping", note: "Flipped 9 times.", source: "check" }, "fp", 0, 1);
    expect(d).toEqual({ verdict: "annotate", reason: "flapping", note: "Would have been suppressed (holdout sample): Flipped 9 times.", source: "holdout" });
    const admit = { verdict: "admit", reason: "none", source: "default" } as const;
    expect(holdout(admit, "fp", 0, 1)).toBe(admit);
  });

  it("endpoint: sampled group is annotate/holdout, counted under source holdout, span event holdout true", async () => {
    exporter.reset();
    const { ask, metrics } = build("", 1);
    const out = await ask(request());
    expect(out.results[0]).toMatchObject({ verdict: "annotate", reason: "known_case", source: "holdout", note: "Would have been suppressed (holdout sample): Known noisy." });
    expect(metrics.render().join("\n")).toContain('moose_admission_decisions_total{verdict="annotate",source="holdout",mode="shadow"} 1');
    await telemetry.flush();
    const events = exporter
      .getFinishedSpans()
      .flatMap((s) => s.events)
      .filter((e) => e.name === "admission.result");
    expect(events[0]?.attributes).toMatchObject({ holdout: true, source: "holdout", id: out.results[0]!.id, firing_started_at: request().groups[0]!.firing_started_at });
  });

  it("endpoint: ratio 0 suppresses as before, no holdout attribute", async () => {
    exporter.reset();
    const { ask } = build("policy: { holdout: { ratio: 0 } }");
    const out = await ask(request());
    expect(out.results[0]).toMatchObject({ verdict: "suppress", reason: "known_case", source: "case" });
    await telemetry.flush();
    const events = exporter
      .getFinishedSpans()
      .flatMap((s) => s.events)
      .filter((e) => e.name === "admission.result");
    expect(events[0]?.attributes).not.toHaveProperty("holdout");
  });

  it("a cached sampled verdict stays source holdout", async () => {
    const { ask } = build("", 1);
    const req = request();
    await ask(req);
    expect((await ask(req)).results[0]).toMatchObject({ verdict: "annotate", source: "holdout" });
  });
});

describe("admission.result firing_started_at", () => {
  const event = async (ask: (r: AdmissionRequest) => Promise<unknown>, req: AdmissionRequest) => {
    await telemetry.flush();
    exporter.reset();
    await ask(req);
    await telemetry.flush();
    return exporter
      .getFinishedSpans()
      .flatMap((s) => s.events)
      .find((e) => e.name === "admission.result")!.attributes!;
  };
  const startedAt = request().groups[0]!.firing_started_at;

  it("is on suppress and admit events, without holdout", async () => {
    const { ask } = build("policy: { holdout: { ratio: 0 } }");
    for (const [req, verdict] of [
      [request(), "suppress"],
      [single(), "admit"],
    ] as const) {
      const attributes = await event(ask, req);
      expect(attributes).toMatchObject({ verdict, firing_started_at: startedAt });
      expect(attributes).not.toHaveProperty("holdout");
    }
  });

  it("has one event per group at the 500-group maximum", async () => {
    const { ask } = build("");
    const one = request();
    const req = { ...one, groups: Array.from({ length: 500 }, (_, i) => ({ ...one.groups[0]!, group_key: `g${i}`, labels: { cluster: "c1", node: `n${i}` } })) };
    await telemetry.flush();
    exporter.reset();
    await ask(AdmissionRequest.parse(req));
    await telemetry.flush();
    const events = exporter
      .getFinishedSpans()
      .flatMap((s) => s.events)
      .filter((e) => e.name === "admission.result");
    expect(new Set(events.map((e) => e.attributes!.group_key)).size).toBe(500);
  });

  it("is left out when the request has null", async () => {
    const { ask } = build("policy: { holdout: { ratio: 0 } }");
    const req = request();
    req.groups[0]!.firing_started_at = null;
    expect(await event(ask, req)).not.toHaveProperty("firing_started_at");
  });
});

describe("cached suppress", () => {
  it("is sampled when the ratio would now select it", async () => {
    const cfg = cfgFor();
    const mk = (ratio: number) =>
      createDecide({
        cfg: { ...cfg, policy: { ...cfg.policy, holdout: { ratio } } },
        history,
        state: new RedisAdmissionState(undefined, log),
        cases: known,
        log,
        now: () => Date.parse("2026-12-01T12:00:00Z"),
      });
    const first = mk(0);
    const second = mk(1);
    // One handler (one cache), whose override is the second decider's.
    const handle = createAdmission({ cfg, metrics: new AdmissionMetrics(), log, decide: first, override: second.override });
    const req = request();
    expect((await handle(async () => req)).results[0]).toMatchObject({ verdict: "suppress", source: "case" });
    expect((await handle(async () => req)).results[0]).toMatchObject({ verdict: "annotate", reason: "known_case", source: "holdout" });
  });
});

describe("scope.excludeFolderIds", () => {
  it("admits an excluded folder as out_of_scope even when policy would suppress", async () => {
    const { ask } = build("scope: { excludeFolderIds: [meta] }, policy: { holdout: { ratio: 0 } }");
    expect((await ask(request())).results[0]).toMatchObject({ verdict: "suppress" });
    expect((await ask(request("meta"))).results[0]).toMatchObject({ verdict: "admit", reason: "out_of_scope", source: "default" });
  });

  it("wins over folderIds", async () => {
    const { ask } = build("scope: { folderIds: [meta], excludeFolderIds: [meta] }");
    expect((await ask(request("meta"))).results[0]).toMatchObject({ verdict: "admit", reason: "out_of_scope" });
  });

  it("empty list has no effect and defaults to empty", async () => {
    expect(cfgFor().scope.excludeFolderIds).toEqual([]);
    const { ask } = build("policy: { holdout: { ratio: 0 } }");
    expect((await ask(request("meta"))).results[0]).toMatchObject({ verdict: "suppress" });
  });
});
