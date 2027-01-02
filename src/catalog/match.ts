// Patterns of the service catalog and their specificity (docs/design/022-service-catalog.md §3). Everything here is pure.

/**
 * How specific a rule is: compared left to right, the larger number wins. A rule that matches strictly less than another
 * of its kind never ranks below it, so the narrower rule wins or, at worst, the tie is reported as a conflict.
 */
export type Rank = readonly number[];

export function compareRank(a: Rank, b: Rank): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const literals = (pattern: string): number => pattern.replaceAll("*", "").length;

/** Whether `value` matches `pattern`, where `*` stands for any run of characters (also none). Greedy, no regex: values are untrusted. */
export function matchesGlob(pattern: string, value: string): boolean {
  let p = 0;
  let v = 0;
  let star = -1;
  let mark = 0;
  while (v < value.length) {
    if (pattern[p] === "*") {
      star = p++;
      mark = v;
    } else if (p < pattern.length && pattern[p] === value[v]) {
      p++;
      v++;
    } else if (star >= 0) {
      p = star + 1;
      v = ++mark;
    } else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/**
 * Whether some sequence matches both `a` and `b`: `wild` marks an element that stands for any run (also none), `meets`
 * says whether two other elements can be the same one.
 */
function intersects<T>(a: readonly T[], b: readonly T[], wild: (t: T) => boolean, meets: (x: T, y: T) => boolean): boolean {
  // reach[j]: a[i..] and b[j..] have a common match; filled from the ends.
  let next: boolean[] = [];
  for (let i = a.length; i >= 0; i--) {
    const reach: boolean[] = [];
    for (let j = b.length; j >= 0; j--) {
      const x = a[i];
      const y = b[j];
      if (i === a.length && j === b.length) reach[j] = true;
      else if (i < a.length && wild(x!)) reach[j] = next[j]! || (j < b.length && reach[j + 1]!);
      else if (j < b.length && wild(y!)) reach[j] = reach[j + 1]! || (i < a.length && next[j]!);
      else reach[j] = i < a.length && j < b.length && meets(x!, y!) && next[j + 1]!;
    }
    next = reach;
  }
  return next[0]!;
}

/** Whether some value matches both globs. */
export const globsIntersect = (a: string, b: string): boolean =>
  // Exact names are most of a large catalog, and every pair of them is compared on each reload.
  a === b ||
  ((a.includes("*") || b.includes("*")) &&
    intersects(
      [...a],
      [...b],
      (c) => c === "*",
      (x, y) => x === y,
    ));

/** Label name -> value pattern; all of them must match (a label that is missing never does). */
export type Matchers = Readonly<Record<string, string>>;

export const matchesLabels = (m: Matchers, labels: Readonly<Record<string, string>>): boolean =>
  Object.entries(m).every(([k, pattern]) => Object.hasOwn(labels, k) && matchesGlob(pattern, labels[k]!));

/** More exact labels, so a wildcard never outranks a value; then more labels; then more literal characters in the globs. */
export function labelsRank(m: Matchers): Rank {
  const patterns = Object.values(m);
  const globs = patterns.filter((p) => p.includes("*"));
  return [patterns.length - globs.length, patterns.length, globs.reduce((n, p) => n + literals(p), 0)];
}

/**
 * Whether two selectors can match one label set: `always` when they name the same labels (some value fits both, so the
 * overlap is certain), `maybe` when they name different ones (it takes an alert that carries both sets), else `never`.
 */
export function labelsOverlap(a: Matchers, b: Matchers): "always" | "maybe" | "never" {
  const shared = Object.keys(a).filter((k) => Object.hasOwn(b, k));
  if (!shared.every((k) => globsIntersect(a[k]!, b[k]!))) return "never";
  return shared.length === Object.keys(a).length && shared.length === Object.keys(b).length ? "always" : "maybe";
}

/** Why `pattern` is not a valid path pattern; undefined when it is. */
export function pathGlobError(pattern: string): string | undefined {
  if (pattern.startsWith("/")) return "must be relative to the repository root (no leading /)";
  if (/[\s\\?[\]{}!]/.test(pattern)) return "only * and ** are supported: no whitespace, \\, ?, !, [] or {}";
  const segments = pattern.split("/");
  if (pattern.endsWith("/")) return `must not end in /; for a whole directory write ${pattern}**`;
  if (segments.some((s) => s === "" || s === "." || s === "..")) return "must not contain empty, . or .. segments";
  if (segments.some((s) => s !== "**" && s.includes("**"))) return "** must be a whole path segment";
  return undefined;
}

/** The segments of a path in a repository; undefined for one that leaves it. The root is no segments. */
export function pathSegments(path: string): string[] | undefined {
  const segments = path.split("/").filter((s) => s !== "" && s !== ".");
  return segments.includes("..") ? undefined : segments;
}

/** `*` stays within one segment, `**` is any number of segments (also none, so `a/**` matches `a` itself). */
export function matchesPath(pattern: string, segments: readonly string[]): boolean {
  let row = segments.map(() => false).concat(true); // row[j]: the pattern's rest matches segments[j..]
  for (const p of pattern.split("/").reverse()) {
    const prev = row;
    row = prev.map(() => false);
    for (let j = segments.length; j >= 0; j--) {
      row[j] = p === "**" ? prev[j]! || (j < segments.length && row[j + 1]!) : j < segments.length && matchesGlob(p, segments[j]!) && prev[j + 1]!;
    }
  }
  return row[0]!;
}

export const pathsIntersect = (a: string, b: string): boolean => intersects(a.split("/"), b.split("/"), (s) => s === "**", globsIntersect);

/** An exact path first; then more segments other than `**`, more literal characters, and no `**`. */
export function pathRank(pattern: string): Rank {
  const segments = pattern.split("/");
  const fixed = segments.filter((s) => s !== "**");
  return [pattern.includes("*") ? 0 : 1, fixed.length, fixed.reduce((n, s) => n + literals(s), 0), fixed.length === segments.length ? 1 : 0];
}
