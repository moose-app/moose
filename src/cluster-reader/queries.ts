import { KubeError, type Kube } from "./kube.js";
import { cleanResult, type ClusterQuery, type ClusterResult, type ErrorCode, MAX_LOG_BYTES, querySchema, type ResultData, type WorkloadKind, WORKLOAD_KINDS, issuesText } from "./schema.js";

// The fixed queries (docs/design/020-cluster-reader.md §3). Each one maps to API paths written here, and returns
// only the fields picked here: environment variables, commands, arguments, volumes and annotations never leave the
// cluster, because nothing copies them.

const PLURAL = { deployment: "deployments", statefulset: "statefulsets", daemonset: "daemonsets" } as const satisfies Record<WorkloadKind, string>;
const REVISION = "deployment.kubernetes.io/revision";
const NODE_LABELS = ["topology.kubernetes.io/zone", "node.kubernetes.io/instance-type"];
const PAGE = 250;
/** Pages read of one list, so a query ends; what is beyond is reported as truncated. */
const MAX_PAGES = 4;
/** Raw log read before redaction; the newest MAX_LOG_BYTES of it are kept. */
const RAW_LOG_BYTES = 1024 * 1024;

type Obj = Record<string, any>;
/** One result entry; the ones that need attention come first, so a cut never hides them behind healthy ones. */
interface Entry {
  item: Record<string, unknown>;
  bad: boolean;
}

export interface QueryDeps {
  kube: Kube;
  /** This cluster's own allowlist; undefined: every namespace the ServiceAccount can read. */
  namespaces?: readonly string[];
}

/** Runs one query as it came off the wire: checks it, enforces the allowlist, and returns a redacted, capped result. */
export async function runQuery(raw: unknown, d: QueryDeps, signal: AbortSignal): Promise<ClusterResult> {
  const fail = (code: ErrorCode, message: string) => cleanResult({ ok: false, code, message });
  const parsed = querySchema.safeParse(raw);
  if (!parsed.success) return fail("bad_request", issuesText(parsed.error));
  const q = parsed.data;
  if (d.namespaces && q.query !== "nodes" && (!q.namespace || !d.namespaces.includes(q.namespace))) {
    return fail(q.namespace ? "refused" : "namespace_required", `this cluster's reader only answers for a namespace out of: ${d.namespaces.join(", ")}`);
  }
  try {
    return cleanResult({ ok: true, data: await answer(q, d.kube, signal) });
  } catch (err) {
    if (signal.aborted) return fail("timeout", "the query took too long; narrow it");
    if (!(err instanceof KubeError)) return fail("api_error", "the reader could not run the query");
    if (err.status === 404) return fail("not_found", err.message);
    if (err.status === 400) return fail("bad_request", err.message);
    if (err.status === 401 || err.status === 403) return fail("forbidden", "the reader's ServiceAccount may not read this");
    if (err.status === "too_large") return fail("too_large", err.message);
    return fail("api_error", `the Kubernetes API failed: ${err.message}`);
  }
}

async function answer(q: ClusterQuery, kube: Kube, signal: AbortSignal): Promise<ResultData> {
  const one = async (path: string) => JSON.parse(await kube.get(path, {}, signal)) as Obj;
  switch (q.query) {
    case "workloads": {
      const kinds = q.kind ? [q.kind] : WORKLOAD_KINDS;
      const lists = await Promise.all(kinds.map((k) => list(kube, inNamespace("/apis/apps/v1", q.namespace, PLURAL[k]), selector(q.labels), signal, (o) => workload(k, o))));
      return pick(
        lists.flatMap((l) => l.entries),
        lists.some((l) => l.more),
        q.limit,
        "not fully available",
      );
    }
    case "pods": {
      const params = { ...selector(q.labels), ...(q.name && { fieldSelector: `metadata.name=${q.name}` }) };
      const { entries, more } = await list(kube, inNamespace("/api/v1", q.namespace, "pods"), params, signal, pod);
      return pick(entries, more, q.limit, "not ready");
    }
    case "events": {
      const fields = [...(q.name ? [`involvedObject.name=${q.name}`] : []), ...(q.warningsOnly ? ["type=Warning"] : [])];
      const { entries, more } = await list(kube, inNamespace("/api/v1", q.namespace, "events"), fields.length ? { fieldSelector: fields.join(",") } : {}, signal, event);
      // The API lists events in no useful order: newest first, whatever their type.
      entries.sort((a, b) => String(b.item.last ?? "").localeCompare(String(a.item.last ?? "")));
      const cut = cutNote(entries.length, q.limit, more);
      // Unread pages are not older ones: the API's order is not by time.
      if (more) cut.note += ": newer events may be among those not read; `name` or `warningsOnly` narrows the list";
      return { items: entries.slice(0, q.limit).map((e) => e.item), ...cut };
    }
    case "nodes": {
      if (q.name) return { items: [node(await one(`/api/v1/nodes/${q.name}`)).item] };
      const { entries, more } = await list(kube, "/api/v1/nodes", {}, signal, node);
      return pick(entries, more, q.limit, "not ready, under pressure or cordoned");
    }
    case "rollout": {
      const o = await one(`${inNamespace("/apis/apps/v1", q.namespace, PLURAL[q.kind])}/${q.name}`);
      return { items: [{ rollout: rolloutState(q.kind, o), ...workload(q.kind, o).item }] };
    }
    case "logs": {
      const log = await kube.get(
        `${inNamespace("/api/v1", q.namespace, "pods")}/${q.name}/log`,
        {
          tailLines: String(q.lines),
          limitBytes: String(RAW_LOG_BYTES),
          timestamps: "true",
          ...(q.container && { container: q.container }),
          ...(q.previous && { previous: "true" }),
          ...(q.sinceMinutes && { sinceSeconds: String(q.sinceMinutes * 60) }),
        },
        signal,
      );
      // limitBytes cuts the end, which is where the newest lines are: say so, the byte cap alone would not show it.
      // The line it cut goes: half a secret matches no redaction pattern.
      const cut = Buffer.byteLength(log, "utf8") >= RAW_LOG_BYTES;
      return {
        log: cut ? log.slice(0, Math.max(0, log.lastIndexOf("\n"))) : log.replace(/\n$/, ""),
        ...(cut && { truncated: true, note: `the log lines are very long: the newest are missing; ask for fewer lines (at most ${MAX_LOG_BYTES} bytes are returned)` }),
        ...(!log && { note: "the container logged nothing in this window" }),
      };
    }
  }
}

