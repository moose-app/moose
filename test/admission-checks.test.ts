import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadCases, matchCase } from "../src/admission/cases.js";
import { type AdmissionRedis } from "../src/admission/cache.js";
import { createDecide } from "../src/admission/decide.js";
import { createAdmission } from "../src/admission/handler.js";
import { fingerprint } from "../src/admission/fingerprint.js";
import { createHistory, globToRegExp } from "../src/admission/history.js";
import { AdmissionMetrics } from "../src/admission/metrics.js";
import { AdmissionRequest } from "../src/admission/schema.js";
import { RedisAdmissionState, Tripwire } from "../src/admission/state.js";
import { loadConfig } from "../src/config/index.js";
import { McpGuard } from "../src/guardrails/tools.js";
import { firingKey } from "../src/triage/event.js";
import { MemoryTriageState } from "../src/triage/state.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/admission/${name}`, import.meta.url), "utf8");
const request = (name: string) => AdmissionRequest.parse(JSON.parse(fixture(name)));
const multi = () => request("multi-38-groups.request.json");

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_JOB_KEY: "j", O2_ADMISSION_KEY: "a" };
const cfgFor = (admission = "") => {
  const cfg = loadConfig({ ...base, NEOTAGS_CONFIG: "f" }, () => `jobsApi: { enabled: true, callers: { job: { keyFromEnv: MOOSE_JOB_KEY } } }\nadmission: { enabled: true${admission ? `, ${admission}` : ""} }\n`).admission;
  // Sampling would make these tests depend on the date.
  return { ...cfg, policy: { ...cfg.policy, holdout: { ratio: 0 } } };
};

const log = { info: () => {}, warn: () => {} } as never;
const limits = { defaultRangeSec: 3600, maxRangeSec: 86_400, sqlDefaultLimit: 100, sqlMaxLimit: 1000, promMaxPoints: 1000 };
const guard = new McpGuard({ servers: [{ name: "o2", allowTools: ["SearchSQL"], argAllow: {} }], maxArgChars: 4000, outputChars: 16_000, limits });

/** An O2 MCP server's SearchSQL: `answer` picks the reply per SQL; undefined hangs until the call is aborted. */
function fakeHub(answer: (sql: string) => string | undefined) {
  const sqls: string[] = [];
  const execute = async (_id: string, args: any, signal?: AbortSignal) => {
    const sql = args.request_body.query.sql as string;
    sqls.push(sql);
    const text = answer(sql);
    if (text === undefined) await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    return { content: [{ type: "text" as const, text: text! }], details: undefined };
  };
  return { hub: { tools: () => [{ name: "o2__SearchSQL", execute }] as never, guard }, sqls };
}

const history = (hub: ReturnType<typeof fakeHub>["hub"], o: { timeoutMs?: number; org?: string } = {}) =>
  createHistory({ hub, serverFor: (org) => (org === (o.org ?? "default") ? "o2" : undefined), cacheSec: 60, timeoutMs: o.timeoutMs ?? 800, captureContent: false, log });

const decider = (h: ReturnType<typeof createHistory>, cfg = cfgFor(), extra: Partial<Parameters<typeof createDecide>[0]> = {}) =>
  createDecide({ cfg, history: h, state: new RedisAdmissionState(undefined, log), log, ...extra });

const flapRows = readFileSync(new URL("./fixtures/triggers/flapping.json", import.meta.url), "utf8");
const flappingHub = () => fakeHub((sql) => (sql.includes("lag(_timestamp)") ? flapRows : '{"hits":[]}'));

function fakeRedis() {
  const data = new Map<string, string>();
  const client = {
    get: async (k: string) => data.get(k) ?? null,
    set: async (k: string, v: string, _m?: string, _n?: number, nx?: string) => {
      if (nx === "NX" && data.has(k)) return null;
      data.set(k, v);
      return "OK";
    },
    del: async (k: string) => (data.delete(k) ? 1 : 0),
  };
  return { client: client as unknown as AdmissionRedis, data };
}

const ask = (req: AdmissionRequest, decide: ReturnType<typeof createDecide>, cfg = cfgFor(), redis?: AdmissionRedis) =>
  createAdmission({ cfg, metrics: new AdmissionMetrics(), log, decide, ...(redis && { redis }) })(async () => req);

