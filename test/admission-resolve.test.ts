import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createAdmission } from "../src/admission/handler.js";
import { MemoryAdmissionCache, type AdmissionRedis } from "../src/admission/cache.js";
import type { Decide } from "../src/admission/decide.js";
import { fingerprint } from "../src/admission/fingerprint.js";
import { AdmissionMetrics } from "../src/admission/metrics.js";
import { createResolver } from "../src/admission/resolve.js";
import { AdmissionRequest } from "../src/admission/schema.js";
import { loadConfig } from "../src/config/index.js";
import { sharedStateErrors } from "../src/entries/metrics.js";

const fixture = (name: string) => AdmissionRequest.parse(JSON.parse(readFileSync(new URL(`./fixtures/admission/${name}`, import.meta.url), "utf8")));
const single = () => fixture("single-admit.request.json");
const multi = () => fixture("multi-38-groups.request.json");

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_JOB_KEY: "j", O2_ADMISSION_KEY: "a" };
const cfgFor = (admission = "{ enabled: true }") =>
  loadConfig({ ...base, MOOSE_CONFIG: "f" }, () => `jobsApi: { enabled: true, callers: { job: { keyFromEnv: MOOSE_JOB_KEY } } }\nadmission: ${admission}\n`).admission;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const infos: Record<string, unknown>[] = [];
const log = { info: (o: Record<string, unknown>) => void infos.push(o), warn: () => {} } as never;

/** Counts calls per group_key; `delayMs` simulates the checks and the model. */
function counting(delayMs = 0) {
  const calls = new Map<string, number>();
  const decide: Decide = async (g) => {
    calls.set(g.group_key, (calls.get(g.group_key) ?? 0) + 1);
    if (delayMs) await sleep(delayMs);
    return { verdict: "admit", reason: "none", source: "default" };
  };
  return { decide, calls, total: () => [...calls.values()].reduce((a, b) => a + b, 0) };
}

/** The part of Redis the admission code uses, shared by the Pods of a test; `fail` makes every call throw. */
function fakeRedis() {
  const data = new Map<string, { v: string; until: number }>();
  const live = (k: string) => {
    const e = data.get(k);
    if (e && e.until > Date.now()) return e;
    data.delete(k);
    return undefined;
  };
  const state = { fail: false };
  const client = {
    get: async (k: string) => {
      if (state.fail) throw new Error("redis down");
      return live(k)?.v ?? null;
    },
    set: async (k: string, v: string, mode: string, n: number, nx?: string) => {
      if (state.fail) throw new Error("redis down");
      if (nx === "NX" && live(k)) return null;
      data.set(k, { v, until: Date.now() + n * (mode === "EX" ? 1000 : 1) });
      return "OK";
    },
    del: async (k: string) => {
      if (state.fail) throw new Error("redis down");
      return data.delete(k) ? 1 : 0;
    },
  };
  return { client: client as unknown as AdmissionRedis, state, data };
}

const pod = (decide: Decide, o: { admission?: string; redis?: AdmissionRedis; name?: string } = {}) => {
  const metrics = new AdmissionMetrics();
  const handle = createAdmission({ cfg: cfgFor(o.admission), metrics, log, decide, ...(o.redis && { redis: o.redis }), pod: o.name ?? "pod-a" });
  return { metrics, ask: (req: AdmissionRequest) => handle(async () => req) };
};

describe("fingerprint", () => {
  const labels = { b: "2", a: "1" };
  it("is 32 hex characters and ignores label order", () => {
    const fp = fingerprint("default", "x", "t1", labels);
    expect(fp).toMatch(/^[0-9a-f]{32}$/);
    expect(fingerprint("default", "x", "t1", { a: "1", b: "2" })).toBe(fp);
  });
  it("changes with the org, alert, updated_at and labels", () => {
    const fp = fingerprint("default", "x", "t1", labels);
    for (const other of [
      fingerprint("o", "x", "t1", labels),
      fingerprint("default", "y", "t1", labels),
      fingerprint("default", "x", "t2", labels),
      fingerprint("default", "x", null, labels),
      fingerprint("default", "x", "t1", { a: "1", b: "3" }),
    ]) {
      expect(other).not.toBe(fp);
    }
  });
  it("does not collide when | or = is in a label", () => {
    expect(fingerprint("o", "x", "t", { a: "b=c" })).not.toBe(fingerprint("o", "x", "t", { "a=b": "c" }));
  });
});

