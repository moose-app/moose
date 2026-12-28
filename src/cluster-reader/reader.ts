import { setTimeout as realSleep } from "node:timers/promises";
import { pino, type Logger } from "pino";
import { createKube, inClusterKube, type Kube } from "./kube.js";
import { runQuery } from "./queries.js";
import { type ClusterResult, MAX_SLOTS, namespaceName, pollReplySchema } from "./schema.js";

// `node dist/index.js cluster-reader`: a cluster's read-only component (docs/design/020-cluster-reader.md §2). It
// dials out to Moose, takes queries from the fixed set, reads the Kubernetes API with its own ServiceAccount and
// posts the redacted results. It listens on nothing and never reads the bot's configuration.

/** Above Moose's longest poll (25 s), so an idle poll ends by Moose's answer. */
const POLL_TIMEOUT_MS = 35_000;
const POST_TIMEOUT_MS = 5_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
/** For the queries under way on shutdown; under the Pod's grace period (30 s). */
const DRAIN_MS = 12_000;

export interface ReaderOptions {
  /** Moose's relay, e.g. https://relay.example.com. */
  url: string;
  key: string;
  namespaces?: readonly string[];
  kube: Kube;
  log: Pick<Logger, "info" | "warn" | "error">;
  signal: AbortSignal;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
}

/** Polls until `signal` aborts, then waits for the queries under way. */
export async function runReader(o: ReaderOptions): Promise<void> {
  const base = `${o.url.replace(/\/+$/, "")}/clusters/v1`;
  const doFetch = o.fetch ?? fetch;
  const sleep = o.sleep ?? ((ms, signal) => realSleep(ms, undefined, { signal }));
  const running = new Set<Promise<void>>();
  let backoff = BACKOFF_MIN_MS;
  let connected = false;

  // A redirect is an error: the key goes to the configured host only.
  const post = (path: string, body: unknown, signal: AbortSignal) =>
    doFetch(`${base}${path}`, { method: "POST", redirect: "error", headers: { authorization: `Bearer ${o.key}`, "content-type": "application/json" }, body: JSON.stringify(body), signal });

  async function handle(q: { id: string; query?: unknown; timeoutMs: number }): Promise<void> {
    const started = Date.now();
    const result = await runQuery(q.query, { kube: o.kube, ...(o.namespaces && { namespaces: o.namespaces }) }, AbortSignal.timeout(q.timeoutMs));
    const kind = (q.query as { query?: unknown } | null | undefined)?.query;
    o.log.info({ id: q.id, query: typeof kind === "string" ? kind.slice(0, 32) : undefined, outcome: result.ok ? "ok" : result.code, ms: Date.now() - started }, "query answered");
    await deliver(q.id, result);
  }

  async function deliver(id: string, result: ClusterResult): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      let why: string;
      try {
        const res = await post(`/results/${id}`, result, AbortSignal.timeout(POST_TIMEOUT_MS));
        await res.body?.cancel();
        // 404: Moose stopped waiting for it.
        if (res.ok || res.status === 404) return;
        why = `HTTP ${res.status}`;
        if (res.status < 500) attempt = 2;
      } catch (err) {
        why = reason(err);
      }
      if (attempt >= 2) return o.log.warn({ id, error: why }, "result not delivered");
    }
  }

  while (!o.signal.aborted) {
    if (running.size >= MAX_SLOTS) {
      await Promise.race(running);
      continue;
    }
    try {
      const res = await post("/poll", { slots: MAX_SLOTS - running.size }, AbortSignal.any([o.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]));
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(res.status === 401 ? "HTTP 401: Moose does not know this key" : `HTTP ${res.status}`);
      }
      const { queries } = pollReplySchema.parse(await res.json());
      if (!connected) o.log.info({ url: o.url }, "connected to Moose");
      connected = true;
      backoff = BACKOFF_MIN_MS;
      for (const q of queries) {
        const p: Promise<void> = handle(q)
          .catch((err: unknown) => o.log.error({ id: q.id, error: reason(err) }, "query failed"))
          .finally(() => running.delete(p));
        running.add(p);
      }
    } catch (err) {
      if (o.signal.aborted) break;
      connected = false;
      o.log.warn({ error: reason(err), retryInMs: backoff }, "poll failed");
      await sleep(backoff * (0.5 + Math.random() / 2), o.signal).catch(() => {});
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
  }
  await Promise.race([Promise.all(running), realSleep(DRAIN_MS, undefined, { ref: false })]);
}

/** fetch hides the reason (ECONNREFUSED, a certificate) in `cause`. */
function reason(err: unknown): string {
  const e = err as { message?: string; cause?: { code?: string; message?: string } };
  return [e?.message ?? String(err), e?.cause?.code ?? e?.cause?.message].filter(Boolean).join(": ").slice(0, 300);
}

export const EXIT_OK = 0;
export const EXIT_USAGE = 2;

/**
 * The options from the env the chart sets: MOOSE_URL, MOOSE_CLUSTER_KEY and, optionally, CLUSTER_READER_NAMESPACES
 * (comma-separated allowlist) and MOOSE_ALLOW_HTTP. A string is what is wrong with them.
 */
export function readerEnv(env: NodeJS.ProcessEnv): { url: string; key: string; namespaces?: string[] } | string {
  if (!env.MOOSE_URL) return "MOOSE_URL is not set";
  if (!env.MOOSE_CLUSTER_KEY) return "MOOSE_CLUSTER_KEY is not set";
  const protocol = URL.canParse(env.MOOSE_URL) ? new URL(env.MOOSE_URL).protocol : undefined;
  if (protocol !== "https:" && !(protocol === "http:" && env.MOOSE_ALLOW_HTTP === "true")) {
    return "MOOSE_URL must be an https URL, or the key and the cluster's data travel in the clear (MOOSE_ALLOW_HTTP=true: Moose in the same cluster)";
  }
  // Set but empty is an error, not "every namespace": an allowlist that got lost must not open the cluster.
  const namespaces = env.CLUSTER_READER_NAMESPACES?.split(",").map((s) => s.trim());
  const bad = namespaces?.find((n) => !namespaceName.safeParse(n).success);
  if (bad !== undefined) return `CLUSTER_READER_NAMESPACES: ${JSON.stringify(bad.slice(0, 64))} is not a namespace name; unset it to allow every namespace`;
  return { url: env.MOOSE_URL, key: env.MOOSE_CLUSTER_KEY, ...(namespaces && { namespaces }) };
}

/** The `cluster-reader` command: runs until SIGTERM. */
export async function clusterReaderMain(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const log = pino({ level: env.LOG_LEVEL || "info" });
  const usage = (message: string) => {
    log.error({ exitCode: EXIT_USAGE }, message);
    return EXIT_USAGE;
  };
  if (argv.length) return usage("cluster-reader takes no arguments; it reads the environment");
  const o = readerEnv(env);
  if (typeof o === "string") return usage(o);
  const api = inClusterKube(env);
  if (!api) return usage("KUBERNETES_SERVICE_HOST is not set: cluster-reader runs in a Pod");
  const stop = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => stop.abort());
  log.info({ url: o.url, namespaces: o.namespaces ?? "all" }, "cluster reader started");
  await runReader({ ...o, kube: createKube(api), log, signal: stop.signal });
  return EXIT_OK;
}
