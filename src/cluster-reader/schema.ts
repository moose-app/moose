// The contract between Moose and a cluster's read-only component (docs/design/020-cluster-reader.md §3), checked on
// both sides: Moose before it queues a query and when a result arrives, the reader before it touches the API. The
// query set is fixed: there is no field for an API path, a verb or a resource name.

import { z } from "zod";
import { redact } from "../integrations/redact.js";

/** One query, from the tool call to its result. */
export const QUERY_TIMEOUT_MS = 10_000;
/** A result's data, serialized. */
export const MAX_RESULT_BYTES = 64 * 1024;
export const MAX_LOG_BYTES = 48 * 1024;
export const MAX_LOG_LINES = 500;
export const MAX_LINE_CHARS = 2_000;
/** Any other text in a result (an event's message, a condition's). */
const MAX_TEXT_CHARS = 1_000;
export const MAX_ITEMS = 100;
export const MAX_SLOTS = 4;

/** Object names as Kubernetes allows them: nothing here can add a path segment or a query parameter. */
const SUBDOMAIN = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const LABEL_KEY = /^([a-z0-9]([-a-z0-9.]*[a-z0-9])?\/)?[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/;
const LABEL_VALUE = /^([A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?)?$/;

const objectName = z.string().max(253).regex(SUBDOMAIN, "not a Kubernetes object name");
export const namespaceName = z.string().max(63).regex(LABEL, "not a namespace name");
const labels = z
  .record(z.string().max(317).regex(LABEL_KEY, "not a label key"), z.string().max(63).regex(LABEL_VALUE, "not a label value"))
  .refine((l) => Object.keys(l).length <= 5, "at most 5 labels");
const limit = z.number().int().min(1).max(MAX_ITEMS).default(50);

export const WORKLOAD_KINDS = ["deployment", "statefulset", "daemonset"] as const;
export type WorkloadKind = (typeof WORKLOAD_KINDS)[number];
const kind = z.enum(WORKLOAD_KINDS);

export const querySchema = z.discriminatedUnion("query", [
  z.strictObject({ query: z.literal("workloads"), namespace: namespaceName.optional(), kind: kind.optional(), labels: labels.optional(), limit }),
  z.strictObject({ query: z.literal("pods"), namespace: namespaceName.optional(), name: objectName.optional(), labels: labels.optional(), limit }),
  z.strictObject({ query: z.literal("events"), namespace: namespaceName.optional(), name: objectName.optional(), warningsOnly: z.boolean().default(false), limit }),
  z.strictObject({ query: z.literal("nodes"), name: objectName.optional(), limit }),
  z.strictObject({ query: z.literal("rollout"), namespace: namespaceName, kind, name: objectName }),
  z.strictObject({
    query: z.literal("logs"),
    namespace: namespaceName,
    name: objectName,
    container: z.string().max(63).regex(LABEL, "not a container name").optional(),
    previous: z.boolean().default(false),
    sinceMinutes: z.number().int().min(1).max(1440).optional(),
    lines: z.number().int().min(1).max(MAX_LOG_LINES).default(200),
  }),
]);
export type ClusterQuery = z.infer<typeof querySchema>;
export const QUERIES = ["workloads", "pods", "events", "nodes", "rollout", "logs"] as const satisfies readonly ClusterQuery["query"][];

/** A zod error as one line for the model or a log: field and problem, never the value. */
export const issuesText = (e: z.ZodError): string =>
  e.issues
    .map((i) => `${i.path.join(".") || "query"}: ${i.message}`)
    .join("; ")
    .slice(0, 500);

const dataSchema = z.strictObject({
  items: z.array(z.record(z.string(), z.unknown())).max(MAX_ITEMS).optional(),
  log: z.string().optional(),
  /** Something the query matched is not in the result. */
  truncated: z.boolean().optional(),
  note: z.string().max(500).optional(),
});
export type ResultData = z.infer<typeof dataSchema>;

/**
 * `not_found` and `bad_request` are the cluster's answer to the query; every other code means there is no data.
 */
export const ERROR_CODES = ["not_found", "bad_request", "namespace_required", "refused", "forbidden", "timeout", "too_large", "api_error"] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const resultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), data: dataSchema }),
  z.strictObject({ ok: z.literal(false), code: z.enum(ERROR_CODES), message: z.string().max(500) }),
]);
export type ClusterResult = z.infer<typeof resultSchema>;

/**
 * Whether a read that returned data includes what a failed query asked for. `truncated`: something the read matched
 * was left out, so only the same target vouches for what was missed. `anyNamespace`: the query named no namespace and
 * the cluster's reader needs one, so a read of any that it serves answers it.
 */