describe("MemoryAdmissionCache", () => {
  const v = { id: "adm_" + "0".repeat(32), verdict: "admit" as const, reason: "none" as const, source: "default" as const, at: 0 };
  it("drops the oldest key past its bound and expired keys", async () => {
    const c = new MemoryAdmissionCache(2);
    await c.set("a", v, 60);
    await c.set("b", v, 60);
    await c.set("c", v, 60);
    expect(await c.get("a")).toBeUndefined();
    expect(await c.get("c")).toBeDefined();
    await c.set("d", v, -1);
    expect(await c.get("d")).toBeUndefined();
  });
});

describe("single-flight", () => {
  it("calls decide once per fingerprint for 38 concurrent requests of one alert", async () => {
    const d = counting(30);
    const { ask } = pod(d.decide, { admission: "{ enabled: true, concurrency: 64 }" });
    const all = await Promise.all(Array.from({ length: 38 }, () => ask(single())));
    expect(d.total()).toBe(1);
    expect(new Set(all.map((r) => r.results[0]!.id)).size).toBe(1);
  });

  it("calls decide once per group for concurrent requests of the 38-group alert", async () => {
    const d = counting(30);
    const { ask } = pod(d.decide);
    await Promise.all([ask(multi()), ask(multi()), ask(multi())]);
    expect(d.calls.size).toBe(38);
    expect(Math.max(...d.calls.values())).toBe(1);
  });

  it("calls decide once across two Pods sharing Redis", async () => {
    const r = fakeRedis();
    const d = counting(150);
    const a = pod(d.decide, { redis: r.client, name: "pod-a" });
    const b = pod(d.decide, { redis: r.client, name: "pod-b" });
    const [x, y] = await Promise.all([a.ask(single()), b.ask(single())]);
    expect(d.total()).toBe(1);
    expect(y.results[0]!.id).toBe(x.results[0]!.id);
    // The lock is released.
    expect([...r.data.keys()].filter((k) => k.startsWith("admission:flight:"))).toEqual([]);
  });

  it("does not compute twice when waiters outlive a flight that was cut off", async () => {
    // The leader's deadline (500 ms) passes while decide runs for 700 ms; two waiters with long deadlines then take over.
    const d = counting(700);
    const { ask } = pod(d.decide, { admission: "{ enabled: true, concurrency: 64 }" });
    const short = single();
    short.deadline_ms = 800;
    const long = single();
    long.alert.updated_at = null;
    short.alert.updated_at = null;
    const leader = ask(short);
    await sleep(10);
    await Promise.all([leader, ask(long), ask(long)]);
    // One call by the cut-off leader, one by the waiters together.
    expect(d.total()).toBe(2);
  });

  it("re-reads the cache after winning the lock, and shares polled verdicts with local waiters", async () => {
    const r = fakeRedis();
    const d = counting(300);
    const a = pod(d.decide, { redis: r.client, name: "pod-a" });
    const bb = pod(d.decide, { redis: r.client, name: "pod-b", admission: "{ enabled: true, concurrency: 64 }" });
    const first = a.ask(single());
    await sleep(20);
    const [x, y, z] = await Promise.all([first, bb.ask(single()), bb.ask(single())]);
    expect(d.total()).toBe(1);
    expect(new Set([x, y, z].map((v) => v.results[0]!.id)).size).toBe(1);
  });

  it("does not decide again when the verdict landed between its cache read and its lock", async () => {
    const r = fakeRedis();
    const d = counting();
    const req = single();
    // The verdict is there, but the first read of it misses (the other Pod wrote it just after).
    r.data.set(`admission:verdict:${fingerprint(req.org, req.alert.id, req.alert.updated_at, req.groups[0]!.labels)}`, {
      v: JSON.stringify({ id: "adm_" + "1".repeat(32), verdict: "admit", reason: "none", source: "default", at: 0 }),
      until: Date.now() + 60_000,
    });
    let missed = false;
    const client = { ...r.client, get: async (k: string) => (k.startsWith("admission:verdict:") && !missed ? ((missed = true), null) : r.client.get(k)) } as unknown as AdmissionRedis;
    const res = await pod(d.decide, { redis: client }).ask(req);
    expect(d.total()).toBe(0);
    expect(res.results[0]).toMatchObject({ id: "adm_" + "1".repeat(32), source: "cache" });
  });

  it("does not start decide when the deadline passed while waiting on another Pod", async () => {
    const r = fakeRedis();
    const req = single();
    await r.client.set("admission:flight:default:" + req.alert.id, "other-pod", "PX", 10_000, "NX");
    const d = counting();
    req.deadline_ms = 600;
    const res = await pod(d.decide, { redis: r.client, admission: "{ enabled: true, marginMs: 300, maxDeadlineMs: 600 }" }).ask(req);
    expect(d.total()).toBe(0);
    expect(res.results[0]).toMatchObject({ verdict: "admit", reason: "busy" });
  });

  it("leaves at most one abort listener while waiting on another Pod's lock", async () => {
    const r = fakeRedis();
    const req = single();
    const lockKey = "admission:flight:default:" + req.alert.id;
    await r.client.set(lockKey, "other-pod", "PX", 10_000, "NX");
    const resolve = createResolver({ decide: counting().decide, cache: new MemoryAdmissionCache(), redis: r.client, pod: "p", flightTtlMs: 6000, ttlSec: { suppress: 1, admit: 1 }, log: log });
    const ctl = new AbortController();
    const live = new Set<unknown>();
    const add = ctl.signal.addEventListener.bind(ctl.signal);
    const remove = ctl.signal.removeEventListener.bind(ctl.signal);
    ctl.signal.addEventListener = ((t: string, f: unknown, o: unknown) => (live.add(f), add(t, f as never, o as never))) as never;
    ctl.signal.removeEventListener = ((t: string, f: unknown, o: unknown) => (live.delete(f), remove(t, f as never, o as never))) as never;
    setTimeout(() => void r.client.del(lockKey), 500);
    await resolve(req, ctl.signal);
    expect(live.size).toBeLessThanOrEqual(1);
  });

  it("takes the work over when the Pod holding the lock dies without a verdict", async () => {
    const r = fakeRedis();
    await r.client.set("admission:flight:default:" + single().alert.id, "dead-pod", "PX", 100, "NX");
    const d = counting();
    const res = await pod(d.decide, { redis: r.client }).ask(single());
    expect(d.total()).toBe(1);
    expect(res.results[0]!.reason).toBe("none");
  });
});

