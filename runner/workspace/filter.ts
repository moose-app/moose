import { secretLines } from "../../src/guardrails/patch.js";
import { redact } from "../../src/integrations/redact.js";
import { MAX_LINE_CHARS } from "../../src/investigate/protocol.js";

// What may leave the private network (docs/design/036 §9). It runs in the executor, outside the workspace, so that a
// fault in a program that reads repositories does not switch it off.

export const WITHHELD = "[withheld]";

/** Refused by name, and left out of searches, lists and differences. Whole path, ignoring case. */
const SECRET_FILES = [
  ".env*",
  "*.pem",
  "*.key",
  "id_rsa*",
  "id_ed25519*",
  "id_ecdsa*",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "*.tfvars",
  "*.tfvars.json",
  "*.tfstate*",
  "*kubeconfig*",
  ".kube/config",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  ".htpasswd",
  ".docker/config.json",
  "credentials*",
  "*secret*.y*ml",
  "*secret*.json",
];

/** `*` stays in one segment, `**` does not. A pattern without a `/` in front matches at any depth. */
function globRe(glob: string): RegExp {
  const body = glob
    .replace(/^\/+/, "")
    .split(/(\*\*\/?|\*|\?)/)
    .map((t) => (t === "**/" ? "(?:[^/]+/)*" : t === "**" ? ".*" : t === "*" ? "[^/]*" : t === "?" ? "[^/]" : t.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`${glob.startsWith("/") ? "^" : "(?:^|/)"}${body}$`, "i");
}

/** Whether a file is refused by its name; so is everything in a directory whose name is refused. */
export function secretFiles(more: readonly string[] = []): (path: string) => boolean {
  const all = [...SECRET_FILES, ...more].map(globRe);
  return (path) => {
    const parts = path.replace(/\/+$/, "").split("/");
    return parts.some((_, i) => all.some((re) => re.test(parts.slice(0, i + 1).join("/"))));
  };
}

export interface FilteredFile {
  /** As many as the file has, so that their numbers are the file's. */
  lines: string[];
  /** Numbers, from 1, of the lines that are not as they were. */
  changed: ReadonlySet<number>;
}

/** A whole file, filtered before any line is taken from it: a cut first could leave half a key that no pattern finds. */
export function filterFile(path: string, text: string): FilteredFile {
  const lines = split(text);
  const withheld = secretLines(path, text);
  const clean = split(redact(text, { keepLines: true }).text);
  const changed = new Set(withheld);
  const out = lines.map((was, i) => {
    const now = clean[i] ?? "";
    // A line that lost everything was inside a secret of several lines.
    if (withheld.has(i + 1) || (now === "" && was !== "")) {
      changed.add(i + 1);
      return WITHHELD;
    }
    if (now !== was) changed.add(i + 1);
    return now.length > MAX_LINE_CHARS ? `${now.slice(0, MAX_LINE_CHARS - 1)}…` : now;
  });
  return { lines: out, changed };
}

/** One text that is no file: a title, a name, a message. */
export const filterText = (text: string, max = MAX_LINE_CHARS): string => {
  const clean = redact(text.replace(/[\r\n]+/g, " ")).text;
  if (secretLines("", clean.replaceAll("[REDACTED]", "")).size) return WITHHELD;
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/** A file's or directory's name, or a version: a long one reads as a random token, so only secrets of a known shape go. */
export const filterName = (name: string): string => redact(name.replace(/[\r\n]+/g, " "), { knownOnly: true }).text.slice(0, MAX_LINE_CHARS);

/** A file's last line break ends its last line; it does not begin another. */
function split(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}
