import type { Logger } from "pino";
import { createLiveQueries, pastExpr } from "../admission/live.js";
import { querySchema, type ClusterQuery } from "../cluster-reader/schema.js";
import type { ClusterReader } from "../cluster-reader/tool.js";
import type { McpHub } from "../mcp/index.js";
import { ToolSpans } from "../telemetry/spans.js";

// What the cluster and the alert's own rule say after a restart (docs/actions.md). Code judges both; no model is asked.
// Whatever cannot be read or judged is `unknown`, never healthy.

/** The alert a restart was proposed for. */
export interface AlertRef {
  org: string;
  /** The O2 platform: with `org`, it names the MCP server (triage.platforms). */
  baseUrl: string;
  alertId: string;
  name: string;
  /** The firing groups' labels; `{}` for an alert without grouping. */
  groups: Record<string, string>[];
}

export interface ClusterCheck {
  status: "ok" | "bad" | "unknown";
  detail: string;
  /** One line per Pod of the Deployment that is not ready. */
  pods: string[];
}

export interface AlertCheck {
  status: "clear" | "firing" | "unknown";
  detail: string;
}

const SHOWN_PODS = 10;

type Obj = Record<string, any>;

const podLine = (p: Obj): string => {
  const containers = ((p.containers ?? []) as Obj[])
    .filter((c) => c.ready !== true)
    .map((c) => [c.name, c.reason ?? c.state, c.restarts ? `${c.restarts} restarts` : ""].filter(Boolean).join(" "));
  return [`${p.name} ${p.phase ?? ""}`.trim(), p.reason, ...containers].filter(Boolean).join(", ");
};

