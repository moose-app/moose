import type { GitlabNote } from "../integrations/gitlab.js";

// The lines of a diff a comment's thread is on, for `ask` (docs/design/030 §3).

export interface AskLines {
  path: string;
  start: number;
  end: number;
  side: "LEFT" | "RIGHT";
}

/** A thread on a diff: the head it was made on, and its lines. Neither when its lines are gone. */
export interface DiffThread {
  sha?: string;
  lines?: AskLines;
}

/** One end of GitLab's `line_range`: `new` is added, `old` removed, none unchanged, which is on both sides. */
type RangeEnd = { type?: string | null; old_line?: number | null; new_line?: number | null; line_code?: string | null } | null | undefined;

function numbers(end: RangeEnd): { old?: number; new?: number } {
  // Older versions give only `<file hash>_<old>_<new>`.
  const code = /_(\d+)_(\d+)$/.exec(end?.line_code ?? "");
  const old = end?.type === "new" ? undefined : (end?.old_line ?? (code ? Number(code[1]) : undefined));
  const added = end?.type === "old" ? undefined : (end?.new_line ?? (code ? Number(code[2]) : undefined));
  return { ...(old && { old }), ...(added && { new: added }) };
}

/** A range that starts on the other side of the diff, or after its end, is cut to its last line. */
function range(path: string, side: AskLines["side"], start: number | null | undefined, end: number): AskLines {
  return { path, side, start: start && start <= end ? start : end, end };
}

export function gitlabThread(position: GitlabNote["position"]): DiffThread | undefined {
  // Comments on a file or an image have no line.
  if (!position || (position.position_type && position.position_type !== "text")) return undefined;
  const path = position.new_path ?? position.old_path;
  const side = position.new_line ? "RIGHT" : "LEFT";
  const end = position.new_line ?? position.old_line;
  if (!path || !end) return undefined;
  const start = numbers(position.line_range?.start)[side === "RIGHT" ? "new" : "old"];
  return { ...(position.head_sha && { sha: position.head_sha }), lines: range(path, side, start, end) };
}

export interface GithubDiffLines {
  path: string;
  line?: number | null;
  startLine?: number | null;
  side?: string | null;
  startSide?: string | null;
  commit?: string;
}

export function githubThread(diff: GithubDiffLines | undefined): DiffThread | undefined {
  if (!diff) return undefined;
  // No line: the diff has moved on from it.
  if (!diff.line) return {};
  const side = diff.side === "LEFT" ? "LEFT" : "RIGHT";
  const start = !diff.startSide || diff.startSide === side ? diff.startLine : undefined;
  return { ...(diff.commit && { sha: diff.commit }), lines: range(diff.path, side, start, diff.line) };
}
