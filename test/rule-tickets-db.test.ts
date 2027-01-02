import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import pg from "pg";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadConfig } from "../src/config/index.js";
import { Database } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import type { SubmitResult } from "../src/runs/manager.js";
import type { RunInput, RunResult } from "../src/runs/types.js";
import { RuleTickets, type RuleTicketsOptions } from "../src/rule-tickets/index.js";
import type { Replay } from "../src/rule-tickets/replay.js";
import { PgRuleTickets, ruleTicketRecords } from "../src/rule-tickets/store.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Tx } from "../src/store/index.js";
import type { AlertEvent } from "../src/triage/event.js";
import { PgIncidents } from "../src/triage/incidents.js";
import type { Conclusion, TriageObserver } from "../src/triage/observer.js";
import { FULL_SCHEMA, FULL_SCHEMA_RULE_FAULT, type TriageOutput } from "../src/triage/output.js";
import { recordKey, TriageService, type TriageSlack } from "../src/triage/service.js";
import { MemoryTriageState } from "../src/triage/state.js";

// The shadow of tickets for faulty rules (docs/design/032) against a real PostgreSQL, as test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", O2_AGENT_API_KEY: "k", MOOSE_CONFIG: "f", DATABASE_URL: "postgres://x" };
const config = (mode = "shadow") =>
  loadConfig(
    env,
    () => `
mcp: { servers: [ { name: o2, url: http://o2.test/mcp, allowTools: [PrometheusRangeQuery, tools_call], innerAllow: [GetAlert] } ] }
skillPacks: { packs: [p] }
o2Gateway: { enabled: true }
agent: { entries: { triage: [p] } }
jira: { projects: [OPS] }
database: { urlFromEnv: DATABASE_URL }
triage: { enabled: true, channels: [C1, C2], platforms: [ { baseUrl: https://o2.example.com, orgs: { default: o2 } } ], burst: { quietSec: 0 }, grouping: { enabled: true } }
ruleTickets: { mode: ${mode}, project: OPS, channels: [C1], rules: [ { id: r, orgs: [default], names: ["[*]_{rule}"] } ] }
`,
  );

let n = 0;
const event = (over: Partial<AlertEvent> = {}): AlertEvent => ({
  identity: "o2",
  channel: "C1",
  ts: `1796549000.${String(++n).padStart(6, "0")}`,
  org: "default",
  alertId: `a${n}`,
  alertName: `[c${n}]_QueueStuck`,
  groupKey: "g",
  groupLabels: { pod: "p1" },
  firingStartedAt: 1_796_549_000_000_000,
  status: "firing",
  priority: 3,
  refireCount: 0,
  baseUrl: "https://o2.example.com",
  edited: false,
  ...over,
});
const output = (over: Partial<TriageOutput> = {}): TriageOutput => ({
  verdict: "false_positive",
  confidence: "high",
  urgency: "no_action",
  state: "s",
  summary: "The rule fires on one sample [E1]",
  problem: "p",
  cause: "The window is too long",
  impact: "i",
  actions: [{ action: "Shorten the window", who: "rule owners" }],
  evidence: [{ id: "E1", label: "l" }],
  revision: "kept",
  rule: "Use 1m instead of 10m",
  rule_fault: "defect",
  ...over,
});
const settings = { promql: "x", operator: ">", value: 0, multi: false, periodMin: 30, frequencyMin: 5 };
const checks = [{ end: "2026-12-01T00:02:00.000Z", fires: true, at: "2026-12-01T00:00:00.000Z" }];
const fires: Replay = { outcome: "fires", settings, checks };