type Row = [sec: number, status: "firing" | "suppressed"];
/** Applies the history SQL's gap thresholds to the rows, like O2 would. */
const rowsAre = (rows: Row[]) => (sql: string) => {
  const [, silent, plain] = /THEN (\d+) ELSE (\d+)/.exec(sql)!.map(Number) as [number, number, number];
  const need = Number(/count\(\*\) >= (\d+)/.exec(sql)![1]);
  const statuses = /status IN \(([^)]*)\)/.exec(sql)![1]!.split(",").map((x) => x.trim().replaceAll("'", ""));
  const seen = rows.filter(([, status]) => statuses.includes(status));
  let gaps = 0;
  for (let i = 1; i < seen.length; i++) if ((seen[i]![0] - seen[i - 1]![0]) * 1e6 > (seen[i - 1]![1] === "firing" ? silent : plain)) gaps++;
  return JSON.stringify({ hits: gaps >= need ? [{ group_label: "cluster=c1,job=job1", gaps }] : [] });
};
const every = (stepSec: number, n = 4): Row[] => Array.from({ length: n }, (_, i) => [i * stepSec, "firing"]);

describe("flapping check and silence", () => {
  const flipped = async (rows: Row[], silence?: number) => {
    const { hub, sqls } = fakeHub(rowsAre(rows));
    const raw = JSON.parse(fixture("multi-38-groups.request.json"));
    const { silence_sec: _, ...alert } = raw.alert;
    const req = AdmissionRequest.parse({ ...raw, alert: { ...alert, frequency_sec: 600, ...(silence !== undefined && { silence_sec: silence }) } });
    const out = await ask(req, decider(history(hub), cfgFor("checks: { flapping: { minFlips: 2 } }")));
    return { hit: out.results.some((r) => r.reason === "flapping"), sql: sqls[0]! };
  };

  it("rows one silence apart are not flips", async () => {
    const r = await flipped(every(1800), 1800);
    expect(r.hit).toBe(false);
    expect(r.sql).toContain(`THEN ${(1800 + 600 + 30) * 1e6} ELSE ${(2 * 600 + 30) * 1e6}`);
  });

  it("a gap past the silence is a flip", async () => {
    expect((await flipped(every(3600), 1800)).hit).toBe(true);
  });

  it("without silence_sec the threshold is 2 * frequency_sec + 30", async () => {
    const r = await flipped(every(1800));
    expect(r.hit).toBe(true);
    expect(r.sql).toContain(`THEN ${(2 * 600 + 30) * 1e6} ELSE`);
  });

  it("suppressed rows every frequency after a firing row are not flips", async () => {
    const rows: Row[] = [[0, "firing"], ...Array.from({ length: 12 }, (_, i): Row => [(i + 1) * 600, "suppressed"]), [7800, "firing"]];
    expect((await flipped(rows, 1800)).hit).toBe(false);
  });

  it("a 3 * frequency gap after a suppressed row is a flip despite a large silence", async () => {
    expect((await flipped([[0, "suppressed"], [1800, "firing"]], 7200)).hit).toBe(true);
  });

  it("silence is part of the cache key", async () => {
    const { hub, sqls } = fakeHub(rowsAre(every(1800)));
    const h = history(hub);
    await h.flappingGroups("default", "A1", { frequencySec: 600, silenceSec: 0, windowHours: 6, minFlips: 2 });
    await h.flappingGroups("default", "A1", { frequencySec: 600, silenceSec: 1800, windowHours: 6, minFlips: 2 });
    expect(sqls).toHaveLength(2);
  });
});

describe("flapping check", () => {
  it("hits for the group the history names, with the recorded triggers result", async () => {
    const { hub, sqls } = flappingHub();
    const req = multi();
    const out = await ask(req, decider(history(hub)));
    const suppressed = out.results.filter((r) => r.verdict === "suppress");
    expect(suppressed).toHaveLength(1);
    expect(suppressed[0]).toMatchObject({ group_key: req.groups[1]!.group_key, reason: "flapping", source: "check", note: "Fired and recovered 5 times in the last 6 h." });
    expect(out.results.filter((r) => r.verdict === "admit")).toHaveLength(37);
    // One history query for the 38 groups.
    expect(sqls.filter((s) => s.includes("lag(_timestamp)"))).toHaveLength(1);
  });

  it("is no evidence when the query times out: admit", async () => {
    const { hub } = fakeHub(() => undefined);
    const out = await ask(multi(), decider(history(hub, { timeoutMs: 30 })));
    expect(out.results.every((r) => r.verdict === "admit")).toBe(true);
  });

  it("is no evidence for an org without an MCP server, or an unsafe alert id", async () => {
    const { hub, sqls } = flappingHub();
    const req = multi();
    expect((await ask({ ...req, org: "other" }, decider(history(hub)), cfgFor("scope: { orgs: [] }"))).results.every((r) => r.verdict === "admit")).toBe(true);
    expect((await ask({ ...req, alert: { ...req.alert, id: "x' OR '1'='1" } }, decider(history(hub)))).results.every((r) => r.verdict === "admit")).toBe(true);
    expect(sqls).toHaveLength(0);
  });
});