export function covers(read: ClusterQuery, missed: ClusterQuery, o: { truncated?: boolean; anyNamespace?: boolean } = {}): boolean {
  type Target = {
    namespace?: string;
    kind?: string;
    name?: string;
    container?: string;
    previous?: boolean;
    labels?: Record<string, string>;
    warningsOnly?: boolean;
    sinceMinutes?: number;
    lines?: number;
    limit?: number;
  };
  const [r, m] = [read as Target, missed as Target];
  if (read.query !== missed.query || r.container !== m.container || r.previous !== m.previous) return false;
  // Logs: as far back as was asked. A read without a window goes back further than any.
  if ((r.lines ?? 0) < (m.lines ?? 0) || (r.sinceMinutes !== undefined && !(r.sinceMinutes >= (m.sinceMinutes ?? Infinity)))) return false;
  const labels = (of: Target, inThat: Target) => Object.entries(of.labels ?? {}).every(([k, v]) => inThat.labels?.[k] === v);
  // Each filter of the read is absent or the missed query's own.
  const wider = (key: "namespace" | "kind" | "name") => r[key] === undefined || r[key] === m[key] || (key === "namespace" && !!o.anyNamespace);
  if (!wider("namespace") || !wider("kind") || !wider("name") || !labels(r, m) || (r.warningsOnly && !m.warningsOnly)) return false;
  if (!o.truncated) return true;
  const same = (key: "namespace" | "kind" | "name") => r[key] === m[key] || (key === "namespace" && !!o.anyNamespace);
  return same("namespace") && same("kind") && same("name") && labels(m, r) && r.warningsOnly === m.warningsOnly && (r.limit ?? 0) >= (m.limit ?? 0);
}

/** What a poll returns; `query` is checked per entry, so one bad query is refused by id and not lost with its batch. */
export const pollReplySchema = z.object({
  queries: z.array(z.object({ id: z.uuid(), query: z.unknown(), timeoutMs: z.number().int().min(1).max(QUERY_TIMEOUT_MS) })).max(MAX_SLOTS),
});

// Maps whose keys say what their values are.
const LABEL_MAPS = new Set(["labels", "selector"]);

/** A label's value, also judged next to its key (`password: …`); no name exemption, whatever the key. */
function cleanLabel(k: string, v: unknown): unknown {
  if (typeof v !== "string") return cleanValue(v);
  const alone = redact(v).text;
  const inContext = `${k}: ${alone}`;
  return cut(redact(inContext).text === inContext ? alone : "[REDACTED]", MAX_TEXT_CHARS);
}

// The fields that hold a Kubernetes object's name. The redactor's entropy rule takes a long generated one
// (`payments-gateway-worker-7d9f8b6c5d-x2x4z`) for a random key, and without its name an object cannot be queried
// again. Only a value the API server itself accepts as a name is kept.
const NAME_FIELDS = new Set(["name", "namespace", "node"]);

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

/** Every string of a result redacted, then cut: cutting first could leave a piece of a secret no pattern matches. */
function cleanValue(v: unknown, key?: string): unknown {
  if (typeof v === "string") return key !== undefined && NAME_FIELDS.has(key) && v.length <= 253 && SUBDOMAIN.test(v) ? v : cut(redact(v).text, MAX_TEXT_CHARS);
  if (Array.isArray(v)) return v.map((x) => cleanValue(x));
  if (v && typeof v === "object") {
    const clean = key !== undefined && LABEL_MAPS.has(key) ? cleanLabel : (k: string, x: unknown) => cleanValue(x, k);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [cut(redact(k).text, MAX_TEXT_CHARS), clean(k, x)]));
  }
  return v;
}

/** Redacts and caps a result. The reader runs it before anything leaves the cluster, and Moose again on arrival. */
export function cleanResult(r: ClusterResult): ClusterResult {
  if (!r.ok) return { ...r, message: cut(redact(r.message).text, 400) };
  const { items, log, note, truncated } = r.data;
  const lines = log === undefined ? undefined : redact(log).text.split("\n");
  return {
    ok: true,
    data: fitData(
      {
        ...(items && { items: items.map((i) => cleanValue(i) as Record<string, unknown>) }),
        ...(lines && { log: lines.map((l) => cut(l, MAX_LINE_CHARS)).join("\n") }),
        ...(truncated && { truncated }),
        ...(note !== undefined && { note: cut(redact(note).text, 400) }),
      },
      MAX_RESULT_BYTES,
    ),
  };
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** Cuts a result to `max` bytes of whole items (the first ones) or whole log lines (the newest ones). */
export function fitData(d: ResultData, max: number): ResultData {
  let left = max;
  let dropped = false;
  const out: ResultData = { ...d };
  if (d.items) {
    out.items = [];
    for (const i of d.items) {
      left -= bytes(JSON.stringify(i)) + 1;
      if (left < 0) break;
      out.items.push(i);
    }
    dropped = out.items.length < d.items.length;
  }
  if (d.log !== undefined) {
    left = Math.min(left, MAX_LOG_BYTES);
    const lines = d.log.split("\n");
    let from = lines.length;
    while (from > 0 && (left -= bytes(lines[from - 1]!) + 1) >= 0) from--;
    out.log = lines.slice(from).join("\n");
    dropped ||= from > 0;
  }
  return { ...out, ...(dropped && { truncated: true }) };
}
