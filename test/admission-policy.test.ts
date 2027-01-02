import { describe, expect, it } from "vitest";
import { decideByPolicy, deferWindowSec, type Hit, type PolicyState } from "../src/admission/policy.js";
import { loadConfig } from "../src/config/index.js";

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_JOB_KEY: "j", O2_ADMISSION_KEY: "a" };
const policyFor = (policy = "{}") =>
  loadConfig({ ...base, MOOSE_CONFIG: "f" }, () => `jobsApi: { enabled: true, callers: { job: { keyFromEnv: MOOSE_JOB_KEY } } }\nadmission: { enabled: true, policy: ${policy} }\n`).admission.policy;

const NOW = 1_000_000_000;
const state = (s: Partial<PolicyState> = {}): PolicyState => ({ now: NOW, released: false, off: false, tripwire: false, storm: false, firstAskedAt: NOW, ...s });
const hit = (reason: Hit["reason"], source: Hit["source"] = "check"): Hit => ({ reason, note: `n-${reason}`, source });
const alert = (priority: number | null = 3, name = "Rule", frequency_sec = 60) => ({ name, priority, frequency_sec });

describe("policy: reasons", () => {
  const reasons = ["flapping", "collection_down", "known_case", "duplicate"] as const;
  for (const r of reasons) {
    it(`${r}: suppress when allowed, annotate when not`, () => {
      const h = hit(r, r === "known_case" ? "case" : "check");
      expect(decideByPolicy({ hits: [h], alert: alert(), cfg: policyFor(), state: state() })).toMatchObject({ verdict: "suppress", reason: r, source: h.source });
      const others = reasons.filter((x) => x !== r);
      expect(decideByPolicy({ hits: [h], alert: alert(), cfg: policyFor(`{ suppressReasons: [${others.join(", ")}] }`), state: state() })).toMatchObject({
        verdict: "annotate",
        reason: r,
        note: `n-${r}`,
      });
    });
  }
  it("admits without hits", () => {
    expect(decideByPolicy({ hits: [], alert: alert(), cfg: policyFor(), state: state() })).toEqual({ verdict: "admit", reason: "none", source: "default" });
  });
});

describe("policy: priority 1", () => {
  const p1 = (hits: Hit[], alerts: string[]) => decideByPolicy({ hits, alert: alert(1), cfg: policyFor(`{ p1: { alerts: [${alerts.join(", ")}] } }`), state: state() });
  for (const [r, allowedByP1] of [
    ["known_case", true],
    ["flapping", false],
  ] as const) {
    for (const listed of [true, false]) {
      it(`${r}, rule ${listed ? "in" : "not in"} p1.alerts`, () => {
        const out = p1([hit(r)], listed ? ["Rule"] : []);
        expect(out.verdict).toBe(listed && allowedByP1 ? "suppress" : "annotate");
      });
    }
  }
});

describe("policy: markers", () => {
  const cfg = () => policyFor();
  it("released admits with reason released", () => {
    expect(decideByPolicy({ hits: [hit("flapping")], alert: alert(), cfg: cfg(), state: state({ released: true }) })).toMatchObject({ verdict: "admit", reason: "released" });
  });
  it("off and rules.<name>.suppress false do not suppress", () => {
    expect(decideByPolicy({ hits: [hit("flapping")], alert: alert(), cfg: cfg(), state: state({ off: true }) })).toMatchObject({ verdict: "annotate" });
    expect(decideByPolicy({ hits: [hit("flapping")], alert: alert(), cfg: policyFor("{ rules: { Rule: { suppress: false } } }"), state: state() })).toMatchObject({ verdict: "annotate" });
  });
  it("tripwire admits everything", () => {
    expect(decideByPolicy({ hits: [hit("flapping")], alert: alert(), cfg: cfg(), state: state({ tripwire: true }) })).toMatchObject({ verdict: "admit" });
  });
  it("a storm turns suppress into annotate and stops defer", () => {
    expect(decideByPolicy({ hits: [hit("flapping")], alert: alert(), cfg: cfg(), state: state({ storm: true }) })).toMatchObject({ verdict: "annotate" });
    expect(decideByPolicy({ hits: [], alert: alert(), cfg: policyFor("{ defer: { enabled: true } }"), state: state({ storm: true }) })).toMatchObject({ verdict: "admit" });
  });
});

describe("policy: defer", () => {
  const cfg = policyFor("{ defer: { enabled: true, sec: 300, p1Sec: 120, maxSec: 900 } }");
  const at = (secAgo: number, a = alert()) => decideByPolicy({ hits: [], alert: a, cfg, state: state({ firstAskedAt: NOW - secAgo * 1000 }) });
  it("first ask and inside the window suppress as deferred", () => {
    expect(at(0)).toMatchObject({ verdict: "suppress", reason: "deferred", source: "policy" });
    expect(at(299)).toMatchObject({ verdict: "suppress", reason: "deferred" });
  });
  it("after the window annotates", () => {
    expect(at(300)).toMatchObject({ verdict: "annotate", reason: "deferred", note: "Deferred 5 min" });
  });
  it("window: p1Sec for P1, at least frequency + 60, at most maxSec", () => {
    expect(deferWindowSec(cfg.defer, true, 60)).toBe(120);
    expect(deferWindowSec(cfg.defer, false, 600)).toBe(660);
    expect(deferWindowSec(cfg.defer, false, 5000)).toBe(900);
  });
  it("P1 is deferred only when deferred is allowed for P1 and the rule is listed", () => {
    expect(at(0, alert(1))).toMatchObject({ verdict: "admit" });
    const p1 = policyFor("{ defer: { enabled: true }, p1: { suppressReasons: [deferred], alerts: [Rule] } }");
    expect(decideByPolicy({ hits: [], alert: alert(1), cfg: p1, state: state({ firstAskedAt: NOW - 119_000 }) })).toMatchObject({ verdict: "suppress", reason: "deferred" });
    expect(decideByPolicy({ hits: [], alert: alert(1), cfg: p1, state: state({ firstAskedAt: NOW - 120_000 }) })).toMatchObject({ verdict: "annotate", reason: "deferred" });
  });
  it("a rule overrides the window", () => {
    const c = policyFor("{ defer: { enabled: true }, rules: { Rule: { defer: { sec: 600 } } } }");
    expect(decideByPolicy({ hits: [], alert: alert(), cfg: c, state: state({ firstAskedAt: NOW - 500_000 }) })).toMatchObject({ verdict: "suppress", reason: "deferred" });
  });
  it("is off by default", () => {
    expect(decideByPolicy({ hits: [], alert: alert(), cfg: policyFor(), state: state() })).toMatchObject({ verdict: "admit" });
  });
});