describe("collection_down check", () => {
  const down = JSON.stringify({ hits: [{ key: "ScrapeTargetDown/AAAA", group_label: "cluster=c1,job=node" }] });
  const hubFor = (rows: string) => fakeHub((sql) => (sql.includes("group_label LIKE") ? rows : '{"hits":[]}'));
  const reqNamed = (name: string) => {
    const r = multi();
    return { ...r, alert: { ...r.alert, name } };
  };

  it("hits only the groups of the cluster with a collection alert firing", async () => {
    const out = await ask(reqNamed("DiskFull"), decider(history(hubFor(down).hub)));
    const req = reqNamed("DiskFull");
    const bySuppress = out.results.filter((r) => r.verdict === "suppress").map((r) => r.group_key);
    expect(bySuppress).toEqual(req.groups.filter((g) => g.labels.cluster === "c1").map((g) => g.group_key));
    expect(out.results.find((r) => r.verdict === "suppress")).toMatchObject({ reason: "collection_down" });
  });

  it("does not hit a group without a cluster label", async () => {
    const r = reqNamed("DiskFull");
    const noCluster = { ...r, groups: r.groups.slice(0, 2).map((g) => ({ ...g, labels: { job: "x" } })) };
    const { hub, sqls } = hubFor(down);
    const out = await ask(noCluster, decider(history(hub)));
    expect(out.results.every((x) => x.verdict === "admit")).toBe(true);
    expect(sqls.some((s) => s.includes("group_label LIKE"))).toBe(false);
  });

  it("an empty cluster label counts as missing", async () => {
    const r = reqNamed("DiskFull");
    const empty = { ...r, groups: r.groups.slice(0, 1).map((g) => ({ ...g, labels: { cluster: "" } })) };
    expect((await ask(empty, decider(history(hubFor(down).hub)))).results[0]!.verdict).toBe("admit");
  });

  it("an alert that is itself a collection alert is not explained by another", async () => {
    const out = await ask(reqNamed("[k8s-infra]_ScrapeTargetDown"), decider(history(hubFor(down).hub)));
    expect(out.results.every((x) => x.verdict === "admit")).toBe(true);
  });

  it("ignores the alert's own rule and other clusters in the rows", async () => {
    const rows = JSON.stringify({ hits: [{ key: "ScrapeTargetDown/3MoPp5SEbRwvYQVfkVhuaHZ2QFh", group_label: "cluster=c1" }, { key: "ScrapeTargetDown/B", group_label: "cluster=c10" }] });
    const out = await ask(reqNamed("DiskFull"), decider(history(hubFor(rows).hub)));
    expect(out.results.every((x) => x.verdict === "admit")).toBe(true);
  });

  it("glob patterns match whole rule names", () => {
    expect(globToRegExp("*ScrapeTargetDown*").test("[a]_ScrapeTargetDown")).toBe(true);
    expect(globToRegExp("Foo").test("FooBar")).toBe(false);
  });
});

describe("duplicate check", () => {
  it("hits a firing triage already reported", async () => {
    const req = multi();
    const triage = new MemoryTriageState();
    const g = req.groups[3]!;
    await triage.join(firingKey({ org: req.org, alertId: req.alert.id, groupKey: g.group_key, firingStartedAt: g.firing_started_at! }), { channel: "C1", ts: "1.1" });
    const { hub } = fakeHub(() => '{"hits":[]}');
    const decide = decider(history(hub), cfgFor(), { triage });
    await ask(req, decide); // the send a repeat is measured from
    const out = await ask(req, decide);
    expect(out.results.filter((r) => r.verdict === "suppress").map((r) => [r.group_key, r.reason])).toEqual([[g.group_key, "duplicate"]]);
  });
});

describe("duplicate check and escalated", () => {
  const setup = async (escalated?: boolean) => {
    const req = multi();
    const g = req.groups[3]!;
    const triage = new MemoryTriageState();
    await triage.join(firingKey({ org: req.org, alertId: req.alert.id, groupKey: g.group_key, firingStartedAt: g.firing_started_at! }), { channel: "C1", ts: "1.1" });
    const key = firingKey({ org: req.org, alertId: req.alert.id, groupKey: g.group_key, firingStartedAt: g.firing_started_at! });
    const keys: string[] = [];
    const read = triage.reported.bind(triage);
    triage.reported = async (k: string) => (keys.push(k), read(k));
    const body = escalated === undefined ? g : { ...g, escalated };
    const sent = { ...req, groups: req.groups.map((x) => (x === g ? body : x)) };
    const { hub } = fakeHub(() => '{"hits":[]}');
    const parsed = AdmissionRequest.parse(JSON.parse(JSON.stringify(sent)));
    const decide = decider(history(hub), cfgFor(), { triage });
    await ask(parsed, decide); // the send a repeat is measured from
    const out = await ask(parsed, decide);
    return { out: out.results.find((r) => r.group_key === g.group_key)!, readKey: () => keys.includes(key) };
  };

  it("does not hit an escalated group and does not read reported for it", async () => {
    const { out, readKey } = await setup(true);
    expect(out.verdict).toBe("admit");
    expect(out.reason).not.toBe("duplicate");
    expect(readKey()).toBe(false);
  });

  it("hits when escalated is false", async () => {
    expect((await setup(false)).out).toMatchObject({ verdict: "suppress", reason: "duplicate" });
  });

  it("treats a missing escalated as false", async () => {
    expect(AdmissionRequest.parse(JSON.parse(fixture("single-admit.request.json"))).groups[0]!.escalated).toBe(false);
    expect((await setup()).out).toMatchObject({ verdict: "suppress", reason: "duplicate" });
  });
});

