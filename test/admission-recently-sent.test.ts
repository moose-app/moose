import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdmissionRedis } from "../src/admission/cache.js";
import type { Case } from "../src/admission/cases.js";
import { createDecide } from "../src/admission/decide.js";
import { createAdmission } from "../src/admission/handler.js";
import { AdmissionMetrics } from "../src/admission/metrics.js";
import { decideByPolicy, type Hit } from "../src/admission/policy.js";
import { AdmissionRequest } from "../src/admission/schema.js";
import { RedisAdmissionState } from "../src/admission/state.js";
import { loadConfig } from "../src/config/index.js";
import { admissionEvidenceEvent } from "../src/telemetry/spans.js";

vi.mock("../src/telemetry/spans.js", async (actual) => ({ ...(await actual<object>()), admissionEvidenceEvent: vi.fn() }));

const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_JOB_KEY: "j", O2_ADMISSION_KEY: "a" };
const cfgOf = (policy = "", rest = "checks: { recentlySent: { enabled: true } }") =>
  loadConfig(
    { ...env, MOOSE_CONFIG: "f" },
    () =>
      `jobsApi: { enabled: true, callers: { job: { keyFromEnv: MOOSE_JOB_KEY } } }\nadmission: { enabled: true, policy: { holdout: { ratio: 0 }${policy && `, ${policy}`} }${rest && `, ${rest}`} }\n`,
  ).admission;
const SUPPRESS = "suppressReasons: [recently_sent]";
const log = { info: () => {}, warn: () => {} } as never;
const history = { flappingGroups: async () => undefined, firingOnCluster: async () => undefined } as never;
const fixture = AdmissionRequest.parse(JSON.parse(readFileSync(new URL("./fixtures/admission/single-admit.request.json", import.meta.url), "utf8")));

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.parse("2026-12-01T00:00:00Z");

interface Ask {
  firing?: number | null;
  operator?: string;
  level?: number | null;
  labels?: Record<string, string>;
  priority?: number;
  folder?: string;
  escalated?: boolean;
  key?: string;
  updatedAt?: string | null;
  promql?: string | null;
  /** The alert's own threshold: the critical line on a grouped alert. */
  critical?: number;
  destinations?: string[];
  every?: number;
}

function request({
  firing = 1,
  operator = ">",
  level = 10,
  labels = { job: "a" },
  priority = 2,
  folder = "f1",
  escalated = false,
  key = "g",
  updatedAt = null,
  promql = "queue_depth",
  critical = 20,
  destinations = ["a", "b"],
  every = fixture.alert.frequency_sec,
}: Ask = {}): AdmissionRequest {
  return {
    ...fixture,
    alert: { ...fixture.alert, name: "Rule", priority, folder_id: folder, updated_at: updatedAt, promql: promql ?? undefined, frequency_sec: every, threshold: { operator: ">", value: critical } },
    destinations,
    groups: [{ group_key: key, labels, value: 20, firing_started_at: firing, escalated, ...(level !== null && { threshold: { operator, value: level } }) }],
  };
}

/** Redis with PX expiry on the test's clock; `broken` fails reads of the recent markers, `readOnly` every write. */
function fakeRedis(clock: () => number) {
  const data = new Map<string, { v: string; until: number }>();
  const redis = {
    broken: false,
    readOnly: false,
    keys: [] as string[],
    get: async (k: string) => {
      redis.keys.push(`get ${k}`);
      if (redis.broken && k.startsWith("admission:recent:")) throw new Error("down");
      const e = data.get(k);
      return e && e.until > clock() ? e.v : null;
    },
    set: async (k: string, v: string, mode: string, n: number, nx?: string) => {
      redis.keys.push(`set ${k}`);
      if (redis.readOnly) throw new Error("READONLY");
      if (nx === "NX" && (await redis.get(k)) !== null) return null;
      data.set(k, { v, until: clock() + n * (mode === "EX" ? 1000 : 1) });
      return "OK";
    },
    del: async (k: string) => (data.delete(k) ? 1 : 0),
  };
  const recent = () => [...data].filter(([k]) => k.startsWith("admission:recent:")).map(([, e]) => ({ ...JSON.parse(e.v), ttl: e.until - clock() }));
  return { redis, recent };
}

