import { code, LABEL, pastExpr, quoted, skipComment, skipString, wrap, type LiveQuery, type LiveResults, type Series } from "../mcp/promql.js";
import type { Group } from "./decide.js";
import type { AdmissionRequest } from "./schema.js";

// The queries behind an alert (docs/design/013 §8) and the lines made of their results; src/mcp/promql.ts runs them.

/** Distinct statements one request may run in the first round. */
export const MAX_QUERIES = 30;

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
  "sum min max avg count by without on and or unless group group_left group_right ignoring bool rate irate increase time vector offset topk bottomk abs clamp_min clamp_max round delta deriv label_replace label_join absent absent_over_time histogram_quantile scalar stddev stdvar quantile changes resets floor ceil sort sort_desc last_over_time max_over_time min_over_time avg_over_time sum_over_time count_over_time present_over_time quantile_over_time predict_linear count_values timestamp inf nan".split(
    " ",
  ),
);
const GROUPING = new Set(["by", "without", "on", "ignoring", "group_left", "group_right"]);
const MAX_SELECTORS = 3;
const STR = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`([^`]*)`)/;
const MATCHER = /^\s*([A-Za-z_]\w*)\s*(=~|!=|!~|=)\s*/;
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", '"': '"', "'": "'" };

/** The matchers of a selector body, or undefined when any part is not a plain `label op "string"` (UTF-8 names, `or`, hex escapes). */
function parseMatchers(body: string): Matcher[] | undefined {
  const out: Matcher[] = [];
  let rest = body;
  while (rest.trim()) {
    const m = MATCHER.exec(rest);
    if (!m) return undefined;
    const str = STR.exec(rest.slice(m[0].length));
    if (!str) return undefined;
    const raw = str[1] ?? str[2];
    let value = str[3] ?? "";
    if (raw !== undefined) {
      if (!/^(?:[^\\]|\\[nrt\\"'])*$/.test(raw)) return undefined;
      value = raw.replace(/\\(.)/g, (_, c: string) => ESCAPES[c]!);
    }
    out.push({ label: m[1]!, op: m[2] as Matcher["op"], value });
    rest = rest.slice(m[0].length + str[0].length).replace(/^\s*,?/, "");
  }
  return out;
}

/** Index of the bracket that closes the one at `i` (strings skipped), or the end. */
function closing(q: string, i: number, open: string, close: string): number {
  for (let depth = 0; i < q.length; i++) {
    const c = q[i]!;
    if (c === '"' || c === "'" || c === "`") i = skipString(q, i) - 1;
    else if (c === "#") i = skipComment(q, i) - 1;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return i;
  }
  return q.length;
}

/** The metric selectors of a PromQL expression: `m{a="b"}` and bare `m`; functions, keywords, grouping lists, ranges and strings are not. A selector with a part that is not understood is left out, not widened. */
export function selectors(q: string): Selector[] {
  const out: Selector[] = [];
  const seen = new Set<string>();
  const add = (s: Selector) => {
    const key = fmt(s.name, s.matchers);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(s);
  };
  let i = 0;
  while (i < q.length) {
    const c = q[i]!;
    if (c === '"' || c === "'" || c === "`") i = skipString(q, i);
    else if (c === "#") i = skipComment(q, i);
    else if (c === "[") i = closing(q, i, "[", "]") + 1;
    else if (c === "{") i = closing(q, i, "{", "}") + 1;
    else if (/[0-9]/.test(c)) i += /^[\w.]*/.exec(q.slice(i))![0].length;
    else if (/[A-Za-z_:]/.test(c)) {
      const word = /^[\w:]+/.exec(q.slice(i))![0];
      i += word.length;
      let j = i;
      while (/\s/.test(q[j] ?? "")) j++;
      const next = q[j];
      const lower = word.toLowerCase();
      if (next === "(") {
        if (GROUPING.has(lower)) i = closing(q, j, "(", ")") + 1;
      } else if (next === "{") {
        const end = closing(q, j, "{", "}");
        const matchers = parseMatchers(q.slice(j + 1, end));
        if (matchers) add({ name: word, matchers });
        i = end + 1;
      } else if (!WORDS.has(lower)) add({ name: word, matchers: [] });
    } else i++;
  }
  return out.slice(0, MAX_SELECTORS);
}

