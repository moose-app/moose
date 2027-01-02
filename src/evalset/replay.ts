// Runs fixed cases through this build's triage with the given configuration, and compares two such results. Triage
// runs are read-only; here they also get no Slack, record store, peers, proposals or cluster readers.
import { MemoryArtifactStore } from "../artifacts/index.js";
import type { Config } from "../config/index.js";
import { llmCostTotal } from "../entries/metrics.js";
import type { McpHub } from "../mcp/index.js";
import type { RunManager } from "../runs/index.js";
import type { TriageOutput } from "../triage/output.js";
import { TriageService, type TriageOptions } from "../triage/service.js";
import { MemoryTriageState } from "../triage/state.js";
import type { EvalCase } from "./cases.js";

export interface CaseResult {
  id: string;
  accepted: boolean;
  verdict?: TriageOutput["verdict"];
  /** The case didn't run through: no grade, and left out of the comparison. */
  error?: string;
  phases?: Record<string, { state: string; reason?: string }>;
  /** Null when no model is priced (llm.models.<key>.cost). */
  costUsd: number | null;
  durationMs: number;
}

export interface Results {
  v: 1;
  name: string;
  at: string;
  cases: CaseResult[];
}

/**
 * Whether a verdict agrees with what a person said of the case. A label of "wrong" only rules the old verdict out, so
 * there the new one must differ and say something.
 */
export function accepted(expected: EvalCase["expected"], verdict: TriageOutput["verdict"] | undefined): boolean {
  if (!verdict) return false;
  // Both call it a real problem.
  const kind = (v: TriageOutput["verdict"]) => (v === "duplicate" ? "real" : v);
  if (expected.label === "real") return kind(verdict) === "real";
  if (expected.label === "normal") return verdict === "false_positive";
  return kind(verdict) !== kind(expected.verdict) && verdict !== "unconfirmed";
}

/** Longest a case may take past its runs' own budgets. */
const CASE_TIMEOUT_MS = 30 * 60_000;

type Deps = {
  cfg: Pick<Config, "triage" | "agent" | "ruleTickets">;
  runs: Pick<RunManager, "submit">;
  log: TriageOptions["log"];
  /** Id of the agent chain's first model: the one under test. */
  model: string;
};

/**
 * A case that throws is a result with its error; a needed MCP server that is down, before a case or after it, ends the
 * replay, the case it dropped in left out.
 */
export async function replayAll(cases: readonly EvalCase[], deps: Deps & { mcp: Pick<McpHub, "unavailable"> }, done: (r: CaseResult) => void): Promise<void> {
  for (const c of cases) {
    const { baseUrl, org } = c.input.alert;
    const server = deps.cfg.triage.platforms.find((p) => p.baseUrl === baseUrl)?.orgs[org];
    const check = () => {
      if (server && deps.mcp.unavailable({ only: [server] }).length) throw new Error(`MCP server ${server} is unavailable: replay stopped at case ${c.id}`);
    };
    check();
    const cost = llmCostTotal();
    const result = await replayCase(c, deps).catch((err: unknown) => {
      const spent = llmCostTotal() - cost;
      return { id: c.id, accepted: false, error: err instanceof Error ? err.message : String(err), costUsd: spent > 0 ? spent : null, durationMs: 0 };
    });
    check();
    done(result);
  }
}

