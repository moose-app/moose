import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { RESULT_DATA, type ToolGuard } from "../agent/index.js";
import { repeatable } from "../agent/parts.js";
import type { Config } from "../config/index.js";
import { createClusterQueue } from "../entries/cluster-queue.js";
import type { Route } from "../entries/http.js";
import type { RunInput } from "../runs/types.js";
import { type ClusterQuery, type ClusterResult, fitData, issuesText, MAX_ITEMS, MAX_LOG_LINES, QUERIES, QUERY_TIMEOUT_MS, querySchema, WORKLOAD_KINDS } from "./schema.js";
import { type ClusterStore, ClusterStoreUnavailable, MemoryClusterStore, RedisClusterStore, UP_MS } from "./store.js";

// `k8s_read`: the agent tool over the clusters' read-only components (docs/design/020-cluster-reader.md §5). It
// submits a query of the fixed set and waits for its result; "no data" is an explicit answer, never an empty one.

export const K8S_TOOL = "k8s_read";
const POLL_MS = 250;

/** What the tool reports next to its text (RESULT_DATA), for code that must know a cluster went unread (triage). */
export interface ClusterReadData {
  cluster: string;
  query: ClusterQuery;
  /** Why the call brought no data; absent when the query returned some. */
  noData?: string;
  /** Data came, but not all the query matched. */
  truncated?: boolean;
}

export function clusterReadData(v: unknown): ClusterReadData | undefined {
  const d = v as Partial<ClusterReadData> | null | undefined;
  if (typeof d?.cluster !== "string" || typeof d.query?.query !== "string") return undefined;
  return { cluster: d.cluster, query: d.query, ...(typeof d.noData === "string" && { noData: d.noData }), ...(d.truncated === true && { truncated: true }) };
}

type Checked = { ok: true; cluster: string; query: ClusterQuery } | { ok: false; reason: string };

export interface ClusterReader {
  /** `/clusters/v1/` on the relay port. */
  route: Route;
  /** The run's tool, when its entry is one of `clusterReaders.entries`. */
  tools: (input: Pick<RunInput, "source">) => AgentTool<any>[];
  /** Refuses a `k8s_read` call for an unknown cluster or outside the query set before it runs. */
  guard: ToolGuard;
  /** One query of the fixed set, for code that judges by the answer itself. */
  read: (cluster: string, query: ClusterQuery) => Promise<Outcome>;
  /** Those of `names` that are configured clusters, readable by triage, whose reader is down. */
  offline: (names: readonly (string | undefined)[]) => Promise<string[]>;
}

/** The Moose side, from config; undefined when no cluster is configured. */
export function createClusterReader(o: {
  cfg: Pick<Config, "clusterReaders" | "peerRelay" | "agent"> & { secrets: Pick<Config["secrets"], "clusterKeys"> };
  redis?: Redis | undefined;
  isDraining: () => boolean;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** Tests: the store and the time one query gets. */
  store?: ClusterStore;
  timeoutMs?: number;
}): ClusterReader | undefined {
  const { clusters, entries } = o.cfg.clusterReaders;
  if (Object.keys(clusters).length === 0) return undefined;
  const store = o.store ?? (o.redis ? new RedisClusterStore(o.redis, o.log) : new MemoryClusterStore());
  const queue = createClusterQueue({ keys: o.cfg.secrets.clusterKeys ?? {}, store, pollWaitSec: o.cfg.peerRelay.pullWaitSec, isDraining: o.isDraining, log: o.log });
  const check = (args: unknown) => checkCall(args, Object.keys(clusters));
  const tool = k8sTool({ clusters, check, store, log: o.log, maxChars: o.cfg.agent.toolOutputChars, timeoutMs: o.timeoutMs ?? QUERY_TIMEOUT_MS });
  const ask = asker({ store, timeoutMs: o.timeoutMs ?? QUERY_TIMEOUT_MS });
  return {
    route: queue.route,
    read: async (cluster, query) => (Object.hasOwn(clusters, cluster) ? ask(cluster, query) : { ok: false, code: "unavailable", message: "no reader is configured for that cluster (clusterReaders)" }),
    offline: async (names) => {
      if (!entries.includes("triage")) return [];
      const known = [...new Set(names)].filter((n): n is string => !!n && Object.hasOwn(clusters, n));
      // A store that can't say means no data either.
      const up = await Promise.all(known.map((n) => store.up(n).catch(() => false)));
      return known.filter((_, i) => !up[i]);
    },
    tools: (input) => (entries.includes(input.source) ? [tool] : []),
    guard: ({ name, args }) => {
      if (name !== K8S_TOOL) return { ok: true };
      const c = check(args);
      return c.ok ? { ok: true } : c;
    },
  };
}

