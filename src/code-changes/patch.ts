// The checks a runner's patch passes before anything is pushed, and the patch applied in memory: Moose pushes through
// GitLab's commit API and spawns no git. The patch is untrusted. It is `git diff --binary --full-index --no-renames`
// with a/ b/ prefixes (runner/patch.ts); anything else is refused.
import { PATTERNS, redact } from "../integrations/redact.js";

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
  for (const f of files) {
    const added = f.hunks.flatMap((h) => h.lines.filter((l) => l.startsWith("+")).map((l) => l.slice(1))).join("");
    const found = secretsIn(f.path, added);
    if (found.length) throw new Refused(`the patch adds what looks like a secret in ${f.path} (${found.join(", ")})`);
  }
}

// The publish check (docs/code-changes.md): known token shapes, private keys, URL credentials, a secret-named key given
// a literal, and a long random value. Unlike redact(), it must not over-match: a refusal costs a run.

/** Files where a bare word names something; anywhere else it is the value itself. */
const CODE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|c|h|cpp|swift|scala|tf|hcl)$/i;
const SHAPES = PATTERNS.filter((p) => p.name !== "assignment" && p.name !== "url-credentials");
const SECRET_WORD = /pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential/i;
// After a secret-named word: a closing quote, a type annotation, then what assigns or compares.
const ASSIGNS = /["'\]?!]*(?:[ \t]*:[ \t]*[A-Za-z_][\w.[\] |<>]{0,60}?(?=[ \t]*=[^=]))?\s*(?::=|=>|={1,3}|!==?|:)(?=\s*(.{0,2000}))/y;
const QUOTED = /^[frbu]{0,2}(["'`])((?:\\.|(?!\1)[^\\])*)\1/;
const BARE = /^(\$\{[^}]*\}|[^\s"'`,;(){}[\]<>]*)(.?)/;
/** A literal the value falls back to. */
const FALLBACK = /(?:\|\||\?\?|\bor\b|\bdefault\b|:-)\s*\(?\s*[frbu]?["'`]?([^"'`\s})]{6,})/;
/** The second argument of a lookup of a secret-named setting. */
const LOOKUP_DEFAULT = /(?:getenv|environ\.get|Getenv\w*|getOrDefault|getProperty|env\.get)\s*\(\s*["'`]([^"'`]+)["'`]\s*,\s*["'`]([^"'`]{6,})["'`]/g;
const URL_PASSWORD = /:\/\/[^\s:@/"'`]*:([^\s@/"'`]+)@/g;
/** A variable or a placeholder, not the value itself. */
const REFERENCE = /^(?:\$\{\{.*|\$[A-Za-z_]\w*|\$\{[\w.]+(?::?-)?\}|\{[\w.]*\}|\{\{.*|<[\w .-]*>|%[sdv])$/;

/** Whether the value a secret-named key is given is the secret itself. */
function literal(key: string, value: string, bare: boolean, next: string, code: boolean): boolean {
  if (value.length < 6 || REFERENCE.test(value)) return false;
  // What is left of an interpolated string says whether a secret is written into it.
  if (value.replace(/\$\{[\w.]+\}|\{[\w.]*\}|\{\{[^}]*\}\}/g, "").replace(/^(?:bearer|basic|token)\s*/i, "").length < 6) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\/[^@]*$/i.test(value)) return false;
  // In code: an identifier, a type, or what is called or indexed.
  if (bare && code && (/^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*[?!]?$/.test(value) || /^[([<{]/.test(next))) return false;
  // A limit: max_tokens: 100000.
  if (/^\d+$/.test(value) && /(?:tokens|ttl|limit|length|len|count|size|timeout|seconds|sec|ms|days|hours|minutes|expiry|expiration)$/i.test(key)) return false;
  // A reference: secretName: app-tls, tokenFile: /var/run/token.
  if (/(?:name|ref)s?$/i.test(key)) return !/^(?:[a-z]+|[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+)$/.test(value);
  return !(/(?:file|path)$/i.test(key) && /^[a-z0-9_.-]*[./][a-z0-9_./-]*$/.test(value));
}

function assigned(added: string, code: boolean): boolean {
  for (const word of added.matchAll(/[\w.-]+/g)) {
    const key = word[0];
    if (!SECRET_WORD.test(key)) continue;
    ASSIGNS.lastIndex = word.index + key.length;
    const rest = ASSIGNS.exec(added)?.[1];
    if (rest === undefined) continue;
    if (FALLBACK.test(rest)) return true;
    const quoted = QUOTED.exec(rest);
    if (quoted) {
      if (literal(key, quoted[2]!, false, "", code)) return true;
      continue;
    }
    // A quote that does not close within what was read: too long to judge, so refused.
    if (rest.length === 2000 && /^["'`]/.test(rest)) return true;
    const [, value, next] = BARE.exec(rest)!;
    // The next line's YAML key.
    if (value!.endsWith(":")) continue;
    if (literal(key, value!, true, next!, code)) return true;
  }
  return false;
}

/** A long random value written out; a path or URL never counts. */
function random(added: string): boolean {
  for (const m of added.matchAll(/(["'`])([^"'`\s]{32,})\1|[:=][ \t]*([A-Za-z0-9+/_=-]{32,})/g)) {
    // Checked here, not by a lookahead, which would backtrack over every long run.
    if (m[3] && /[^\s,;]/.test(added[m.index + m[0].length] ?? " ")) continue;
    const value = m[2] ?? m[3]!;
    const path = value.includes("://") || (value.includes("/") && value.split("/").some((s) => /^[a-z]{3,}(?:-[a-z]+)*$/.test(s)));
    if (!path && redact(value).count > 0) return true;
  }
  return false;
}

const shapes = (text: string) => SHAPES.filter((p) => [...text.matchAll(p.re)].some((m) => p.needs === undefined || m[p.needs] !== undefined)).map((p) => p.name);

/** What in a file's name or added lines looks like a secret. */
export function secretsIn(path: string, added: string): string[] {
  // Lockfile integrity hashes.
  let text = added.replace(/\bsha(?:1|256|384|512)-[A-Za-z0-9+/]{27,}={0,2}/g, "hash");
  if (/(?:^|\/)go\.sum$/.test(path)) text = text.replace(/\bh1:[A-Za-z0-9+/]{43}=/g, "hash");
  // The name is checked for token shapes only: a deep path reads as random.
  const found = new Set([...shapes(path), ...shapes(text)]);
  if ([...text.matchAll(URL_PASSWORD)].some((m) => !REFERENCE.test(m[1]!))) found.add("url-credentials");
  if (assigned(text, CODE.test(path)) || [...text.matchAll(LOOKUP_DEFAULT)].some((m) => SECRET_WORD.test(m[1]!))) found.add("assignment");
  if (random(text)) found.add("random-token");
  return [...found];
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