const inNamespace = (api: string, namespace: string | undefined, plural: string) => (namespace ? `${api}/namespaces/${namespace}/${plural}` : `${api}/${plural}`);

const selector = (labels: Record<string, string> | undefined): Record<string, string> =>
  labels && Object.keys(labels).length
    ? {
        labelSelector: Object.entries(labels)
          .map(([k, v]) => `${k}=${v}`)
          .join(","),
      }
    : {};

/** Reads a list page by page, keeping only the picked fields of each page. `more`: there were pages beyond the last. */
async function list(kube: Kube, path: string, params: Record<string, string>, signal: AbortSignal, project: (o: Obj) => Entry): Promise<{ entries: Entry[]; more: boolean }> {
  const entries: Entry[] = [];
  let next: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = JSON.parse(await kube.get(path, { ...params, limit: String(PAGE), ...(next && { continue: next }) }, signal)) as Obj;
    entries.push(...((page.items ?? []) as Obj[]).map(project));
    next = page.metadata?.continue || undefined;
    if (!next) break;
  }
  return { entries, more: next !== undefined };
}

function pick(entries: Entry[], more: boolean, limit: number, badText: string): ResultData {
  const bad = entries.filter((e) => e.bad);
  const items = [...bad, ...entries.filter((e) => !e.bad)].slice(0, limit).map((e) => e.item);
  const cut = cutNote(entries.length, limit, more);
  return { items, ...cut, note: [`${entries.length} matched, ${bad.length} ${badText}`, cut.note].filter(Boolean).join("; ") };
}

function cutNote(found: number, limit: number, more: boolean): Pick<ResultData, "truncated" | "note"> {
  if (more) return { truncated: true, note: `the list is longer than the ${found} objects read; narrow the query` };
  return found > limit ? { truncated: true, note: `${found - limit} more not shown` } : {};
}

/** Without the fields that are absent, so a result carries no nulls. */
const compact = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)));

const conditions = (o: Obj) => ((o.status?.conditions ?? []) as Obj[]).map((c) => compact({ type: c.type, status: c.status, reason: c.reason, message: c.message, since: c.lastTransitionTime }));

function counts(kind: WorkloadKind, o: Obj) {
  const s = o.status ?? {};
  return kind === "daemonset"
    ? { desired: s.desiredNumberScheduled ?? 0, updated: s.updatedNumberScheduled ?? 0, ready: s.numberReady ?? 0, available: s.numberAvailable ?? 0 }
    : { desired: o.spec?.replicas ?? 1, updated: s.updatedReplicas ?? 0, ready: s.readyReplicas ?? 0, available: s.availableReplicas ?? 0 };
}

function workload(kind: WorkloadKind, o: Obj): Entry {
  const n = counts(kind, o);
  return {
    bad: n.available < n.desired || n.updated < n.desired,
    item: compact({
      kind,
      namespace: o.metadata?.namespace,
      name: o.metadata?.name,
      created: o.metadata?.creationTimestamp,
      revision: o.metadata?.annotations?.[REVISION],
      paused: o.spec?.paused,
      replicas: n,
      selector: o.spec?.selector?.matchLabels,
      containers: ((o.spec?.template?.spec?.containers ?? []) as Obj[]).map((c) => compact({ name: c.name, image: c.image, requests: c.resources?.requests, limits: c.resources?.limits })),
      conditions: conditions(o),
    }),
  };
}

