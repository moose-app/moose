import type { AdmissionMetrics } from "../admission/metrics.js";
import type { CatalogMetrics } from "../catalog/metrics.js";
import type { Database } from "../db/index.js";
import type { InboxWorker } from "../inbox/worker.js";
import type { RunManager } from "../runs/manager.js";
import type { Slots } from "../sandbox/slots.js";
import { renderRouteDecisionMetrics } from "../router/metrics.js";

// GET /metrics on the in-cluster port, in the Prometheus text format. Only counts under fixed labels: no session,
// user or question ever becomes a label.

/** `peer_task`: the task store of an extension that reaches other teams' agents. */
export type SharedStateOp = "dedupe" | "session_lock" | "triage" | "admission" | "peer_task" | "cluster_read" | "connector" | "code_call";

/** Shared-state (Redis) errors this process fell back on, by operation; the shared-state client counts them. */
export const sharedStateErrors: Record<SharedStateOp, number> = { dedupe: 0, session_lock: 0, triage: 0, admission: 0, peer_task: 0, cluster_read: 0, connector: 0, code_call: 0 };

/** Counts one, for a store of an extension. */
export function countSharedStateError(op: SharedStateOp): void {
  sharedStateErrors[op]++;
}

export type LlmTokenKind = "input" | "output" | "cache_read" | "cache_write";

/** Prometheus label values: backslash, double quote and newline are the only escapes. */
const labelValue = (v: string): string => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

const llmTokens = new Map<string, number>();
const llmCostUsd = new Map<string, number>();

/** Count one LLM call's tokens and, for a priced model, its cost, by model and gateway (labels as on the chat span). */
export function recordLlmUsage(o: {
  model: string;
  gateway: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  costUsd?: number;
}): void {
  const labels = `model="${labelValue(o.model)}",gateway="${labelValue(o.gateway)}"`;
  const kinds: [LlmTokenKind, number | undefined][] = [
    ["input", o.input],
    ["output", o.output],
    ["cache_read", o.cacheRead],
    ["cache_write", o.cacheWrite],
  ];
  for (const [kind, n] of kinds) {
    const k = `${labels},kind="${kind}"`;
    llmTokens.set(k, (llmTokens.get(k) ?? 0) + (n ?? 0));
  }
  if (o.costUsd !== undefined) llmCostUsd.set(labels, (llmCostUsd.get(labels) ?? 0) + o.costUsd);
}

/** What this process's LLM calls have cost, priced models only (evalset replay). */
export const llmCostTotal = (): number => [...llmCostUsd.values()].reduce((a, b) => a + b, 0);

const renderLlmMetrics = (): string[] => [
  "# HELP moose_llm_tokens_total LLM tokens used, by model, gateway and kind.",
  "# TYPE moose_llm_tokens_total counter",
  ...[...llmTokens].map(([k, n]) => `moose_llm_tokens_total{${k}} ${n}`),
  "# HELP moose_llm_cost_usd_total LLM cost in USD, by model and gateway.",
  "# TYPE moose_llm_cost_usd_total counter",
  ...[...llmCostUsd].map(([k, n]) => `moose_llm_cost_usd_total{${k}} ${n}`),
];

export interface MetricsOptions {
  /** The `agent` pool: runs holding one of agent.concurrency.total. */
  runs?: Pick<RunManager, "stats">;
  /** With `runs`. */
  capacity?: number;
  /** The `job` pool, jobsApi.concurrency; absent when jobsApi is off. Routine engine steps hold these slots too. */
  jobSlots?: Pick<Slots, "held" | "waiting" | "size">;
  draining: () => boolean;
  /** Present when admission is enabled. */
  admission?: Pick<AdmissionMetrics, "render">;
  /** Present when a service catalog is configured. */
  catalog?: Pick<CatalogMetrics, "render">;
  /** Present when a database is configured. */
  database?: Pick<Database, "render">;
  inbox?: Pick<InboxWorker, "render">;
  /** Present when a database is configured. */
  flows?: { render(): string[] };
  /** The GitLab and GitHub entries, and review. */
  forge?: { render(): string[] };
  /** Present unless `sessionLog.runs` is off. */
  sessionLog?: { render(): string[] };
  /** Present when ruleTickets is on. */
  ruleTickets?: { render(): string[] };
  /** Present with actions. */
  actions?: { metrics(): string[] };
  /** What is plugged in, last: other teams' agents and extensions (src/app/extensions.ts). */
  extensions?: { render(): string[] };
}

/** Renders the metrics page on each call. */
export function createMetrics(o: MetricsOptions): () => string {
  return () => {
    const job = o.jobSlots ? { running: o.jobSlots.held, queued: o.jobSlots.waiting } : { running: 0, queued: 0 };
    const pools = o.runs
      ? ([
          ["agent", o.runs.stats(), o.capacity ?? 0],
          ["job", job, o.jobSlots?.size ?? 0],
        ] as const)
      : [];
    return [
      "# HELP moose_runs Runs on this Pod, by pool and state.",
      "# TYPE moose_runs gauge",
      ...pools.flatMap(([pool, n]) => [`moose_runs{pool="${pool}",state="running"} ${n.running}`, `moose_runs{pool="${pool}",state="queued"} ${n.queued}`]),
      "# HELP moose_run_capacity Run slots on this Pod, by pool.",
      "# TYPE moose_run_capacity gauge",
      ...pools.map(([pool, , capacity]) => `moose_run_capacity{pool="${pool}"} ${capacity}`),
      "# HELP moose_draining 1 while this Pod is shutting down.",
      "# TYPE moose_draining gauge",
      `moose_draining ${o.draining() ? 1 : 0}`,
      "# HELP moose_shared_state_errors_total Shared-state errors this Pod fell back on, by operation.",
      "# TYPE moose_shared_state_errors_total counter",
      ...Object.entries(sharedStateErrors).map(([op, n]) => `moose_shared_state_errors_total{op="${op}"} ${n}`),
      ...renderLlmMetrics(),
      ...renderRouteDecisionMetrics(),
      ...(o.admission?.render() ?? []),
      ...(o.catalog?.render() ?? []),
      ...(o.database?.render() ?? []),
      ...(o.inbox?.render() ?? []),
      ...(o.flows?.render() ?? []),
      ...(o.forge?.render() ?? []),
      ...(o.sessionLog?.render() ?? []),
      ...(o.ruleTickets?.render() ?? []),
      ...(o.actions?.metrics() ?? []),
      ...(o.extensions?.render() ?? []),
      "",
    ].join("\n");
  };
}
