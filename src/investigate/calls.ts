import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Config } from "../config/index.js";
import { createCallQueue } from "../entries/call-queue.js";
import type { Route } from "../entries/http.js";
import { askStore, MemoryQueryStore, type QueryStore, RedisQueryStore } from "../query-store.js";
import { CALL_TIMEOUT_MS, type CodeQuery, type CodeResult, type ErrorCode, issuesText, querySchema, reposOf, TOOLS } from "./protocol.js";

// Moose's side of the investigation workspace (docs/design/036 §4): the route that its executor dials out to, and the
// single call that a run makes through it. Nothing offers the calls to a run yet.

/** The one component: a key names it, and the queue is its. */
const WORKSPACE = "workspace";
/** How often the gauge is read: the executor may poll another Pod. */
const UP_EVERY_MS = 15_000;

const OUTCOMES = ["ok", "none", "no_version", "refused", "unavailable"] as const;
type Outcome = (typeof OUTCOMES)[number];
/** What a failed call counts as. */
const FAILED: Record<ErrorCode, Outcome> = {
  not_found: "none",
  too_broad: "none",
  no_version: "no_version",
  pick_version: "no_version",
  not_mirrored: "no_version",
  refused: "refused",
  bad_request: "refused",
  preparing: "unavailable",
  timeout: "unavailable",
  unavailable: "unavailable",
};

export interface CodeCalls {
  /** `/runners/v1/calls/` on the relay port. */
  route: Route;
  /** One call; `unavailable` when no executor answered. */
  call: (query: CodeQuery, signal?: AbortSignal) => Promise<CodeResult>;
  /** Whether an executor has polled within the last minute. */
  up: () => Promise<boolean>;
  stop: () => void;
  /** Prometheus lines for GET /metrics. */
  render: () => string[];
}

/** From config; undefined when no workspace is configured. */
export function createCodeCalls(o: {
  cfg: Pick<Config, "investigate" | "peerRelay"> & { secrets: Pick<Config["secrets"], "investigateKeys"> };
  redis?: Redis | undefined;
  isDraining: () => boolean;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** Tests: the store and the time one call gets. */
  store?: QueryStore<CodeQuery, CodeResult>;
  timeoutMs?: number;
}): CodeCalls | undefined {
  if (!o.cfg.investigate) return undefined;
  const store = o.store ?? (o.redis ? new RedisQueryStore<CodeQuery, CodeResult>(o.redis, o.log, { prefix: "code", op: "code_call", what: "code" }) : new MemoryQueryStore<CodeQuery, CodeResult>());
  const counts = new Map([...TOOLS, "changes" as const].map((t) => [t, Object.fromEntries(OUTCOMES.map((k) => [k, 0])) as Record<Outcome, number>]));
  // A store that can't say means no calls either.
  const isUp = () => store.up(WORKSPACE).catch(() => false);
  let up = false;
  const timer = setInterval(() => void isUp().then((v) => (up = v)), UP_EVERY_MS).unref();
  const queue = createCallQueue({
    keys: o.cfg.secrets.investigateKeys ?? {},
    store,
    pollWaitSec: o.cfg.peerRelay.pullWaitSec,
    isDraining: o.isDraining,
    log: o.log,
    onPoll: () => (up = true),
  });

  async function ask(query: CodeQuery, signal?: AbortSignal): Promise<CodeResult> {
    const parsed = querySchema.safeParse(query);
    if (!parsed.success) return { ok: false, code: "bad_request", message: issuesText(parsed.error) };
    const asked = await askStore(store, WORKSPACE, parsed.data, { timeoutMs: o.timeoutMs ?? CALL_TIMEOUT_MS, who: "the workspace's executor", ...(signal && { signal }) });
    if (!asked.ok) return { ok: false, code: "unavailable", message: asked.message };
    const { result } = asked;
    if (result.ok && result.tool !== query.tool) return { ok: false, code: "unavailable", message: `the executor answered ${result.tool} instead` };
    // The executor keeps to them too; who may read a repository is Moose's to decide.
    const allowed = new Set(query.allowed.map((r) => r.name));
    if (reposOf(result).some((name) => !allowed.has(name))) return { ok: false, code: "unavailable", message: "the executor answered for a repository that this run may not read" };
    return result;
  }

  return {
    route: queue.route,
    async call(query, signal) {
      const result = await ask(query, signal);
      // A query that does not parse may name no tool.
      const count = counts.get(query.tool);
      if (count) count[result.ok ? "ok" : FAILED[result.code]]++;
      return result;
    },
    up: isUp,
    stop: () => clearInterval(timer),
    render: () => [
      "# HELP moose_workspace_up 1 while the investigation workspace's executor has polled within the last minute.",
      "# TYPE moose_workspace_up gauge",
      `moose_workspace_up ${up ? 1 : 0}`,
      "# HELP moose_code_calls_total Calls to the investigation workspace, by tool and outcome.",
      "# TYPE moose_code_calls_total counter",
      ...[...counts].flatMap(([tool, n]) => OUTCOMES.map((k) => `moose_code_calls_total{tool="${tool}",outcome="${k}"} ${n[k]}`)),
    ],
  };
}