/** The rollout's state by the rules of `kubectl rollout status`. */
export function rolloutState(kind: WorkloadKind, o: Obj): { state: "complete" | "in_progress" | "failed" | "unknown"; detail: string } {
  const s = o.status ?? {};
  const n = counts(kind, o);
  const strategy = o.spec?.updateStrategy;
  if (strategy?.type === "OnDelete") return { state: "unknown", detail: "the update strategy is OnDelete: Pods change only when they are deleted" };
  if ((o.metadata?.generation ?? 0) > (s.observedGeneration ?? 0)) return { state: "in_progress", detail: "the controller has not seen the latest spec yet" };
  if (kind === "deployment" && (s.conditions as Obj[] | undefined)?.some((c) => c.type === "Progressing" && c.reason === "ProgressDeadlineExceeded")) {
    return { state: "failed", detail: "the rollout exceeded its progress deadline" };
  }
  // A partition keeps the Pods below it on the old revision on purpose.
  const wanted = kind === "statefulset" ? Math.max(0, n.desired - (strategy?.rollingUpdate?.partition ?? 0)) : n.desired;
  if (n.updated < wanted) return { state: "in_progress", detail: `${n.updated} of ${wanted} Pods updated` };
  if (kind === "deployment" && (s.replicas ?? 0) > n.updated) return { state: "in_progress", detail: `${s.replicas - n.updated} old Pods still to end` };
  const up = kind === "statefulset" ? n.ready : n.available;
  if (up < n.desired) return { state: "in_progress", detail: `${up} of ${n.desired} Pods ${kind === "statefulset" ? "ready" : "available"}` };
  return { state: "complete", detail: `${n.desired} Pods updated and ${kind === "statefulset" ? "ready" : "available"}` };
}

function containerState(s: Obj | undefined): Record<string, unknown> | undefined {
  if (s?.waiting) return compact({ state: "waiting", reason: s.waiting.reason, message: s.waiting.message });
  if (s?.terminated) {
    const t = s.terminated;
    return compact({ state: "terminated", reason: t.reason, exitCode: t.exitCode, message: t.message, started: t.startedAt, finished: t.finishedAt });
  }
  return s?.running ? compact({ state: "running", started: s.running.startedAt }) : undefined;
}

function pod(o: Obj): Entry {
  const ready = ((o.status?.conditions ?? []) as Obj[]).some((c) => c.type === "Ready" && c.status === "True");
  const owner = o.metadata?.ownerReferences?.[0];
  const containers = (specs: Obj[] | undefined, statuses: Obj[] | undefined) =>
    (specs ?? []).map((c) => {
      const s = statuses?.find((x) => x.name === c.name);
      return compact({ name: c.name, image: c.image, ready: s?.ready, restarts: s?.restartCount, ...containerState(s?.state), last: containerState(s?.lastState) });
    });
  return {
    bad: !ready && o.status?.phase !== "Succeeded",
    item: compact({
      namespace: o.metadata?.namespace,
      name: o.metadata?.name,
      phase: o.status?.phase,
      ready,
      reason: o.status?.reason,
      message: o.status?.message,
      node: o.spec?.nodeName,
      created: o.metadata?.creationTimestamp,
      deleting: o.metadata?.deletionTimestamp,
      owner: owner && { kind: owner.kind, name: owner.name },
      labels: o.metadata?.labels,
      containers: containers(o.spec?.containers, o.status?.containerStatuses),
      initContainers: containers(o.spec?.initContainers, o.status?.initContainerStatuses),
      // The conditions that hold say nothing the fields above don't.
      conditions: conditions(o).filter((c) => c.status !== "True"),
    }),
  };
}

function event(o: Obj): Entry {
  return {
    bad: o.type === "Warning",
    item: compact({
      type: o.type,
      reason: o.reason,
      message: o.message,
      object: compact({ kind: o.involvedObject?.kind, namespace: o.involvedObject?.namespace, name: o.involvedObject?.name }),
      count: o.series?.count ?? o.count,
      first: o.firstTimestamp ?? o.eventTime,
      last: o.series?.lastObservedTime ?? o.lastTimestamp ?? o.eventTime ?? o.metadata?.creationTimestamp,
      source: o.source?.component || o.reportingComponent || undefined,
    }),
  };
}

function node(o: Obj): Entry {
  const cs = conditions(o);
  return {
    bad: o.spec?.unschedulable === true || cs.some((c) => (c.type === "Ready" ? c.status !== "True" : c.status === "True")),
    item: compact({
      name: o.metadata?.name,
      created: o.metadata?.creationTimestamp,
      unschedulable: o.spec?.unschedulable,
      labels: Object.fromEntries(NODE_LABELS.flatMap((k) => (o.metadata?.labels?.[k] ? [[k, o.metadata.labels[k]]] : []))),
      taints: ((o.spec?.taints ?? []) as Obj[]).map((t) => compact({ key: t.key, value: t.value, effect: t.effect })),
      kubelet: o.status?.nodeInfo?.kubeletVersion,
      capacity: o.status?.capacity,
      allocatable: o.status?.allocatable,
      conditions: cs,
    }),
  };
}