describe("duplicate check with an empty group_key", () => {
  it("hits a firing triage reported under an empty group key, and only annotates it", async () => {
    const r = request("single-admit.request.json");
    const g = { ...r.groups[0]!, group_key: "", labels: {} };
    const req = { ...r, groups: [g] };
    const triage = new MemoryTriageState();
    await triage.join(firingKey({ org: req.org, alertId: req.alert.id, groupKey: "", firingStartedAt: g.firing_started_at! }), { channel: "C1", ts: "1.1" });
    const { hub } = fakeHub(() => '{"hits":[]}');
    const decide = decider(history(hub), cfgFor(), { triage });
    await ask(req, decide);
    const out = await ask(req, decide);
    expect(out.results.map((x) => [x.group_key, x.verdict, x.reason])).toEqual([["", "annotate", "duplicate"]]);
  });
});

describe("known cases", () => {
  const dir = mkdtempSync(join(tmpdir(), "cases-"));
  writeFileSync(join(dir, "a.yaml"), "id: c1\nstatus: active\nexpires_at: 2030-01-01T00:00:00Z\nmatch: { alert: Rule, labels: { cluster: c1 } }\nnote: Known noisy exporter.\n");
  writeFileSync(join(dir, "b.yml"), "id: c2\nstatus: retired\nexpires_at: 2030-01-01T00:00:00Z\nmatch: { alert: Rule }\nnote: Fixed.\n");
  writeFileSync(join(dir, "c.yaml"), "id: c3\nstatus: active\nexpires_at: 2020-01-01T00:00:00Z\nmatch: { alert: Rule }\nnote: Old.\n");
  const cases = loadCases(dir);

  it("matches the rule and every label exactly, active and unexpired only", () => {
    const now = Date.parse("2026-12-12T00:00:00Z");
    expect(matchCase(cases, "Rule", { cluster: "c1", job: "x" }, now)?.id).toBe("c1");
    expect(matchCase(cases, "Rule", { cluster: "c2" }, now)).toBeUndefined();
    expect(matchCase(cases, "Other", { cluster: "c1" }, now)).toBeUndefined();
  });

  it("rejects a file that does not match the schema", () => {
    const bad = mkdtempSync(join(tmpdir(), "cases-"));
    writeFileSync(join(bad, "x.yaml"), "id: x\nstatus: maybe\n");
    expect(() => loadCases(bad)).toThrow(/x\.yaml/);
  });

  it("requires expires_at", () => {
    const bad = mkdtempSync(join(tmpdir(), "cases-"));
    writeFileSync(join(bad, "x.yaml"), "id: x\nstatus: active\nmatch: { alert: Rule }\nnote: No end.\n");
    expect(() => loadCases(bad)).toThrow(/x\.yaml[\s\S]*expires_at/);
  });

  // A mounted ConfigMap: each key is a link through ..data into a timestamped directory, and none is fine.
  it("loads a mounted ConfigMap, empty or with cases", () => {
    const mount = mkdtempSync(join(tmpdir(), "cases-"));
    const data = "..2026_01_01_00_00_00.1";
    mkdirSync(join(mount, data));
    symlinkSync(data, join(mount, "..data"));
    expect(loadCases(mount)).toEqual([]);
    writeFileSync(join(mount, data, "c1.yaml"), "id: c1\nstatus: active\nexpires_at: 2030-01-01T00:00:00Z\nmatch: { alert: Rule }\nnote: Known.\n");
    symlinkSync(join("..data", "c1.yaml"), join(mount, "c1.yaml"));
    expect(loadCases(mount).map((c) => c.id)).toEqual(["c1"]);
  });

  it("suppresses by case, source case", async () => {
    const req = multi();
    const c = loadCases(dir).slice(0, 1).map((x) => ({ ...x, match: { alert: req.alert.name, labels: { cluster: "c0", job: "job0" } } }));
    const { hub, sqls } = flappingHub();
    const out = await ask(req, decider(history(hub), cfgFor(), { cases: c }));
    const byCase = out.results.find((r) => r.reason === "known_case");
    expect(byCase).toMatchObject({ group_key: req.groups[0]!.group_key, verdict: "suppress", source: "case", note: "Known noisy exporter." });
    // The flapping group is still found by the history query the other groups ran.
    expect(out.results.filter((r) => r.verdict === "suppress")).toHaveLength(2);
  });
});

