import type { GitlabDiff, GitlabPosition } from "../integrations/gitlab.js";

// The lines of a merge request's diff, and what may be said on them.

interface Line {
  text: string;
  added: boolean;
  /** Of an unchanged line, which GitLab needs to place a comment on it. */
  old?: number;
}

export interface FileDiff {
  oldPath: string;
  newPath: string;
  /** By line number in the new file: every line a comment can be placed on. */
  lines: Map<number, Line>;
}

export function parseDiffs(diffs: GitlabDiff[]): Map<string, FileDiff> {
  const files = new Map<string, FileDiff>();
  for (const d of diffs) {
    const lines = new Map<number, Line>();
    let oldNo = 0;
    let newNo = 0;
    let inHunk = false;
    for (const raw of d.diff.split("\n")) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (hunk) {
        [oldNo, newNo, inHunk] = [Number(hunk[1]), Number(hunk[2]), true];
        continue;
      }
      if (!inHunk) continue;
      if (raw[0] === "+") lines.set(newNo++, { text: raw.slice(1), added: true });
      else if (raw[0] === "-") oldNo++;
      else if (raw[0] === " ") lines.set(newNo++, { text: raw.slice(1), added: false, old: oldNo++ });
    }
    files.set(d.new_path, { oldPath: d.old_path, newPath: d.new_path, lines });
  }
  return files;
}

export interface Anchor {
  line: number;
  /** The text of the contiguous diff lines of the range around the anchor. */
  code: string;
}

/** Where to comment on lines `start` to `end`: the first added one, else the first in the diff; undefined for none. */
export function anchor(file: FileDiff, start: number, end: number): Anchor | undefined {
  const within = [...file.lines.keys()].filter((n) => n >= start && n <= end);
  const line = within.find((n) => file.lines.get(n)!.added) ?? within[0];
  if (line === undefined) return undefined;
  let from = line;
  let to = line;
  while (from > start && file.lines.has(from - 1)) from--;
  while (to < end && file.lines.has(to + 1)) to++;
  return { line, code: Array.from({ length: to - from + 1 }, (_, i) => file.lines.get(from + i)!.text).join("\n") };
}

export function position(file: FileDiff, line: number, refs: { base_sha: string; start_sha: string; head_sha: string }): GitlabPosition {
  const old = file.lines.get(line)!.old;
  return { ...refs, old_path: file.oldPath, new_path: file.newPath, new_line: line, ...(old !== undefined && { old_line: old }) };
}

const MAX_SUGGESTION_LINES = 50;

/**
 * A block a person applies in one click, on the comment at `line`: only when `existing` is exactly lines `start` to
 * `end` of the new file, all in the diff. `improved` replaces them.
 */
export function suggestion(file: FileDiff, o: { line: number; start: number; end: number; existing: string; improved: string }): string | undefined {
  const { line, start, end } = o;
  if (end - start >= MAX_SUGGESTION_LINES || line < start || line > end) return undefined;
  const lines = Array.from({ length: end - start + 1 }, (_, i) => file.lines.get(start + i)?.text);
  const trimmed = (s: string) => s.replace(/\n+$/, "");
  if (lines.some((l) => l === undefined) || lines.join("\n") !== trimmed(o.existing)) return undefined;
  const improved = trimmed(o.improved);
  if (!improved.trim() || improved === trimmed(o.existing) || /[\r\u2028\u2029\0]/.test(improved)) return undefined;
  // The block is posted as it is: nothing in it may end it early, or start a line as a quick action does.
  // An HTML comment could pass for one of Moose's markers.
  if (/```|~~~|<!--/.test(improved) || /^\s*\/[a-z_]/im.test(improved)) return undefined;
  return "```" + `suggestion:-${line - start}+${end - line}\n${improved}\n` + "```";
}

/** The lines that tell one opinion from another: blank and punctuation-only lines say nothing. */
export const significant = (code: string): string[] =>
  code
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length >= 8);

/** Whether most of what `code` says has left the file, indentation aside; one edited neighbouring line is not it. */
export function gone(content: string, code: string): boolean {
  const told = significant(code);
  if (!told.length) return !!code.trim() && !contains(content, code);
  const all = new Set(content.split("\n").map((l) => l.trim()));
  return told.filter((l) => all.has(l)).length * 2 <= told.length;
}

/** The lines where the block `code` starts in the file, indentation aside. */
function places(content: string, code: string): number[] {
  const lines = (s: string) => s.split("\n").map((l) => l.trim());
  const [all, want] = [lines(content), lines(code)];
  return all.flatMap((_, i) => (want.every((l, j) => all[i + j] === l) ? [i + 1] : []));
}

/** Whether the block `code` is still in the file. */
export const contains = (content: string, code: string): boolean => places(content, code).length > 0;

/**
 * The lines the block now holds, if it has left line `old.line`. Only a block found once in the file, both as commented
 * (`then`) and now: with a copy, a finding elsewhere may be a second case.
 */
export function movedTo(then: string, now: string, old: { code: string; line: number }): { from: number; to: number } | undefined {
  const [was, is] = [places(then, old.code), places(now, old.code)];
  if (was.length !== 1 || is.length !== 1) return undefined;
  const from = is[0]!;
  const to = from + old.code.split("\n").length - 1;
  return old.line >= from && old.line <= to ? undefined : { from, to };
}