/** Does the rule fire on low values: a `<` / `<=` threshold, a comparison with 0, or absent()? */
export function lowRule(promql: string, operator?: string): boolean {
  const q = code(promql);
  return operator === "<" || operator === "<=" || /<(?!<)/.test(q) || /==\s*(?:bool\s+)?0(?:\.0*)?(?![\w.])/i.test(q) || /\babsent(?:_over_time)?\s*\(/i.test(q);
}

// --- The fixed queries ------------------------------------------------------------------------------------------

const SKIP = new Set(["cluster", "env", "region", "environment", "le"]);
function fmt(name: string, ms: readonly Matcher[]): string {
  return ms.length ? `${name}{${ms.map((m) => `${m.label}${m.op}${quoted(m.value)}`).join(",")}}` : name;
}
/** The threshold that fired the group; `alert.threshold` is the critical one on a multi-group alert. */
export const thresholdOf = (group: Group, alert: Pick<AdmissionRequest["alert"], "threshold">) => group.threshold ?? alert.threshold;

/**
 * `value`: 1 while a series of the group is past the threshold, or was in the last 60 min and is gone, else 0.
 * `cycles`: the most times a series went back within it in 60 min. Undefined when a label name cannot be written in a query.
 */
export function recoveredQuery(promql: string, labels: Record<string, string>, op: string, threshold: number): { value: string; cycles: string } | undefined {
  const past = pastExpr(promql, labels, op, threshold);
  if (!past) return undefined;
  // `> 0`: a gone series that never breached must not turn no data into 0.
  return { value: `max(${past} or (max_over_time(${past}[60m:1m]) > 0))`, cycles: `max(resets(${past}[60m:1m]))` };
}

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

/** Series that carry the group's labels first (those the series has all agree), the rest after, order kept. */
function groupFirst(rs: Series[], labels: Record<string, string>): Series[] {
  const score = (r: Series) => {
    const shared = Object.keys(labels).filter((k) => k in r.metric);
    return shared.length > 0 && shared.every((k) => r.metric[k] === labels[k]) ? 0 : 1;
  };
  return rs
    .map((r, i) => ({ r, i, k: score(r) }))
    .sort((a, b) => a.k - b.k || a.i - b.i)
    .map((x) => x.r);
}

/** The "now: N series; ..." line; `total` is the series count when it is known, else the line says "at least". */
export function nowLine(label: string, now: Series[] | undefined, o: { labels: Record<string, string>; show: number; total?: number | undefined }): string[] {
  if (!now) return [];
  const n = o.total !== undefined && Number.isFinite(o.total) ? String(o.total) : `at least ${now.length}`;
  return [
    `${label} now: ${n} series; ${groupFirst(now, o.labels)
      .slice(0, o.show)
      .map((r) => `${series(r)} ${last(r)}`)
      .join("; ")}`,
  ];
}

/** The "over the last 24 h" line from the min and max statements. */
export function rangeLine(label: string, min: Series[] | undefined, max: Series[] | undefined): string[] {
  const all = (rs: Series[] | undefined) => (rs ?? []).flatMap((r) => r.values.map(([, v]) => Number(v))).filter(Number.isFinite);
  const lo = all(min);
  const hi = all(max);
  return lo.length && hi.length ? [`${label} over the last 24 h: min ${num(Math.min(...lo))}, max ${num(Math.max(...hi))}`] : [];
}

/** Statements for a PromQL expression of the rule or of a follow-up: the series now (bounded), their count, and the 24 h extremes. */
export const bounded = (id: string, expr: string, top: number, bottom = false): LiveQuery[] => [
  { id: `${id}`, promql: `${bottom ? "bottomk" : "topk"}(${top}, ${wrap(expr)})`, kind: "now" },
  { id: `${id}:min`, promql: `min(${wrap(expr)})`, kind: "day" },
  { id: `${id}:max`, promql: `max(${wrap(expr)})`, kind: "day" },
];

export const RULE_TOP = 8;
export const FOLLOW_UP_TOP = 5;
const RAW_TOP = 6;
const COUNT_TOP = 15;

/** A follow-up statement: the highest and the lowest series now, and the 24 h extremes; `id` and `id:low`, `id:min`, `id:max`. */
export const followUpQueries = (id: string, expr: string): LiveQuery[] => [
  { id, promql: `topk(${FOLLOW_UP_TOP}, ${wrap(expr)})`, kind: "now" },
  { id: `${id}:low`, promql: `bottomk(${FOLLOW_UP_TOP}, ${wrap(expr)})`, kind: "now" },
  { id: `${id}:min`, promql: `min(${wrap(expr)})`, kind: "day" },
  { id: `${id}:max`, promql: `max(${wrap(expr)})`, kind: "day" },
];

/** The follow-up's "now" line: the two ends merged without duplicates, lowest first. */
export function followUpLine(label: string, r: LiveResults, id: string, labels: Record<string, string>): string[] {
  const top = r.get(id);
  const low = r.get(`${id}:low`);
  if (!top && !low) return [];
  const seen = new Set<string>();
  const merged = [...(top ?? []), ...(low ?? [])].filter((x) => !seen.has(JSON.stringify(x.metric)) && seen.add(JSON.stringify(x.metric)));
  merged.sort((a, b) => Number(a.values.at(-1)?.[1]) - Number(b.values.at(-1)?.[1]));
  const ends = [top, low].find((x) => x && x.length < FOLLOW_UP_TOP);
  return nowLine(label, merged, { labels, show: merged.length, total: ends?.length });
}

export interface Plan {
  queries: LiveQuery[];
  /** The ids that belong to the rule's own statements, which the groups of a request share. */
  shared: ReadonlySet<string>;
  /** The result lines, in the order of the contract's table; a statement that was not run has no line. */
  render(results: LiveResults): string[];
  /** The label values that appeared when a vanished value of the rule's labels vanished: the only ones a rename may name. */
  candidates(results: LiveResults): string[];
}

// Labels that change with every restart: a value of them vanishing says nothing.
const VOLATILE = new Set(["pod", "pod_name", "instance", "node", "hostname", "host", "ip", "uid", "id", "container_id"]);
const WEEK = 7 * 86400;
const APPEAR_WITHIN = 3 * 3600;
const SETTLED_AFTER = 2 * 3600;

interface Rename {
  line?: string;
  candidates: string[];
}

export const collapse = (v: string) => v.replace(/\s+/g, " ").trim();

/** Whether `value` is `old` with words before it: "shop-api" for "api". Not "api-worker": that names another component. */
function endsWithName(value: string, old: string): boolean {
  const words = (v: string) =>
    `-${v
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .join("-")}`;
  return words(old) !== "-" && words(value).endsWith(words(old));
}

/** What the results of one selector and label say about `old` having vanished: `alive` is its current series, empty when it vanished. */
function rename(o: { name: string; l: string; old: string; fromRule: boolean; endSec: number; now?: Series[]; first?: Series[]; lastSeen?: Series[]; alive?: Series[] }): Rename {
  const none: Rename = { candidates: [] };
  const { now, first, lastSeen, alive } = o;
  if (!now || !first || !lastSeen || !alive || alive.length) return none;
  const lastAt = Number(lastSeen[0]?.values.at(-1)?.[1]);
  const head = `${o.name} ${o.l}=${quoted(one(o.old, 50))}`;
  // A value only the group carries may never have been in this selector's series: nothing to say.
  if (!lastSeen.length || !Number.isFinite(lastAt)) return o.fromRule ? { line: `${head}: not seen in the last 7 days`, candidates: [] } : none;
  const firstAt = new Map(first.map((x) => [x.metric[o.l], Number(x.values.at(-1)?.[1])]));
  const found = now
    .map((x) => x.metric[o.l])
    .filter((v): v is string => v !== undefined && v !== o.old)
    .filter((v) => {
      const at = firstAt.get(v);
      return at !== undefined && Math.abs(at - lastAt) <= APPEAR_WITHIN && at > o.endSec - WEEK + SETTLED_AFTER;
    })
    .map(collapse);
  const hours = Math.round((o.endSec - lastAt) / 3600);
  const alike = found.filter((v) => endsWithName(v, o.old));
  const hint = alike.length ? `; of these, ${alike.join(", ")} ${alike.length > 1 ? "end" : "ends"} with the old name` : "";
  return { line: `${head}: last seen ${hours} h ago; values that appeared when it vanished: ${found.join(", ") || "none"}${hint}`, candidates: found };
}

/** The first round: the rule now and over 24 h, the raw series of each selector, and per label the series counts without that filter and, for stable labels, when the rule's value was last seen and when each value first appeared. `low`: the rule fires on low values. */
export function fixedPlan(promql: string, labels: Record<string, string>, low = false, endSec = 0): Plan {
  const queries: LiveQuery[] = [...bounded("rule", promql, RULE_TOP, low), { id: "rule:count", promql: `count(${wrap(promql)})`, kind: "now" }];
  const shared = new Set(queries.map((q) => q.id));
  const lines: ((r: LiveResults) => string[])[] = [
    (r) => [`query: ${one(promql, 1500)}`, ...nowLine("query result", r.get("rule"), { labels, show: 4, total: ruleTotal(r) }), ...rangeLine("query result", r.get("rule:min"), r.get("rule:max"))],
  ];
  const ruleTotal = (r: LiveResults): number | undefined => {
    const count = r.get("rule:count");
    return count ? Number(count[0]?.values.at(-1)?.[1] ?? 0) : (r.get("rule")?.length ?? RULE_TOP) < RULE_TOP ? r.get("rule")?.length : undefined;
  };
  const renames: ((r: LiveResults) => Rename)[] = [];
  const extra: Matcher[] = labels.cluster !== undefined ? [{ label: "cluster", op: "=", value: labels.cluster }] : [];
  const sels = selectors(promql);
  // Raw series of every selector first, then the labels, selector by selector: the limit cuts the labels of the last selectors first.
  sels.forEach((sel, i) => {
    const ms = sel.matchers;
    const scope = ms.some((m) => m.label === "cluster" && m.op === "=") ? [] : extra;
    const raw = `s${i}`;
    queries.push({ id: raw, promql: `${low ? "bottomk" : "topk"}(${RAW_TOP}, ${fmt(sel.name, [...ms, ...scope])})`, kind: "now" });
    lines.push((r) => {
      const s = r.get(raw);
      return s
        ? [
            `raw ${one(fmt(sel.name, ms), 300)}: ${
              groupFirst(s, labels)
                .slice(0, RAW_TOP)
                .map((x) => `${series(x)} ${last(x)}`)
                .join("; ") || "NO SERIES"
            }`,
          ]
        : [];
    });
  });
  sels.forEach((sel, i) => {
    const ms = sel.matchers;
    const scope = ms.some((m) => m.label === "cluster" && m.op === "=") ? [] : extra;
    const dims = [
      ...new Set([
        ...ms.filter((m) => !SKIP.has(m.label) && (m.op === "=" || m.op === "=~")).map((m) => m.label),
        ...Object.keys(labels).filter((l) => !SKIP.has(l) && !ms.some((m) => m.label === l)),
      ]),
    ]
      .filter((l) => LABEL.test(l))
      .slice(0, 3);
    for (const l of dims) {
      const without = [...ms.filter((m) => m.label !== l), ...scope];
      const n = `n${i}:${l}`;
      queries.push({ id: n, promql: `topk(${COUNT_TOP}, count by (${l}) (${fmt(sel.name, without)}))`, kind: "now" });
      lines.push((r) => {
        const s = r.get(n);
        return s
          ? [
              `${sel.name} series per ${l}, without the ${l} filter: now ${
                [...s]
                  .sort((a, b) => Number(b.values.at(-1)?.[1]) - Number(a.values.at(-1)?.[1]))
                  .map((x) => `${one(x.metric[l] ?? "(none)", 50)} (${last(x)})`)
                  .join(", ") || "none"
              }`,
            ]
          : [];
      });
      const fromRule = ms.some((m) => m.label === l && m.op === "=");
      const old = ms.find((m) => m.label === l && m.op === "=")?.value ?? (ms.some((m) => m.label === l) ? undefined : labels[l]);
      if (VOLATILE.has(l) || old === undefined) continue;
      const [f, la, c] = [`f${i}:${l}`, `l${i}:${l}`, `c${i}:${l}`];
      const withOld = fmt(sel.name, [...without, { label: l, op: "=", value: old }]);
      queries.push(
        { id: f, promql: `topk(${COUNT_TOP}, min by (${l}) (min_over_time(timestamp(${fmt(sel.name, without)})[7d:1h])))`, kind: "now" },
        { id: la, promql: `max(max_over_time(timestamp(${withOld})[7d:1h]))`, kind: "now" },
        { id: c, promql: `count(${withOld})`, kind: "now" },
      );
      const rn = (r: LiveResults) => {
        const got = { now: r.get(n), first: r.get(f), lastSeen: r.get(la), alive: r.get(c) };
        return rename({
          name: sel.name,
          l,
          old,
          fromRule,
          endSec,
          ...(got.now && { now: got.now }),
          ...(got.first && { first: got.first }),
          ...(got.lastSeen && { lastSeen: got.lastSeen }),
          ...(got.alive && { alive: got.alive }),
        });
      };
      renames.push(rn);
      lines.push((r) => {
        const x = rn(r);
        return x.line ? [x.line] : [];
      });
    }
  });
  return {
    queries: queries.slice(0, MAX_QUERIES),
    shared,
    render: (r) => lines.flatMap((f) => f(r)),
    candidates: (r) => [...new Set(renames.flatMap((f) => f(r).candidates))],
  };
}
