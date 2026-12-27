import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FollowUps, worse, type FollowUpOptions } from "../src/actions/follow-up.js";
import { ActionService } from "../src/actions/service.js";
import { checkAlert, checkCluster, type AlertCheck, type AlertRef, type ClusterCheck } from "../src/actions/verify.js";
import { Catalog } from "../src/catalog/catalog.js";
import type { ClusterQuery, ClusterResult } from "../src/cluster-reader/schema.js";
import { actionsSchema } from "../src/config/actions.js";
import { writeControlsSchema } from "../src/config/write-controls.js";
import { Database } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { PgWriteControls } from "../src/write-controls/postgres.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const [OWNER, ONCALL] = ["U0OWNER", "U0ONCALL"];
const TARGET = { cluster: "prod-1", namespace: "pay", name: "api" };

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

  function hub(rule: object, data: unknown) {
    const asked: { name: string; args: any }[] = [];
    const tool = (name: string, answer: unknown) => ({ name, execute: async (_id: string, args: unknown) => (asked.push({ name, args }), { content: [{ type: "text", text: JSON.stringify(answer) }] }) });
    const series = typeof data === "number" ? { data: { result: [{ metric: {}, values: [[1, String(data)]] }] } } : data;
    const tools = [tool("o2__tools_call", rule), tool("o2__PrometheusRangeQuery", series), tool("o2__SearchSQL", data)];
    return { asked, hub: { tools: () => tools, guard: { prepare: (_n: string, a: unknown) => a, check: () => ({ ok: true }) } } as never };
  }
  const check = async (rule: object, data: unknown, sinceMin = 6, a = alert) => {
    const h = hub(rule, data);
    return { ...(await checkAlert({ hub: h.hub, server: "o2", captureContent: false, log: quiet as never, now: () => NOW }, a, NOW - sinceMin * 60_000)), asked: h.asked };
  };

  it("runs a PromQL rule again over its window, per group", async () => {
    const clear = await check(promql, 0, 6, { ...alert, groups: [{ pod: "x" }] });
    expect(clear.status).toBe("clear");
    expect(clear.asked[0]!.args).toMatchObject({ tool: "GetAlert", args: { alert_id: "a1" } });
    expect(clear.asked[1]!.args.query).toBe('max(max_over_time(((((up\n) and on (pod) label_replace(vector(1), "pod", "x", "", "")) >= -Inf) < bool 1)[5m:1m]))');
    expect((await check(promql, 1)).status).toBe("firing");
    expect((await check(promql, { data: { result: [] } })).status).toBe("unknown");
  });

  it("counts a SQL rule's rows", async () => {
    const rows = (n: number) => ({ hits: [{ n }] });
    const firing = await check(sql, rows(3));
    expect(firing.status).toBe("firing");
    expect(firing.asked[1]!.args.request_body.query).toMatchObject({ sql: 'SELECT count(*) AS n FROM (SELECT * FROM "app"\n) AS rule_rows', end_time: NOW * 1000, start_time: (NOW - 300_000) * 1000 });
    expect((await check(sql, rows(2))).status).toBe("clear");
    expect((await check(sql, {})).status).toBe("unknown");
    // A grouped rule: its own group's row.
    const grouped = { ...alert, groups: [{ service: "api" }] };
    expect((await check(sql, { hits: [{ service: "other" }] }, 6, grouped)).status).toBe("clear");
    expect((await check(sql, { hits: [{ service: "api" }] }, 6, grouped)).status).toBe("firing");
  });

  it("does not call it clear before the rule's whole window has passed since the restart", async () => {
    expect(await check(promql, 0, 3)).toMatchObject({ status: "unknown", detail: expect.stringContaining("looks back 5 min") });
    expect((await check(promql, 1, 3)).status).toBe("firing");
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
  expect(worse({ cluster: "ok", alert: "clear" }, { cluster: "ok", alert: "firing" })).toBe(true);
  expect(worse({ cluster: "unknown", alert: "clear" }, { cluster: "bad", alert: "clear" })).toBe(true);
  expect(worse({ cluster: "ok", alert: "clear" }, { cluster: "unknown", alert: "unknown" })).toBe(false);
  expect(worse({ cluster: "bad", alert: "firing" }, { cluster: "ok", alert: "firing" })).toBe(false);
});

// Against a real PostgreSQL, as test/database.test.ts.
const admin = process.env.NEOTAGS_TEST_DATABASE_URL;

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
    { name: "c.yaml", text: `
default: { team: d, channels: [C0DEF], oncall: { name: d, url: "https://example.com/d" } }
services:
  - name: api
    team: pay
    channels: [C0PAY]
    oncall: { name: rota, slack: ${ONCALL} }
    owners: [{ name: o, slack: ${OWNER} }]
    runtime: [{ cluster: prod-1, namespaces: [pay] }]
` },
  ]);
  const catalog = { has: (n: string) => catalogue.has(n), byService: (n: string) => catalogue.byService(n), byRuntime: (c: string | undefined, n: string) => catalogue.byRuntime(c, n), runtimeClusters: (n: string, s: string) => catalogue.runtimeClusters(n, s) };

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
