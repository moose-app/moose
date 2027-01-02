import { readFileSync } from "node:fs";
import type { Logger } from "pino";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createAdmission, type AdmissionOptions } from "../src/admission/handler.js";
import { AdmissionMetrics } from "../src/admission/metrics.js";
import { createRouter } from "../src/admission/route.js";
import { AdmissionResponse, Reason, Source, Verdict } from "../src/admission/schema.js";
import { CatalogStore, createCatalog } from "../src/catalog/store.js";
import { loadConfig } from "../src/config/index.js";
import { skillsFor } from "../src/skills/registry.js";

const CATALOG = `
default: { team: sre, channels: [C000SRE], oncall: { name: SRE, slack: S000SRE } }
services:
  - name: payment-api
    team: payments
    channels: [C000PAY, C000PAY2]
    oncall: { name: Pay, slack: S000PAY }
    alerts: [{ match: { alertname: "Payment*" } }, { match: { service: payment-api } }]
  - name: search
    team: search
    channels: [C000SEARCH]
    oncall: { name: Search, slack: S000SEA }
    alerts: [{ match: { job: indexer } }]
    runtime: [{ cluster: c1, namespaces: [search] }]
`;

const fixture = JSON.parse(readFileSync(new URL("./fixtures/admission/single-admit.request.json", import.meta.url), "utf8"));
const request = (name: string, labels: Record<string, string>[], extra: object = {}) => ({
  ...fixture,
  alert: { ...fixture.alert, name },
  groups: labels.map((l, i) => ({ ...fixture.groups[0], group_key: `g${i}`, labels: l })),
  ...extra,
});

const fakeLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
const cfg = loadConfig(
  { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", K: "k", O2_ADMISSION_KEY: "a", MOOSE_CONFIG: "f" },
  () => "jobsApi: { enabled: true, callers: { job: { keyFromEnv: K } } }\nadmission: { enabled: true }",
).admission;

function setup(o: Partial<AdmissionOptions> = {}, now?: () => number) {
  let text = CATALOG;
  const log = fakeLog();
  const catalog = new CatalogStore({ path: "p", log, read: () => [{ name: "c.yaml", text }] });
  const router = createRouter({ catalog, log, ...(now && { now }) });
  // No time limit here: a loaded machine can spend the slice before the last group. The limit has its own tests.
  const handle = createAdmission({ cfg, metrics: new AdmissionMetrics(), log, route: (req, results) => router(req, results, Infinity), ...o });
  const ask = async (req: unknown) => AdmissionResponse.parse(await handle(async () => req)).results;
  const lines = () => log.info.mock.calls.filter((c) => c[1] === "admission route").map((c) => c[0]);
  return { ask, log, lines, catalog, set: (t: string) => (text = t) };
}

const PAY = { team: "payments", channel: "C000PAY" };
const SRE = { team: "sre", channel: "C000SRE" };

describe("admission route", () => {
  it("names the owner by alert selector, then runtime, else the default", async () => {
    const { ask } = setup();
    const res = await ask(request("Disk full", [{ service: "payment-api" }, { cluster: "c1", namespace: "search" }, { namespace: "search" }, { cluster: "c2", namespace: "search" }, {}]));
    expect(res.map((r) => r.route)).toEqual([
      { ...PAY, basis: "alert" },
      { team: "search", channel: "C000SEARCH", basis: "runtime" },
      { team: "search", channel: "C000SEARCH", basis: "runtime" },
      { ...SRE, basis: "not_found" },
      { ...SRE, basis: "not_found" },
    ]);
    // The rule's name is the alertname, whatever a group label says.
    expect((await ask(request("PaymentErrors", [{ alertname: "other" }])))[0]!.route).toEqual({ ...PAY, basis: "alert" });
  });

  it("gives a conflict to the default owner without asking the runtime", async () => {
    const { ask } = setup();
    const res = await ask(request("Disk full", [{ service: "payment-api", job: "indexer", cluster: "c1", namespace: "search" }]));
    expect(res[0]!.route).toEqual({ ...SRE, basis: "conflict" });
  });

  it("routes a cached verdict by the current request and catalog", async () => {
    const { ask, catalog, set } = setup({ decide: async () => ({ verdict: "suppress", reason: "flapping", source: "check" }) });
    const req = request("PaymentErrors", [{ a: "1" }]);
    expect((await ask(req))[0]).toMatchObject({ source: "check", route: PAY });
    set(CATALOG.replace("team: payments", "team: billing"));
    catalog.reload();
    expect((await ask(req))[0]).toMatchObject({ source: "cache", route: { team: "billing" } });
    // Same rule id and labels, so the same fingerprint; the route follows the name sent now.
    expect((await ask(request("Disk full", [{ a: "1" }])))[0]).toMatchObject({ source: "cache", route: SRE });
  });

  it("logs a distinct answer once a day, without other labels", async () => {
    let t = Date.parse("2026-01-01T12:00:00Z");
    const { ask, lines } = setup({}, () => t);
    const req = request("Disk full", [
      { namespace: "x", pod: "a" },
      { namespace: "x", pod: "b" },
    ]);
    await ask(req);
    await ask(req);
    expect(lines()).toEqual([{ org: "default", alertId: fixture.alert.id, alert: "Disk full", labels: { namespace: "x" }, ...SRE, basis: "not_found", id: expect.any(String) }]);
    t += 86_400_000;
    await ask(req);
    expect(lines()).toHaveLength(2);
  });

  it("keeps a secret in the alert's name out of the log line", async () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    const { ask, lines } = setup();
    await ask(request(`Disk full ${canary}`, [{ namespace: "x" }]));
    expect(lines()).toMatchObject([{ alert: "Disk full [REDACTED]" }]);
    expect(JSON.stringify(lines())).not.toContain(canary);
  });

  it("leaves the field out when the lookup throws", async () => {
    const log = fakeLog();
    const route = createRouter({
      catalog: {
        route: () => {
          throw new Error("boom");
        },
      },
      log,
    });
    const { ask } = setup({ route });
    const res = await ask(request("A", [{}]));
    expect(res[0]).toMatchObject({ verdict: "admit", reason: "none" });
    expect(res[0]).not.toHaveProperty("route");
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it("stops at its time limit", async () => {
    const { catalog, log } = setup();
    const results = [{ group_key: "g0", id: "i", verdict: "admit" as const, reason: "none" as const, source: "default" as const }];
    createRouter({ catalog, log })(request("A", [{}]), results, performance.now() - 1);
    expect(results[0]).not.toHaveProperty("route");
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ unrouted: 1 }), "admission routes cut off");
  });

  it("routes a request cut off by its deadline, within a small slice", async () => {
    const slow = vi.fn(async () => new Promise<never>(() => {}));
    const real = createRouter({ catalog: setup().catalog, log: fakeLog() });
    let slice = Number.NaN;
    const { ask } = setup({ decide: slow, route: (req, results, until) => ((slice = until - performance.now()), real(req, results, until)) });
    const res = await ask(request("A", [{}], { deadline_ms: cfg.marginMs + 20 }));
    expect(res[0]).toMatchObject({ reason: "busy", route: { ...SRE, basis: "not_found" } });
    expect(slice).toBeLessThanOrEqual(50);
  });

  it("spends at most its slice when the verdicts come early", async () => {
    let slice = Number.NaN;
    const { ask } = setup({ route: (_req, _results, until) => void (slice = until - performance.now()) });
    await ask(request("A", [{}]));
    // The deadline is seconds away: only the cap keeps the slice short.
    expect(slice).toBeLessThanOrEqual(50);
  });

  it("does no route work when the pool is full", async () => {
    const route = vi.fn();
    const { ask } = setup({ cfg: { ...cfg, concurrency: 0 }, route });
    expect((await ask(request("A", [{}])))[0]).toMatchObject({ reason: "busy" });
    expect(route).not.toHaveBeenCalled();
  });

  it("has no route without time for the request", async () => {
    const { ask } = setup();
    const res = await ask(request("A", [{}], { deadline_ms: 1 }));
    expect(res[0]).toMatchObject({ reason: "busy" });
    expect(res[0]).not.toHaveProperty("route");
  });

  it("is ignored by a caller of the contract without it", async () => {
    const before = z.object({ v: z.literal(1), results: z.array(z.object({ group_key: z.string(), id: z.string(), verdict: Verdict, reason: Reason, note: z.string().optional(), source: Source })) });
    const { ask } = setup();
    const results = await ask(request("A", [{}]));
    expect(results[0]).toHaveProperty("route");
    expect(before.parse({ v: 1, results }).results[0]).not.toHaveProperty("route");
  });

  it("answers as before when the catalog does not load", async () => {
    const log = fakeLog() as unknown as Logger;
    const bad = { path: "/no/such/catalog", reloadSec: 30 };
    expect(() => createCatalog(bad, log)).toThrow();
    expect(createCatalog(bad, log, true)).toBeUndefined();
    // Nor is service-owner offered, or its triggers would take "who owns this" from the router.
    const names = (loaded: boolean) => skillsFor({ skills: { disabled: [] }, jira: {}, catalog: bad } as unknown as Parameters<typeof skillsFor>[0], loaded).map((s) => s.name);
    expect(names(false)).not.toContain("service-owner");
    expect(names(true)).toContain("service-owner");
    const { ask } = setup({ route: undefined });
    expect((await ask(request("A", [{}])))[0]).toEqual({ group_key: "g0", id: expect.any(String), verdict: "admit", reason: "none", source: "default" });
  });
});
