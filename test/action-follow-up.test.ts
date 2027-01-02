import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createActions } from "../src/actions/index.js";
import { FollowUps, worse, type FollowUpOptions } from "../src/actions/follow-up.js";
import { ActionService } from "../src/actions/service.js";
import { checkAlert, checkCluster, lookbackMinutes, type AlertCheck, type AlertRef, type ClusterCheck } from "../src/actions/verify.js";
import { Catalog } from "../src/catalog/catalog.js";
import type { ClusterQuery, ClusterResult } from "../src/cluster-reader/schema.js";
import { actionsSchema } from "../src/config/actions.js";
import { writeControlsSchema } from "../src/config/write-controls.js";
import { McpGuard } from "../src/guardrails/tools.js";
import { Database } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { PgWriteControls } from "../src/write-controls/postgres.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const [OWNER, ONCALL] = ["U0OWNER", "U0ONCALL"];
const TARGET = { cluster: "prod-1", namespace: "pay", name: "api" };
/** The guard as startMcp builds it, with the default limits. */
const realGuard = () =>
  new McpGuard({
    servers: [{ name: "o2", allowTools: ["tools_call", "SearchSQL", "PrometheusRangeQuery"], innerAllow: ["GetAlert"], argAllow: {} }],
    maxArgChars: 20_000,
    outputChars: 16_000,
    limits: { defaultRangeSec: 3600, maxRangeSec: 30 * 86_400, sqlDefaultLimit: 100, sqlMaxLimit: 1000, promMaxPoints: 1000 },
  });

describe("the cluster's state after a restart", () => {
  const rollout = (state: string, selector: object = { app: "api" }) => ({ ok: true as const, data: { items: [{ rollout: { state, detail: `${state} detail` }, selector }] } });
  const pods = (...items: object[]) => ({ ok: true as const, data: { items: items as Record<string, unknown>[] } });
  const healthy = { name: "api-1", phase: "Running", ready: true, labels: { app: "api" } };
  const stuck = { name: "api-2", phase: "Pending", ready: false, labels: { app: "api" }, containers: [{ name: "c", ready: false, state: "waiting", reason: "ImagePullBackOff", restarts: 3 }] };
  const check = (r: ClusterResult, p: ClusterResult = pods(healthy)) => checkCluster({ read: async (_c: string, q: ClusterQuery) => (q.query === "rollout" ? r : p) }, TARGET);

  it("is ok only with a complete rollout and every Pod ready", async () => {
    expect(await check(rollout("complete"))).toMatchObject({ status: "ok", pods: [] });
    // A Pod on its way out, or a job that ended, does not count.
    expect(await check(rollout("complete"), pods(healthy, { ...stuck, deleting: "2026-01-01" }, { ...stuck, phase: "Succeeded" }))).toMatchObject({ status: "ok" });
    expect(await check(rollout("complete"), pods(stuck))).toMatchObject({ status: "bad", pods: ["api-2 Pending, c ImagePullBackOff 3 restarts"] });
    expect(await check(rollout("in_progress"), pods(healthy, stuck))).toMatchObject({ status: "bad", pods: [expect.stringContaining("api-2")] });
    expect(await check(rollout("failed"), { ok: false, code: "forbidden", message: "no" })).toMatchObject({ status: "bad" });
  });

  it("does not count a Pod that an eviction or a Job left under the same labels", async () => {
    const evicted = { ...stuck, phase: "Failed", reason: "Evicted" };
    const job = { ...stuck, owner: { kind: "Job", name: "nightly" } };
    expect(await check(rollout("complete"), pods(healthy, evicted, job))).toMatchObject({ status: "ok", pods: [] });
  });

  it("is unknown when the cluster cannot be read, never ok", async () => {
    expect(await checkCluster(undefined, TARGET)).toMatchObject({ status: "unknown" });
    expect(await check({ ok: false, code: "api_error", message: "down" })).toMatchObject({ status: "unknown", detail: expect.stringContaining("down") });
    expect(await check(rollout("complete"), { ok: false, code: "timeout", message: "slow" })).toMatchObject({ status: "unknown" });
    expect(await check(rollout("complete", {}))).toMatchObject({ status: "unknown" });
  });
});