describe("tripwire", () => {
  it("opens when the suppress share passes the limit with enough samples, and starts over", () => {
    const t = new Tripwire({ windowSec: 10, maxSuppressRatio: 0.5, minSamples: 4 });
    expect([true, true, true].map((s, i) => t.record(s, i))).toEqual([false, false, false]);
    expect(t.record(true, 3)).toBe(true);
    expect(t.record(true, 4)).toBe(false);
  });

  it("forgets samples older than the window", () => {
    const t = new Tripwire({ windowSec: 10, maxSuppressRatio: 0.5, minSamples: 2 });
    t.record(true, 0);
    expect(t.record(true, 20_000)).toBe(false);
  });

  it("does not count suppressed duplicates: a firing held back is asked about again at every evaluation", async () => {
    const redis = fakeRedis();
    const triage = new MemoryTriageState();
    const req = multi();
    for (const g of req.groups) await triage.join(firingKey({ org: req.org, alertId: req.alert.id, groupKey: g.group_key, firingStartedAt: g.firing_started_at! }), { channel: "C1", ts: "1.1" });
    const cfg = cfgFor("policy: { tripwire: { minSamples: 10 } }");
    const decide = decider(history(fakeHub(() => '{"hits":[]}').hub), cfg, { triage, state: new RedisAdmissionState(redis.client, log) });
    await ask(req, decide, cfg, redis.client); // the send a repeat is measured from
    for (let i = 0; i < 2; i++) {
      const out = await ask(req, decide, cfg, redis.client);
      expect(out.results.every((r) => r.verdict === "suppress" && r.reason === "duplicate")).toBe(true);
    }
    expect(redis.data.has("admission:tripwire")).toBe(false);
  });

  it("R1-1: annotated duplicates are sent, so they count as non-suppressed samples", async () => {
    const redis = fakeRedis();
    const triage = new MemoryTriageState();
    const req = multi();
    for (const g of req.groups) await triage.join(firingKey({ org: req.org, alertId: req.alert.id, groupKey: g.group_key, firingStartedAt: g.firing_started_at! }), { channel: "C1", ts: "1.1" });
    const cfg = cfgFor("policy: { suppressReasons: [flapping], tripwire: { minSamples: 1 } }");
    let flaps = false;
    const { hub } = fakeHub((sql) => (flaps && sql.includes("lag(_timestamp)") ? flapRows : '{"hits":[]}'));
    const decide = decider(history(hub), cfg, { triage, state: new RedisAdmissionState(redis.client, log) });
    expect((await ask(req, decide, cfg, redis.client)).results.every((r) => r.verdict === "annotate" && r.reason === "duplicate")).toBe(true);
    flaps = true;
    const other = { ...req, alert: { ...req.alert, id: "OtherAlert1" }, groups: [req.groups[1]!] };
    expect((await ask(other, decide, cfg, redis.client)).results[0]).toMatchObject({ verdict: "suppress", reason: "flapping" });
    expect(redis.data.has("admission:tripwire")).toBe(false);
  });

  it("admits while the marker lives and resumes when it expires", async () => {
    const { hub } = flappingHub();
    const redis = fakeRedis();
    const state = new RedisAdmissionState(redis.client, log);
    const cfg = cfgFor("policy: { tripwire: { windowSec: 600, maxSuppressRatio: 0.01, minSamples: 1 } }");
    const decide = decider(history(hub), cfg, { state });
    const req = multi();
    // Group 1 is suppressed and trips it.
    const first = await ask(req, decide, cfg, redis.client);
    expect(first.results.some((r) => r.verdict === "suppress")).toBe(true);
    expect(redis.data.has("admission:tripwire")).toBe(true);
    const other = { ...req, alert: { ...req.alert, updated_at: null } };
    expect((await ask(other, decide, cfg, redis.client)).results.every((r) => r.verdict === "admit" && r.reason === "disabled")).toBe(true);
    redis.data.delete("admission:tripwire");
    // The local copy of the marker is the same window; a fresh state sees only Redis.
    const fresh = decider(history(hub), cfg, { state: new RedisAdmissionState(redis.client, log) });
    expect((await ask({ ...other, alert: { ...other.alert, id: "OtherAlert1" } }, fresh, cfg, redis.client)).results.some((r) => r.verdict !== "admit" || r.reason !== "disabled")).toBe(true);
  });

  it("counts a group held by a known case once per window", async () => {
    const req = multi();
    const cases = [{ id: "k", status: "active" as const, match: { alert: req.alert.name, labels: {} }, note: "Known.", expires_at: "2099-01-01T00:00:00Z" }];
    const cfg = cfgFor("policy: { tripwire: { windowSec: 600, maxSuppressRatio: 0.5, minSamples: 3 } }");
    let t = Date.parse("2026-01-01T00:00:00Z");
    let opened = 0;
    const decide = decider(history(fakeHub(() => '{"hits":[]}').hub), cfg, { cases, now: () => t, onTripwire: () => opened++ });
    const askGroup = (i: number) => decide(req.groups[i]!, { req: { ...req, groups: [req.groups[i]!] }, signal: new AbortController().signal });
    for (let i = 0; i < 5; i++) expect(await askGroup(0)).toMatchObject({ verdict: "suppress", reason: "known_case" });
    expect(opened).toBe(0);
    // Past the window the same group is a sample again: the third one opens it.
    t += 601_000;
    await askGroup(1);
    await askGroup(2);
    expect(opened).toBe(0);
    await askGroup(0);
    expect(opened).toBe(1);
  });

  it("opens when many different groups are held by known cases", async () => {
    const req = multi();
    const cases = [{ id: "k", status: "active" as const, match: { alert: req.alert.name, labels: {} }, note: "Known.", expires_at: "2099-01-01T00:00:00Z" }];
    const cfg = cfgFor("policy: { tripwire: { minSamples: 3 } }");
    let opened = 0;
    const decide = decider(history(fakeHub(() => '{"hits":[]}').hub), cfg, { cases, onTripwire: () => opened++ });
    for (const g of req.groups.slice(0, 3)) await decide(g, { req: { ...req, groups: [g] }, signal: new AbortController().signal });
    expect(opened).toBe(1);
  });
});

