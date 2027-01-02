import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createDecide } from "../src/admission/decide.js";
import { createAdmission } from "../src/admission/handler.js";
import type { Case } from "../src/admission/cases.js";
import type { LiveQueries } from "../src/mcp/promql.js";
import { fingerprint } from "../src/admission/fingerprint.js";
import { labelsSig } from "../src/admission/history.js";
import { AdmissionMetrics } from "../src/admission/metrics.js";
import { decideByPolicy, type Hit } from "../src/admission/policy.js";
import { AdmissionRequest } from "../src/admission/schema.js";
import type { AdmissionRedis } from "../src/admission/cache.js";
import { RedisAdmissionState } from "../src/admission/state.js";
import { loadConfig } from "../src/config/index.js";

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_JOB_KEY: "j", O2_ADMISSION_KEY: "a" };
const cfgOf = (policy = "", rest = "") =>
  loadConfig(
    { ...base, MOOSE_CONFIG: "f" },
    () =>
      `jobsApi: { enabled: true, callers: { job: { keyFromEnv: MOOSE_JOB_KEY } } }\nadmission: { enabled: true, policy: { holdout: { ratio: 0 }${policy && `, ${policy}`} }${rest && `, ${rest}`} }\n`,
  ).admission;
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

describe("a due reminder", () => {
  const dup: Hit = { reason: "duplicate", note: "d", source: "check" };
  const down: Hit = { reason: "collection_down", note: "c", source: "check" };
  const flaps: Hit = { reason: "flapping", note: "f", source: "check" };
  const due = (hits: Hit[], reasons: string, extra = "", firstAskedAt = NOW) =>
    decideByPolicy({
      hits,
      alert: { name: "Rule", priority: 1, frequency_sec: 60 },
      cfg: cfgOf(`p1: { alerts: ["*"], suppressReasons: [${reasons}] }${extra}`).policy,
      state: { ...state, firstAskedAt, reminderDue: true },
    });

  it("goes out although another hit could hold it", () => {
    expect(due([down, dup], "duplicate, collection_down")).toEqual({ verdict: "annotate", reason: "duplicate", note: "d", source: "check" });
  });

  it("leaves the other hit in charge where duplicate may not suppress", () => {
    expect(due([down, dup], "collection_down")).toMatchObject({ verdict: "suppress", reason: "collection_down" });
  });

  it("is not deferred", () => {
    expect(due([dup], "duplicate, deferred", ", defer: { enabled: true }")).toMatchObject({ verdict: "annotate", reason: "duplicate" });
  });

  it("holds an ungrouped alert for another hit, not as a duplicate", () => {
    const ungrouped = (hits: Hit[]) => decideByPolicy({ hits, alert: { name: "Rule", priority: 2, frequency_sec: 60, ungrouped: true }, cfg: cfgOf().policy, state: { ...state, reminderDue: true } });
    expect(ungrouped([flaps, dup])).toMatchObject({ verdict: "annotate", reason: "duplicate" });
    expect(decideByPolicy({ hits: [flaps, dup], alert: { name: "Rule", priority: 2, frequency_sec: 60, ungrouped: true }, cfg: cfgOf().policy, state })).toMatchObject({
      verdict: "suppress",
      reason: "flapping",
    });
    expect(ungrouped([dup])).toMatchObject({ verdict: "annotate", reason: "duplicate" });
  });

  it("does not let a known case through", () => {
    expect(due([known], "duplicate, known_case")).toMatchObject({ verdict: "suppress", reason: "known_case" });
  });
});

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

/** Redis with PX expiry on the test's clock; `broken` fails reads of the sent markers. */
function fakeRedis(clock: () => number) {
  const data = new Map<string, { v: string; until: number }>();
  const redis = {
    broken: false,
    readOnly: false,
    get: async (k: string) => {
      if (redis.broken && k.startsWith("admission:sent:")) throw new Error("down");
      const e = data.get(k);
      return e && e.until > clock() ? e.v : null;
    },
    set: async (k: string, v: string, mode: string, n: number, nx?: string) => {
      if (redis.readOnly) throw new Error("READONLY");
      if (nx === "NX" && (await redis.get(k)) !== null) return null;
      data.set(k, { v, until: clock() + n * (mode === "EX" ? 1000 : 1) });
      return "OK";
    },
    del: async (k: string) => (data.delete(k) ? 1 : 0),
  };
  return redis;
}