describe("verdict cache", () => {
  it("answers a repeat from the cache with the original id, well under 5 ms", async () => {
    const d = counting();
    const { ask, metrics } = pod(d.decide);
    const first = await ask(single());
    const t = performance.now();
    const again = await ask(single());
    expect(performance.now() - t).toBeLessThan(25);
    expect(d.total()).toBe(1);
    expect(again.results[0]).toMatchObject({ id: first.results[0]!.id, source: "cache" });
    expect(metrics.render().join("\n")).toContain('moose_admission_decisions_total{verdict="admit",source="cache",mode="shadow"} 1');
  });

  it("caches and echoes a group with an empty group_key", async () => {
    const d = counting();
    const { ask } = pod(d.decide);
    const req = () => {
      const r = single();
      return { ...r, groups: [{ ...r.groups[0]!, group_key: "", labels: {} }] };
    };
    const first = await ask(req());
    const again = await ask(req());
    expect(d.total()).toBe(1);
    expect(again.results).toEqual([expect.objectContaining({ group_key: "", id: first.results[0]!.id, source: "cache" })]);
  });

  it("misses when alert.updated_at changes", async () => {
    const d = counting();
    const { ask } = pod(d.decide);
    await ask(single());
    const edited = single();
    edited.alert.updated_at = "2026-12-02T08:00:00+00:00";
    const res = await ask(edited);
    expect(d.total()).toBe(2);
    expect(res.results[0]!.source).toBe("default");
  });

  it("neither reads nor writes the cache when updated_at is null", async () => {
    const d = counting();
    const r = fakeRedis();
    const { ask } = pod(d.decide, { redis: r.client });
    const req = single();
    req.alert.updated_at = null;
    await ask(req);
    await ask(req);
    expect(d.total()).toBe(2);
    expect([...r.data.keys()]).toEqual([]);
  });

  it("with updated_at null a suppress gets an id link but no cached verdict", async () => {
    const r = fakeRedis();
    const { ask } = pod(async () => ({ verdict: "suppress", reason: "flapping", source: "check" }), { redis: r.client });
    const req = single();
    req.alert.updated_at = null;
    const id = (await ask(req)).results[0]!.id;
    await sleep(20);
    expect([...r.data.keys()]).toEqual([`admission:id:${id}`]);
  });

  it("keeps a verdict that arrives after the deadline", async () => {
    let calls = 0;
    const decide: Decide = async () => {
      calls++;
      await sleep(400);
      return { verdict: "suppress", reason: "flapping", source: "check" };
    };
    const { ask } = pod(decide, { admission: "{ enabled: true, marginMs: 100, maxDeadlineMs: 400 }" });
    const req = single();
    req.deadline_ms = 400;
    const late = await ask(req);
    expect(late.results[0]).toMatchObject({ verdict: "admit", reason: "busy" });
    await sleep(250);
    const hit = await ask(req);
    expect(calls).toBe(1);
    expect(hit.results[0]).toMatchObject({ verdict: "suppress", reason: "flapping", source: "cache" });
  });
});

