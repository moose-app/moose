import type { Logger } from "pino";
import { CUT_NOTE } from "../guardrails/tools.js";
import { ToolSpans } from "../telemetry/spans.js";
import type { McpHub } from "./index.js";

// The data behind an alert (docs/design/013 §8), read through the org's O2 MCP server (PrometheusRangeQuery).
// A query that fails, is refused by the guard or misses the budget has no result (undefined), never an error.

export interface Series {
  metric: Record<string, string>;
  values: [number, string][];
}
/** `now`: the last point of a 1-minute window; `day`: 24 h at 1 h steps. */
export type Kind = "now" | "day";
export interface LiveQuery {
  id: string;
  promql: string;
  kind: Kind;
}
export type LiveResults = Map<string, Series[] | undefined>;

export interface LiveOptions {
  hub: Pick<McpHub, "tools" | "guard">;
  serverFor: (org: string) => string | undefined;
  captureContent: boolean;
  log: Pick<Logger, "warn">;
  now?: () => number;
}

/** What of an admission request the queries read; `end_time` in microseconds. */
export interface LiveRequest {
  org: string;
  evaluation: { end_time: number };
}

export interface LiveQueries {
  /** Runs `queries` at the evaluation time of `req`; the ones that did not answer within `budgetMs` have no result. */
  run(req: LiveRequest, queries: readonly LiveQuery[], o: { budgetMs: number; signal: AbortSignal; limit?: number }): Promise<LiveResults>;
}

/** Index after the string that starts at `i`. */
export function skipString(q: string, i: number): number {
  const quote = q[i]!;
  for (i++; i < q.length; i++) {
    if (q[i] === "\\" && quote !== "`") i++;
    else if (q[i] === quote) return i + 1;
  }
  return q.length;
}

/** Index of the end of the line that the `#` comment at `i` is on. */
export function skipComment(q: string, i: number): number {
  const nl = q.indexOf("\n", i);
  return nl < 0 ? q.length : nl;
}

/** The expression with its strings and comments blanked. */
export function code(q: string): string {
  let out = "";
  for (let i = 0; i < q.length;) {
    const c = q[i]!;
    if (c === '"' || c === "'" || c === "`") {
      i = skipString(q, i);
      out += " ";
    } else if (c === "#") i = skipComment(q, i);
    else out += q[i++];
  }
  return out;
}

export const LABEL = /^[A-Za-z_]\w*$/;
export const quoted = (v: string) => `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`;
/** The rule's expression as a subexpression; the newline keeps a trailing `#` comment from swallowing the parenthesis. */
export const wrap = (expr: string) => `(${expr}\n)`;

/**
 * 1 per series of the group past the threshold, else 0. Undefined when a label name cannot be written in a query.
 */
export function pastExpr(promql: string, labels: Record<string, string>, op: string, threshold: number): string | undefined {
  const expr = groupExpr(promql, labels);
  // `>= -Inf` drops NaN series.
  return expr && `((${expr} >= -Inf) ${op} bool ${threshold})`;
}

/** The expression's series that have these labels. Undefined when a label name cannot be written in a query. */
export function groupExpr(promql: string, labels: Record<string, string>): string | undefined {
  const names = Object.keys(labels);
  if (!names.every((l) => LABEL.test(l))) return undefined;
  if (!names.length) return wrap(promql);
  // `$$`: label_replace expands `$` in the replacement.
  const own = names.reduce((v, l) => `label_replace(${v}, "${l}", ${quoted(labels[l]!.replaceAll("$", "$$$$"))}, "", "")`, "vector(1)");
  return `(${wrap(promql)} and on (${names.join(", ")}) ${own})`;
}

// --- Running them ----------------------------------------------------------------------------------------------

function parse(text: string): Matrix | undefined {
  let d: unknown;
  try {
    d = JSON.parse(text);
  } catch {
    return undefined;
  }
  const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (obj(d) && typeof d.status === "string" && d.status !== "success") return undefined;
  const body = obj(d) && obj(d.data) ? d.data : d;
  const result = obj(body) ? body.result : body;
  if (!Array.isArray(result)) return undefined;
  const partial = obj(d) && Array.isArray(d.warnings) && d.warnings.length > 0;
  const series = result.filter(obj).map((r) => {
    const raw = Array.isArray(r.values) ? r.values : Array.isArray(r.value) ? [r.value] : [];
    return {
      metric: obj(r.metric) ? Object.fromEntries(Object.entries(r.metric).map(([k, v]) => [k, String(v)])) : {},
      values: raw.filter((p): p is [number, string] => Array.isArray(p) && p.length === 2).map(([t, v]): [number, string] => [Number(t), String(v)]),
    };
  });
  return { series, partial };
}

export interface Matrix {
  series: Series[];
  /** O2 answered from part of the data only. */
  partial: boolean;
}

/** The tool guard refused the call: it would refuse it again. */
export class CallRefused extends Error {}
/** The guard cut the answer, so it is not whole. */
export class AnswerCut extends Error {}

