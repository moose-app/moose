import { setTimeout as realSleep } from "node:timers/promises";
import { pino, type Logger } from "pino";
import { inClusterKube } from "../cluster-reader/kube.js";
import { refusal, targetRefusal, type Allowed } from "./checks.js";
import { createKube, type Kube } from "./kube.js";
import { claimReplySchema, inspectReplySchema, LEASE_MS, MAX_ROLLOUT_SEC, NAMESPACE, RESTART, type ClaimedAction, type Result } from "./protocol.js";
import { restart, templateVersion } from "./restart.js";

// `node dist/index.js action-executor`: the one component that writes to a cluster (docs/actions.md). It dials out to
// Moose, says which version a proposed Deployment runs, takes one approved action at a time, checks it against its own
// configuration and restarts the Deployment with its own ServiceAccount. It listens on nothing, has no model, runs no
// command and never reads the bot's configuration. A claimed action it does not report on is `unknown` in Moose, and
// nobody runs it again.

/** Past this the claim is given up; Moose then holds it as running until its lease ends. */
const REQUEST_TIMEOUT_MS = 10_000;
const POLL_MS = 5_000;
const BACKOFF_MAX_MS = 30_000;

export interface ExecutorOptions extends Allowed {
  url: string;
  key: string;
  kube: Kube;
  rolloutMs: number;
  log: Pick<Logger, "info" | "warn" | "error">;
  signal: AbortSignal;
  pollMs?: number;
  rolloutPollMs?: number;
  fetch?: typeof fetch;
}

