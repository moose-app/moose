import type { Logger } from "pino";
import type { McpHub } from "../mcp/index.js";
import { ToolSpans } from "../telemetry/spans.js";
import type { AdmissionRequest } from "./schema.js";

// The data behind an alert (docs/design/013 §8), read through the org's O2 MCP server (PrometheusRangeQuery).
// A query that fails, is refused by the guard or misses the budget has no result (undefined), never an error.

export interface Series {
  metric: Record<string, string>;
  values: [number, string][];
}
/** `now`: the last point of a 1-minute window; `day`: 24 h at 1 h steps; `ago`: like `now`, 3 days earlier. */
export type Kind = "now" | "day" | "ago";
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

export interface LiveQueries {
  /** Runs `queries` at the evaluation time of `req`; the ones that did not answer within `budgetMs` have no result. */
  run(req: AdmissionRequest, queries: readonly LiveQuery[], o: { budgetMs: number; signal: AbortSignal; limit?: number }): Promise<LiveResults>;
}

/** Distinct statements one request may run in the first round. */
export const MAX_QUERIES = 20;

// --- Selectors -------------------------------------------------------------------------------------------------

export interface Matcher {
  label: string;
  op: "=" | "!=" | "=~" | "!~";
  value: string;
}
export interface Selector {
  name: string;
  matchers: Matcher[];
}

const WORDS = new Set(
  "sum min max avg count by without on and or unless group group_left group_right ignoring bool rate irate increase time vector offset topk bottomk abs clamp_min clamp_max round delta deriv label_replace label_join absent absent_over_time histogram_quantile scalar stddev stdvar quantile changes resets floor ceil sort sort_desc last_over_time max_over_time min_over_time avg_over_time sum_over_time count_over_time present_over_time quantile_over_time predict_linear count_values timestamp inf nan".split(" "),
);
const GROUPING = new Set(["by", "without", "on", "ignoring", "group_left", "group_right"]);
const MATCHER = /([A-Za-z_]\w*)\s*(=~|!=|!~|=)\s*"((?:[^"\\]|\\.)*)"/g;
const MAX_SELECTORS = 3;

/** Index after the string that starts at `i`. */
function skipString(q: string, i: number): number {
  const quote = q[i]!;
  for (i++; i < q.length; i++) {
    if (q[i] === "\\" && quote !== "`") i++;
    else if (q[i] === quote) return i + 1;
  }
  return q.length;
}

/** Index of the bracket that closes the one at `i` (strings skipped), or the end. */
function closing(q: string, i: number, open: string, close: string): number {
  for (let depth = 0; i < q.length; i++) {
    const c = q[i]!;
    if (c === '"' || c === "'" || c === "`") i = skipString(q, i) - 1;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return i;
  }
  return q.length;
}

/** The metric selectors of a PromQL expression: `m{a="b"}` and bare `m`; functions, keywords, grouping lists, ranges and strings are not. */
export function selectors(q: string): Selector[] {
  const out: Selector[] = [];
  const seen = new Set<string>();
  const add = (s: Selector, key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    out.push(s);
  };
  let i = 0;
  while (i < q.length) {
    const c = q[i]!;
    if (c === '"' || c === "'" || c === "`") i = skipString(q, i);
    else if (c === "[") i = closing(q, i, "[", "]") + 1;
    else if (c === "{") i = closing(q, i, "{", "}") + 1;
    else if (/[0-9]/.test(c)) i += /^[\w.]*/.exec(q.slice(i))![0].length;
    else if (/[A-Za-z_:]/.test(c)) {
      const word = /^[\w:]+/.exec(q.slice(i))![0];
      i += word.length;
      let j = i;
      while (/\s/.test(q[j] ?? "")) j++;
      const next = q[j];
      if (next === "(") {
        if (GROUPING.has(word)) i = closing(q, j, "(", ")") + 1;
      } else if (next === "{") {
        const end = closing(q, j, "{", "}");
        const body = q.slice(j + 1, end);
        const matchers = [...body.matchAll(MATCHER)].map((m) => ({ label: m[1]!, op: m[2] as Matcher["op"], value: m[3]! }));
        add({ name: word, matchers }, `${word}{${body}}`);
        i = end + 1;
      } else if (!WORDS.has(word)) add({ name: word, matchers: [] }, word);
    } else i++;
  }
  return out.slice(0, MAX_SELECTORS);
}