describe("storm", () => {
  it("pauses suppress for a cluster with too many groups, not for others", async () => {
    const { hub } = flappingHub();
    const cfg = cfgFor("policy: { storm: { windowSec: 300, maxPerCluster: 1 } }");
    const out = await ask(multi(), decider(history(hub), cfg), cfg);
    // Every cluster has more than 1 group: the flapping group is only annotated.
    expect(out.results.filter((r) => r.verdict === "suppress")).toHaveLength(0);
    expect(out.results.find((r) => r.reason === "flapping")?.verdict).toBe("annotate");
  });

  it("does not pause below the limit", async () => {
    const { hub } = flappingHub();
    expect((await ask(multi(), decider(history(hub)))).results.filter((r) => r.verdict === "suppress")).toHaveLength(1);
  });
});

describe("markers and defer through the redis state", () => {
  it("keeps the first-ask marker past a rule's own maxSec", async () => {
    const { hub } = flappingHub();
    const redis = fakeRedis();
    const sets: number[] = [];
    const spy = { ...redis.client, set: async (k: string, v: string, m: string, n: number, nx?: string) => (k.startsWith("admission:first:") && sets.push(n), (redis.client as any).set(k, v, m, n, nx)) } as unknown as AdmissionRedis;
    const cfg = cfgFor("policy: { defer: { enabled: true }, rules: { \"[k8s-infra]_ScrapeTargetDown\": { defer: { sec: 7200, maxSec: 7200 } } } }");
    await ask(multi(), decider(history(hub), cfg, { state: new RedisAdmissionState(spy, log) }), cfg, spy);
    expect(Math.min(...sets)).toBe((7200 + 3600) * 1000);
  });

  it("release admits, off does not suppress, defer holds then annotates", async () => {
    const { hub } = flappingHub();
    const redis = fakeRedis();
    const state = new RedisAdmissionState(redis.client, log);
    const cfg = cfgFor();
    const req = multi();
    const decide = decider(history(hub), cfg, { state });
    redis.data.set("admission:off:" + req.alert.name, "1");
    const off = await ask(req, decide, cfg, redis.client);
    expect(off.results.filter((r) => r.verdict === "suppress")).toHaveLength(0);
    expect(off.results.find((r) => r.reason === "flapping")?.verdict).toBe("annotate");
    redis.data.delete("admission:off:" + req.alert.name);

    const dcfg = cfgFor("policy: { defer: { enabled: true, sec: 300 }, tripwire: { minSamples: 1000 } }");
    const dreq = { ...req, alert: { ...req.alert, id: "DeferAlert1" } };
    let t = 1_000_000;
    const ddecide = decider(history(hub), dcfg, { state, now: () => t });
    const held = await ask(dreq, ddecide, dcfg, redis.client);
    expect(held.results.filter((r) => r.reason === "deferred" && r.verdict === "suppress")).toHaveLength(37);
    t += 301_000;
    const after = await ask(dreq, ddecide, dcfg, redis.client);
    expect(after.results.filter((r) => r.verdict === "suppress")).toHaveLength(1);
    expect(after.results.filter((r) => r.verdict === "annotate" && r.reason === "deferred")).toHaveLength(37);
  });
});