function checkCall(args: unknown, clusters: readonly string[]): Checked {
  const { cluster, ...query } = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  if (typeof cluster !== "string" || !clusters.includes(cluster)) return { ok: false, reason: `unknown cluster; the configured clusters are: ${clusters.join(", ")}` };
  const parsed = querySchema.safeParse(query);
  return parsed.success ? { ok: true, cluster, query: parsed.data } : { ok: false, reason: issuesText(parsed.error) };
}

type Outcome = ClusterResult | { ok: false; code: "unavailable"; message: string };

/** Submits a query and waits for its result, at most `timeoutMs`. */
function asker(o: { store: ClusterStore; timeoutMs: number }) {
  async function ask(cluster: string, query: ClusterQuery, signal?: AbortSignal): Promise<Outcome> {
    const none = (message: string): Outcome => ({ ok: false, code: "unavailable", message });
    const until = Date.now() + o.timeoutMs;
    let id: string | undefined;
    try {
      if (!(await o.store.up(cluster))) return none(`its read-only component is offline (no contact in the last ${UP_MS / 1000} s)`);
      id = await o.store.submit(cluster, query, o.timeoutMs);
      if (!id) return none("too many queries are waiting for its read-only component");
    } catch (err) {
      if (err instanceof ClusterStoreUnavailable) return none(err.message);
      throw err;
    }
    try {
      while (Date.now() < until && !signal?.aborted) {
        await new Promise((r) => setTimeout(r, Math.min(POLL_MS, Math.max(1, until - Date.now()))));
        // A failed look is not an answer: the next one may be, until the time is up.
        const result = await o.store.result(cluster, id).catch(() => undefined);
        if (result) return result;
      }
      return none(signal?.aborted ? "the run was stopped" : `its read-only component did not answer within ${o.timeoutMs / 1000} s`);
    } finally {
      // Best effort: it expires by itself.
      void o.store.forget(cluster, id).catch(() => {});
    }
  }
  return ask;
}