describe("the alert's rule after a restart", () => {
  const NOW = 1_800_000_000_000;
  const promql = { query_condition: { type: "promql", promql: "up", promql_condition: { operator: "<", value: 1 } }, trigger_condition: { period: 5 } };
  const sql = { stream_type: "logs", query_condition: { type: "sql", sql: 'SELECT * FROM "app"' }, trigger_condition: { period: 5, operator: ">=", threshold: 3 } };
  const alert: AlertRef = { org: "default", baseUrl: "https://o2.example.com", alertId: "a1", name: "Errors", groups: [{}] };

  function hub(rule: object, data: unknown, guard?: McpGuard) {
    const asked: { name: string; args: any }[] = [];
    const tool = (name: string, answer: (args: any) => unknown) => ({
      name,
      execute: async (_id: string, args: unknown) => {
        asked.push({ name, args });
        const json = JSON.stringify(answer(args));
        // As McpHub does: what code reads is what the guard lets through.
        const res = guard?.result(name, args, json, false);
        return { content: [{ type: "text", text: res ? res.text : json }] };
      },
    });
    const series = typeof data === "number" ? { data: { result: [{ metric: {}, values: [[1, String(data)]] }] } } : data;
    const rows = (args: any) => (typeof data === "function" ? data(args.request_body.query.sql) : data);
    const tools = [tool("o2__tools_call", () => rule), tool("o2__PrometheusRangeQuery", () => series), tool("o2__SearchSQL", rows)];
    return { asked, hub: { tools: () => tools, guard: guard ?? { prepare: (_n: string, a: unknown) => a, check: () => ({ ok: true }) } } as never };
  }
  const check = async (rule: object, data: unknown, sinceMin = 6, a = alert, guard?: McpGuard) => {
    const h = hub(rule, data, guard);
    const real = guard ? Date.now() : NOW;
    return { ...(await checkAlert({ hub: h.hub, server: "o2", captureContent: false, log: quiet as never, now: () => real }, a, real - sinceMin * 60_000, TARGET)), asked: h.asked };
  };
  const count = (n: number) => ({ hits: [{ n }] });

  it("runs a PromQL rule again over its window, per group", async () => {
    const clear = await check(promql, 0, 10, { ...alert, groups: [{ pod: "x" }] });
    expect(clear.status).toBe("clear");
    expect(clear.asked[0]!.args).toMatchObject({ tool: "GetAlert", args: { alert_id: "a1" } });
    expect(clear.asked[1]!.args.query).toBe('max(max_over_time(((((up\n) and on (pod) label_replace(vector(1), "pod", "x", "", "")) >= -Inf) < bool 1)[5m:1m]))');
    expect((await check(promql, 1, 10)).status).toBe("firing");
    expect((await check(promql, { data: { result: [] } }, 10)).status).toBe("unknown");
  });

  it("counts a SQL rule's rows, and one group's rows", async () => {
    const firing = await check(sql, count(3));
    expect(firing.status).toBe("firing");
    expect(firing.asked[1]!.args.request_body.query).toMatchObject({ sql: 'SELECT count(*) AS n FROM (SELECT * FROM "app"\n) AS rule_rows', end_time: NOW * 1000, start_time: (NOW - 300_000) * 1000 });
    expect((await check(sql, count(2))).status).toBe("clear");
    expect((await check(sql, {})).status).toBe("unknown");

    const grouped = { ...alert, groups: [{ service: "a'b" }] };
    const got = await check(sql, count(3), 6, grouped);
    expect(got.status).toBe("firing");
    expect(got.asked[1]!.args.request_body.query.sql).toBe("SELECT count(*) AS n FROM (SELECT * FROM \"app\"\n) AS rule_rows WHERE \"service\" = 'a''b'");
    expect((await check(sql, count(0), 6, grouped)).status).toBe("clear");
  });

  it("does not take a group's rows below the threshold, or a column the query lacks, as an answer", async () => {
    const grouped = { ...alert, groups: [{ service: "api" }] };
    const fifty = { ...sql, trigger_condition: { period: 5, operator: ">=", threshold: 50 } };
    expect((await check(fifty, count(1), 6, grouped)).status).toBe("unknown");
    expect((await check(fifty, count(50), 6, grouped)).status).toBe("firing");
    expect((await check(fifty, { error: "no field named service" }, 6, grouped)).status).toBe("unknown");
    expect((await check(sql, count(3), 6, { ...alert, groups: [{ 'a" OR 1=1 --': "x" }] })).status).toBe("unknown");
    // The rule's own LIMIT may have cut the group's row.
    const limited = { ...sql, query_condition: { type: "sql", sql: 'SELECT * FROM "app" LIMIT 20' } };
    expect((await check(limited, count(0), 6, grouped)).status).toBe("unknown");
  });

  it("repeats no rule that the guard redacted", async () => {
    const secretish = { ...sql, query_condition: { type: "sql", sql: `SELECT * FROM "app" WHERE credential_type = 'service_account'` } };
    const got = await check(secretish, count(0), 6, alert, realGuard());
    expect(got).toMatchObject({ status: "unknown", detail: expect.stringContaining("redacted") });
    expect(got.asked).toHaveLength(1);
    expect((await check(sql, count(3), 6, alert, realGuard())).status).toBe("firing");
  });

  it("judges no group whose label is redacted", async () => {
    for (const [rule, data] of [
      [sql, count(0)],
      [promql, 0],
    ] as const) {
      const got = await check(rule, data, 10, { ...alert, groups: [{ pod: "x" }, { pod: "[REDACTED]", namespace: "ops" }] });
      expect(got).toMatchObject({ status: "unknown", detail: expect.stringContaining("redacted") });
      expect(got.asked).toEqual([]);
    }
  });

  it("reads a group's answer however many rows the rule matches", async () => {
    const wide = Array.from({ length: 60 }, () => ({ service: "api", log: "upstream timed out ".repeat(30) }));
    const o2 = (q: string) => (q.startsWith("SELECT count(*)") ? count(60) : { hits: wide });
    expect((await check(sql, o2, 6, { ...alert, groups: [{ service: "api" }] }, realGuard())).status).toBe("firing");
  });

  it("judges a partial window only against a lower bound", async () => {
    const fewer = { ...sql, trigger_condition: { period: 10, operator: "<", threshold: 100 } };
    expect(await check(fewer, count(60), 5)).toMatchObject({ status: "unknown", detail: expect.stringContaining("looks back 10 min") });
    expect((await check(fewer, count(60), 11)).status).toBe("firing");
  });

  it("evaluates a PromQL rule only where its ranges read nothing from before the restart", async () => {
    const rate = { ...promql, query_condition: { type: "promql", promql: "sum(rate(errors_total[5m]))", promql_condition: { operator: ">", value: 1 } } };
    const early = await check(rate, 1, 10);
    expect(early).toMatchObject({ status: "unknown", detail: expect.stringContaining("reads 10 min back") });
    expect(early.asked).toHaveLength(1);
    const later = await check(rate, 1, 12);
    expect(later.status).toBe("firing");
    expect(later.asked[1]!.args.query).toContain("[2m:1m]");
    expect((await check(rate, 0, 12)).status).toBe("unknown");
    expect((await check(rate, 0, 15)).status).toBe("clear");
    expect(lookbackMinutes('max_over_time(rate(x[5m])[30m:1m]) > 0 and y{a="[1h]"} offset 90s')).toBe(37);
    expect(lookbackMinutes("x @ 1700000000")).toBeUndefined();
    expect(lookbackMinutes("rate(x[$__interval])")).toBeUndefined();
  });

  it("reads nothing from before the restart through a selector without a range", async () => {
    const early = await check(promql, 1, 5);
    expect(early).toMatchObject({ status: "unknown", detail: expect.stringContaining("reads 5 min back") });
    expect(early.asked).toHaveLength(1);
    expect((await check(promql, 1, 7)).asked[1]!.args.query).toContain("[2m:1m]");
  });

  it("does not judge a PromQL rule that needs several series", async () => {
    const three = { ...promql, trigger_condition: { period: 5, operator: ">=", threshold: 3 } };
    expect(await check(three, 1)).toMatchObject({ status: "unknown", detail: expect.stringContaining("number of series") });
    expect((await check({ ...promql, trigger_condition: { period: 5, operator: ">=", threshold: 1 } }, 1)).status).toBe("firing");
  });

  it("does not blame the Deployment for another service's group in a burst", async () => {
    const burst = (groups: Record<string, string>[]) => ({ ...alert, groups });
    const only = (name: string) => (q: string) => count(q.includes(`'${name}'`) ? 3 : 0);
    const two = [{ service: "api" }, { service: "worker" }];
    expect(await check(sql, only("worker"), 6, burst(two))).toMatchObject({ status: "unknown", detail: expect.stringContaining("service=worker") });
    expect((await check(sql, count(3), 6, burst(two))).status).toBe("firing");
    expect((await check(sql, only("api"), 6, burst([{ deployment: "api", service: "api" }, { service: "worker" }]))).status).toBe("firing");
    // A group that names another Deployment or namespace is left out.
    expect((await check(sql, only("worker"), 6, burst([{ service: "api" }, { service: "worker", deployment: "worker" }]))).status).toBe("clear");
    expect((await check(sql, only("worker"), 6, burst([{ service: "api" }, { service: "worker", k8s_namespace_name: "other" }]))).status).toBe("clear");
    expect(
      (
        await check(
          sql,
          only("api"),
          6,
          burst([
            { service: "api", cluster: "prod-1" },
            { service: "worker", cluster: "prod-2" },
          ]),
        )
      ).status,
    ).toBe("firing");
  });

  it("reads the k8s_ label names too", async () => {
    const burst = (groups: Record<string, string>[]) => ({ ...alert, groups });
    const only = (name: string) => (q: string) => count(q.includes(`'${name}'`) ? 3 : 0);
    expect((await check(sql, only("api"), 6, burst([{ k8s_deployment_name: "api" }, { k8s_deployment_name: "worker" }]))).status).toBe("firing");
    expect((await check(sql, only("api"), 6, burst([{ k8s_deployment_name: "api" }, { service: "x" }]))).status).toBe("firing");
    const clusters = burst([
      { service: "api", k8s_cluster_name: "prod-1" },
      { service: "worker", k8s_cluster_name: "prod-2" },
    ]);
    expect((await check(sql, only("worker"), 6, clusters)).status).toBe("clear");
  });

  it("still judges the alert after a restart of something its groups do not name", async () => {
    const elsewhere = { ...alert, groups: [{ namespace: "web", deployment: "front" }] };
    expect((await check(sql, count(3), 6, elsewhere)).status).toBe("firing");
    expect((await check(sql, count(0), 6, elsewhere)).status).toBe("clear");
  });

  it("asks about a few groups of a burst at a time, and only the first ten", async () => {
    let running = 0;
    let most = 0;
    let asked = 0;
    const slow = {
      tools: () => [
        { name: "o2__tools_call", execute: async () => ({ content: [{ type: "text", text: JSON.stringify(sql) }] }) },
        {
          name: "o2__SearchSQL",
          execute: async () => {
            asked++;
            most = Math.max(most, ++running);
            await new Promise((r) => setTimeout(r, 5));
            running--;
            return { content: [{ type: "text", text: JSON.stringify(count(0)) }] };
          },
        },
      ],
      guard: { prepare: (_n: string, a: unknown) => a, check: () => ({ ok: true }) },
    } as never;
    const sixty = { ...alert, groups: Array.from({ length: 60 }, (_, i) => ({ service: `s${i}` })) };
    const got = await checkAlert({ hub: slow, server: "o2", captureContent: false, log: quiet as never, now: () => NOW }, sixty, NOW - 6 * 60_000, TARGET);
    expect({ asked, most, status: got.status }).toEqual({ asked: 10, most: 5, status: "unknown" });
  });

  it("reads still firing when every group it asked about fires, however many there are", async () => {
    const pods = { ...alert, groups: Array.from({ length: 15 }, (_, i) => ({ pod: `p${i}` })) };
    expect((await check(sql, count(60), 6, pods)).status).toBe("firing");
  });

  it("does not call it clear before the rule's whole window has passed since the restart", async () => {
    expect(await check(promql, 0, 8)).toMatchObject({ status: "unknown", detail: expect.stringContaining("looks back 5 min") });
    expect((await check(promql, 1, 8)).status).toBe("firing");
    expect((await check(promql, 0, 0)).status).toBe("unknown");
  });

  it("is unknown for a rule it cannot read or repeat", async () => {
    expect((await check({}, 0)).status).toBe("unknown");
    expect((await check({ ...promql, query_condition: { type: "custom" } }, 0)).status).toBe("unknown");
    expect((await check({ ...promql, query_condition: { ...promql.query_condition, vrl_function: "x" } }, 0)).status).toBe("unknown");
    expect((await check(promql, 0, 6, { ...alert, alertId: "" })).status).toBe("unknown");
  });
});