describe("review findings", () => {
  const plain = () => fakeHub(() => '{"hits":[]}');

  it("R1-1: deferred verdicts are not tripwire samples", async () => {
    const redis = fakeRedis();
    const cfg = cfgFor("policy: { defer: { enabled: true } }");
    const decide = decider(history(plain().hub), cfg, { state: new RedisAdmissionState(redis.client, log) });
    const out = await ask(multi(), decide, cfg, redis.client);
    expect(out.results.every((r) => r.verdict === "suppress" && r.reason === "deferred")).toBe(true);
    expect(redis.data.has("admission:tripwire")).toBe(false);
  });

  it("R1-2: a cached suppress still passes release, off, tripwire and storm", async () => {
    const redis = fakeRedis();
    const cfg = cfgFor("policy: { tripwire: { minSamples: 1000 } }");
    const decide = decider(flappingHub().hub && history(flappingHub().hub), cfg, { state: new RedisAdmissionState(redis.client, log) });
    const handle = createAdmission({ cfg, metrics: new AdmissionMetrics(), log, decide, override: (decide as any).override, redis: redis.client });
    const req = multi();
    const flapKey = req.groups[1]!.group_key;
    const verdictOf = async () => (await handle(async () => req)).results.find((r) => r.group_key === flapKey)!;
    expect(await verdictOf()).toMatchObject({ verdict: "suppress", reason: "flapping" });
    expect(await verdictOf()).toMatchObject({ verdict: "suppress", source: "cache" });
    redis.data.set(`admission:off:${req.alert.name}`, "1");
    expect(await verdictOf()).toMatchObject({ verdict: "annotate", reason: "flapping" });
    redis.data.delete(`admission:off:${req.alert.name}`);
    const fp = fingerprint(req.org, req.alert.id, req.alert.updated_at, req.groups[1]!.labels);
    redis.data.set(`admission:release:${fp}`, "1");
    expect(await verdictOf()).toMatchObject({ verdict: "admit", reason: "released" });
    redis.data.delete(`admission:release:${fp}`);
    redis.data.set("admission:tripwire", "1");
    expect(await verdictOf()).toMatchObject({ verdict: "admit", reason: "disabled" });
  });

  it("R1-3: a duplicate verdict is not reused for the next firing of the group", async () => {
    const req = multi();
    const g = req.groups[3]!;
    const triage = new MemoryTriageState();
    await triage.join(firingKey({ org: req.org, alertId: req.alert.id, groupKey: g.group_key, firingStartedAt: g.firing_started_at! }), { channel: "C1", ts: "1.1" });
    const decide = decider(history(plain().hub), cfgFor(), { triage });
    const handle = createAdmission({ cfg: cfgFor(), metrics: new AdmissionMetrics(), log, decide, override: (decide as any).override });
    const one = (r: AdmissionRequest) => handle(async () => r).then((x) => x.results.find((y) => y.group_key === g.group_key)!);
    await one(req); // the send a repeat is measured from
    expect(await one(req)).toMatchObject({ verdict: "suppress", reason: "duplicate" });
    const next = { ...req, groups: req.groups.map((x) => (x === g ? { ...x, firing_started_at: g.firing_started_at! + 3_600_000_000 } : x)) };
    expect(await one(next)).toMatchObject({ verdict: "admit" });
  });

  it("R1-4: a refire after recovery is held again", async () => {
    const redis = fakeRedis();
    const cfg = cfgFor("policy: { defer: { enabled: true, sec: 300 }, tripwire: { minSamples: 1000 } }");
    let t = 1_000_000;
    const decide = decider(history(plain().hub), cfg, { state: new RedisAdmissionState(redis.client, log), now: () => t });
    const req = multi();
    const only = { ...req, groups: req.groups.slice(0, 1) };
    const run = (r: AdmissionRequest) => ask(r, decide, cfg, redis.client).then((x) => x.results[0]!);
    expect(await run(only)).toMatchObject({ verdict: "suppress", reason: "deferred" });
    t += 400_000;
    expect(await run(only)).toMatchObject({ verdict: "annotate", reason: "deferred" });
    const refire = { ...only, groups: [{ ...only.groups[0]!, firing_started_at: only.groups[0]!.firing_started_at! + 500_000_000 }] };
    expect(await run(refire)).toMatchObject({ verdict: "suppress", reason: "deferred" });
  });
});

describe("review findings, smaller", () => {
  it("R1-6: reported reads without creating an entry", async () => {
    const s = new MemoryTriageState();
    expect(await s.reported("f")).toBe(false);
    expect(await s.claim("f")).toBe(true);
    await s.join("g", { channel: "C", ts: "1" });
    expect(await s.reported("g")).toBe(true);
    expect(await s.reported("f")).toBe(false);
  });

  it("R1-7: warns once per org when the SearchSQL tool is missing", async () => {
    const warns: unknown[] = [];
    const h = createHistory({ hub: { tools: () => [], guard } as never, serverFor: () => "o2", cacheSec: 1, timeoutMs: 100, captureContent: false, log: { warn: (o: unknown) => void warns.push(o) } as never });
    await h.flappingGroups("default", "A1", { frequencySec: 60, windowHours: 6, minFlips: 6 });
    await h.flappingGroups("default", "A2", { frequencySec: 60, windowHours: 6, minFlips: 6 });
    expect(warns).toHaveLength(1);
  });
});