function k8sTool(o: {
  clusters: Config["clusterReaders"]["clusters"];
  check: (args: unknown) => Checked;
  store: ClusterStore;
  log: Pick<Logger, "warn">;
  maxChars: number;
  timeoutMs: number;
}): AgentTool<any> {
  const ask = asker(o);

  return repeatable({
    name: K8S_TOOL,
    label: "Read a Kubernetes cluster",
    description: [
      "Reads live state from a Kubernetes cluster through its read-only component. Use it when the question or alert concerns workloads, Pods or nodes of one of these clusters:",
      ...Object.entries(o.clusters).map(([name, c]) => `- ${name}${c.description ? `: ${c.description}` : ""}`),
      "Queries: workloads (namespace?, kind?, labels?, limit?), pods (namespace?, name?, labels?, limit?), events (namespace?, name? of the object, warningsOnly?, limit?), nodes (name?, limit?), rollout (namespace, kind, name), logs (namespace, name of the Pod, container?, previous?, sinceMinutes?, lines?).",
      "A cluster may answer only for some namespaces: pass `namespace` in every query but nodes when you know it, and always after a refusal that names them.",
      "Unhealthy objects come first. Environment variables, Secrets and ConfigMaps are never available. A result that says there is no data is a gap to report, not a sign of health.",
    ].join("\n"),
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["cluster", "query"],
      properties: {
        // Not an enum: an unknown name gets the list of configured clusters from code.
        cluster: { type: "string", description: "One of the clusters above." },
        query: { enum: [...QUERIES] },
        namespace: { type: "string" },
        kind: { enum: [...WORKLOAD_KINDS] },
        name: { type: "string" },
        labels: { type: "object", additionalProperties: { type: "string" }, description: "Exact label matches, at most 5." },
        container: { type: "string" },
        previous: { type: "boolean", description: "Logs of the container's previous run, after a restart." },
        sinceMinutes: { type: "integer", minimum: 1, maximum: 1440 },
        lines: { type: "integer", minimum: 1, maximum: MAX_LOG_LINES, description: "The newest log lines; default 200." },
        warningsOnly: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: MAX_ITEMS, description: "Default 50." },
      },
    },
    execute: async (_id, args: unknown, signal?: AbortSignal) => {
      const reply = (text: string, isError: boolean, data?: ClusterReadData) => ({ content: [{ type: "text" as const, text }], details: data && { [RESULT_DATA]: data }, ...(isError && { isError }) });
      // The guard has checked the call; checked again here, so the tool is safe without it.
      const c = o.check(args);
      if (!c.ok) return reply(`Not allowed: ${c.reason}`, true);
      const { cluster, query } = c;
      let r = await ask(cluster, query, signal);
      // Moose's own words on a result it cut away: outside the fence.
      let advice: string | undefined;
      if (r.ok) {
        const { note } = r.data;
        const shown = renderData(cluster, query, r.data, o.maxChars);
        if (shown) return reply(shown.text, false, { cluster, query, ...(shown.truncated && { truncated: true }) });
        // Cut to nothing, the run saw no data at all.
        advice = "no item or line of the result came through; narrow the query (name, labels, lines)";
        r = { ok: false, code: "too_large", message: note ?? "" };
      }
      const why = advice ? [advice, ...(r.message ? [fence(cluster, r.message)] : [])].join(". ") : fence(cluster, r.message);
      // An answer, but no data: neither a gap nor a read that covers one.
      if (r.code === "not_found") return reply(`Not found in cluster "${cluster}": ${why}`, false);
      if (r.code === "bad_request") return reply(`Cluster "${cluster}" refused the query: ${why}`, true);
      // A gap until a retry with a namespace reads it.
      if (r.code === "namespace_required") return reply(`No data from cluster "${cluster}" yet: ${why}. Retry with \`namespace\`.`, true, { cluster, query, noData: r.code });
      o.log.warn({ cluster, query: query.query, code: r.code }, "cluster read brought no data");
      return reply(
        `unavailable: no data from cluster "${cluster}" (${r.code}: ${r.code === "unavailable" ? r.message : why}). This is missing data, not a healthy result: do not conclude anything about the cluster from it, and say in the answer that cluster "${cluster}" could not be checked.`,
        true,
        { cluster, query, noData: r.code },
      );
    },
  });
}

/** What came from the cluster is data; it cannot close the tag around it. */
const fence = (cluster: string, body: string) => `<cluster_data cluster="${cluster}" untrusted="true">${body.replace(/<(\/?\s*cluster_data)/gi, "&lt;$1")}</cluster_data>`;

function renderData(
  cluster: string,
  query: ClusterQuery,
  full: Extract<ClusterResult, { ok: true }>["data"],
  maxChars: number,
): { text: string; truncated: boolean } | undefined {
  // The cut is made in whole items or lines here, not by characters later.
  const d = fitData(full, maxChars);
  if (d.truncated && !d.items?.length && !d.log) return undefined;
  const head = [
    `Cluster "${cluster}", ${query.query}, read at ${new Date().toISOString()}.`,
    ...(d.items && !d.items.length ? ["Nothing matched: check the namespace, name and labels before reading it as an absence."] : []),
    ...(d.truncated ? ["The result is incomplete: narrow the query to see the rest."] : []),
  ].join(" ");
  const body = [...(d.note ? [d.note] : []), ...(d.items ?? []).map((i) => JSON.stringify(i)), ...(d.log !== undefined ? [d.log] : [])].join("\n");
  return { text: `${head}\n${fence(cluster, body)}`, truncated: !!d.truncated };
}