// --- The fixed queries ------------------------------------------------------------------------------------------

const SKIP = new Set(["cluster", "env", "region", "environment", "le"]);
const LABEL = /^[A-Za-z_]\w*$/;
const quoted = (v: string) => `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`;
const fmt = (name: string, ms: readonly Matcher[]) => (ms.length ? `${name}{${ms.map((m) => `${m.label}${m.op}"${m.value}"`).join(",")}}` : name);

const one = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}...` : t;
};
export const num = (x: unknown): string => {
  const n = Number(x);
  return Number.isFinite(n) ? String(Number(n.toPrecision(6))) : one(String(x), 20);
};
const series = (r: Series): string =>
  `{${Object.entries(r.metric)
    .filter(([k]) => k !== "__name__" && k !== "prometheus" && k !== "endpoint")
    .map(([k, v]) => `${one(k, 60)}=${one(v, 60)}`)
    .join(", ")
    .slice(0, 260)}}`;
const last = (r: Series) => num(r.values.at(-1)?.[1]);

/** "query result now: ..." and "... over the last 24 h: ..." lines of a statement; `label` starts each line. */
export function describe(label: string, now: Series[] | undefined, day: Series[] | undefined): string[] {
  const out: string[] = [];
  if (now) out.push(`${label} now: ${now.length} series; ${now.slice(0, 4).map((r) => `${series(r)} ${last(r)}`).join("; ")}`);
  const vs = (day ?? []).flatMap((r) => r.values.map(([, v]) => Number(v))).filter(Number.isFinite);
  if (vs.length) out.push(`${label} over the last 24 h: min ${num(Math.min(...vs))}, max ${num(Math.max(...vs))}`);
  return out;
}

export interface Plan {
  queries: LiveQuery[];
  /** The result lines, in the order of the contract's table. */
  render(results: LiveResults): string[];
}

/** The first round: the rule now and over 24 h, the raw series of each selector, and per label the series counts without that filter, now and 3 days ago. */
export function fixedPlan(promql: string, labels: Record<string, string>): Plan {
  const queries: LiveQuery[] = [
    { id: "rule", promql, kind: "now" },
    { id: "hist", promql, kind: "day" },
  ];
  const lines: ((r: LiveResults) => string[])[] = [(r) => [`query: ${one(promql, 1500)}`, ...describe("query result", r.get("rule"), r.get("hist"))]];
  const extra: Matcher[] = labels.cluster !== undefined ? [{ label: "cluster", op: "=", value: quoted(labels.cluster).slice(1, -1) }] : [];
  selectors(promql).forEach((sel, i) => {
    const ms = sel.matchers;
    const scope = ms.some((m) => m.label === "cluster") ? [] : extra;
    const raw = `s${i}`;
    queries.push({ id: raw, promql: `topk(6, ${fmt(sel.name, [...ms, ...scope])})`, kind: "now" });
    lines.push((r) => {
      const s = r.get(raw);
      return s ? [`raw ${fmt(sel.name, ms)}: ${s.slice(0, 6).map((x) => `${series(x)} ${last(x)}`).join("; ") || "NO SERIES"}`] : [];
    });
    const dims = [...new Set([...ms.filter((m) => !SKIP.has(m.label) && (m.op === "=" || m.op === "=~")).map((m) => m.label), ...Object.keys(labels).filter((l) => !SKIP.has(l) && !ms.some((m) => m.label === l))])]
      .filter((l) => LABEL.test(l))
      .slice(0, 3);
    for (const l of dims) {
      const expr = `count by (${l}) (${fmt(sel.name, [...ms.filter((m) => m.label !== l), ...scope])})`;
      queries.push({ id: `n${i}:${l}`, promql: expr, kind: "now" }, { id: `o${i}:${l}`, promql: expr, kind: "ago" });
      const counts = (s: Series[] | undefined) =>
        s
          ? s
              .sort((a, b) => Number(b.values.at(-1)?.[1]) - Number(a.values.at(-1)?.[1]))
              .slice(0, 15)
              .map((x) => `${one(x.metric[l] ?? "(none)", 50)} (${last(x)})`)
              .join(", ") || "none"
          : "query failed";
      lines.push((r) => [`${sel.name} series per ${l}, without the ${l} filter: now ${counts(r.get(`n${i}:${l}`))} | 3 days ago ${counts(r.get(`o${i}:${l}`))}`]);
    }
  });
  const kept = queries.slice(0, MAX_QUERIES);
  return { queries: kept, render: (r) => lines.flatMap((f) => f(r)) };
}

// --- Running them ----------------------------------------------------------------------------------------------

function parse(text: string): Series[] | undefined {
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
  return result.filter(obj).map((r) => {
    const raw = Array.isArray(r.values) ? r.values : Array.isArray(r.value) ? [r.value] : [];
    return {
      metric: obj(r.metric) ? Object.fromEntries(Object.entries(r.metric).map(([k, v]) => [k, String(v)])) : {},
      values: raw.filter((p): p is [number, string] => Array.isArray(p) && p.length === 2).map(([t, v]) => [Number(t), String(v)]),
    };
  });
}

const RANGE: Record<Kind, { back: number; span: number; step: string }> = {
  now: { back: 0, span: 60, step: "60s" },
  day: { back: 0, span: 86400, step: "3600s" },
  ago: { back: 3 * 86400, span: 60, step: "60s" },
};

export function createLiveQueries(o: LiveOptions): LiveQueries {
  const now = o.now ?? Date.now;
  let warned = false;
  // Per request: the statements already asked, so its groups share them.
  const shared = new WeakMap<AdmissionRequest, { calls: Map<string, Promise<Series[] | undefined>>; firstRound: number }>();

  async function call(org: string, q: LiveQuery, endSec: number, signal: AbortSignal): Promise<Series[] | undefined> {
    const server = o.serverFor(org);
    const name = server && `${server}__PrometheusRangeQuery`;
    const tool = name && o.hub.tools().find((t) => t.name === name);
    if (!tool || !name) {
      if (!warned) {
        warned = true;
        o.log.warn({ org, server }, "admission: no PrometheusRangeQuery tool for the org's O2 server (o2Gateway.orgs, allowTools); the model step has no data");
      }
      return undefined;
    }
    const r = RANGE[q.kind];
    const end = endSec - r.back;
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const args = o.hub.guard.prepare(name, { query: q.promql, start: iso(end - r.span), end: iso(end), step: r.step });
    const spans = new ToolSpans({ captureContent: o.captureContent });
    const id = `admission-${now()}-${q.id}`;
    spans.start({ id, name, args });
    let output = "";
    try {
      const verdict = o.hub.guard.check({ name, args });
      if (!verdict.ok) throw new Error(verdict.reason);
      const res = await tool.execute(id, args, signal);
      output = res.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      if (res.isError) throw new Error("the tool answered an error");
      const out = parse(output);
      if (!out) throw new Error("no result in the answer");
      spans.end({ id, isError: false, output });
      return out;
    } catch (err) {
      spans.end({ id, isError: true, output });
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
      const asked = queries.map((q) => {
        const key = `${q.kind}\0${q.promql}`;
        let p = calls.get(key);
        if (!p) {
          if (limit !== undefined && state.firstRound >= limit) return [q.id, Promise.resolve(undefined)] as const;
          if (limit !== undefined) state.firstRound++;
          p = call(req.org, q, endSec, cutoff);
          calls.set(key, p);
        }
        return [q.id, p] as const;
      });
      // Past the budget the answers that are in count; the rest has none.
      const late = new Promise<undefined>((resolve) => (cutoff.aborted ? resolve(undefined) : cutoff.addEventListener("abort", () => resolve(undefined), { once: true })));
      const got = await Promise.all(asked.map(([, p]) => Promise.race([p, late])));
      return new Map(asked.map(([id], i) => [id, got[i]]));
    },
  };
}
