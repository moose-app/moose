import { pino, type Logger } from "pino";
import { dialOut } from "../dial-out.js";
import { createKube, inClusterKube, type Kube } from "./kube.js";
import { runQuery } from "./queries.js";
import { MAX_SLOTS, namespaceName, pollReplySchema } from "./schema.js";

// `node dist/index.js cluster-reader`: a cluster's read-only component (docs/design/020-cluster-reader.md §2). It
// dials out to Moose, takes queries from the fixed set, reads the Kubernetes API with its own ServiceAccount and
// posts the redacted results. It listens on nothing and never reads the bot's configuration.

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
  await dialOut({
    base: `${o.url.replace(/\/+$/, "")}/clusters/v1`,
    url: o.url,
    key: o.key,
    slots: MAX_SLOTS,
    reply: pollReplySchema,
    log: o.log,
    signal: o.signal,
    ...(o.fetch && { fetch: o.fetch }),
    ...(o.sleep && { sleep: o.sleep }),
    async handle(q, deliver) {
      const started = Date.now();
      const result = await runQuery(q.query, { kube: o.kube, ...(o.namespaces && { namespaces: o.namespaces }) }, AbortSignal.timeout(q.timeoutMs));
      const kind = (q.query as { query?: unknown } | null | undefined)?.query;
      o.log.info({ id: q.id, query: typeof kind === "string" ? kind.slice(0, 32) : undefined, outcome: result.ok ? "ok" : result.code, ms: Date.now() - started }, "query answered");
      await deliver(q.id, result);
    },
  });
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