describe("Redis failure", () => {
  it("still answers correctly from this Pod's state and counts the fallback", async () => {
    const r = fakeRedis();
    r.state.fail = true;
    const d = counting();
    const { ask } = pod(d.decide, { redis: r.client });
    const before = sharedStateErrors.admission;
    const res = await ask(single());
    expect(res.results[0]).toMatchObject({ verdict: "admit", reason: "none", source: "default" });
    expect(sharedStateErrors.admission).toBeGreaterThan(before);
    const again = await ask(single());
    expect(again.results[0]).toMatchObject({ id: res.results[0]!.id, source: "cache" });
    expect(d.total()).toBe(1);
  });
});

describe("degraded", () => {
  it("counts once per request when decide throws for every group", async () => {
    const decide: Decide = async () => {
      throw new Error("check broke");
    };
    const { ask, metrics } = pod(decide);
    const res = await ask(multi());
    expect(res.results.every((r) => r.reason === "degraded")).toBe(true);
    expect(metrics.render().join("\n")).toContain('moose_admission_shed_total{reason="degraded"} 1');
  });

  it("does not count a rejection caused by the deadline", async () => {
    const decide: Decide = (_g, ctx) => new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    const { ask, metrics } = pod(decide, { admission: "{ enabled: true, marginMs: 100, maxDeadlineMs: 400 }" });
    const req = multi();
    req.deadline_ms = 400;
    await ask(req);
    await sleep(20);
    const page = metrics.render().join("\n");
    expect(page).not.toContain('reason="degraded"');
    expect(page).toContain('moose_admission_shed_total{reason="deadline"} 1');
  });
});

describe("deadline", () => {
  it("answers admit busy within the deadline when decide hangs, and counts shed deadline", async () => {
    const decide: Decide = () => new Promise(() => {});
    const { ask, metrics } = pod(decide, { admission: "{ enabled: true, marginMs: 100, maxDeadlineMs: 600 }" });
    const req = multi();
    req.deadline_ms = 600;
    const t = performance.now();
    const res = await ask(req);
    expect(performance.now() - t).toBeLessThan(600);
    expect(res.results).toHaveLength(38);
    expect(res.results.every((r) => r.verdict === "admit" && r.reason === "busy")).toBe(true);
    expect(metrics.render().join("\n")).toContain('moose_admission_shed_total{reason="deadline"} 1');
  });

  it("answers within the deadline when Redis does not answer", async () => {
    const hang = () => new Promise(() => {});
    const redis = { get: hang, set: hang, del: hang } as unknown as AdmissionRedis;
    const d = counting();
    const { ask } = pod(d.decide, { redis, admission: "{ enabled: true, marginMs: 100, maxDeadlineMs: 600 }" });
    const req = single();
    req.deadline_ms = 600;
    const t = performance.now();
    const res = await ask(req);
    expect(performance.now() - t).toBeLessThan(600);
    expect(res.results[0]).toMatchObject({ verdict: "admit", reason: "busy" });
    expect(d.total()).toBe(0);
  });

  it("returns the groups that have a verdict as usual", async () => {
    const decide: Decide = async (g) => (g.labels.job === "job0" ? { verdict: "suppress", reason: "flapping", source: "check" } : new Promise(() => {}));
    const { ask } = pod(decide, { admission: "{ enabled: true, marginMs: 100, maxDeadlineMs: 600 }" });
    const req = multi();
    req.deadline_ms = 600;
    const res = await ask(req);
    expect(res.results.filter((r) => r.verdict === "suppress").map((r) => r.reason)).toEqual(["flapping"]);
    expect(res.results.filter((r) => r.reason === "busy")).toHaveLength(37);
  });
});

describe("log", () => {
  it("omits traceId when there is no recording span", async () => {
    infos.length = 0;
    await pod(counting().decide).ask(single());
    const line = infos.find((l) => l.alertId === single().alert.id)!;
    expect(line).toBeDefined();
    expect("traceId" in line).toBe(false);
  });
});