describe("repeat reminders (checks.duplicate.remindSec)", () => {
  const HOUR = 3_600_000;
  const rest = "checks: { duplicate: { remindSec: 3600 } }";
  const policy = `p1: { alerts: ["*"], suppressReasons: [duplicate] }`;
  const triage = { reported: async () => true };

  /** `pods` deciders over one marker store, asking about one P1 group. */
  function setup(o: { redis?: boolean; policy?: string; rest?: string; triaged?: boolean; history?: typeof history } = {}) {
    let at = Date.parse("2026-12-01T00:00:00Z");
    const clock = () => at;
    const cfg = cfgOf(o.policy ?? policy, o.rest ?? rest);
    const redis = fakeRedis(clock);
    const pod = () => {
      const st = new RedisAdmissionState(o.redis ? (redis as unknown as AdmissionRedis) : undefined, log);
      const decide = createDecide({ cfg, history: o.history ?? history, state: st, ...(o.triaged !== false && { triage }), log, now: clock });
      return async (escalated = false, labels?: Record<string, string>) => {
        const req = request(1);
        if (labels) req.groups[0]!.labels = labels;
        req.groups[0]!.escalated = escalated;
        return decide(req.groups[0]!, { req, signal: AbortSignal.timeout(1000) });
      };
    };
    return { pod, redis, advance: (ms: number) => void (at += ms) };
  }

  it("defaults to 4 h and takes a positive integer", () => {
    expect(cfgOf().checks.duplicate.remindSec).toBe(14400);
    expect(() => cfgOf("", "checks: { duplicate: { remindSec: 0 } }")).toThrow();
  });

  it.each([false, true])("holds repeats for remindSec after a send, then lets one through (redis: %s)", async (withRedis) => {
    const t = setup({ redis: withRedis });
    const ask = t.pod();
    // No marker: this one is sent.
    expect(await ask()).toMatchObject({ verdict: "annotate", reason: "duplicate" });
    for (let i = 0; i < 2; i++) {
      t.advance(HOUR / 2 - 1);
      expect(await ask()).toMatchObject({ verdict: "suppress", reason: "duplicate" });
    }
    t.advance(10);
    expect(await ask()).toMatchObject({ verdict: "annotate", reason: "duplicate" });
    // The clock starts over at that send.
    t.advance(HOUR - 1);
    expect(await ask()).toMatchObject({ verdict: "suppress", reason: "duplicate" });
  });

  it("counts any send, an escalated one included, which is never held itself", async () => {
    const t = setup();
    const ask = t.pod();
    expect(await ask(true)).toMatchObject({ verdict: "admit" });
    t.advance(HOUR - 1);
    expect(await ask(true)).toMatchObject({ verdict: "admit" });
    t.advance(HOUR - 1);
    expect(await ask()).toMatchObject({ verdict: "suppress", reason: "duplicate" });
  });

  it("shares the marker between Pods through Redis, and sends when the read fails", async () => {
    const t = setup({ redis: true });
    const [a, b] = [t.pod(), t.pod()];
    await a();
    expect(await b()).toMatchObject({ verdict: "suppress" });
    t.redis.broken = true;
    expect(await b()).toMatchObject({ verdict: "annotate", reason: "duplicate" });
  });

  it("annotates an ungrouped duplicate, marker or not", async () => {
    const ask = setup().pod();
    for (let i = 0; i < 2; i++) expect(await ask(false, {})).toMatchObject({ verdict: "annotate", reason: "duplicate" });
  });

  it("holds an ungrouped flapping duplicate as flapping, and still sends the reminder", async () => {
    const flapping = { ...(history as object), flappingGroups: async () => new Map([[labelsSig({}), 6]]) } as never;
    const t = setup({ redis: true, policy: `p1: { alerts: ["*"], suppressReasons: [duplicate, flapping] }`, history: flapping });
    const ask = t.pod();
    expect(await ask(false, {})).toMatchObject({ verdict: "annotate", reason: "duplicate" });
    t.advance(HOUR - 1);
    expect(await ask(false, {})).toMatchObject({ verdict: "suppress", reason: "flapping" });
    t.advance(1);
    expect(await ask(false, {})).toMatchObject({ verdict: "annotate", reason: "duplicate" });
  });

  it("still holds an ungrouped alert for another reason", async () => {
    const cfg = cfgOf(`p1: { alerts: ["*"], suppressReasons: [duplicate, known_case] }`);
    const decide = createDecide({ cfg, history, state: new RedisAdmissionState(undefined, log), triage, cases, log });
    const req = request(1);
    req.groups[0]!.labels = {};
    expect(await decide(req.groups[0]!, { req, signal: AbortSignal.timeout(1000) })).toMatchObject({ verdict: "suppress", reason: "known_case" });
  });

  it("refreshes the marker when a holdout sample sends the repeat", async () => {
    const t = setup();
    // ratio 1 is outside the schema: set on the parsed config.
    const cfg = cfgOf(policy, rest);
    let at = Date.parse("2026-12-01T00:00:00Z");
    const st = new RedisAdmissionState(undefined, log);
    const mk = (ratio: number) => createDecide({ cfg: { ...cfg, policy: { ...cfg.policy, holdout: { ratio } } }, history, state: st, triage, log, now: () => at });
    const req = request(1);
    const ask = (d: ReturnType<typeof mk>) => d(req.groups[0]!, { req, signal: AbortSignal.timeout(1000) });
    await ask(mk(0));
    at += HOUR - 1;
    expect(await ask(mk(1))).toMatchObject({ verdict: "annotate", source: "holdout" });
    at += HOUR - 1;
    expect(await ask(mk(0))).toMatchObject({ verdict: "suppress", reason: "duplicate" });
  });

  it("remembers a send in the Pod when Redis takes no writes", async () => {
    const t = setup({ redis: true });
    t.redis.readOnly = true;
    const ask = t.pod();
    await ask();
    expect(await ask()).toMatchObject({ verdict: "suppress", reason: "duplicate" });
    t.advance(HOUR);
    expect(await ask()).toMatchObject({ verdict: "annotate", reason: "duplicate" });
    t.redis.broken = true;
    expect(await ask()).toMatchObject({ verdict: "annotate", reason: "duplicate" });
  });

  describe("through createAdmission", () => {
    const run = () => {
      const cfg = cfgOf('p1: { alerts: ["*"] }');
      const redis = fakeRedis(Date.now);
      const st = new RedisAdmissionState(redis as unknown as AdmissionRedis, log);
      const known: Case[] = [];
      const decide = createDecide({ cfg: cfgOf(`p1: { alerts: ["*"], suppressReasons: [known_case, duplicate] }`), history, state: st, triage: { reported: async () => false }, cases: known, log });
      const handle = createAdmission({ cfg, metrics: new AdmissionMetrics(), log, decide, override: decide.override });
      const set = vi.spyOn(redis, "set");
      const writes = () => set.mock.calls.filter(([k]) => k.startsWith("admission:sent:")).length;
      return { st, known, writes, ask: async (req: AdmissionRequest) => (await handle(async () => req)).results[0] };
    };

    it("records the send when a cached suppress is overturned", async () => {
      const t = run();
      t.known.push(...cases);
      const req = request(1);
      expect(await t.ask(req)).toMatchObject({ verdict: "suppress", reason: "known_case" });
      expect(t.writes()).toBe(0);
      await t.st.setOff("Rule", 60);
      expect(await t.ask(req)).toMatchObject({ verdict: "annotate" });
      expect(t.writes()).toBe(1);
      expect(await t.st.sent(fingerprint(req.org, req.alert.id, req.alert.updated_at, req.groups[0]!.labels), Date.now())).toBe(true);
    });

    it("does not refresh the marker on a cached admit", async () => {
      const t = run();
      const req = request(1);
      expect(await t.ask(req)).toMatchObject({ verdict: "admit" });
      expect(await t.ask(req)).toMatchObject({ verdict: "admit", source: "cache" });
      expect(t.writes()).toBe(1);
    });
  });

  it.each([
    ["the duplicate check is off", "checks: { duplicate: { enabled: false } }", policy],
    ["the policy could not hold the group", rest, `suppressPriorities: [2], ${policy}`],
    ["triage is off", rest, policy, false],
  ])("writes no marker when %s", async (_name, checks, p, triaged = true) => {
    const t = setup({ redis: true, rest: checks, policy: p, triaged });
    const set = vi.spyOn(t.redis, "set");
    await t.pod()();
    expect(set.mock.calls.filter(([k]) => k.startsWith("admission:sent:"))).toEqual([]);
  });
});