export async function checkCluster(reader: Pick<ClusterReader, "read"> | undefined, t: { cluster: string; namespace: string; name: string }): Promise<ClusterCheck> {
  const unknown = (detail: string): ClusterCheck => ({ status: "unknown", detail, pods: [] });
  if (!reader) return unknown("no cluster reader is configured (clusterReaders)");
  const read = async (q: object) => reader.read(t.cluster, querySchema.parse(q) as ClusterQuery);

  const r = await read({ query: "rollout", namespace: t.namespace, kind: "deployment", name: t.name });
  if (!r.ok) return unknown(`the rollout was not read: ${r.code}: ${r.message}`);
  const found = r.data.items?.[0] as Obj | undefined;
  const rollout = found?.rollout as { state: string; detail: string } | undefined;
  if (!rollout) return unknown("the rollout was not read");

  const selector = Object.entries((found!.selector ?? {}) as Record<string, string>);
  let pods: string[] | undefined;
  if (selector.length) {
    const q = querySchema.safeParse({ query: "pods", namespace: t.namespace, labels: Object.fromEntries(selector.slice(0, 5)), limit: 100 });
    const got = q.success ? await reader.read(t.cluster, q.data) : undefined;
    if (got?.ok) {
      pods = ((got.data.items ?? []) as Obj[])
        .filter((p) => selector.every(([k, v]) => p.labels?.[k] === v))
        // A Pod on its way out is not the restart's result.
        .filter((p) => p.ready !== true && p.phase !== "Succeeded" && !p.deleting)
        .map(podLine)
        .slice(0, SHOWN_PODS);
    }
  }
  if (rollout.state !== "complete" || pods?.length) return { status: rollout.state === "unknown" && !pods?.length ? "unknown" : "bad", detail: rollout.detail, pods: pods ?? [] };
  return pods ? { status: "ok", detail: rollout.detail, pods: [] } : unknown(`${rollout.detail}, but its Pods were not read`);
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const OPERATORS: Record<string, string> = { ">": ">", ">=": ">=", "<": "<", "<=": "<=", "=": "==", "==": "==", "!=": "!=" };
const compare = (n: number, op: string, t: number) => ({ ">": n > t, ">=": n >= t, "<": n < t, "<=": n <= t, "==": n === t, "!=": n !== t })[op]!;
const TIMEOUT_MS = 30_000;

export interface AlertCheckOptions {
  hub: Pick<McpHub, "tools" | "guard">;
  server: string;
  captureContent: boolean;
  log: Pick<Logger, "warn">;
  now?: () => number;
}

/** One call of an O2 tool through the guard, traced; its JSON answer, else undefined. */
async function call(o: AlertCheckOptions, tool: string, args: object): Promise<Obj | undefined> {
  const name = `${o.server}__${tool}`;
  const t = o.hub.tools().find((x) => x.name === name);
  if (!t) return undefined;
  const spans = new ToolSpans({ captureContent: o.captureContent });
  const id = `verify-${(o.now ?? Date.now)()}`;
  const prepared = o.hub.guard.prepare(name, args);
  spans.start({ id, name, args: prepared });
  let output = "";
  try {
    const verdict = o.hub.guard.check({ name, args: prepared });
    if (!verdict.ok) throw new Error(verdict.reason);
    const res = await t.execute(id, prepared as never, AbortSignal.timeout(TIMEOUT_MS));
    output = res.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    if ((res as { isError?: boolean }).isError) throw new Error("the tool answered an error");
    const parsed = JSON.parse(output) as Obj;
    spans.end({ id, isError: false, output });
    return parsed;
  } catch (err) {
    spans.end({ id, isError: true, output });
    o.log.warn({ tool: name, err: (err as Error)?.message ?? String(err) }, "action check: query failed");
    return undefined;
  }
}

/**
 * The alert's rule, run again over what has passed since the restart, at most the rule's own window. `clear` only
 * once the whole window lies after the restart: before that, old data may be all that is missing.
 */
export async function checkAlert(o: AlertCheckOptions, alert: AlertRef, restartedAt: number): Promise<AlertCheck> {
  const unknown = (detail: string): AlertCheck => ({ status: "unknown", detail });
  if (!SAFE_ID.test(alert.alertId)) return unknown("its rule cannot be named");
  const rule = await call(o, "tools_call", { tool: "GetAlert", args: { alert_id: alert.alertId }, detail: "full" });
  const q = rule?.query_condition as Obj | undefined;
  const trigger = rule?.trigger_condition as Obj | undefined;
  if (!q || !trigger) return unknown("its rule was not read");
  if (q.vrl_function) return unknown("its rule runs a function Moose cannot repeat");
  const now = (o.now ?? Date.now)();
  const period = Math.min(60, Math.max(1, Math.ceil(Number(trigger.period) || 1)));
  const passed = Math.floor((now - restartedAt) / 60_000);
  if (passed < 1) return unknown("too early to tell");
  const minutes = Math.min(period, passed);
  const groups = alert.groups.length ? alert.groups : [{}];

  let states: (boolean | undefined)[];
  if (q.type === "promql" && typeof q.promql === "string") {
    const op = OPERATORS[String(q.promql_condition?.operator)];
    const value = Number(q.promql_condition?.value ?? NaN);
    if (!op || !Number.isFinite(value)) return unknown("its threshold is not one Moose can compare");
    const live = createLiveQueries({ hub: o.hub, serverFor: () => o.server, captureContent: o.captureContent, log: o.log });
    const queries = groups.map((labels, i) => {
      const past = pastExpr(q.promql as string, labels, op, value);
      return past && { id: `g${i}`, promql: `max(max_over_time(${past}[${minutes}m:1m]))`, kind: "now" as const };
    });
    const got = await live.run({ org: alert.org, evaluation: { end_time: now * 1000 } }, queries.filter((x) => !!x), { budgetMs: TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS) });
    states = groups.map((_, i) => {
      const points = (got.get(`g${i}`) ?? []).flatMap((s) => s.values.slice(-1).map(([, v]) => Number(v)));
      return points.length ? points.some((v) => v === 1) : undefined;
    });
  } else if (q.type === "sql" && typeof q.sql === "string" && (rule!.stream_type ?? "logs") === "logs") {
    const op = OPERATORS[String(trigger.operator)];
    const threshold = Number(trigger.threshold ?? NaN);
    if (!op || !Number.isFinite(threshold)) return unknown("its threshold is not one Moose can compare");
    // A group of a grouped rule is firing while the query still returns it: no threshold on the rows then.
    const grouped = groups.some((g) => Object.keys(g).length);
    if (grouped && op !== ">" && op !== ">=") return unknown("Moose cannot judge one group of this rule");
    // Ungrouped, only the number of rows matters, and the rows themselves could be too large to read.
    const inner = q.sql.trim().replace(/;+$/, "");
    const sql = grouped ? inner : `SELECT count(*) AS n FROM (${inner}\n) AS rule_rows`;
    const answer = await call(o, "SearchSQL", { request_body: { query: { sql, start_time: (now - minutes * 60_000) * 1000, end_time: now * 1000 } } });
    const hits = answer?.hits as Obj[] | undefined;
    if (!Array.isArray(hits)) return unknown("its query did not answer");
    if (!grouped) {
      const n = Number(hits[0]?.n ?? NaN);
      states = [Number.isFinite(n) ? compare(n, op, threshold) : undefined];
    } else {
      states = groups.map((labels) => {
        const keys = Object.keys(labels);
        if (hits.some((h) => keys.every((k) => !(k in h) || String(h[k]) === labels[k]))) return true;
        // The guard's LIMIT may hide the group's row.
        return hits.length >= 100 ? undefined : false;
      });
    }
  } else return unknown("Moose can only repeat PromQL and logs SQL rules");

  if (states.includes(true)) return { status: "firing", detail: `past its threshold in the last ${minutes} min` };
  if (states.includes(undefined)) return unknown("no data for the rule");
  if (minutes < period) return unknown(`not past its threshold yet, but it looks back ${period} min, not all of it after the restart`);
  return { status: "clear", detail: `not past its threshold in the last ${minutes} min` };
}
