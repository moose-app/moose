import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createDecide } from "../src/admission/decide.js";
import { createAdmission } from "../src/admission/handler.js";
import type { Case } from "../src/admission/cases.js";
import type { LiveQueries } from "../src/admission/live.js";
import { AdmissionMetrics } from "../src/admission/metrics.js";
import { decideByPolicy, type Hit } from "../src/admission/policy.js";
import { AdmissionRequest } from "../src/admission/schema.js";
import { RedisAdmissionState } from "../src/admission/state.js";
import { loadConfig } from "../src/config/index.js";

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_JOB_KEY: "j", O2_ADMISSION_KEY: "a" };
const cfgOf = (policy = "", rest = "") =>
  loadConfig({ ...base, NEOTAGS_CONFIG: "f" }, () => `jobsApi: { enabled: true, callers: { job: { keyFromEnv: MOOSE_JOB_KEY } } }\nadmission: { enabled: true, policy: { holdout: { ratio: 0 }${policy && `, ${policy}`} }${rest && `, ${rest}`} }\n`).admission;
const log = { info: () => {}, warn: () => {} } as never;
const history = { flappingGroups: async () => undefined, firingOnCluster: async () => undefined } as never;

const NOW = 1_000_000_000;
const state = { now: NOW, released: false, off: false, tripwire: false, storm: false, firstAskedAt: NOW };
const known: Hit = { reason: "known_case", note: "n", source: "case" };
const decideFor = (policy: string, priority: number | null, o: { name?: string; folder?: string; hits?: Hit[] } = {}) =>
  decideByPolicy({ hits: o.hits ?? [known], alert: { name: o.name ?? "Rule", priority, frequency_sec: 60, folder_id: o.folder ?? "f1" }, cfg: cfgOf(policy).policy, state });

const ALL_P1 = 'p1: { alerts: ["*"] }';

describe("policy.suppressPriorities", () => {
  it("defaults to empty, takes 1 to 5", () => {
    expect(cfgOf().policy.suppressPriorities).toEqual([]);
    expect(cfgOf().policy.annotateOnlyFolderIds).toEqual([]);
    for (const bad of ["0", "6", "1.5"]) expect(() => cfgOf(`suppressPriorities: [${bad}]`)).toThrow();
  });

  it("empty: P2, P3 and no priority may be suppressed, P1 needs its rule listed", () => {
    for (const p of [2, 3, null]) expect(decideFor("", p).verdict).toBe("suppress");
    expect(decideFor("", 1).verdict).toBe("annotate");
  });

  it("[1]: only P1 is suppressed or held back; the rest is annotated or admitted", () => {
    const policy = `suppressPriorities: [1], ${ALL_P1}`;
    expect(decideFor(policy, 1).verdict).toBe("suppress");
    const defer = `${policy.replace(ALL_P1, 'p1: { alerts: ["*"], suppressReasons: [known_case, deferred] }')}, defer: { enabled: true }`;
    expect(decideFor(defer, 1, { hits: [] })).toMatchObject({ verdict: "suppress", reason: "deferred" });
    for (const p of [2, 3, null]) {
      expect(decideFor(defer, p)).toMatchObject({ verdict: "annotate", reason: "known_case" });
      expect(decideFor(defer, p, { hits: [] })).toMatchObject({ verdict: "admit", reason: "none" });
    }
  });
});

describe("policy.annotateOnlyFolderIds", () => {
  const policy = `annotateOnlyFolderIds: [quiet], ${ALL_P1.replace(" }", ", suppressReasons: [known_case, deferred] }")}, defer: { enabled: true }`;

  it("annotates every priority in the folder, over p1.alerts, without holding", () => {
    for (const p of [1, 2, null]) {
      expect(decideFor(policy, p, { folder: "quiet" })).toMatchObject({ verdict: "annotate", reason: "known_case" });
      expect(decideFor(policy, p, { folder: "quiet", hits: [] })).toMatchObject({ verdict: "admit", reason: "none" });
    }
    expect(decideFor(policy, 1).verdict).toBe("suppress");
  });
});

