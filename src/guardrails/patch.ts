// The checks a runner's patch passes before anything is pushed, and the patch applied in memory: Moose pushes through
// GitLab's commit API and spawns no git. The patch is untrusted. It is `git diff --binary --full-index --no-renames`
// with a/ b/ prefixes (runner/patch.ts); anything else is refused. The private network connector (src/connector/)
// applies the path rules too.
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
  return new RegExp(`^${source}$`, "is").test(path);
}

/** Whether `name` is this project, as a CI file may write it. */
export const isProject = (name: string, project: string) => name.toLowerCase() === project.toLowerCase() || /^\$\{?CI_PROJECT_PATH\}?$/.test(name);

/** The CI file in the project's own repository. One kept elsewhere may include this repository's files. */
export function ciPath(configured: string, project: string): string {
  const [path, from] = (configured || ".gitlab-ci.yml").split("@");
  if (path!.includes("://") || (from !== undefined && !isProject(from.split(":")[0]!, project))) {
    throw new Refused("the CI configuration lives outside this repository, so I cannot tell which files it includes");
  }
  return path!.replace(/^(?:\.?\/)+/, "");
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

export function safePath(path: string): boolean {
  if (!path || path.startsWith("/") || /[\\\u0000-\u001f\u007f\u2028\u2029"]/.test(path)) return false;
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
  for (const f of files) {
    const added = f.hunks.flatMap((h) => h.lines.filter((l) => l.startsWith("+")).map((l) => l.slice(1))).join("");
    const found = secretsIn(f.path, added);
    if (found.length) throw new Refused(`the patch adds what looks like a secret in ${f.path} (${found.join(", ")})`);
  }
}

// The publish check (docs/code-changes.md) is redact(), which over-matches, so it fails closed: a refused publish
// costs a run, a pushed secret more. Set aside first: references, limits and lockfile hashes.
const ASSIGNMENT = /(?<![A-Za-z0-9])((?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)s?[a-z_-]{0,100})(?=(["']?\s*[:=]\s*["']?)([^\s"'`,;]{6,201}))/gi;
/** A variable or a lookup with nothing after it: a fallback, on this line or the next, is not exempt. */
const LOOKUP = /^(?:\$\{?[A-Za-z_]\w*\}?|<[\w .-]+>|(?:os\.environ|os\.getenv|os\.Getenv|process\.env)(?:\.get)?(?:\.\w+|\[["']\w+["']\]|\(\s{0,20}["']\w+["']\s{0,20}\))?)!?["'`]?[ \t]*[;,]?[ \t]*\r?(?:$|\n(?!\s*(?:\|\||\?|or\b|\+|\.)))/;

function harmless(key: string, separator: string, value: string, from: string): boolean {
  // Read only in part: never exempt.
  if (value.length > 200) return false;
  // A type annotation: what follows is the value.
  if (/^[\w.[\]|<>]+[ \t]*=(?!=)/.test(from)) return false;
  // The next line's YAML key.
  if (separator.includes("\n") && value.endsWith(":")) return true;
  // A variable or a lookup, not the value itself.
  if (LOOKUP.test(from)) return true;
  // A limit: max_tokens: 100000.
  if (/^\d+$/.test(value) && /(?:tokens|ttl|limit|length|len|count|size|timeout|seconds|sec|ms|days|hours|minutes|expiry|expiration)$/i.test(key)) return true;
  // A reference: secretName: app-tls, tokenFile: /var/run/token.
  // A word, or words and numbers joined by - or . ; a path for a file.
  const resource = /^(?:[a-z]+|[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+)$/.test(value);
  return /(?:name|ref)s?$/i.test(key) ? resource : /(?:file|path)$/i.test(key) && /^[a-z0-9_.-]*[./][a-z0-9_./-]*$/.test(value);
}

// What redact() does not take for an assignment: apiToken: string = "…", token == "…", get("API_TOKEN", "…"). It only
// adds refusals.
const QUOTED_AFTER_NAME = /(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[^\n]{0,80}?(["'`])[^"'`\s]{6,}\1/gi;

const WORD = /[\w-]+/g;
const SECRET_WORD = /pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential/i;
/** What gives a word a value or compares it, after a closing quote or bracket, or `?`. */
const GIVEN = /(["'\]?!]{0,3}\s*(?::=|=>|={1,3}|!==?|:)\s*["']?)([^\s"'`,;]{6,201})/y;
/** Where a bare word compared with may be a variable. */
const CODE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|c|h|cpp|swift|scala)$/i;
/** A quoted string given to or compared with a word, spaces and the other quotes in it, after a type if any. */
const GIVEN_QUOTED = /["'\]?!]{0,3}(?:[ \t]{0,20}:[ \t]{0,20}[\w.[\]|<> ]{1,60}?(?==))?\s{0,20}(?::=|=>|={1,3}|!==?|:)\s{0,20}[frbu]{0,2}(["'`])(?:\1\1)?((?:\\.|(?!\1)[^\\\n]){6,500})/y;

/** Whether a quoted string holds anything but what is interpolated into it. */
const written = (value: string) => /[a-z0-9]/i.test(value.replace(/\$\{[\w.]*\}|\{\{[^}"'`]*\}\}|\{[\w.]*\}|\$\w+/g, "").replace(/^(?:bearer|basic|token)\s/i, ""));

/** From where to where in a text. */
type Span = [from: number, to: number];

/**
 * The assignment pattern without its lookbehind, for camelCase keys (adminPassword: x), and quoted strings. It only
 * adds refusals. Word by word, so that a long run is read once.
 */
function* namedValues(text: string, code: boolean): Generator<Span> {
  for (const { 0: key, index } of text.matchAll(WORD)) {
    if (!SECRET_WORD.test(key)) continue;
    GIVEN.lastIndex = index + key.length;
    const [, separator, value] = GIVEN.exec(text) ?? [];
    const variable = code && /[=!]=/.test(separator ?? "") && /^[A-Za-z_$][\w$.?]*[)\]{}:]*$/.test(value ?? "");
    if (value && !variable && !harmless(key, separator!, value, text.slice(GIVEN.lastIndex - value.length, GIVEN.lastIndex - value.length + 200))) yield [index, GIVEN.lastIndex];
    GIVEN_QUOTED.lastIndex = index + key.length;
    const [, , quoted] = GIVEN_QUOTED.exec(text) ?? [];
    // A reference keeps its exemption: secretName: "app-tls".
    if (quoted && written(quoted) && !harmless(key, ":", quoted, "")) yield [index, GIVEN_QUOTED.lastIndex];
  }
}

/** A text without what only looks like a secret: lockfile hashes, and the keys of harmless values. Its lines stay. */
function setAside(path: string, added: string): { hashless: string; text: string } {
  // Lockfile integrity hashes.
  let hashless = added.replace(/\bsha(?:1|256|384|512)-[A-Za-z0-9+/]{27,}={0,2}/g, "hash");
  if (/(?:^|\/)go\.sum$/.test(path)) hashless = hashless.replace(/\bh1:[A-Za-z0-9+/]{43}=/g, "hash");
  // Renaming the key stops the assignment pattern alone; the value stays.
  const text = hashless.replace(ASSIGNMENT, (key: string, _: string, separator: string, value: string, at: number, all: string) =>
    harmless(key, separator, value, all.slice(at + key.length + separator.length, at + key.length + separator.length + 200)) ? "x" : key,
  );
  return { hashless, text };
}

/** The redact() patterns that match in a file's added lines; its name is checked for token shapes only. */
export function secretsIn(path: string, added: string): string[] {
  const { hashless, text } = setAside(path, added);
  const found = new Set<string>();
  // A deep path reads as random.
  redact(path, { onMatch: (name) => name !== "random-token" && name !== "assignment" && found.add(name) });
  redact(text, { onMatch: (name) => found.add(name) });
  if (!namedValues(hashless, CODE.test(path)).next().done || text.search(QUOTED_AFTER_NAME) >= 0) found.add("assignment");
  return [...found];
}

/** The numbers of the lines, from 1, that hold any part of what secretsIn() finds in a file's text. */
export function secretLines(path: string, file: string): Set<number> {
  const { hashless, text } = setAside(path, file);
  const lines = text.split("\n");
  const clean = redact(text, { keepLines: true }).text.split("\n");
  const found = new Set<number>();
  for (const [i, line] of lines.entries()) if (clean[i] !== line) found.add(i + 1);
  const mark = (t: string, spans: Iterable<Span>) => {
    let line = 1;
    let at = 0;
    // Spans come in the order of their starts, so the text is read once.
    for (const [from, to] of spans) {
      for (; at < from; at++) if (t.charCodeAt(at) === 10) line++;
      let last = line;
      found.add(last);
      for (let i = from; i < to; i++) if (t.charCodeAt(i) === 10) found.add(++last);
    }
  };
  mark(hashless, namedValues(hashless, CODE.test(path)));
  mark(text, Array.from(text.matchAll(QUOTED_AFTER_NAME), (m): Span => [m.index, m.index + m[0].length]));
  return found;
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
