// The checks a runner's patch passes before anything is pushed, and the patch applied in memory: Moose pushes through
// GitLab's commit API and spawns no git. The patch is untrusted. It is `git diff --binary --full-index --no-renames`
// with a/ b/ prefixes (runner/patch.ts); anything else is refused.
import { redact } from "../integrations/redact.js";

export class Refused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Refused";
  }
}

interface Hunk {
  oldStart: number;
  /** Lines with their " ", "-" or "+", each with its line end. */
  lines: string[];
}

export interface FileChange {
  path: string;
  action: "create" | "update" | "delete";
  hunks: Hunk[];
}

/** CI configuration, and what decides who must review. */
export const DENIED_PATHS = [
  "**/.gitlab-ci*.yml",
  "**/*.gitlab-ci.yml",
  "**/.gitlab-ci*.yaml",
  ".gitlab/**",
  ".github/**",
  "ci/**",
  ".ci/**",
  "**/Jenkinsfile",
  "**/CODEOWNERS",
  "**/.gitmodules",
];

/** `*` stays within a segment, `**` crosses them; letter case is ignored. */
export function pathMatches(pattern: string, path: string): boolean {
  const source = pattern
    .replace(/^\//, "")
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => (part === "**/" ? "(?:.*/)?" : part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`, "i").test(path);
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

function safePath(path: string): boolean {
  if (!path || path.startsWith("/") || /[\\\u0000-\u001f\u007f"]/.test(path)) return false;
  return !path.split("/").some((s) => s === "" || s === "." || s === ".." || s.toLowerCase() === ".git");
}

/** Regular text files only: no binary, link, submodule, mode change or new executable. */
export function parsePatch(diff: Buffer): FileChange[] {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(diff);
  } catch {
    throw new Refused("the patch changes a file that is not UTF-8 text");
  }
  const lines = text.split(/(?<=\n)/);
  const files: FileChange[] = [];
  let i = 0;
  while (i < lines.length) {
    const head = /^diff --git (.+)\n$/.exec(lines[i++]!)?.[1];
    // Without renames both names are the same, which is what splits a name with spaces.
    const path = head?.slice(2, 2 + (head.length - 5) / 2);
    if (!path || head !== `a/${path} b/${path}`) throw new Refused("the patch has a header I cannot read, or a file name that needs quoting");
    if (!safePath(path)) throw new Refused(`the patch names an unsafe path: ${JSON.stringify(path)}`);
    const file: FileChange = { path, action: "update", hunks: [] };
    files.push(file);
    for (; i < lines.length && !lines[i]!.startsWith("diff --git ") && !lines[i]!.startsWith("@@ "); i++) {
      const line = lines[i]!.replace(/\n$/, "");
      const mode = /^(new file mode|deleted file mode) (\d+)$/.exec(line);
      if (mode) {
        file.action = mode[1] === "new file mode" ? "create" : "delete";
        if (mode[2] !== "100644" && !(file.action === "delete" && mode[2] === "100755")) throw new Refused(`${path}: links, submodules and new executables are not published`);
      } else if (/^index [0-9a-f]+\.\.[0-9a-f]+( 100644| 100755)?$/.test(line)) continue;
      else if (line !== `--- a/${path}` && line !== `+++ b/${path}` && line !== `--- a/${path}\t` && line !== `+++ b/${path}\t` && line !== "--- /dev/null" && line !== "+++ /dev/null") {
        throw new Refused(`${path}: binary files, links and mode changes are not published`);
      }
    }
    while (i < lines.length && lines[i]!.startsWith("@@ ")) {
      const h = HUNK.exec(lines[i++]!);
      if (!h) throw new Refused(`${path}: a hunk I cannot read`);
      let before = Number(h[2] ?? 1);
      let after = Number(h[3] ?? 1);
      const hunk: Hunk = { oldStart: Number(h[1]), lines: [] };
      file.hunks.push(hunk);
      while (before > 0 || after > 0 || lines[i]?.startsWith("\\")) {
        const line = lines[i++];
        if (line?.startsWith("\\") && hunk.lines.length) {
          hunk.lines.push(hunk.lines.pop()!.replace(/\n$/, ""));
          continue;
        }
        if (line === undefined || !/^[ +-]/.test(line)) throw new Refused(`${path}: a hunk is cut short`);
        if (line[0] !== "+") before--;
        if (line[0] !== "-") after--;
        hunk.lines.push(line);
      }
    }
  }
  if (!files.length) throw new Refused("the patch changes nothing");
  if (new Set(files.map((f) => f.path)).size !== files.length) throw new Refused("the patch names a file twice");
  return files;
}

/** Throws Refused for what must not be pushed. */
export function checkPatch(files: FileChange[], o: { bytes: number; maxBytes: number; maxFiles: number; denied: readonly string[] }): void {
  if (o.bytes > o.maxBytes) throw new Refused(`the patch is ${o.bytes} bytes; at most ${o.maxBytes} are published`);
  if (files.length > o.maxFiles) throw new Refused(`the patch changes ${files.length} files; at most ${o.maxFiles} are published`);
  const denied = files.find((f) => o.denied.some((p) => pathMatches(p, f.path)));
  if (denied) throw new Refused(`the patch changes ${denied.path}, a CI or protected file`);
  const added = files.map((f) => [f.path, ...f.hunks.flatMap((h) => h.lines.filter((l) => l.startsWith("+")).map((l) => l.slice(1)))].join("\n")).join("\n");
  if (redact(added).count > 0) throw new Refused("the patch adds what looks like a secret");
}

/** The file after the change; every context and removed line must be where the patch says. */
export function applyHunks(file: FileChange, before: string): string {
  const old = before === "" ? [] : before.split(/(?<=\n)/);
  const out: string[] = [];
  let at = 0;
  for (const hunk of file.hunks) {
    const removes = hunk.lines.filter((l) => l[0] !== "+").length;
    // A hunk that only adds names the line it follows.
    const start = removes ? hunk.oldStart - 1 : hunk.oldStart;
    if (start < at || start > old.length) throw new Refused(`${file.path}: the patch does not apply`);
    out.push(...old.slice(at, start));
    at = start;
    for (const line of hunk.lines) {
      if (line[0] === "+") out.push(line.slice(1));
      else if (old[at] !== line.slice(1)) throw new Refused(`${file.path}: the patch does not apply`);
      else {
        if (line[0] === " ") out.push(old[at]!);
        at++;
      }
    }
  }
  out.push(...old.slice(at));
  return out.join("");
}