describe("policy.p1.alerts globs", () => {
  it("`*` lists every rule", () => {
    expect(decideFor(ALL_P1, 1, { name: "[a]_Node · down" }).verdict).toBe("suppress");
  });

  it("takes [ ] and · literally, and matches the whole name", () => {
    const listed = (glob: string, name: string) => decideFor(`p1: { alerts: ["${glob}"] }`, 1, { name }).verdict === "suppress";
    expect(listed("[ab]_Down · x", "[ab]_Down · x")).toBe(true);
    expect(listed("[ab]_*", "[ab]_Down")).toBe(true);
    expect(listed("[ab]_*", "a_Down")).toBe(false);
    expect(listed("Down", "NodeDown")).toBe(false);
  });
});

const fixture = AdmissionRequest.parse(JSON.parse(readFileSync(new URL("./fixtures/admission/single-admit.request.json", import.meta.url), "utf8")));
const request = (priority: number, job = "a", promql?: string): AdmissionRequest => ({
  ...fixture,
  alert: { ...fixture.alert, name: "Rule", priority, ...(promql && { promql, threshold: { operator: ">", value: 10 } }) },
  groups: [{ ...fixture.groups[0]!, group_key: job, labels: { job }, value: 20 }],
});
const cases: Case[] = [{ id: "k", status: "active", match: { alert: "Rule", labels: {} }, note: "Known noisy." }];

describe("through the endpoint", () => {
  it("does not release a cached suppress once the priority is no longer allowed", async () => {
    const cfg = cfgOf();
    const mk = (c: typeof cfg) => createDecide({ cfg: c, history, state: new RedisAdmissionState(undefined, log), cases, log });
    const handle = createAdmission({ cfg, metrics: new AdmissionMetrics(), log, decide: mk(cfg), override: mk(cfgOf("suppressPriorities: [1]")).override });
    const req = request(2);
    expect((await handle(async () => req)).results[0]).toMatchObject({ verdict: "suppress", reason: "known_case" });
    expect((await handle(async () => req)).results[0]).toMatchObject({ verdict: "annotate", reason: "known_case" });
  });

  it.each([
    ["[known_case, collection_down]", "annotate"],
    ["[recovered]", "suppress"],
  ])("judges P1 as recovered; p1.suppressReasons %s: %s", async (reasons, verdict) => {
    const cfg = cfgOf(`p1: { alerts: ["*"], suppressReasons: ${reasons} }`, "checks: { recovered: { enabled: true } }");
    const live: LiveQueries = { run: async (_req, qs) => new Map(qs.map((q) => [q.id, [{ metric: {}, values: [[0, "0"]] }]])) };
    const decide = createDecide({ cfg, history, state: new RedisAdmissionState(undefined, log), live, log });
    const handle = createAdmission({ cfg, metrics: new AdmissionMetrics(), log, decide });
    expect((await handle(async () => request(1, "a", "queue_depth"))).results[0]).toMatchObject({ verdict, reason: "recovered" });
  });

  it.each(["suppressPriorities: [1]", "annotateOnlyFolderIds: [quiet]"])("%s: groups that can never be held are not tripwire samples", async (barred) => {
    const cfg = cfgOf(`${barred}, ${ALL_P1}, tripwire: { minSamples: 3 }`);
    const onTripwire = vi.fn();
    const decide = createDecide({ cfg, history, state: new RedisAdmissionState(undefined, log), cases, log, onTripwire });
    const handle = createAdmission({ cfg, metrics: new AdmissionMetrics(), log, decide });
    for (let i = 0; i < 20; i++) {
      const req = request(2, `p2-${i}`);
      req.alert.folder_id = "quiet";
      await handle(async () => req);
    }
    for (let i = 0; i < 3; i++) await handle(async () => request(1, `p1-${i}`));
    expect(onTripwire).toHaveBeenCalledTimes(1);
  });
});