/** Claims and runs, and records proposals' versions, until `signal` aborts. */
export async function runExecutor(o: ExecutorOptions): Promise<void> {
  const base = `${o.url.replace(/\/+$/, "")}/executors/v1`;
  const doFetch = o.fetch ?? fetch;
  const pollMs = o.pollMs ?? POLL_MS;
  const sleep = (ms: number) => realSleep(ms, undefined, { signal: o.signal }).catch(() => {});
  // Ids run by this process: none twice, whatever Moose sends.
  const seen = new Set<string>();
  // Proposals refused a version, so that each is logged once.
  const unread = new Set<string>();
  let backoff = pollMs;

  // A redirect is an error: the key goes to the configured host only.
  const post = (path: string, body: unknown) =>
    doFetch(`${base}${path}`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${o.key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

  async function claim(): Promise<ClaimedAction | null> {
    const res = await post("/claim", { checksVersion: true });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(res.status === 401 ? "HTTP 401: Moose does not know this key" : `HTTP ${res.status}`);
    }
    return claimReplySchema.parse(await res.json()).action;
  }

  async function run(a: ClaimedAction): Promise<Result> {
    // A claim under way when the stop signal came: nobody is left to watch a restart.
    if (o.signal.aborted) return { outcome: "failed", detail: "nothing was changed: the executor is stopping" };
    const no = seen.has(a.id) ? "it was run here already" : refusal(a, o);
    if (no) return { outcome: "failed", detail: `refused by the executor: ${no}` };
    seen.add(a.id);
    return restart(a, { kube: o.kube, rolloutMs: o.rolloutMs, signal: o.signal, ...(o.rolloutPollMs && { pollMs: o.rolloutPollMs }) });
  }

  /** Sends the result until Moose takes or cannot take it, or its lease has ended. Never runs anything again. */
  async function report(id: string, result: Result, claimedAt: number): Promise<void> {
    for (let wait = 1_000; ; wait = Math.min(wait * 2, BACKOFF_MAX_MS)) {
      let error: string;
      let after = 0;
      try {
        const res = await post(`/results/${id}`, result);
        await res.body?.cancel();
        if (res.ok) return;
        error = `HTTP ${res.status}`;
        // Only these cannot change: a bad result, or one Moose no longer holds as running. A rate limit (429), a key
        // being rotated (401) or an edge's own answer can.
        if (res.status === 400 || res.status === 404) return o.log.warn({ id, ...result, error }, "result refused");
        after = Number(res.headers.get("retry-after")) * 1000 || 0;
      } catch (err) {
        error = reason(err);
      }
      if (o.signal.aborted || Date.now() - claimedAt > LEASE_MS) return o.log.error({ id, ...result, error }, "result not delivered: Moose will mark the action unknown");
      // As long as the answer asked, but not past the lease's end.
      const retryInMs = Math.max(wait, Math.min(after, claimedAt + LEASE_MS - Date.now()));
      o.log.warn({ id, error, retryInMs }, "result not delivered yet");
      await sleep(retryInMs);
    }
  }

  /** Tells Moose what each new proposal's Deployment runs, so that a later version voids it. */
  async function inspect(): Promise<number> {
    const res = await post("/versions", {});
    if (!res.ok) {
      await res.body?.cancel();
      // A Moose from before versions.
      if (res.status === 404) return BACKOFF_MAX_MS;
      throw new Error(`HTTP ${res.status}`);
    }
    for (const t of inspectReplySchema.parse(await res.json()).inspect) {
      const no = targetRefusal(t, o);
      if (no) {
        if (!unread.has(t.id)) o.log.warn({ id: t.id, namespace: t.namespace.slice(0, 100), name: t.name.slice(0, 260), reason: no }, "version not read: refused by the executor");
        unread.add(t.id);
        continue;
      }
      try {
        const version = templateVersion(await o.kube.get(t.namespace, t.name));
        const sent = await post(`/versions/${t.id}`, { version });
        await sent.body?.cancel();
        // 404: no longer asked for.
        if (!sent.ok && sent.status !== 404) o.log.warn({ id: t.id, status: sent.status }, "version not taken by Moose");
      } catch (err) {
        // Asked again for as long as Moose waits for it.
        o.log.warn({ id: t.id, namespace: t.namespace, name: t.name, error: reason(err) }, "version not recorded");
      }
    }
    return pollMs;
  }

  // Beside the claims: a rollout under watch must not delay a proposal's version.
  async function versions(): Promise<void> {
    while (!o.signal.aborted) {
      const wait = await inspect().catch((err: unknown) => {
        o.log.warn({ error: reason(err) }, "versions not asked for");
        return BACKOFF_MAX_MS;
      });
      await sleep(wait);
    }
  }

  const inspecting = versions();
  while (!o.signal.aborted) {
    try {
      const claimedAt = Date.now();
      const a = await claim();
      backoff = pollMs;
      if (!a) {
        await sleep(pollMs);
        continue;
      }
      o.log.info({ id: a.id, type: a.type, namespace: a.namespace, name: a.name, approver: a.approver }, "action claimed");
      const result = await run(a).catch((err: unknown): Result => ({ outcome: "unknown", detail: reason(err) }));
      o.log.info({ id: a.id, ...result }, "action finished");
      await report(a.id, result, claimedAt);
    } catch (err) {
      o.log.warn({ error: reason(err), retryInMs: backoff }, "claim failed");
      await sleep(backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
  }
  await inspecting;
}

/** fetch hides the reason (ECONNREFUSED, a certificate) in `cause`. */
function reason(err: unknown): string {
  const e = err as { message?: string; cause?: { code?: string; message?: string } };
  return [e?.message ?? String(err), e?.cause?.code ?? e?.cause?.message].filter(Boolean).join(": ").slice(0, 300);
}

/** The options from the env the chart sets. A string is what is wrong with them. */
export function executorEnv(env: NodeJS.ProcessEnv): (Allowed & { url: string; key: string; rolloutMs: number }) | string {
  const missing = ["MOOSE_URL", "MOOSE_EXECUTOR_KEY", "EXECUTOR_CLUSTER", "EXECUTOR_ACTIONS", "EXECUTOR_NAMESPACES", "POD_NAMESPACE"].find((k) => !env[k]);
  if (missing) return `${missing} is not set`;
  const url = env.MOOSE_URL!;
  const protocol = URL.canParse(url) ? new URL(url).protocol : undefined;
  if (protocol !== "https:" && !(protocol === "http:" && env.MOOSE_ALLOW_HTTP === "true")) {
    return "MOOSE_URL must be an https URL, or the key travels in the clear (MOOSE_ALLOW_HTTP=true: Moose in the same cluster)";
  }
  const list = (v: string | undefined) => (v ? v.split(",").map((s) => s.trim()) : []);
  const actions = list(env.EXECUTOR_ACTIONS);
  if (actions.some((a) => a !== RESTART)) return `EXECUTOR_ACTIONS: only ${RESTART} exists`;
  const namespaces = list(env.EXECUTOR_NAMESPACES);
  const protectedNamespaces = [env.POD_NAMESPACE!, ...list(env.EXECUTOR_PROTECTED_NAMESPACES)];
  if ([...namespaces, ...protectedNamespaces].some((n) => !NAMESPACE.test(n))) return "EXECUTOR_NAMESPACES, EXECUTOR_PROTECTED_NAMESPACES, POD_NAMESPACE: namespace names only";
  const rolloutSec = Number(env.EXECUTOR_ROLLOUT_SECONDS || 300);
  if (!Number.isInteger(rolloutSec) || rolloutSec < 1 || rolloutSec > MAX_ROLLOUT_SEC) return `EXECUTOR_ROLLOUT_SECONDS must be 1 to ${MAX_ROLLOUT_SEC}`;
  return { url, key: env.MOOSE_EXECUTOR_KEY!, cluster: env.EXECUTOR_CLUSTER!, actions, namespaces, protectedNamespaces, rolloutMs: rolloutSec * 1000 };
}

/** The `action-executor` command: runs until SIGTERM. */
export async function actionExecutorMain(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const log = pino({ level: env.LOG_LEVEL || "info" });
  const usage = (message: string) => {
    log.error({ exitCode: 2 }, message);
    return 2;
  };
  if (argv.length) return usage("action-executor takes no arguments; it reads the environment");
  const o = executorEnv(env);
  if (typeof o === "string") return usage(o);
  const api = inClusterKube(env);
  if (!api) return usage("KUBERNETES_SERVICE_HOST is not set: action-executor runs in a Pod");
  const stop = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => stop.abort());
  log.info({ url: o.url, cluster: o.cluster, actions: o.actions, namespaces: o.namespaces }, "action executor started");
  await runExecutor({ ...o, kube: createKube(api), log, signal: stop.signal });
  return 0;
}
