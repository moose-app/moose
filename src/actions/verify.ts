import type { Logger } from "pino";
import { querySchema, type ClusterQuery } from "../cluster-reader/schema.js";
import type { ClusterReader } from "../cluster-reader/tool.js";
import { duration } from "../guardrails/tools.js";
import type { McpHub } from "../mcp/index.js";
import { code, createLiveQueries, pastExpr } from "../mcp/promql.js";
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
/** Prometheus's default, which a selector without a range reads back. */
const LOOKBACK_DELTA_MIN = 5;
const MAX_SQL_GROUPS = 10;
const SQL_AT_ONCE = 5;

type Obj = Record<string, any>;

const podLine = (p: Obj): string => {
  const containers = ((p.containers ?? []) as Obj[]).filter((c) => c.ready !== true).map((c) => [c.name, c.reason ?? c.state, c.restarts ? `${c.restarts} restarts` : ""].filter(Boolean).join(" "));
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
        // A Pod on its way out is not the restart's result, nor is an evicted one left behind or a Job's under the same labels.
        // What the rollout still misses, its status says.
        .filter((p) => p.ready !== true && p.phase !== "Succeeded" && p.phase !== "Failed" && !p.deleting && p.owner?.kind !== "Job")
        .map(podLine)
        .slice(0, SHOWN_PODS);
    }
  }
  if (rollout.state !== "complete" || pods?.length) return { status: rollout.state === "unknown" && !pods?.length ? "unknown" : "bad", detail: rollout.detail, pods: pods ?? [] };
  return pods ? { status: "ok", detail: rollout.detail, pods: [] } : unknown(`${rollout.detail}, but its Pods were not read`);
}

export const REDACTED = "[REDACTED]";
const LABEL = /^[A-Za-z_]\w*$/;
export const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const OPERATORS: Record<string, string> = { ">": ">", ">=": ">=", "<": "<", "<=": "<=", "=": "==", "==": "==", "!=": "!=" };
export const compare = (n: number, op: string, t: number) => ({ ">": n > t, ">=": n >= t, "<": n < t, "<=": n <= t, "==": n === t, "!=": n !== t })[op]!;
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

/** Minutes the expression reads back: its ranges and offsets, summed, which is never too little. Undefined when unsure. */
export function lookbackMinutes(promql: string): number | undefined {
  const text = code(promql);
  if (text.includes("@")) return undefined;
  const spans = [...[...text.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]!.split(":")[0]!), ...[...text.matchAll(/\boffset\s+([^\s()[\]{}]+)/gi)].map((m) => m[1]!)];
  let sec = 0;
  for (const span of spans) {
    const d = duration(span.trim());
    if (d === undefined) return undefined;
    sec += d;
  }
  return Math.ceil(sec / 60);
}

export interface Target {
  cluster: string;
  namespace: string;
  name: string;
}

/** A group's `namespace`, `cluster` or `deployment`, under either name. */
const identity = (g: Record<string, string>, of: "namespace" | "cluster" | "deployment") => g[of] ?? g[`k8s_${of}_name`];

/**
 * The groups that may be the restarted Deployment's: a burst's can belong to other services. All of them when none may
 * be, as when the restart is of a dependency.
 */
function groupsFor(groups: Record<string, string>[], t: Target): { judged: Record<string, string>[]; own: (g: Record<string, string>) => boolean } {
  // The alert's cluster names need not be ours: they tell groups apart only when one of them matches.
  const byCluster = groups.some((g) => identity(g, "cluster") === t.cluster);
  const other = (g: Record<string, string>) =>
    (identity(g, "namespace") ?? t.namespace) !== t.namespace || (identity(g, "deployment") ?? t.name) !== t.name || (byCluster && (identity(g, "cluster") ?? t.cluster) !== t.cluster);
  const may = groups.filter((g) => !other(g));
  return { judged: may.length ? may : groups, own: (g) => !other(g) && identity(g, "deployment") === t.name };
}

/**
 * The alert's rule, run again over what has passed since the restart, at most the rule's own window. `clear` only
 * once the whole window lies after the restart: before that, old data may be all that is missing.
 */