it("counts only a turn for the worse as worse", () => {
  // Already "Not recovered": learning the rest is bad too is no news.
  expect(worse({ cluster: "bad", alert: "unknown" }, { cluster: "bad", alert: "firing" })).toBe(false);
  expect(worse({ cluster: "unknown", alert: "firing" }, { cluster: "bad", alert: "firing" })).toBe(false);
  expect(worse({ cluster: "ok", alert: "firing" }, { cluster: "bad", alert: "firing" })).toBe(true);
  expect(worse({ cluster: "ok", alert: "unknown" }, { cluster: "ok", alert: "firing" })).toBe(true);
  expect(worse({ cluster: "ok", alert: "clear" }, { cluster: "ok", alert: "firing" })).toBe(true);
  expect(worse({ cluster: "unknown", alert: "clear" }, { cluster: "bad", alert: "clear" })).toBe(true);
  expect(worse({ cluster: "ok", alert: "clear" }, { cluster: "unknown", alert: "unknown" })).toBe(false);
  expect(worse({ cluster: "bad", alert: "firing" }, { cluster: "ok", alert: "firing" })).toBe(false);
});

// Against a real PostgreSQL, as test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;

describe.skipIf(!admin)("follow-ups on PostgreSQL", () => {
  const name = `fup_${randomBytes(6).toString("hex")}`;
  const url = () => Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
  let db: Database;
  let posts: string[];
  let cluster: ClusterCheck;
  let alert: AlertCheck;

  async function sql(text: string, at = url()) {
    const c = new pg.Client({ connectionString: at });
    await c.connect();
    try {
      return (await c.query(text)).rows;
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    await sql(`CREATE DATABASE ${name}`, admin!);
    await migrate({ url: url(), log: quiet });
    db = new Database({ url: url(), poolSize: 8, queryTimeoutMs: 5000, log: quiet });
  });
  afterAll(async () => {
    await db?.close();
    await sql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`, admin!);
  });
  beforeEach(async () => {
    await sql("TRUNCATE actions, action_audit, action_follow_ups, write_controls CASCADE");
    posts = [];
    cluster = { status: "ok", detail: "2 Pods updated", pods: [] };
    alert = { status: "clear", detail: "below" };
  });

  const catalogue = Catalog.from([
    {
      name: "c.yaml",
      text: `
default: { team: d, channels: [C0DEF], oncall: { name: d, url: "https://example.com/d" } }
services:
  - name: api
    team: pay
    channels: [C0PAY]
    oncall: { name: rota, slack: ${ONCALL} }
    owners: [{ name: o, slack: ${OWNER} }]
    runtime: [{ cluster: prod-1, namespaces: [pay] }]
`,
    },
  ]);
  const catalog = {
    has: (n: string) => catalogue.has(n),
    byService: (n: string) => catalogue.byService(n),
    byRuntime: (c: string | undefined, n: string) => catalogue.byRuntime(c, n),
    runtimeClusters: (n: string, s: string) => catalogue.runtimeClusters(n, s),
  };

  function make(over: Partial<FollowUpOptions> = {}) {
    const service = new ActionService({
      cfg: actionsSchema.parse({ clusters: { "prod-1": { environment: "production", namespaces: ["pay"] } }, verify: { enabled: true } }),
      db,
      controls: new PgWriteControls(writeControlsSchema.parse({}).freezes),
      exemptions: { approveExemption: async () => {} } as never,
      catalog,
      cards: { post: async () => "1.1", update: async () => {}, notice: async () => {} },
      groupMembers: async () => [],
      auditors: [],
      log: quiet,
    });
    const followUps = new FollowUps({
      db,
      service,
      cards: { post: async (_c, _t, card) => (posts.push(card.text), "2") },
      cluster: async () => cluster,
      alert: async () => alert,
      settleMinutes: 5,
      recheckMinutes: 30,
      log: quiet,
      ...over,
    });
    return { service, followUps };
  }

  /** An action that ran with `outcome`. */
  async function ran(service: ActionService, outcome: "succeeded" | "failed" | "unknown" = "succeeded", detail = "rollout complete") {
    const ref = { org: "default", baseUrl: "https://o2.example.com", alertId: "a1", name: "Errors", groups: [{}] };
    const p = await service.propose({ namespace: "pay", name: "api", requester: "triage", reason: "stuck", channel: "C1", threadTs: "1.0", alert: ref });
    if (!p.ok) throw new Error(p.message);
    await service.approve(p.action.id, p.action.paramsHash, OWNER, "C1");
    await service.claim("prod-1", "executor:prod-1");
    await service.finish(p.action.id, "executor:prod-1", outcome, detail);
    return p.action.id;
  }
  // The audit log is append-only for the app, not for this superuser.
  const later = (minutes: number) => sql(`UPDATE action_audit SET at = at - interval '${minutes} minutes'`);
  const events = async (id: string) => (await sql(`SELECT event FROM action_audit WHERE action_id = '${id}' ORDER BY seq`)).map((r) => r.event);

  it("checks after the settle time and again later, silent when nothing changed", async () => {
    const { service, followUps } = make();
    const id = await ran(service);
    expect(await followUps.runOne()).toBe(false);
    await later(5);
    expect(await followUps.runOne()).toBe(true);
    expect(posts).toEqual([expect.stringContaining("*Recovered.*")]);
    expect(posts[0]).toContain(`<@${OWNER}> I check again at`);
    expect(await followUps.runOne()).toBe(false);
    await later(25);
    expect(await followUps.runOne()).toBe(true);
    expect(posts).toHaveLength(1);
    expect(await events(id)).toEqual(["proposed", "approved", "claimed", "succeeded", "verified", "rechecked"]);
    await later(600);
    expect(await followUps.runOne()).toBe(false);
  });

  it("keeps a secret in what the checks read out of the audit log", async () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    const { service, followUps } = make();
    const id = await ran(service);
    cluster = { status: "ok", detail: `2 Pods updated ${canary}`, pods: [`api-1 ${canary}`] };
    await later(5);
    expect(await followUps.runOne()).toBe(true);
    expect(await events(id)).toContain("verified");
    const rows = JSON.stringify(await sql("SELECT a::text AS row FROM action_audit a"));
    expect(rows).toContain("[REDACTED]");
    expect(rows).not.toContain(canary);
  });

  it("leaves a day-old result unchecked", async () => {
    const { service, followUps } = make();
    await ran(service);
    await later(25 * 60);
    expect(await followUps.runOne()).toBe(false);
  });

  it("tells the on-call when it got worse, and proposes nothing", async () => {
    const { service, followUps } = make();
    await ran(service);
    await later(5);
    await followUps.runOne();
    alert = { status: "firing", detail: "past again" };
    await later(25);
    await followUps.runOne();
    expect(posts[1]).toContain(`<@${ONCALL}> this is not healthy`);
    expect(posts[1]).toContain("Nothing was run again.");
    expect(await sql("SELECT count(*)::int AS n FROM actions")).toEqual([{ n: 1 }]);
  });

  it("reports an improvement without paging", async () => {
    const { service, followUps } = make();
    await ran(service);
    alert = { status: "firing", detail: "" };
    await later(5);
    await followUps.runOne();
    expect(posts[0]).toContain("cause is likely elsewhere");
    alert = { status: "clear", detail: "" };
    await later(25);
    await followUps.runOne();
    expect(posts[1]).toContain("*Recovered.*");
    expect(posts[1]).not.toContain(ONCALL);
  });

  it("checks a rollout that timed out at once, listing its Pods, and skips what never ran", async () => {
    const { service, followUps } = make();
    cluster = { status: "bad", detail: "1 of 2 Pods updated", pods: ["api-2 Pending, c ImagePullBackOff"] };
    await ran(service, "failed", "restarted, but the rollout did not finish within 300 s");
    expect(await followUps.runOne()).toBe(true);
    expect(posts[0]).toContain("*Not recovered.*");
    expect(posts[0]).toContain("api-2 Pending");
    expect(posts[0]).toContain("*Next:*");

    await sql("TRUNCATE actions, action_audit, action_follow_ups CASCADE");
    posts = [];
    const id = await ran(service, "failed", "nothing was changed: it is paused");
    expect(await followUps.runOne()).toBe(true);
    await later(600);
    expect(await followUps.runOne()).toBe(false);
    expect(posts).toEqual([]);
    expect(await events(id)).not.toContain("verified");
  });

  it("keeps the on-call and the next step in a long message", async () => {
    const { service, followUps } = make();
    await ran(service);
    await later(5);
    await followUps.runOne();
    cluster = {
      status: "bad",
      detail: "d".repeat(400),
      pods: Array.from({ length: 10 }, (_, i) => `payment-api-7f9c8d6b5-${i} Running, ${"sidecar-container CrashLoopBackOff 12 restarts, ".repeat(6)}`),
    };
    await later(25);
    await followUps.runOne();
    expect(posts[1]!.length).toBeLessThanOrEqual(3000);
    expect(posts[1]).toContain("*Next:*");
    expect(posts[1]).toContain(`<@${ONCALL}> this is not healthy`);
    expect(posts[1]).toContain("payment-api-7f9c8d6b5-0");
  });

  it("asks to resolve only while the result is still unknown", async () => {
    const { service, followUps } = make();
    const id = await ran(service, "unknown", "lost");
    await service.resolve(OWNER, id, "succeeded", "looked");
    await later(5);
    await followUps.runOne();
    expect(posts).toHaveLength(1);
    expect(posts[0]).not.toContain("action resolve");
  });

  it("checks a progress deadline reported by an executor not yet upgraded", async () => {
    const { service, followUps } = make();
    await ran(service, "failed", "the rollout passed its progress deadline");
    await followUps.runOne();
    expect(posts).toHaveLength(1);
  });

  it("ends the rows that can never be due", async () => {
    const { service, followUps } = make();
    await ran(service);
    await later(25 * 60);
    const rejected = await service.propose({ namespace: "pay", name: "api", requester: "triage", reason: "r", channel: "C1", threadTs: "2.0" });
    if (!rejected.ok) throw new Error(rejected.message);
    await service.reject(rejected.action.id, rejected.action.paramsHash, OWNER, "C1");
    const pending = await service.propose({ namespace: "pay", name: "api", requester: "triage", reason: "r", channel: "C1", threadTs: "3.0" });
    expect(pending.ok).toBe(true);
    expect(await followUps.runOne()).toBe(false);
    expect(await sql("SELECT checks, count(*)::int AS n FROM action_follow_ups GROUP BY checks ORDER BY checks")).toEqual([
      { checks: 0, n: 1 },
      { checks: 2, n: 2 },
    ]);
  });

  it("tells at the second check what the first could not post", async () => {
    let down = true;
    const { service, followUps } = make({ cards: { post: async (_c, _t, card) => (down ? Promise.reject(new Error("down")) : (posts.push(card.text), "2")) } });
    await ran(service);
    await later(5);
    for (let i = 0; i < 5; i++) {
      await followUps.runOne();
      await sql("UPDATE action_follow_ups SET next_try_at = NULL");
    }
    down = false;
    await later(25);
    await followUps.runOne();
    expect(posts).toEqual([expect.stringContaining("Second check")]);
  });

  it("stores the proposal's alert and asks its org's MCP server about it", async () => {
    const h: { name: string; args: unknown }[] = [];
    const tool = { name: "o2__tools_call", execute: async (_id: string, args: unknown) => (h.push({ name: "o2__tools_call", args }), { content: [{ type: "text", text: "{}" }] }) };
    const hub = { tools: () => [tool], guard: { prepare: (_n: string, a: unknown) => a, check: () => ({ ok: true }) } } as never;
    const config = {
      actions: actionsSchema.parse({ clusters: { "prod-1": { environment: "production", namespaces: ["pay"] } }, verify: { enabled: true } }),
      writeControls: { sre: [] },
      triage: { platforms: [{ baseUrl: "https://o2.example.com", orgs: { default: "o2" } }] },
      telemetry: { captureContent: false },
    } as never;
    const slack = () => ({ chat: { postMessage: async () => ({ ts: "1.1" }), update: async () => ({}), postEphemeral: async () => ({}) }, usergroups: { users: { list: async () => ({}) } } });
    const made = createActions({
      cfg: config,
      db,
      writeControls: { controls: new PgWriteControls(writeControlsSchema.parse({}).freezes), service: { approveExemption: async () => {} } as never },
      catalog: catalog as never,
      slack,
      log: quiet as never,
      verify: { reader: () => undefined, hub: () => hub },
    })!;
    await ran(made.service);
    expect(await sql("SELECT alert->>'alertId' AS id FROM action_follow_ups")).toEqual([{ id: "a1" }]);
    await later(10);
    await made.followUps!.runOne();
    expect(h).toEqual([{ name: "o2__tools_call", args: expect.objectContaining({ tool: "GetAlert", args: { alert_id: "a1" } }) }]);
  });

  it("checks for one replica at a time, and records after a post that keeps failing", async () => {
    let tries = 0;
    const { service, followUps } = make({ cards: { post: async () => (tries++, Promise.reject(new Error("down"))) } });
    const id = await ran(service);
    await later(5);
    const both = await Promise.all([followUps.runOne(), make().followUps.runOne()]);
    expect(both.filter(Boolean)).toHaveLength(1);
    await sql("UPDATE action_follow_ups SET next_try_at = NULL, tries = 0, checks = 0");
    await sql(`DELETE FROM action_audit WHERE action_id = '${id}' AND event = 'verified'`);
    tries = 0;
    for (let i = 0; i < 5; i++) {
      await followUps.runOne();
      await sql("UPDATE action_follow_ups SET next_try_at = NULL");
    }
    expect(tries).toBe(5);
    expect((await sql(`SELECT detail FROM action_audit WHERE action_id = '${id}' AND event = 'verified'`))[0].detail).toContain("could not be posted");
  });
});