type Extra = Partial<Parameters<typeof createDecide>[0]>;

function setup(o: { policy?: string; rest?: string; redis?: boolean; extra?: Extra } = {}) {
  let at = START;
  const clock = () => at;
  const fake = fakeRedis(clock);
  const cfg = cfgOf(o.policy, o.rest);
  const state = new RedisAdmissionState(o.redis === false ? undefined : (fake.redis as unknown as AdmissionRedis), log);
  const decide = createDecide({ cfg, history, state, log, now: clock, ...o.extra });
  const starts = new Map<number, number>();
  /** Microseconds: firing `n` starts when first asked about; `- n` keeps two starts apart. */
  const started = (n: number) => starts.get(n) ?? starts.set(n, clock() * 1000 - n).get(n)!;
  const req = (a: Ask = {}) => request({ ...a, firing: a.firing === null ? null : started(a.firing ?? 1) });
  const ask = (a: Ask = {}) => {
    const r = req(a);
    return decide(r.groups[0]!, { req: r, signal: AbortSignal.timeout(1000), deadlineAt: at + 10_000 });
  };
  return { ...fake, cfg, state, decide, ask, req, started, clock, advance: (ms: number) => void (at += ms) };
}

const evidence = () => vi.mocked(admissionEvidenceEvent).mock.calls.at(-1)![0].evidence;
beforeEach(() => vi.mocked(admissionEvidenceEvent).mockClear());

const held = { verdict: "suppress", reason: "recently_sent", source: "check" };
const noted = { verdict: "annotate", reason: "recently_sent", source: "check" };
const sent = { verdict: "admit", reason: "none" };

describe("config", () => {
  it("is off by default, 2 h, and not a suppress reason", () => {
    const cfg = cfgOf("", "");
    expect(cfg.checks.recentlySent).toEqual({ enabled: false, retriggerSec: 7200, holdSec: 600 });
    expect(cfg.policy.suppressReasons).not.toContain("recently_sent");
    expect(cfg.policy.p1.suppressReasons).not.toContain("recently_sent");
    expect(cfgOf(`${SUPPRESS}, p1: { suppressReasons: [recently_sent] }`).policy.p1.suppressReasons).toEqual(["recently_sent"]);
    for (const bad of ["retriggerSec: 0", "holdSec: 0", "holdSec: 1.5"]) expect(() => cfgOf("", `checks: { recentlySent: { ${bad} } }`)).toThrow();
  });
});