/** One case at a time, so that each one's cost is its own. */
export async function replayCase(c: EvalCase, deps: Deps): Promise<CaseResult> {
  const { alert, groups, message } = c.input;
  const t = deps.cfg.triage;
  const cfg = {
    agent: deps.cfg.agent,
    triage: {
      ...t,
      enabled: true,
      // The model under test is the agent chain's.
      chainByPriority: {},
      channels: [alert.channel],
      feedback: { enabled: false },
      grouping: { ...t.grouping, enabled: false },
      // A burst's case is one triage of all its groups, gathered at once.
      burst: { enabled: !!groups, windowSec: 1, quietSec: 0 },
    },
  };
  const state = new MemoryTriageState();
  if (groups) {
    const burst = state.burst.bind(state);
    state.burst = async (firing) => ({ ...(await burst(firing)), members: groups.map((g) => ({ ...g, firing, channel: alert.channel })) });
  }
  const store = new MemoryArtifactStore();
  // A triage that throws only logs it.
  let failed: unknown;
  const log: TriageOptions["log"] = {
    ...deps.log,
    info: deps.log.info.bind(deps.log),
    warn: deps.log.warn.bind(deps.log),
    error: ((o: { err?: unknown }, msg: string) => {
      failed = o.err;
      deps.log.error(o, msg);
    }) as TriageOptions["log"]["error"],
  };
  const triage = new TriageService({
    cfg,
    // The same schema as in the bot.
    askRuleFault: deps.cfg.ruleTickets.mode !== "off",
    runs: deps.runs,
    state,
    store,
    log,
    slack: {
      reply: async () => "1.000001",
      update: async () => {},
      message: async () => (message ? { text: message } : undefined),
      replies: async () => [],
      permalink: async () => undefined,
      thread: async () => [],
      notice: async () => {},
    },
  });
  const cost = llmCostTotal();
  await triage.onAlert(alert);
  if (!(await triage.drain(CASE_TIMEOUT_MS))) throw new Error(`case ${c.id}: still running after ${CASE_TIMEOUT_MS / 60_000} min`);
  const spent = llmCostTotal() - cost;
  const key = (await store.list("triage/")).keys.find((k) => k.endsWith("/run.json"));
  // No record: the configuration has no server for the alert's platform and org.
  if (!key) throw new Error(failed ? `case ${c.id}: ${failed instanceof Error ? failed.message : String(failed)}` : `case ${c.id}: not triaged (is its O2 platform and org in triage.platforms?)`);
  const run = JSON.parse((await store.get(key))!.body) as { phases: Record<string, { output?: TriageOutput; durationMs: number; state: string; reason?: string; model?: string }> };
  // A full run that never ran or broke says nothing of this version's answers; one out of budget does.
  const full = run.phases.full;
  // Failover to the chain's next model: the answer is not the tested model's.
  const moved = Object.entries(run.phases).find(([, p]) => p.model && p.model !== deps.model);
  const error = !full
    ? "the full run didn't start"
    : full.state === "failed" || full.state === "cancelled"
      ? `${full.state}: ${full.reason ?? "no reason"}`
      : moved && `${moved[0]} ran on ${moved[1].model}, not ${deps.model}`;
  const verdict = (run.phases.full?.output ?? run.phases.firstLook?.output)?.verdict;
  return {
    id: c.id,
    accepted: !error && accepted(c.expected, verdict),
    ...(verdict && { verdict }),
    ...(error && { error }),
    phases: Object.fromEntries(Object.entries(run.phases).map(([n, p]) => [n, { state: p.state, ...(p.reason && { reason: p.reason }) }])),
    costUsd: spent > 0 ? spent : null,
    durationMs: Object.values(run.phases).reduce((a, p) => a + p.durationMs, 0),
  };
}

/** The two versions over the cases both ran, then each case they disagree on. `compare(r, r)` sums up one replay. */
export function compare(a: Results, b: Results): string {
  const other = new Map(b.cases.map((c) => [c.id, c]));
  const both = a.cases.flatMap((x) => (other.has(x.id) ? [[x, other.get(x.id)!] as const] : []));
  const pairs = both.filter(([x, y]) => !x.error && !y.error);
  const errors = (r: Results) => r.cases.filter((c) => c.error).map((c) => `  ${r.name} ${c.id}: ${c.error}`);
  const failed = [...errors(a), ...(a === b ? [] : errors(b))];
  const count = new Set([...a.cases, ...b.cases].flatMap((c) => (c.error ? [c.id] : []))).size;
  const notes = failed.length ? [`${count} cases failed to run, left out:`, ...failed] : [];
  if (!pairs.length) return [both.length ? "No case ran through in both results." : "No case is in both results.", ...notes].join("\n");
  const line = (name: string, cases: CaseResult[]) => {
    const ok = cases.filter((c) => c.accepted).length;
    const cost = cases.every((c) => c.costUsd !== null) ? `$${cases.reduce((s, c) => s + c.costUsd!, 0).toFixed(4)}` : "n/a";
    const mean = cases.reduce((s, c) => s + c.durationMs, 0) / cases.length / 1000;
    return `${name}: accepted ${ok}/${cases.length} (${Math.round((100 * ok) / cases.length)}%), cost ${cost}, mean time ${mean.toFixed(1)} s`;
  };
  const skipped = a.cases.length + b.cases.length - 2 * both.length;
  return [
    line(
      a.name,
      pairs.map((p) => p[0]),
    ),
    ...(a === b
      ? []
      : [
          line(
            b.name,
            pairs.map((p) => p[1]),
          ),
        ]),
    ...(skipped ? [`${skipped} results are of cases only one version ran, left out.`] : []),
    ...pairs
      .filter(([x, y]) => x.accepted !== y.accepted || x.verdict !== y.verdict)
      .map(([x, y]) => `  ${x.id}: ${x.verdict ?? "no answer"} (${x.accepted ? "accepted" : "not"}) -> ${y.verdict ?? "no answer"} (${y.accepted ? "accepted" : "not"})`),
    ...notes,
  ].join("\n");
}