describe.skipIf(!admin)("rule tickets on PostgreSQL", () => {
  const name = `rt_${randomBytes(6).toString("hex")}`;
  const url = Object.assign(new URL(admin ?? "postgres://x"), { pathname: `/${name}` }).href;
  let db: Database;
  let client: pg.Client;
  const sql = async (text: string, values?: unknown[]) => (await client.query(text, values)).rows;

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: admin! });
    await c.connect();
    await c.query(`CREATE DATABASE ${name}`);
    await c.end();
    await migrate({ url, log: quiet });
    client = new pg.Client({ connectionString: url });
    await client.connect();
    db = new Database({ url, poolSize: 8, queryTimeoutMs: 5000, log: quiet });
  });
  afterAll(async () => {
    await db?.close();
    await client?.end();
    const c = new pg.Client({ connectionString: admin! });
    await c.connect();
    await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await c.end();
  });
  beforeEach(() => sql("DELETE FROM rule_tickets; DELETE FROM rule_firings; DELETE FROM rule_overturns; DELETE FROM alert_incidents"));

  /** The recorder with a replay that answers `plan`, one after the other; nothing waits unless `waitMs` is given. */
  function recorder(plan: (Replay | (() => Promise<Replay>))[] = [], o: Partial<RuleTicketsOptions> = {}) {
    const replay = vi.fn(async () => {
      const next = plan.length > 1 ? plan.shift()! : (plan[0] ?? fires);
      return typeof next === "function" ? next() : next;
    });
    const t = new RuleTickets({ cfg: config(), db, replay, allowed: async () => true, idOf: (e) => recordKey(e), log: quiet, waitMs: 0, retryMs: 0, ...o });
    return {
      t,
      replay,
      metrics: () =>
        t
          .render()
          .filter((l) => !l.startsWith("#"))
          .sort(),
    };
  }
  const conclusion = (e = event(), out: Partial<TriageOutput> = {}, over: Partial<Conclusion> = {}): Conclusion => ({ event: e, record: recordKey(e), out: output(out), unread: false, ...over });
  const tickets = () => sql("SELECT * FROM rule_tickets ORDER BY created_at");
  const firings = () => sql("SELECT * FROM rule_firings ORDER BY created_at");
  const overturned = () => sql("SELECT * FROM rule_overturns ORDER BY created_at");

  it("records a firing the triage blames on its rule, waits, replays and says what would be filed", async () => {
    const { t, replay, metrics } = recorder([fires], { waitMs: 600_000 });
    const e = event();
    await t.concluded(conclusion(e, { cause: `The rule leaks token=${"ab12".repeat(8)}` }));
    const [row] = await tickets();
    expect(row).toMatchObject({ state: "shadow", tenant_id: "0", rule_key: "r/QueueStuck", channel: "C1", thread_ts: e.ts, record: recordKey(e), outcome: null, tries: 0 });
    expect(row!.answer).toMatchObject({ summary: "The rule fires on one sample [E1]", rule: "Use 1m instead of 10m", actions: [{ action: "Shorten the window", who: "rule owners" }] });
    expect(row!.answer.cause).not.toContain("ab12ab12");
    expect(row!.due_at.getTime() - row!.created_at.getTime()).toBeGreaterThan(599_000);
    // Not before its time.
    expect(await t.runDue()).toBe(false);
    expect(replay).not.toHaveBeenCalled();
    await sql("UPDATE rule_tickets SET due_at = now()");
    expect(await t.runDue()).toBe(true);
    expect(replay.mock.calls[0]).toEqual([{ server: "o2", alertId: e.alertId, onset: new Date(e.firingStartedAt / 1000), labels: { pod: "p1" } }]);
    expect((await tickets())[0]).toMatchObject({ outcome: "fires", reasons: [], settings, replay: checks, lease: null });
    // The query docs/openobserve.md gives an SRE.
    const documented = /```sql\n([\s\S]*?)```/.exec(readFileSync("docs/openobserve.md", "utf8"))![1]!;
    expect(await sql(documented)).toMatchObject([{ rule_key: "r/QueueStuck", outcome: "fires", promql: "x", proposed_change: "Use 1m instead of 10m", checks }]);
    expect((await firings())[0]).toMatchObject({ id: recordKey(e), verdict: "false_positive", rule_fault: "defect", rating: null, replay: { outcome: "fires", checks } });
    expect(metrics()).toEqual(['moose_rule_replays_total{stage="ticket",outcome="fires"} 1', 'moose_rule_tickets_total{outcome="waiting"} 1', 'moose_rule_tickets_total{outcome="would_file"} 1']);
    // Done: neither replayed nor made again.
    expect(await t.runDue()).toBe(false);
    await t.concluded(conclusion(e, { cause: "other" }));
    expect((await tickets())[0]!.answer.cause).not.toBe("other");
  });

  it.each<[string, Partial<TriageOutput>, Partial<AlertEvent>, Partial<Conclusion>]>([
    ["a real alert", { verdict: "real" }, {}, {}],
    ["medium confidence", { confidence: "medium" }, {}, {}],
    ["a rule whose priority is wrong", { rule_fault: "priority" }, {}, {}],
    ["noise", { rule_fault: "noise" }, {}, {}],
    ["no fault", { rule_fault: "none" }, {}, {}],
    ["no change proposed", { rule: " " }, {}, {}],
    ["an alert known by its text", {}, { identity: "text" }, {}],
    ["an unread cluster", {}, {}, { unread: true }],
  ])("makes no row for %s, but records the firing", async (_what, out, e, over) => {
    const { t } = recorder();
    await t.concluded(conclusion(event(e), out, over));
    expect(await firings()).toHaveLength(1);
    expect(await tickets()).toEqual([]);
  });

  it("records nothing of a request, an unlisted channel or a private one, and counts what they would have made", async () => {
    const { t, metrics } = recorder();
    await t.concluded(conclusion(event({ identity: "request" })));
    await t.concluded(conclusion(event({ channel: "C2" })));
    await t.concluded(conclusion(event({ channel: "C2" }), { verdict: "real" }));
    const priv = recorder([], { allowed: async () => false });
    await priv.t.concluded(conclusion());
    const unknown = recorder([], { allowed: async () => Promise.reject(new Error("slack is down")) });
    await unknown.t.concluded(conclusion());
    expect(await firings()).toEqual([]);
    expect(metrics()).toEqual(['moose_rule_tickets_total{outcome="unlisted_channel"} 1']);
    expect(priv.metrics()).toEqual(['moose_rule_tickets_total{outcome="private_channel"} 1']);
    expect(unknown.metrics()).toEqual(['moose_rule_tickets_total{outcome="error"} 1']);
  });

  it("uses the first listed channel that shows the answer and may be kept", async () => {
    const cfg = { ...config(), ruleTickets: { ...config().ruleTickets, channels: ["C1", "CP", "CX"] } };
    const allowed = async (c: string) => (c === "CX" ? Promise.reject(new Error("slack is down")) : c === "C1");
    const at = (...channels: string[]) => channels.map((channel, i) => ({ channel, ts: `${i}.1` }));
    const { t, metrics } = recorder([], { cfg, allowed });
    await t.concluded(conclusion(event({ channel: "C2" }), {}, { threads: at("C2", "CX", "CP", "C1") }));
    expect(await tickets()).toMatchObject([{ channel: "C1", thread_ts: "3.1" }]);
    // None that may be kept: one is private, or Slack does not say.
    await t.concluded(conclusion(event({ channel: "C2" }), {}, { threads: at("C2", "CP") }));
    await t.concluded(conclusion(event({ channel: "C2" }), {}, { threads: at("C2", "CX", "CP") }));
    expect(await firings()).toHaveLength(1);
    expect(metrics()).toEqual(['moose_rule_tickets_total{outcome="error"} 1', 'moose_rule_tickets_total{outcome="private_channel"} 1', 'moose_rule_tickets_total{outcome="waiting"} 1']);
  });

  it("records a firing from a late thread only once, and leaves what it has alone", async () => {
    const { t, metrics } = recorder();
    const c = conclusion();
    await t.concluded({ ...c, event: { ...c.event, channel: "C2" }, late: true });
    expect(metrics()).toEqual([]);
    await Promise.all([1, 2, 3].map(() => t.concluded({ ...c, late: true })));
    expect(await tickets()).toHaveLength(1);
    await t.concluded({ ...c, out: output({ verdict: "real" }) });
    await t.concluded({ ...c, late: true });
    expect(await tickets()).toEqual([]);
    expect(await firings()).toMatchObject([{ verdict: "real" }]);
  });

  it("redacts the alert's name, the key and the log, and keeps different rules apart", async () => {
    const lines: string[] = [];
    const log = pino({ level: "info" }, { write: (l: string) => void lines.push(l) });
    const { t } = recorder([fires], { log });
    const labels = { url: "https://u:Sup3rS3cret@h/" };
    for (const [cluster, pw] of [
      ["c1", "Sup3rS3cretOne"],
      ["c2", "Sup3rS3cretOne"],
      ["c1", "Sup3rS3cretTwo"],
    ]) {
      await t.concluded(conclusion(event({ alertName: `[${cluster}]_Login password=${pw}`, groupLabels: labels })));
    }
    // Known by its text: the title is in the firing's key too.
    await t.concluded(conclusion(event({ identity: "text", alertId: "", alertName: "Login password=Sup3rS3cretOne", groupKey: "login password=sup3rs3cretone", groupLabels: {} })));
    await t.runDue();
    const rows = await tickets();
    expect(rows).toHaveLength(3);
    const [one, sameRule, other] = rows.map((r) => r.rule_key);
    expect(one).toMatch(/^r\/Login password=\[REDACTED\]#[0-9a-f]{8}$/);
    expect(sameRule).toBe(one);
    expect(other).not.toBe(one);
    // The exception: a replay needs the exact labels.
    const recorded = await firings();
    expect(recorded[0]!.group_labels).toEqual(labels);
    const kept = JSON.stringify([rows, recorded.map(({ group_labels: _, ...r }) => r), lines]);
    expect(kept).not.toMatch(/sup3r/i);
  });

  it("keeps a long name that reads as words", async () => {
    const { t } = recorder();
    await t.concluded(conclusion(event({ alertName: "[c1]_NodePoolCRUDLatencyBudgetFastBurn" })));
    await t.concluded(conclusion(event({ alertName: "[c1]_q7ZxKd93mWv0Rt5LpYb2Hs8JcNf4GgTe" })));
    expect((await firings()).map((f) => f.rule_key)).toEqual(["r/NodePoolCRUDLatencyBudgetFastBurn", expect.stringMatching(/\[REDACTED\]#/)]);
  });

  it("records text PostgreSQL cannot store, and does not replay labels that changed", async () => {
    const { t, replay } = recorder([{ ...fires, settings: { ...settings, promql: "x\0" }, checks: [{ end: "e", error: "\ud83e" }] }]);
    await t.concluded(conclusion(event({ alertName: "[c]_a\0b", groupKey: "g\0" }), { cause: "a\0b \ud83e \ud83e\udd8c \\u0000 \\\0", summary: "\udd8c" }));
    await t.concluded(conclusion(event({ groupLabels: { "p\0": "a\ud83e" } })));
    expect((await tickets())[0]).toMatchObject({ rule_key: "r/a\ufffdb", answer: { cause: "a\ufffdb \ufffd \ud83e\udd8c \\u0000 \\\ufffd", summary: "\ufffd" } });
    expect((await firings())[1]).toMatchObject({ group_labels: { "p\ufffd": "a\ufffd" } });
    await t.runDue();
    expect((await tickets()).map((x) => x.outcome)).toEqual(["fires", "fires"]);
    expect((await tickets())[0]).toMatchObject({ settings: { promql: "x\ufffd" }, replay: [{ error: "\ufffd" }] });
    // The replay refuses these (test/rule-tickets.test.ts).
    expect(replay.mock.calls[1]).toMatchObject([{ labels: { "p\ufffd": "a\ufffd" } }]);
  });

  it("drops the wait when an update contradicts the triage, keeps its time when one agrees", async () => {
    const { t, metrics } = recorder([], { waitMs: 600_000 });
    const e = event();
    await t.concluded(conclusion(e));
    const [before] = await tickets();
    await t.concluded(conclusion(e, { cause: "Now with more alerts" }));
    const [after] = await tickets();
    expect(after).toMatchObject({ id: before!.id, due_at: before!.due_at, answer: { cause: "Now with more alerts" } });
    await t.concluded(conclusion(e, { verdict: "real" }));
    expect(await tickets()).toEqual([]);
    expect((await firings())[0]).toMatchObject({ verdict: "real" });
    expect(metrics()).toEqual(['moose_rule_tickets_total{outcome="dropped"} 1', 'moose_rule_tickets_total{outcome="waiting"} 1']);
  });

  it.each(["down", "real", "wrong"])("drops the wait when a person rates the triage %s, for good", async (rating) => {
    const { t } = recorder();
    const c = conclusion();
    await t.concluded(c);
    await t.rated(c.record, "up");
    await t.rated(c.record, "expected");
    await t.rated("triage/other", rating);
    expect(await tickets()).toHaveLength(1);
    await t.rated(c.record, rating);
    expect(await tickets()).toEqual([]);
    expect((await firings())[0]).toMatchObject({ rating });
    await t.concluded(c);
    expect(await tickets()).toEqual([]);
    // `triage again` is another record, which nobody has rated.
    await t.concluded({ ...c, record: `${c.record}#again` });
    expect(await tickets()).toHaveLength(1);
    expect(await firings()).toHaveLength(1);
  });

  it("drops an alert that is or becomes part of another one's incident", async () => {
    const { t, metrics } = recorder();
    const e = event();
    const join = (primary: boolean) =>
      sql(
        `WITH i AS (INSERT INTO alert_incidents (id, scope) VALUES ('00000000-0000-4000-8000-000000000001', 's') ON CONFLICT DO NOTHING)
         INSERT INTO alert_incident_members (incident_id, firing, alert, is_primary) VALUES ('00000000-0000-4000-8000-000000000001', $1, '{}', $2)`,
        [`${e.org}/${e.alertId}/${e.groupKey}/${e.firingStartedAt}`, primary],
      );
    await join(true);
    await t.concluded(conclusion(e));
    expect(await tickets()).toHaveLength(1);
    await sql("UPDATE alert_incident_members SET is_primary = false");
    await t.runDue();
    expect(await tickets()).toEqual([]);
    expect(metrics()).toContain('moose_rule_tickets_total{outcome="dropped"} 1');
    await t.concluded(conclusion(e));
    expect(await tickets()).toEqual([]);
  });

  it("does not keep the result of a replay that a rating overtook", async () => {
    let c!: Conclusion;
    const { t, metrics } = recorder([async () => (await t.rated(c.record, "down"), fires)]);
    c = conclusion();
    await t.concluded(c);
    await t.runDue();
    expect(await tickets()).toEqual([]);
    expect((await firings())[0]).toMatchObject({ rating: "down", replay: null });
    expect(metrics()).not.toContain('moose_rule_tickets_total{outcome="would_file"} 1');
  });

  it("records a rule that does not reproduce the firing, and each reason a rule is not covered", async () => {
    const refusals = [
      { code: "cron" as const, detail: "trigger_condition.frequency_type: cron" },
      { code: "vrl" as const, detail: "query_condition.vrl_function" },
    ];
    const { t, metrics } = recorder([
      { outcome: "does_not_fire", settings, checks: [] },
      { outcome: "refused", refusals },
    ]);
    await t.concluded(conclusion());
    await t.runDue();
    await t.concluded(conclusion());
    await t.runDue();
    expect(await tickets()).toMatchObject([
      { outcome: "does_not_fire", reasons: [] },
      { outcome: "not_possible", reasons: ["cron: trigger_condition.frequency_type: cron", "vrl: query_condition.vrl_function"], settings: null },
    ]);
    expect(metrics()).toEqual([
      'moose_rule_replays_total{stage="ticket",outcome="cron"} 1',
      'moose_rule_replays_total{stage="ticket",outcome="does_not_fire"} 1',
      'moose_rule_replays_total{stage="ticket",outcome="vrl"} 1',
      'moose_rule_tickets_total{outcome="not_possible"} 1',
      'moose_rule_tickets_total{outcome="not_reproduced"} 1',
      'moose_rule_tickets_total{outcome="waiting"} 2',
    ]);
  });

  it("tries again while O2 is down, and gives up after a day", async () => {
    const { t, replay } = recorder([
      { outcome: "down", error: "503" },
      { outcome: "early", until: new Date() },
      { outcome: "down", error: "503" },
    ]);
    await t.concluded(conclusion());
    await t.runDue();
    expect((await tickets())[0]).toMatchObject({ outcome: null, tries: 1, lease: null });
    await t.runDue();
    expect((await tickets())[0]).toMatchObject({ outcome: null, tries: 2 });
    await sql("UPDATE rule_tickets SET created_at = now() - interval '25 hours', ready_at = now() - interval '25 hours'");
    await t.runDue();
    expect((await tickets())[0]).toMatchObject({ outcome: "not_possible", reasons: ["O2 did not answer for a day: 503"] });
    // The wait grows from the configured one to an hour.
    const slow = recorder([{ outcome: "down", error: "503" }], { retryMs: 300_000 });
    await slow.t.concluded(conclusion());
    for (const [tries, min] of [
      [0, 5],
      [1, 10],
      [9, 60],
    ] as const) {
      await sql("UPDATE rule_tickets SET due_at = now(), tries = $1 WHERE outcome IS NULL", [tries]);
      await slow.t.runDue();
      const [row] = await sql("SELECT extract(epoch FROM due_at - now())::float8 / 60 AS min FROM rule_tickets WHERE outcome IS NULL");
      expect(Math.abs(row!.min - min)).toBeLessThan(0.5);
    }
    expect(replay).toHaveBeenCalledTimes(3);
  });

  it("does not replay a row left for days, or one whose org has gone", async () => {
    const { t, replay } = recorder();
    await t.concluded(conclusion());
    await sql("UPDATE rule_tickets SET created_at = now() - interval '3 days'");
    await t.concluded(conclusion(event({ org: "gone" })));
    await t.runDue();
    expect((await tickets()).map((x) => [x.outcome, x.reasons[0]])).toEqual([
      ["not_possible", "not replayed in time"],
      ["not_possible", "its O2 platform and org are no longer in triage.platforms"],
    ]);
    expect(replay).not.toHaveBeenCalled();
  });

  it("replays a row once on two replicas, and again when the replica that had it died", async () => {
    const { t, replay } = recorder([async () => (await new Promise((r) => setTimeout(r, 50)), fires)]);
    const other = recorder();
    for (let i = 0; i < 6; i++) await t.concluded(conclusion());
    const drain = async (x: RuleTickets) => {
      while (await x.runDue());
    };
    await Promise.all([drain(t), drain(other.t)]);
    expect(replay.mock.calls.length + other.replay.mock.calls.length).toBe(6);
    expect((await tickets()).every((x) => x.outcome === "fires" && x.tries === 1)).toBe(true);

    await t.concluded(conclusion());
    const store = new PgRuleTickets();
    const [dead] = await db.transaction((tx) => store.claim(tx, 4, 60_000));
    expect(await other.t.runDue()).toBe(false);
    // Its lease ran out.
    await sql("UPDATE rule_tickets SET due_at = now() WHERE outcome IS NULL");
    const [next] = await db.transaction((tx) => store.claim(tx, 4, 60_000));
    // The first one comes back late: its result is not kept, before or after the other's.
    const late = () => db.transaction((tx) => store.finish(tx, dead!, { outcome: "does_not_fire", reasons: [] }));
    expect(await late()).toBe("lost");
    expect(await db.transaction((tx) => store.finish(tx, next!, { outcome: "fires", reasons: [] }))).toBe("saved");
    expect(await late()).toBe("lost");
    expect((await tickets()).at(-1)).toMatchObject({ outcome: "fires", tries: 2 });
  });

  it("does not hold up the triage when the database fails, and counts it", async () => {
    const { t, metrics } = recorder([], { db: { transaction: async () => Promise.reject(new Error("down")) } });
    await t.concluded(conclusion());
    expect(metrics()).toEqual(['moose_rule_tickets_total{outcome="error"} 1']);
  });

  it("saves a rating after the database came back", async () => {
    let calls = 0;
    const { t } = recorder([], { db: { transaction: (fn) => (++calls === 2 ? Promise.reject(new Error("down")) : db.transaction(fn)) } });
    const c = conclusion();
    await t.concluded(c);
    await t.rated(c.record, "down");
    expect((await firings())[0]).toMatchObject({ rating: "down" });
  });

  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const flaky = (fails: number): RuleTicketsOptions["db"] => ({ transaction: (fn) => (fails-- > 0 ? Promise.reject(new Error("down")) : db.transaction(fn)) });

  it("drops the wait of an overturned triage while Slack does not answer, and records the verdict once it does", async () => {
    const c = conclusion();
    await recorder().t.concluded(c);
    let asked = 0;
    const { t, metrics } = recorder([], { allowed: async () => (++asked === 1 ? Promise.reject(new Error("rate limited")) : true) });
    const done = t.concluded({ ...c, out: output({ verdict: "real" }) });
    await vi.waitFor(async () => expect(await tickets()).toEqual([]), { timeout: 900 });
    expect(await firings()).toMatchObject([{ verdict: "false_positive" }]);
    await done;
    expect(await firings()).toMatchObject([{ verdict: "real" }]);
    expect(metrics()).toEqual(['moose_rule_tickets_total{outcome="dropped"} 1']);
  });

  it("drops the wait of an overturned triage after the database came back", async () => {
    const c = conclusion();
    await recorder().t.concluded(c);
    await recorder([], { db: flaky(2) }).t.concluded({ ...c, out: output({ confidence: "medium" }) });
    expect(await tickets()).toEqual([]);
  });

  it("does not let a conclusion that is saved late replace a newer one", async () => {
    const c = conclusion();
    const late = recorder([], { db: flaky(1) }).t.concluded({ ...c, out: output({ verdict: "real" }) });
    await pause(5);
    await recorder().t.concluded({ ...c, out: output({ cause: "newer" }) });
    await late;
    expect(await tickets()).toMatchObject([{ answer: { cause: "newer" } }]);
    expect(await firings()).toMatchObject([{ verdict: "false_positive" }]);
    // `triage again` is newer than what the first triage said since, but creates no row against it.
    const again = recorder([], { db: flaky(1) }).t.concluded({ ...c, record: "again", asked: 5, out: output({ verdict: "real" }) });
    await pause(5);
    await recorder().t.concluded(c);
    await again;
    expect(await tickets()).toEqual([]);
    expect(await firings()).toMatchObject([{ record: "again", verdict: "real" }]);
  });

  it("keeps each triage's rating, and makes no row when the first triage is updated after `triage again`", async () => {
    const { t } = recorder();
    const c = conclusion();
    const again = { ...c, record: "again", asked: 5 };
    await t.concluded(c);
    await t.rated(c.record, "down");
    await t.concluded({ ...again, out: output({ verdict: "real" }) });
    await t.concluded(c);
    expect(await tickets()).toEqual([]);
    expect(await firings()).toMatchObject([{ record: "again", verdict: "real", ratings: { [c.record]: "down", again: null } }]);

    // The rating of the new answer, then an update of the first.
    const d = conclusion();
    const newer = { ...d, record: "newer", asked: 5 };
    await t.concluded(d);
    await t.concluded(newer);
    expect(await tickets()).toMatchObject([{ record: "newer" }]);
    await t.rated(d.record, "wrong");
    expect(await tickets()).toHaveLength(1);
    await t.rated("newer", "down");
    await t.concluded(d);
    expect(await tickets()).toEqual([]);
    expect((await firings())[1]).toMatchObject({ rating: "down", ratings: { [d.record]: "wrong", newer: "down" } });
    // An update that contradicts it still counts, and the new answer's rating with it.
    await t.concluded({ ...d, out: output({ verdict: "real" }) });
    await t.rated("newer", "real");
    expect((await firings())[1]).toMatchObject({ record: d.record, verdict: "real", rating: "wrong", ratings: { newer: "real" } });
  });

  it("drops the wait when an update of the first triage contradicts `triage again`", async () => {
    const { t } = recorder();
    const c = conclusion();
    await t.concluded(c);
    await t.concluded({ ...c, record: "again", asked: 5 });
    await t.concluded({ ...c, out: output({ verdict: "real" }) });
    expect(await tickets()).toEqual([]);
    await t.concluded(c);
    expect(await tickets()).toEqual([]);
  });

  it("drops the wait for a contradicting answer in an unlisted channel, and stores nothing of it", async () => {
    const { t, metrics } = recorder();
    const c = conclusion();
    await t.concluded(c);
    const [before] = await firings();
    const at = { threads: [{ channel: "C2", ts: "9.9" }], record: "elsewhere", asked: 5 };
    await t.concluded({ ...c, ...at, out: output({ verdict: "real", summary: "secret" }) });
    expect(await tickets()).toEqual([]);
    const [{ asked_at, concluded_at, ...after }] = (await firings()) as [Record<string, unknown>];
    expect({ ...before, asked_at, concluded_at }).toEqual({ ...after, asked_at, concluded_at });
    expect(metrics()).toContain('moose_rule_tickets_total{outcome="dropped"} 1');
    // The first triage's update does not bring it back.
    await t.concluded(c);
    expect(await tickets()).toEqual([]);
  });

  it("records nothing of an older conclusion once `triage again` contradicted it in an unlisted channel", async () => {
    const { t } = recorder();
    const c = conclusion();
    const elsewhere = { event: { ...c.event, channel: "C2" }, record: "again", asked: 5 };
    const before = Date.now();
    await t.concluded({ ...c, ...elsewhere, out: output({ verdict: "real", summary: "secret" }) });
    const [mark] = await overturned();
    expect(mark).toEqual({ id: c.record, tenant_id: "0", asked_at: new Date(5000), concluded_at: expect.any(Date), created_at: expect.any(Date) });
    expect(mark!.concluded_at.getTime()).toBeGreaterThanOrEqual(before);
    // The listed channel's post comes late, and the first triage is updated.
    await t.concluded({ ...c, late: true });
    await t.concluded(c);
    expect(await firings()).toEqual([]);
    // Newer: what contradicts the first triage too, but it makes no row possible for it again.
    await t.concluded({ ...c, out: output({ verdict: "real" }) });
    expect(await firings()).toMatchObject([{ record: c.record, verdict: "real" }]);
    await t.concluded(c);
    expect(await tickets()).toEqual([]);
    // A newer `triage again` counts as usual.
    await t.concluded({ ...c, record: "newest", asked: 6 });
    expect(await tickets()).toMatchObject([{ record: "newest" }]);
  });

  it("keeps no mark of the alert's own triage, nor of a firing that is recorded already", async () => {
    const { t } = recorder();
    const c = conclusion(event({ channel: "C2" }), { verdict: "real" });
    await t.concluded(c);
    const listed = conclusion();
    await t.concluded(listed);
    await t.concluded({ ...listed, threads: [{ channel: "C2", ts: "9.9" }], record: "again", asked: 5, out: output({ verdict: "real" }) });
    expect(await overturned()).toEqual([]);
  });

  it("records a firing whose first conclusion is a `triage again` that does not qualify", async () => {
    const { t } = recorder();
    const c = conclusion();
    await t.concluded({ ...c, record: "again", asked: 5, out: output({ verdict: "real" }) });
    expect(await firings()).toMatchObject([{ record: "again", verdict: "real" }]);
    // Its mark stays, and agrees with the row.
    expect(await overturned()).toMatchObject([{ id: c.record, asked_at: new Date(5000) }]);
    await t.concluded(c);
    expect(await tickets()).toEqual([]);
  });

  it("keeps the greatest times of several overturns, whenever each is saved", async () => {
    const store = new PgRuleTickets();
    const mark = (asked: number, at: number) => db.transaction((tx) => store.overturn(tx, { id: "x", asked, at }));
    await mark(5, 9000);
    await mark(7, 8000);
    await mark(6, 1000);
    expect(await overturned()).toMatchObject([{ asked_at: new Date(7000), concluded_at: new Date(9000) }]);
  });

  /** A connection's transaction that stays open until `commit`, once `run` is done in it. */
  async function held(run: (tx: Tx) => Promise<unknown>) {
    let commit!: () => void;
    let ran!: () => void;
    const open = new Promise<void>((r) => (commit = r));
    const inside = new Promise<void>((r) => (ran = r));
    const done = db.transaction(async (tx) => (await run(tx), ran(), await open));
    await Promise.race([inside, done]);
    return { commit: () => (commit(), done) };
  }

  it.each(["overturn", "conclude"])("leaves no row waiting when an overturn and an older conclusion overlap, the %s first", async (first) => {
    const store = new PgRuleTickets();
    const e = event();
    const id = recordKey(e);
    const late = {
      id,
      firing: "f",
      record: id,
      ruleKey: "k",
      alertName: "n",
      event: e,
      channel: "C1",
      ts: "1.1",
      verdict: "false_positive",
      ruleFault: "defect",
      answer: {},
      late: true,
      asked: 0,
      at: 0,
    } as const;
    const steps: Record<string, (tx: Tx) => Promise<unknown>> = { overturn: (tx: Tx) => store.overturn(tx, { id, asked: 5, at: Date.now() }), conclude: (tx: Tx) => store.conclude(tx, late, 0) };
    const one = await held(steps[first]!);
    let ended = false;
    const other = db.transaction(steps[first === "overturn" ? "conclude" : "overturn"]!).finally(() => (ended = true));
    // On its own connection, and held up by the first.
    await vi.waitFor(async () =>
      expect(
        ended || (await sql("SELECT 1 FROM pg_locks WHERE NOT granted AND locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")).length > 0,
      ).toBe(true),
    );
    await one.commit();
    expect(await other).toBe(first === "overturn" ? "known" : true);
    expect(await tickets()).toEqual([]);
  });

  it("does not deadlock when many conclusions, overturns and ratings of a firing come at once", async () => {
    const [a, b] = [recorder(), recorder()];
    for (let i = 0; i < 10; i++) {
      const c = conclusion();
      const again = { ...c, record: "again", asked: 5, threads: [{ channel: "C2", ts: "9.9" }], out: output({ verdict: "real" }) };
      await Promise.all([a.t.concluded({ ...c, late: true }), b.t.concluded(again), a.t.concluded(c), b.t.rated(c.record, "down"), a.t.runDue(), b.t.concluded({ ...c, late: true })]);
      expect((await tickets()).filter((x) => x.firing === c.record && !x.outcome)).toEqual([]);
    }
    expect([...a.metrics(), ...b.metrics()].join()).not.toContain("error");
  });

  it("counts a rating given while the firing is still being saved", async () => {
    let answer!: (v: boolean) => void;
    const { t } = recorder([], { allowed: () => new Promise((r) => (answer = r)) });
    const c = conclusion();
    const saving = t.concluded(c);
    const rated = t.rated(c.record, "down");
    await pause(50);
    answer(true);
    await Promise.all([saving, rated]);
    expect(await tickets()).toEqual([]);
    expect(await firings()).toMatchObject([{ rating: "down" }]);
  });

  it("counts the day of tries and the limit of two days from when the last check became possible", async () => {
    const { t } = recorder([{ outcome: "early", until: new Date() }, { outcome: "down", error: "503" }, fires]);
    await t.concluded(conclusion());
    await t.runDue();
    // A frequency of three days.
    await sql("UPDATE rule_tickets SET created_at = now() - interval '3 days'");
    await t.runDue();
    expect(await tickets()).toMatchObject([{ outcome: null, tries: 2 }]);
    await t.runDue();
    expect(await tickets()).toMatchObject([{ outcome: "fires" }]);
    await sql("UPDATE rule_tickets SET outcome = NULL, due_at = now(), ready_at = now() - interval '49 hours'");
    await t.runDue();
    expect(await tickets()).toMatchObject([{ outcome: "not_possible", reasons: ["not replayed in time"] }]);
  });

  it("deletes all after 180 days", async () => {
    const { t } = recorder();
    await t.concluded(conclusion());
    await t.concluded(conclusion());
    const old = (await firings())[0]!.id;
    await sql("UPDATE rule_firings SET created_at = now() - interval '181 days' WHERE id = $1", [old]);
    await sql("UPDATE rule_tickets SET created_at = now() - interval '181 days' WHERE firing = $1", [old]);
    expect(await db.transaction((tx) => ruleTicketRecords.purge(tx))).toBe(1);
    expect([(await firings()).length, (await tickets()).length]).toEqual([1, 1]);
    for (const c of [conclusion(), conclusion()]) await t.concluded({ ...c, threads: [{ channel: "C2", ts: "9.9" }], asked: 5, out: output({ verdict: "real" }) });
    await sql("UPDATE rule_overturns SET created_at = now() - interval '181 days' WHERE id = $1", [(await overturned())[0]!.id]);
    expect(await db.transaction((tx) => ruleTicketRecords.purge(tx))).toBe(1);
    expect(await overturned()).toHaveLength(1);
  });

  /** A triage service whose full runs answer `outs` in order. */
  function triage(outs: TriageOutput[], mode = "shadow", o: { root?: AlertEvent; observer?: TriageObserver } = {}) {
    const cfg = config(mode);
    const inputs: RunInput[] = [];
    const posted: string[] = [];
    const runs = {
      submit(input: RunInput): SubmitResult {
        inputs.push(input);
        input.annotateTool?.({ id: "q", name: "o2__PrometheusRangeQuery", args: { query: "up", start: "2026-12-01T00:00:00Z", end: "2026-12-01T00:01:00Z" }, isError: false });
        const out = input.phase === "full" ? outs.shift() : undefined;
        const result = {
          id: `r${inputs.length}`,
          sessionId: input.sessionId,
          state: out ? "done" : "failed",
          answer: "",
          ...(out && { output: out }),
          steps: 1,
          toolCalls: 1,
          usage: { inputTokens: 1, outputTokens: 1 },
          durationMs: 1,
        } as RunResult;
        return { ok: true, run: { id: result.id, sessionId: input.sessionId, state: "done", result: Promise.resolve(result) } } as unknown as SubmitResult;
      },
    };
    const slack = {
      reply: async (_c: string, _t: string, m: unknown) => `1796550000.${String(posted.push(JSON.stringify(m))).padStart(6, "0")}`,
      update: async (_c: string, _t: string, m: unknown) => void posted.push(JSON.stringify(m)),
      message: async () => ({
        text: "alert",
        ...(o.root && {
          metadata: {
            event_type: "o2_alert",
            event_payload: {
              v: 1,
              org: o.root.org,
              alert_id: o.root.alertId,
              alert_name: o.root.alertName,
              group_key: o.root.groupKey,
              group_labels: o.root.groupLabels,
              firing_started_at: o.root.firingStartedAt,
              status: "firing",
              priority: 3,
              refire_count: 0,
              base_url: o.root.baseUrl,
            },
          },
        }),
      }),
      thread: async () => [],
      replies: async () => [],
      permalink: async () => "https://x.slack.com/archives/C1/p1",
      notice: async () => {},
    } as unknown as TriageSlack;
    const observer = o.observer ?? recorder([], { waitMs: 600_000 }).t;
    const t = new TriageService({
      cfg,
      runs,
      slack,
      state: new MemoryTriageState(),
      incidents: new PgIncidents(db, new PgSessions()),
      ...(mode !== "off" && { observer }),
      log: pino({ level: "silent" }),
    });
    const settled = async () => expect(await t.drain(5000)).toBe(true);
    return { t, inputs, posted, settled };
  }

  it("is told by the full run, by an incident's update and by a rating, and says nothing in Slack", async () => {
    const s = triage([output(), output({ verdict: "real" }), output()]);
    const e = event({ groupLabels: { host: "h1" } });
    await s.t.onAlert(e);
    await s.settled();
    expect(await tickets()).toHaveLength(1);
    expect(s.inputs.find((i) => i.phase === "full")!.outputSchema).toBe(FULL_SCHEMA_RULE_FAULT);
    // A second alert of the incident: the updated conclusion is real.
    await s.t.onAlert(event({ groupLabels: { host: "h1" } }));
    await s.settled();
    expect(s.inputs.filter((i) => i.phase === "full").map((i) => i.outputSchema)).toEqual([FULL_SCHEMA_RULE_FAULT, FULL_SCHEMA_RULE_FAULT]);
    expect(await tickets()).toEqual([]);
    expect(await firings()).toMatchObject([{ verdict: "real" }]);

    const rated = event({ groupLabels: { host: "h2" } });
    await s.t.onAlert(rated);
    await s.settled();
    expect(await tickets()).toHaveLength(1);
    await s.t.onRate(`${recordKey(rated)}|down`, "U1", { channel: "C1" });
    await s.settled();
    expect(await tickets()).toEqual([]);
    expect(s.posted.join("\n")).not.toMatch(/OPS|ticket|replay/i);
  });

  it("ends the wait on `triage again` in an unlisted channel, whatever the first triage says after it", async () => {
    const e = event({ groupLabels: { host: "h9" } });
    const s = triage([output(), output({ verdict: "real" }), output()], "shadow", { root: e });
    await s.t.onAlert(e);
    await s.settled();
    expect(await tickets()).toHaveLength(1);
    await s.t.onCommand({ channel: "C2", threadTs: "1796549001.000009", ts: "1796549500.000001", user: "U1", again: true });
    await s.settled();
    expect(await tickets()).toEqual([]);
    await s.t.onAlert(event({ groupLabels: { host: "h9" } }));
    await s.settled();
    expect(s.inputs.filter((i) => i.phase === "full")).toHaveLength(3);
    expect(await tickets()).toEqual([]);
  });

  it("records nothing for a listed channel that joins after `triage again` in an unlisted one answered real", async () => {
    const e = event({ channel: "C2" });
    const s = triage([output(), output({ verdict: "real" })], "shadow", { root: e });
    await s.t.onAlert(e);
    await s.settled();
    await s.t.onCommand({ channel: "C2", threadTs: e.ts, ts: "1796549500.000001", user: "U1", again: true });
    await s.settled();
    expect(s.inputs.filter((i) => i.phase === "full")).toHaveLength(2);
    await s.t.onAlert({ ...e, channel: "C1", ts: "1796549600.000001" });
    await s.settled();
    expect([await firings(), await tickets()]).toEqual([[], []]);
  });

  it("posts the final reply after 5 s when the record takes longer, and a shutdown waits for the record", async () => {
    let saved!: () => void;
    const told = new Promise<void>((r) => (saved = r));
    const s = triage([output({ summary: "The full answer" })], "shadow", { observer: { asksRuleFault: true, concluded: () => told, rated: async () => {} } });
    const started = Date.now();
    await s.t.onAlert(event());
    await vi.waitFor(() => expect(s.posted.join()).toContain("The full answer"), { timeout: 10_000 });
    expect(Date.now() - started).toBeGreaterThan(4500);
    expect(Date.now() - started).toBeLessThan(8000);
    expect(await s.t.drain(200)).toBe(false);
    saved();
    await s.settled();
  }, 20_000);

  it("records a firing whose listed channel got its post second, while the triage ran or after it", async () => {
    const e = event({ channel: "C2" });
    const during = triage([output()]);
    await during.t.onAlert(e);
    await during.t.onAlert({ ...e, channel: "C1", ts: "1796549001.000001" });
    await during.settled();
    expect(await tickets()).toMatchObject([{ channel: "C1", thread_ts: "1796549001.000001", record: recordKey(e) }]);

    const after = triage([output(), output({ verdict: "real" })]);
    const late = event({ channel: "C2", groupLabels: { host: "h3" } });
    await after.t.onAlert(late);
    await after.settled();
    expect(await firings()).toHaveLength(1);
    await after.t.onAlert({ ...late, channel: "C1", ts: "1796549002.000001" });
    await after.settled();
    expect((await tickets())[1]).toMatchObject({ channel: "C1", thread_ts: "1796549002.000001", record: recordKey(late) });
    expect(after.inputs.filter((i) => i.phase === "full")).toHaveLength(1);
    // The incident's update is in that thread too.
    await after.t.onAlert(event({ channel: "C2", groupLabels: { host: "h3" } }));
    await after.settled();
    expect(await tickets()).toHaveLength(1);
    expect((await firings())[1]).toMatchObject({ verdict: "real" });
  });

  it("records nothing for a late thread of a triage that only had a first look", async () => {
    const s = triage([]);
    const e = event({ channel: "C2" });
    await s.t.onAlert(e);
    await s.settled();
    await s.t.onAlert({ ...e, channel: "C1", ts: "1796549003.000001" });
    await s.settled();
    expect(await firings()).toEqual([]);
  });

  it("changes nothing of a triage while off", async () => {
    const [off, on] = [triage([output()], "off"), triage([output()])];
    const e = event();
    await off.t.onAlert(e);
    await off.settled();
    expect(await firings()).toEqual([]);
    await on.t.onAlert({ ...e, groupKey: "other" });
    await on.settled();
    const full = (x: typeof off) => x.inputs.find((i) => i.phase === "full")!;
    expect(full(off).outputSchema).toBe(FULL_SCHEMA);
    const prompt = ({ question, notes, context }: RunInput) => JSON.stringify({ question, notes, context }).replaceAll(/triage:[^"]*/g, "");
    expect(prompt(full(off))).toBe(prompt(full(on)));
    expect(prompt(full(off))).not.toContain("rule_fault");
  });

  // The wiring of src/server.ts: the bot as a process, with O2's MCP server faked.
  describe("the bot", () => {
    let mcp: Server;
    let bot: ChildProcess | undefined;
    const freePort = () =>
      new Promise<number>((resolve) => {
        const s = createServer().listen(0, "127.0.0.1", () => {
          const { port } = s.address() as AddressInfo;
          s.close(() => resolve(port));
        });
      });
    afterAll(() => {
      bot?.kill("SIGKILL");
      mcp?.close();
    });

    it("replays a row left by an earlier process, serves the metrics and stops", async () => {
      const rule = {
        id: "a1",
        query_condition: { type: "promql", promql: "x", promql_condition: { column: "value", operator: ">", value: 0 } },
        trigger_condition: { period: 30, operator: ">=", threshold: 1, frequency: 5, frequency_type: "minutes" },
      };
      const text = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }] });
      mcp = createServer(async (req, res) => {
        const server = new McpServer({ name: "fake-o2", version: "1" });
        server.registerTool("tools_call", { description: "call", inputSchema: { tool: z.string(), args: z.any(), detail: z.string().optional() } }, async () => text(rule));
        server.registerTool("PrometheusRangeQuery", { description: "range", inputSchema: { query: z.string(), start: z.string(), end: z.string(), step: z.string() } }, async ({ end }) =>
          text({ status: "success", data: { resultType: "matrix", result: [{ metric: {}, values: [[Date.parse(end) / 1000, "1"]] }] } }),
        );
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        await server.connect(transport);
        await transport.handleRequest(req, res);
      });
      await new Promise<void>((r) => mcp.listen(0, "127.0.0.1", r));
      const [slackPort, apiPort] = [await freePort(), await freePort()];
      const dir = mkdtempSync(join(tmpdir(), "rt-"));
      mkdirSync(join(dir, "p"));
      writeFileSync(join(dir, "p/SKILL.md"), "---\nname: p\ndescription: d\n---\nx\n");
      const file = join(dir, "config.yaml");
      writeFileSync(
        file,
        `
slack: { port: ${slackPort} }
llm: { baseUrl: "http://127.0.0.1:1/v1", model: m }
mcp: { servers: [ { name: o2, url: "http://127.0.0.1:${(mcp.address() as AddressInfo).port}/mcp", allowTools: [PrometheusRangeQuery, tools_call], innerAllow: [GetAlert] } ] }
o2Gateway: { enabled: true, port: ${apiPort} }
skillPacks: { dir: "${dir}", packs: [p] }
agent: { entries: { triage: [p] } }
jira: { projects: [OPS] }
database: { urlFromEnv: DATABASE_URL }
triage: { enabled: true, channels: [C1], platforms: [ { baseUrl: https://o2.example.com, orgs: { default: o2 } } ] }
ruleTickets: { mode: shadow, project: OPS, channels: [C1] }
`,
      );
      await recorder().t.concluded(conclusion(event({ firingStartedAt: (Date.now() - 3600_000) * 1000 })));
      bot = spawn(process.execPath, ["--import", "tsx", "--import", "./test/fixtures/slack-stub.mjs", "src/index.ts"], {
        env: { PATH: process.env.PATH, MOOSE_CONFIG: file, SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "s", O2_AGENT_API_KEY: "o", LLM_API_KEY: "k", DATABASE_URL: url },
      });
      let out = "";
      bot.stdout!.on("data", (d) => (out += d));
      bot.stderr!.on("data", (d) => (out += d));
      const exited = new Promise((r) => bot!.on("exit", r));
      for (let i = 0; i < 600 && !(await tickets())[0]!.outcome && bot.exitCode === null; i++) await new Promise((r) => setTimeout(r, 50));
      expect((await tickets())[0], out.slice(-3000)).toMatchObject({ outcome: "fires", settings: { promql: "x" } });
      expect(out).toContain("rule tickets enabled");
      const metrics = await (await fetch(`http://127.0.0.1:${apiPort}/metrics`)).text();
      expect(metrics).toContain('moose_rule_tickets_total{outcome="would_file"} 1');
      // A click on "wrong conclusion" reaches it through triage.
      const c = conclusion(event({ groupKey: "g2" }));
      await recorder([], { waitMs: 600_000 }).t.concluded(c);
      const action = { type: "button", action_id: "triage.rate.wrong", value: `${c.record}|wrong` };
      const body = `payload=${encodeURIComponent(JSON.stringify({ type: "block_actions", team: { id: "T" }, user: { id: "UAAA" }, channel: { id: "C1" }, container: { type: "message", message_ts: "1.1", channel_id: "C1" }, actions: [action] }))}`;
      const at = String(Math.floor(Date.now() / 1000));
      const signature = `v0=${createHmac("sha256", "s").update(`v0:${at}:${body}`).digest("hex")}`;
      await fetch(`http://127.0.0.1:${slackPort}/slack/events`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": at, "x-slack-signature": signature },
        body,
      });
      for (let i = 0; i < 200 && (await tickets()).length > 1; i++) await new Promise((r) => setTimeout(r, 50));
      expect(await tickets(), out.slice(-3000)).toHaveLength(1);
      bot.kill("SIGTERM");
      expect(await exited).toBe(0);
      expect(out).not.toContain("chat.postMessage");
    }, 60_000);
  });
});