describe("round 2", () => {
  const manyGroups = (n: number) => {
    const r = multi();
    const g0 = r.groups[0]!;
    return { ...r, groups: Array.from({ length: n }, (_, i) => ({ ...g0, group_key: `g${String(i).padStart(30, "0")}`, labels: { cluster: `c${i}`, job: `job${i}` } })) };
  };

  it("R2-1: groups past their hold are non-suppressed samples, so flapping ones do not trip the tripwire", async () => {
    const redis = fakeRedis();
    const cfg = cfgFor("policy: { defer: { enabled: true, sec: 300 } }");
    const flap = JSON.stringify({ hits: Array.from({ length: 25 }, (_, i) => ({ group_label: `cluster=c${i},job=job${i}`, gaps: 5 })) });
    const { hub } = fakeHub((sql) => (sql.includes("lag(_timestamp)") ? flap : '{"hits":[]}'));
    let t = 1_000_000;
    const decide = decider(history(hub), cfg, { state: new RedisAdmissionState(redis.client, log), now: () => t });
    const all = manyGroups(80);
    // Clean groups are 25..79; flapping are 0..24, asked only in the second round.
    const clean = { ...all, groups: all.groups.slice(25) };
    await ask(clean, decide, cfg, redis.client);
    t += 400_000;
    const second = { ...all, groups: [...all.groups.slice(25), ...all.groups.slice(0, 25)] };
    const out = await ask(second, decide, cfg, redis.client);
    expect(out.results.filter((r) => r.reason === "flapping" && r.verdict === "suppress")).toHaveLength(25);
    expect(redis.data.has("admission:tripwire")).toBe(false);
  });

  it("R2-2: without firing_started_at nothing is held and no marker is used", async () => {
    const redis = fakeRedis();
    const cfg = cfgFor("policy: { defer: { enabled: true, sec: 300 }, tripwire: { minSamples: 1000 } }");
    const decide = decider(history(fakeHub(() => '{"hits":[]}').hub), cfg, { state: new RedisAdmissionState(redis.client, log) });
    // updated_at null: no verdict cache between the asks.
    const one = { ...multi(), alert: { ...multi().alert, updated_at: null }, groups: multi().groups.slice(0, 1) };
    const withTs = (ts: number | null) => ({ ...one, groups: [{ ...one.groups[0]!, firing_started_at: ts }] });
    const run = (r: AdmissionRequest) => ask(r, decide, cfg, redis.client).then((x) => x.results[0]!);
    expect(await run(withTs(null))).toMatchObject({ verdict: "admit", reason: "none" });
    expect([...redis.data.keys()].some((k) => k.startsWith("admission:first:"))).toBe(false);
    expect(await run(withTs(5))).toMatchObject({ verdict: "suppress", reason: "deferred" });
    expect(await run(withTs(null))).toMatchObject({ verdict: "admit", reason: "none" });
  });

  it("R3-1: the first ask of each hold is a non-suppressed sample, in the same request as flapping groups", async () => {
    const redis = fakeRedis();
    const cfg = cfgFor("policy: { defer: { enabled: true, sec: 300 } }");
    const flap = JSON.stringify({ hits: Array.from({ length: 25 }, (_, i) => ({ group_label: `cluster=c${i},job=job${i}`, gaps: 5 })) });
    const { hub } = fakeHub((sql) => (sql.includes("lag(_timestamp)") ? flap : '{"hits":[]}'));
    const decide = decider(history(hub), cfg, { state: new RedisAdmissionState(redis.client, log) });
    const all = manyGroups(80);
    const req = { ...all, groups: [...all.groups.slice(25), ...all.groups.slice(0, 25)] };
    const out = await ask(req, decide, cfg, redis.client);
    expect(out.results.filter((r) => r.reason === "flapping" && r.verdict === "suppress")).toHaveLength(25);
    expect(redis.data.has("admission:tripwire")).toBe(false);
  });

  it("R3-2: a full local marker map does not evict live markers and does not hold the ask", async () => {
    const state = new RedisAdmissionState(undefined, log);
    for (let i = 0; i < 10_000; i++) await state.firstAsked(`k${i}`, 3_600_000, 1000);
    expect(await state.firstAsked("new", 3_600_000, 1000)).toBeUndefined();
    expect(await state.firstAsked("k0", 3_600_000, 2000)).toEqual({ at: 1000, created: false });
  });
});