describe.each([
  ["annotate only", "", noted],
  ["suppress", SUPPRESS, held],
])("recently_sent, %s", (_name, policy, hit) => {
  it.each([false, true])("hits a re-trigger at the same level within 2 h (redis: %s)", async (redis) => {
    const t = setup({ policy, redis });
    expect(await t.ask({ firing: 1 })).toMatchObject(sent);
    expect(evidence()).toContain("recent=none");
    t.advance(30 * MIN);
    expect(await t.ask({ firing: 2 })).toEqual({ ...hit, note: "Already sent 30 min ago; the level is not higher now." });
    expect(evidence()).toContain("recent=retrigger");
  });

  it("does not hit a higher level and records it; a lower level then hits", async () => {
    const t = setup({ policy });
    await t.ask({ firing: 1, level: 10 });
    t.advance(MIN);
    expect(await t.ask({ firing: 2, level: 20 })).toMatchObject(sent);
    expect(evidence()).toContain("recent=escalated");
    expect(t.recent()).toEqual([{ at: START + MIN, firing: t.started(2), operator: ">", value: 20, ttl: 4 * HOUR }]);
    t.advance(MIN);
    expect(await t.ask({ firing: 3, level: 10 })).toMatchObject(hit);
  });

  it.each(["<", "<="])("takes a lower line as the higher level for %s", async (operator) => {
    const t = setup({ policy });
    await t.ask({ operator, level: 20 });
    expect(await t.ask({ operator, level: 30 })).toMatchObject(hit);
    expect(await t.ask({ operator, level: 10 })).toMatchObject(sent);
    expect(evidence()).toContain("recent=escalated");
  });

  it.each([
    ["another operator", ">", ">="],
    ["another value of another operator", "=", "="],
  ])("takes %s as a higher level", async (_case, first, then) => {
    const t = setup({ policy });
    await t.ask({ operator: first, level: 10 });
    expect(await t.ask({ operator: then, level: then === "=" ? 5 : 10 })).toMatchObject(sent);
  });

  it("uses duplicate.remindSec for the same firing and retriggerSec for a new one", async () => {
    const same = setup({ policy });
    await same.ask({ firing: 1 });
    same.advance(4 * HOUR - 1);
    expect(await same.ask({ firing: 1 })).toMatchObject(hit);
    expect(evidence()).toContain("recent=continuing");
    same.advance(1);
    expect(await same.ask({ firing: 1 })).toMatchObject(sent);

    const next = setup({ policy });
    await next.ask({ firing: 1 });
    next.advance(2 * HOUR - 1);
    expect(await next.ask({ firing: 2 })).toMatchObject(hit);
    next.advance(1);
    expect(await next.ask({ firing: 2 })).toMatchObject(sent);
    expect(evidence()).toContain("recent=expired");
  });

  it("holds a re-fire until it has lasted holdSec, then holds its repeats as continuing", async () => {
    const t = setup({ policy });
    await t.ask({ firing: 1 });
    t.advance(30 * MIN);
    expect(await t.ask({ firing: 2 })).toMatchObject(hit);
    t.advance(10 * MIN - 1);
    expect(await t.ask({ firing: 2 })).toMatchObject(hit);
    t.advance(1);
    expect(await t.ask({ firing: 2 })).toMatchObject(sent);
    expect(evidence()).toContain("recent=lasting");
    expect(t.recent()[0]).toMatchObject({ at: START + 40 * MIN, firing: t.started(2) });
    t.advance(MIN);
    expect(await t.ask({ firing: 2 })).toMatchObject(hit);
    expect(evidence()).toContain("recent=continuing");
    expect(await t.ask({ firing: 3 })).toMatchObject(hit);
    expect(evidence()).toContain("recent=retrigger");
  });

  it("starts a new hold for a third firing while the second was still held", async () => {
    const t = setup({ policy });
    await t.ask({ firing: 1 });
    t.advance(MIN);
    await t.ask({ firing: 2 });
    t.advance(15 * MIN);
    expect(await t.ask({ firing: 3 })).toMatchObject(hit);
  });

  it("sends a level rise inside the hold", async () => {
    const t = setup({ policy });
    await t.ask({ firing: 1 });
    await t.ask({ firing: 2 });
    t.advance(MIN);
    expect(await t.ask({ firing: 2, level: 20 })).toMatchObject(sent);
    expect(evidence()).toContain("recent=escalated");
  });

  it("takes holdSec from the configuration", async () => {
    const t = setup({ policy, rest: "checks: { recentlySent: { enabled: true, holdSec: 60 } }" });
    await t.ask({ firing: 1 });
    await t.ask({ firing: 2 });
    t.advance(MIN - 1);
    expect(await t.ask({ firing: 2 })).toMatchObject(hit);
    t.advance(1);
    expect(await t.ask({ firing: 2 })).toMatchObject(sent);
  });

  it("sends a re-fire of a rule evaluated less often than holdSec, and still holds its repeats", async () => {
    const t = setup({ policy });
    await t.ask({ firing: 1, every: 900 });
    t.advance(15 * MIN);
    expect(await t.ask({ firing: 2, every: 900 })).toMatchObject(sent);
    expect(evidence()).toContain("recent=skipped:interval");
    t.advance(15 * MIN);
    expect(await t.ask({ firing: 2, every: 900 })).toMatchObject(hit);
    expect(evidence()).toContain("recent=continuing");
  });

  it("holds a re-fire of a rule evaluated every holdSec", async () => {
    const t = setup({ policy });
    await t.ask({ firing: 1, every: 600 });
    expect(await t.ask({ firing: 2, every: 600 })).toMatchObject(hit);
  });

  it("sends at the first evaluation past holdSec", async () => {
    const t = setup({ policy });
    await t.ask({ firing: 1, every: 420 });
    for (let i = 0; i < 2; i++) {
      expect(await t.ask({ firing: 2, every: 420 })).toMatchObject(hit);
      t.advance(7 * MIN);
    }
    expect(await t.ask({ firing: 2, every: 420 })).toMatchObject(sent);
  });

  it("does not move the clock on a hit: the limit runs from the last send", async () => {
    const t = setup({ policy });
    await t.ask({ firing: 1 });
    for (let i = 2; i < 6; i++) {
      t.advance(25 * MIN);
      expect(await t.ask({ firing: i })).toMatchObject(hit);
      expect(t.recent()[0]).toMatchObject({ at: START, firing: t.started(1) });
    }
    t.advance(20 * MIN);
    expect(await t.ask({ firing: 9 })).toMatchObject(sent);
    expect(t.recent()[0]).toMatchObject({ at: START + 2 * HOUR, firing: t.started(9) });
  });

  it.each([
    ["no threshold", { level: null }, "recent=skipped:threshold"],
    ["no labels", { labels: {} }, "recent=skipped:ungrouped"],
    ["no firing_started_at", { firing: null }, "recent=skipped:firing"],
  ])("sends with %s", async (_case, a, code) => {
    const t = setup({ policy });
    await t.ask(a);
    expect(await t.ask(a)).toMatchObject(sent);
    expect(evidence()).toContain(code);
  });

  it("writes no marker without firing_started_at", async () => {
    const t = setup({ policy });
    await t.ask({ firing: null });
    expect(t.recent()).toEqual([]);
    expect(await t.ask({ firing: 1 })).toMatchObject(sent);
    expect(evidence()).toContain("recent=none");
  });

  it("sends a firing the caller never delivered, and holds it once delivered", async () => {
    const t = setup({ policy });
    expect(await t.ask({ firing: 1, escalated: true })).toMatchObject(sent);
    t.advance(MIN);
    expect(await t.ask({ firing: 1, escalated: true })).toMatchObject(sent);
    expect(evidence()).toContain("recent=undelivered");
    expect(t.recent()[0]).toMatchObject({ at: START + MIN });
    t.advance(MIN);
    expect(await t.ask({ firing: 1 })).toMatchObject(hit);
    expect(await t.ask({ firing: 2, escalated: true })).toMatchObject(hit);
    expect(evidence()).toContain("recent=retrigger");
  });

  it("reports a level rise on the same firing as escalated", async () => {
    const t = setup({ policy });
    await t.ask({ level: 10 });
    expect(await t.ask({ level: 20, escalated: true })).toMatchObject(sent);
    expect(evidence()).toContain("recent=escalated");
  });

  it("sends after an edit of the expression, then holds the new one", async () => {
    const t = setup({ policy });
    await t.ask({ promql: "queue_depth" });
    expect(await t.ask({ promql: "queue_depth > 0" })).toMatchObject(sent);
    expect(evidence()).toContain("recent=none");
    expect(await t.ask({ promql: "queue_depth > 0" })).toMatchObject(hit);
  });

  it.each<[string, Ask]>([
    ["destinations", { destinations: ["a", "c"] }],
    ["priority", { priority: 3 }],
    ["the critical threshold", { critical: 15 }],
  ])("sends after an edit of only %s", async (_what, edit) => {
    const t = setup({ policy });
    await t.ask();
    expect(await t.ask(edit)).toMatchObject(sent);
    expect(evidence()).toContain("recent=none");
  });

  it("holds the same destinations in another order, without reordering the request", async () => {
    const t = setup({ policy });
    await t.ask({ destinations: ["b", "a"] });
    const req = t.req({ destinations: ["b", "a"] });
    await t.decide(req.groups[0]!, { req, signal: AbortSignal.timeout(1000) });
    expect(req.destinations).toEqual(["b", "a"]);
    expect(await t.ask({ destinations: ["a", "b"] })).toMatchObject(hit);
  });

  it("holds a drop from the critical level to the warning one, and sends the rise back", async () => {
    const t = setup({ policy });
    await t.ask({ level: 20 });
    expect(await t.ask({ level: 10 })).toMatchObject(hit);
    const next = setup({ policy });
    await next.ask({ level: 10 });
    expect(await next.ask({ level: 20 })).toMatchObject(sent);
    expect(evidence()).toContain("recent=escalated");
  });

  it("holds an alert without an expression", async () => {
    const t = setup({ policy });
    await t.ask({ promql: null });
    expect(await t.ask({ promql: null, firing: 2 })).toMatchObject(hit);
  });

  it("keeps groups that share a fingerprint apart by group_key", async () => {
    const t = setup({ policy });
    await t.ask({ key: "g1" });
    expect(await t.ask({ key: "g2" })).toMatchObject(sent);
    expect(await t.ask({ key: "g1" })).toMatchObject(hit);
    expect(t.recent()).toHaveLength(2);
  });

  it("sends when the marker cannot be read", async () => {
    const t = setup({ policy });
    await t.ask();
    t.redis.broken = true;
    expect(await t.ask()).toMatchObject(sent);
    expect(evidence()).toContain("recent=none");
  });

  it("keeps the marker in the Pod when Redis takes no writes", async () => {
    const t = setup({ policy });
    await t.ask({ firing: 1 });
    t.redis.readOnly = true;
    t.advance(2 * HOUR);
    await t.ask({ firing: 2 });
    t.redis.readOnly = false;
    t.advance(MIN);
    // Redis still has no newer marker than the one in the Pod.
    expect(await t.ask({ firing: 3 })).toMatchObject(hit);
  });

  it("only annotates in an annotate-only folder", async () => {
    const t = setup({ policy: `${policy && `${policy}, `}annotateOnlyFolderIds: [quiet]` });
    await t.ask({ folder: "quiet" });
    expect(await t.ask({ folder: "quiet" })).toMatchObject(noted);
  });
});