export async function checkAlert(o: AlertCheckOptions, alert: AlertRef, restartedAt: number, target: Target): Promise<AlertCheck> {
  const unknown = (detail: string): AlertCheck => ({ status: "unknown", detail });
  if (!SAFE_ID.test(alert.alertId)) return unknown("its rule cannot be named");
  // A query for it finds nothing, and leaving the label out widens the group: neither says it is clear.
  if (alert.groups.some((g) => Object.values(g).some((v) => v.includes(REDACTED)))) return unknown("a group label is redacted, so Moose cannot query it");
  const { judged: groups, own } = groupsFor(alert.groups.length ? alert.groups : [{}], target);
  const rule = await call(o, "tools_call", { tool: "GetAlert", args: { alert_id: alert.alertId }, detail: "full" });
  const q = rule?.query_condition as Obj | undefined;
  const trigger = rule?.trigger_condition as Obj | undefined;
  if (!q || !trigger) return unknown("its rule was not read");
  // The guard redacts what a tool answers, so a rewritten query is not the alert's rule.
  if (JSON.stringify([q, trigger]).includes(REDACTED)) return unknown("part of its rule is redacted, so Moose cannot repeat it");
  if (q.vrl_function) return unknown("its rule runs a function Moose cannot repeat");
  const now = (o.now ?? Date.now)();
  const period = Math.min(60, Math.max(1, Math.ceil(Number(trigger.period) || 1)));
  const passed = Math.floor((now - restartedAt) / 60_000);
  if (passed < 1) return unknown("too early to tell");
  let minutes = Math.min(period, passed);

  let states: (boolean | undefined)[];
  let asked = groups.length;
  if (q.type === "promql" && typeof q.promql === "string") {
    const op = OPERATORS[String(q.promql_condition?.operator)];
    const value = Number(q.promql_condition?.value ?? NaN);
    if (!op || !Number.isFinite(value)) return unknown("its threshold is not one Moose can compare");
    // O2 also compares the number of matching results: judged only where one series is enough to fire.
    const count = OPERATORS[String(trigger.operator ?? ">=")];
    if ((count !== ">" && count !== ">=") || !compare(1, count, Number(trigger.threshold ?? 1))) return unknown("it fires on a number of series, which Moose does not count");
    // A range or offset reads back past the step it is evaluated at: only steps whose data is all after the restart.
    const lookback = lookbackMinutes(q.promql);
    if (lookback === undefined) return unknown("Moose cannot tell how far back its query reads");
    // A selector without a range still reads the latest sample of the engine's lookback delta.
    const back = lookback + LOOKBACK_DELTA_MIN;
    if (passed - back < 1) return unknown(`too early to tell: its query reads ${back} min back`);
    minutes = Math.min(period, passed - back);
    const live = createLiveQueries({ hub: o.hub, serverFor: () => o.server, captureContent: o.captureContent, log: o.log });
    const queries = groups.map((labels, i) => {
      const past = pastExpr(q.promql as string, labels, op, value);
      return past && { id: `g${i}`, promql: `max(max_over_time(${past}[${minutes}m:1m]))`, kind: "now" as const };
    });
    const got = await live.run(
      { org: alert.org, evaluation: { end_time: now * 1000 } },
      queries.filter((x) => !!x),
      { budgetMs: TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS) },
    );
    states = groups.map((_, i) => {
      const points = (got.get(`g${i}`) ?? []).flatMap((s) => s.values.slice(-1).map(([, v]) => Number(v)));
      return points.length ? points.some((v) => v === 1) : undefined;
    });
  } else if (q.type === "sql" && typeof q.sql === "string" && (rule!.stream_type ?? "logs") === "logs") {
    const op = OPERATORS[String(trigger.operator)];
    const threshold = Number(trigger.threshold ?? NaN);
    if (!op || !Number.isFinite(threshold)) return unknown("its threshold is not one Moose can compare");
    const atLeast = op === ">" || op === ">=";
    const grouped = groups.some((g) => Object.keys(g).length);
    if (grouped && !atLeast) return unknown("Moose cannot judge one group of this rule");
    // Part of the window is a lower bound of the count, which says nothing against any other operator.
    if (minutes < period && !atLeast) return unknown(`it looks back ${period} min, not all of it after the restart`);
    // Only the number of rows is asked for: the rows themselves could be too large to read.
    const inner = q.sql.trim().replace(/;+$/, "");
    // The rule's own LIMIT may hide a group's row.
    const limited = /\blimit\s+\d/i.test(inner);
    const count = async (labels: Record<string, string>) => {
      const where = Object.entries(labels);
      if (!where.every(([k]) => LABEL.test(k))) return undefined;
      const filter = where.map(([k, v]) => `"${k}" = '${v.replaceAll("'", "''")}'`).join(" AND ");
      const sql = `SELECT count(*) AS n FROM (${inner}\n) AS rule_rows${filter && ` WHERE ${filter}`}`;
      const answer = await call(o, "SearchSQL", { request_body: { query: { sql, start_time: (now - minutes * 60_000) * 1000, end_time: now * 1000 } } });
      const n = Number((answer?.hits as Obj[] | undefined)?.[0]?.n ?? NaN);
      if (!Number.isFinite(n)) return undefined;
      if (!filter) return compare(n, op, threshold);
      // A group fires if its own rows pass the threshold, and not if there are none. Between the two, O2 may count
      // the rows of all groups together, or one row per group.
      if (n > 0 && compare(n, op, threshold)) return true;
      return n === 0 && !limited ? false : undefined;
    };
    // A few at a time, and not every group of a burst: each is a search of the whole rule, and the claim has a limit.
    states = groups.map(() => undefined);
    asked = Math.min(groups.length, MAX_SQL_GROUPS);
    for (let i = 0; i < asked; i += SQL_AT_ONCE) {
      const batch = groups.slice(i, Math.min(i + SQL_AT_ONCE, asked));
      states.splice(i, batch.length, ...(await Promise.all(batch.map(count))));
    }
  } else return unknown("Moose can only repeat PromQL and logs SQL rules");

  const firing = groups.filter((_, i) => states[i] === true);
  if (firing.length) {
    // Of several groups that do not all fire, the firing ones may be another service's.
    const ours = groups.length === 1 || firing.length === asked || firing.some(own);
    if (ours) return { status: "firing", detail: `past its threshold in the last ${minutes} min` };
    const named = firing
      .map((g) =>
        Object.entries(g)
          .map(([k, v]) => `${k}=${v}`)
          .join(","),
      )
      .join("; ");
    return unknown(`still past its threshold for ${named}, which may not be this Deployment's`);
  }
  if (states.includes(undefined)) return unknown("its results do not settle it");
  if (minutes < period) return unknown(`not past its threshold yet, but it looks back ${period} min, not all of it after the restart`);
  return { status: "clear", detail: `not past its threshold in the last ${minutes} min` };
}
