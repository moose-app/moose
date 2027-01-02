// What changed between two files that are filtered already (docs/design/036 §9): the workspace's own difference would
// show the lines that the filter withholds.

export interface Hunk {
  /** Number of its first line in the old file and in the new one; 0 when it has none there. */
  from: number;
  to: number;
  /** Each with ` `, `-` or `+` in front. */
  lines: string[];
}

interface Edit {
  kind: " " | "-" | "+";
  line: string;
  /** Numbers in the old and the new file; 0 where it is not in that one. */
  from: number;
  to: number;
}

const CONTEXT = 3;
/** Time and memory grow with the square of this. */
const MAX_EDITS = 1_500;
const MAX_HUNKS = 100;
const MAX_HUNK_LINES = 400;

/** The shortest way from `a` to `b` (Myers, 1986), or undefined when it has more than MAX_EDITS edits. */
function shortest(a: readonly string[], b: readonly string[]): Edit[] | undefined {
  const [n, m] = [a.length, b.length];
  const max = Math.min(n + m, MAX_EDITS);
  // at[k]: how far into `a` the best path on diagonal k (x - y) has come; `steps` keeps what each step began with.
  const mid = max + 1;
  const at = new Int32Array(2 * max + 3);
  const steps: Int32Array[] = [];
  const down = (v: Int32Array, center: number, d: number, k: number) => k === -d || (k !== d && v[center + k - 1]! < v[center + k + 1]!);
  for (let d = 0; d <= max; d++) {
    steps.push(at.slice(mid - d - 1, mid + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = down(at, mid, d, k) ? at[mid + k + 1]! : at[mid + k - 1]! + 1;
      while (x < n && x - k < m && a[x] === b[x - k]) x++;
      at[mid + k] = x;
      if (x >= n && x - k >= m) return path(d);
    }
  }
  return undefined;

  function path(edits: number): Edit[] {
    const out: Edit[] = [];
    let [x, y] = [n, m];
    const same = (toX: number, toY: number) => {
      while (x > toX && y > toY) out.push({ kind: " ", line: a[--x]!, from: x + 1, to: y-- });
    };
    for (let d = edits; d > 0; d--) {
      const v = steps[d]!;
      const k = x - y;
      const added = down(v, d + 1, d, k);
      const before = v[d + 1 + (added ? k + 1 : k - 1)]!;
      same(added ? before : before + 1, added ? before - k : before + 1 - k);
      if (added) out.push({ kind: "+", line: b[--y]!, from: 0, to: y + 1 });
      else out.push({ kind: "-", line: a[--x]!, from: x + 1, to: 0 });
    }
    same(0, 0);
    return out.reverse();
  }
}

/** All of `a` removed and all of `b` added, between what both begin and end with. */
function replaced(a: readonly string[], b: readonly string[]): Edit[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  return [
    ...a.slice(start, a.length - end).map((line, i): Edit => ({ kind: "-", line, from: start + i + 1, to: 0 })),
    ...b.slice(start, b.length - end).map((line, i): Edit => ({ kind: "+", line, from: 0, to: start + i + 1 })),
  ];
}

/** The hunks of a difference, with CONTEXT lines around each change; `more` when that is not all, or not the shortest. */
export function diffLines(a: readonly string[], b: readonly string[]): { hunks: Hunk[]; more: boolean } {
  const exact = shortest(a, b);
  const edits = exact ?? replaced(a, b);
  const hunks: Hunk[] = [];
  let i = 0;
  while ((i = edits.findIndex((e, at) => at >= i && e.kind !== " ")) >= 0) {
    // A change belongs to this hunk when the lines around both would touch.
    let end = i + 1;
    for (let j = end; j < edits.length && j - end <= 2 * CONTEXT; j++) if (edits[j]!.kind !== " ") end = j + 1;
    const part = edits.slice(Math.max(0, i - CONTEXT), end + CONTEXT);
    for (let at = 0; at < part.length; at += MAX_HUNK_LINES) {
      if (hunks.length === MAX_HUNKS) return { hunks, more: true };
      const some = part.slice(at, at + MAX_HUNK_LINES);
      hunks.push({ from: some.find((e) => e.from)?.from ?? 0, to: some.find((e) => e.to)?.to ?? 0, lines: some.map((e) => e.kind + e.line) });
    }
    i = end;
  }
  return { hunks, more: !exact };
}