describe("suppression limits", () => {
  it("needs p1.suppressReasons too to hold P1", async () => {
    const p1 = async (reasons: string) => {
      const t = setup({ policy: `${SUPPRESS}, p1: { alerts: ["*"], suppressReasons: [${reasons}] }` });
      await t.ask({ priority: 1 });
      return t.ask({ priority: 1 });
    };
    expect(await p1("known_case")).toMatchObject(noted);
    expect(await p1("recently_sent")).toMatchObject(held);
  });

  it("lets a due duplicate reminder through, and never holds an ungrouped alert", () => {
    const policy = cfgOf("suppressReasons: [recently_sent, duplicate]").policy;
    const recent: Hit = { reason: "recently_sent", note: "r", source: "check" };
    const dup: Hit = { reason: "duplicate", note: "d", source: "check" };
    const state = { now: START, released: false, off: false, tripwire: false, storm: false, firstAskedAt: START, reminderDue: true };
    const alert = { name: "Rule", priority: 2, frequency_sec: 60 };
    expect(decideByPolicy({ hits: [dup, recent], alert, cfg: policy, state })).toMatchObject({ verdict: "annotate", reason: "duplicate" });
    expect(decideByPolicy({ hits: [recent], alert: { ...alert, ungrouped: true }, cfg: policy, state })).toMatchObject({ verdict: "annotate", reason: "recently_sent" });
  });

  it("comes after duplicate where both hit", async () => {
    const t = setup({ policy: "suppressReasons: [recently_sent, duplicate]", extra: { triage: { reported: async () => true } } });
    const req = t.req();
    const ask = () => t.decide(req.groups[0]!, { req, signal: AbortSignal.timeout(1000) });
    // No sent marker yet: the duplicate goes out as a reminder.
    expect(await ask()).toMatchObject({ verdict: "annotate", reason: "duplicate" });
    t.advance(MIN);
    expect(await ask()).toMatchObject({ verdict: "suppress", reason: "duplicate" });
    expect(t.recent()[0]).toMatchObject({ at: START });
  });

  it("does not move the clock when a holdout sample sends a hit", async () => {
    const t = setup({ policy: SUPPRESS });
    await t.ask({ firing: 1 });
    // ratio 1 is outside the schema: set on the parsed config.
    t.cfg.policy.holdout.ratio = 1;
    t.advance(MIN);
    expect(await t.ask({ firing: 2 })).toMatchObject({ verdict: "annotate", source: "holdout" });
    expect(t.recent()[0]).toMatchObject({ at: START, firing: t.started(1) });
  });

  it("is not a tripwire sample", async () => {
    const onTripwire = vi.fn();
    const t = setup({ policy: `${SUPPRESS}, tripwire: { minSamples: 3 }`, extra: { onTripwire } });
    await t.ask();
    for (let i = 0; i < 10; i++) expect(await t.ask()).toMatchObject(held);
    expect(onTripwire).not.toHaveBeenCalled();
  });

  it("does not ask the model on a hit", async () => {
    const chat = vi.fn(async () => ({ text: '{"assessment":"likely_real","reason":"r","confidence":0.5}' }));
    const t = setup({ rest: "checks: { recentlySent: { enabled: true } }, model: { enabled: true }", extra: { llm: { chat } as never } });
    await t.ask();
    await t.ask();
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe("enabled: false", () => {
  it("reads and writes no marker and adds no evidence", async () => {
    const t = setup({ policy: SUPPRESS, rest: "" });
    for (let i = 0; i < 2; i++) expect(await t.ask()).toMatchObject(sent);
    expect(t.redis.keys.filter((k) => k.includes("admission:recent:"))).toEqual([]);
    expect(evidence()).not.toContain("recent=");
  });
});

describe("through createAdmission", () => {
  function run(policy: string, cases: Case[] = []) {
    const t = setup({ policy, extra: { cases } });
    const handle = createAdmission({ cfg: t.cfg, metrics: new AdmissionMetrics(), log, decide: t.decide, override: t.decide.override });
    return { ...t, post: async (req: AdmissionRequest) => (await handle(async () => req)).results[0] };
  }

  it.each(["", SUPPRESS])("does not cache a recently_sent verdict (%s)", async (policy) => {
    const t = run(policy);
    // Only a rule with an update time is cached at all.
    const dated = { updatedAt: fixture.alert.updated_at };
    await t.ask(dated);
    for (let i = 0; i < 2; i++) expect(await t.post(t.req(dated))).toMatchObject({ reason: "recently_sent", source: "check" });
  });

  it("writes no marker when a cached suppress is overturned", async () => {
    const t = run("", [{ id: "k", status: "active", match: { alert: "Rule", labels: {} }, note: "Known." }]);
    const dated = { updatedAt: fixture.alert.updated_at };
    expect(await t.post(t.req(dated))).toMatchObject({ verdict: "suppress", reason: "known_case" });
    await t.state.setOff("Rule", 60);
    expect(await t.post(t.req(dated))).toMatchObject({ verdict: "annotate" });
    expect(t.recent()).toEqual([]);
  });
});