/** The tool answered an error; the message leaves out what it said. */
export class ToolFailed extends Error {
  constructor(readonly answer: string) {
    super("the tool answered an error");
  }
}

/** One call of an O2 tool by code, through the guard, traced. Throws on a refusal, a failure, or an answer `read` finds nothing in. */
export async function askTool<T>(
  o: Pick<LiveOptions, "hub" | "captureContent">,
  call: { id: string; name: string; args: object },
  read: (text: string) => T | undefined,
  signal: AbortSignal,
): Promise<T> {
  const { id, name } = call;
  const tool = o.hub.tools().find((t) => t.name === name);
  if (!tool) throw new Error(`${name} is not available`);
  const args = o.hub.guard.prepare(name, call.args);
  const spans = new ToolSpans({ captureContent: o.captureContent });
  spans.start({ id, name, args });
  let output = "";
  try {
    const verdict = o.hub.guard.check({ name, args });
    if (!verdict.ok) throw new CallRefused(verdict.reason);
    const res = await tool.execute(id, args as never, signal);
    output = res.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    if ((res as { isError?: boolean }).isError) throw new ToolFailed(output);
    const out = read(output);
    if (out === undefined) throw output.includes(CUT_NOTE) ? new AnswerCut("the answer is too long") : new Error("no result in the answer");
    spans.end({ id, isError: false, output });
    return out;
  } catch (err) {
    spans.end({ id, isError: true, output });
    throw err;
  }
}

/** Unix seconds; `step` as Prometheus writes it. */
export interface Range {
  start: number;
  end: number;
  step: string;
}

/** One PrometheusRangeQuery on `server`; throws as `askTool` does. */
export function rangeQuery(o: Pick<LiveOptions, "hub" | "captureContent">, q: { id: string; server: string; promql: string } & Range, signal: AbortSignal): Promise<Matrix> {
  const iso = (s: number) => new Date(s * 1000).toISOString();
  return askTool(o, { id: q.id, name: `${q.server}__PrometheusRangeQuery`, args: { query: q.promql, start: iso(q.start), end: iso(q.end), step: q.step } }, parse, signal);
}

const RANGE: Record<Kind, { back: number; span: number; step: string }> = {
  now: { back: 0, span: 60, step: "60s" },
  day: { back: 0, span: 86400, step: "3600s" },
};

export function createLiveQueries(o: LiveOptions): LiveQueries {
  const now = o.now ?? Date.now;
  let warned = false;
  // Per request: the statements already asked, so its groups share them.
  const shared = new WeakMap<LiveRequest, { calls: Map<string, Promise<Series[] | undefined>>; firstRound: number }>();

  async function call(org: string, q: LiveQuery, endSec: number, signal: AbortSignal): Promise<Series[] | undefined> {
    const server = o.serverFor(org);
    const name = server && `${server}__PrometheusRangeQuery`;
    if (!name || !o.hub.tools().some((t) => t.name === name)) {
      if (!warned) {
        warned = true;
        o.log.warn({ org, server }, "admission: no PrometheusRangeQuery tool for the org's O2 server (o2Gateway.orgs, allowTools); admission queries have no data");
      }
      return undefined;
    }
    const r = RANGE[q.kind];
    const end = endSec - r.back;
    try {
      return (await rangeQuery(o, { id: `admission-${now()}-${q.id}`, server: server!, promql: q.promql, start: end - r.span, end, step: r.step }, signal)).series;
    } catch (err) {
      o.log.warn({ org, err: (err as Error)?.message ?? String(err) }, "admission live query failed; no data");
      return undefined;
    }
  }

  return {
    async run(req, queries, { budgetMs, signal, limit }) {
      let state = shared.get(req);
      if (!state) shared.set(req, (state = { calls: new Map(), firstRound: 0 }));
      const { calls } = state;
      const endSec = Math.floor(req.evaluation.end_time / 1e6);
      const cutoff = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, budgetMs))]);
      const asked: (readonly [string, Promise<Series[] | undefined>])[] = [];
      for (const q of queries) {
        const key = `${q.kind}\0${q.promql}`;
        let p = calls.get(key);
        if (!p) {
          // Over the limit the statement is not run: it has no entry, which is not a failure.
          if (limit !== undefined && state.firstRound >= limit) continue;
          if (limit !== undefined) state.firstRound++;
          // A failed statement is asked again when another round or group wants it.
          p = call(req.org, q, endSec, cutoff).then((r) => {
            if (!r && calls.get(key) === p) calls.delete(key);
            return r;
          });
          calls.set(key, p);
        }
        asked.push([q.id, p]);
      }
      // Past the budget the answers that are in count; the rest has none.
      const late = new Promise<undefined>((resolve) => (cutoff.aborted ? resolve(undefined) : cutoff.addEventListener("abort", () => resolve(undefined), { once: true })));
      const got = await Promise.all(asked.map(([, p]) => Promise.race([p, late])));
      return new Map(asked.map(([id], i) => [id, got[i]]));
    },
  };
}
