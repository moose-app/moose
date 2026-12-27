// Keeps text copied from API or MCP results out of what the model writes for channels with a wider audience than the
// data (docs/design/024-api-operations.md §3, `quoteToolText: false`). Both sides are compared without what pasting
// changes; every step takes time linear in the texts, because it runs in the process that serves everybody.

/** The shortest copied stretch that is removed, in characters as written. */
export const QUOTE_CHARS = 40;
export const QUOTE_MARK = "[text removed]";

/** Compared characters that prove a copy: half of QUOTE_CHARS, for text that is half spaces and quotes. */
const WINDOW = 20;
/** Letters and digits a stretch needs besides links and long names: `Pod: <its name>` and a table's border stay. */
const MIN_WORDS_CHARS = 12;

/** Not compared: spaces, quotes, Markdown's emphasis, and characters that show nothing. */
const IGNORED = /[\s*_`~"'\\\u201c\u201d\u2018\u2019\p{Default_Ignorable_Code_Point}]/u;
const IGNORED_ALL = new RegExp(IGNORED.source, "gu");
/** A quote's or a list item's marker, so that a log line split over items is still one. */
const LINE_MARKERS = /^[ \t]*(?:(?:[>•-]|\d{1,3}\.)[ \t]+|>)+/gm;
/** As JSON writes them, once or more: a result can hold JSON as text. Tried once per run of backslashes, not per one. */
const JSON_ESCAPE = /(?<!\\)\\+(?:u([0-9a-f]{4})|([^\\]))/gi;
/** A link with its label, when the label is too short to be a quote; else its URL alone. */
const LINKS = /\[[^\]\n]{1,39}\]\(https?:\/\/[^)\s]{1,2000}\)|<https?:\/\/[^>|\s]{1,2000}(?:\|[^>\n]{0,39})?>|https?:\/\/[^\s<>()[\]|"'`]+/gi;
/** A Pod, a stream, a host: without its name an answer cannot say what it is about. */
const NAMES = /[a-z0-9._:/-]{20,100}(?![a-z0-9._:/-])/gi;
const LETTER = /[\p{L}\p{N}]/u;
const ASCII_WORD = /[a-z0-9]/i;
const EDGE = /[\s:,;`"'*_]/;

const unmarked = (s: string) => s.replace(LINE_MARKERS, (m) => " ".repeat(m.length));

/** A source as it is compared. */
const sourceText = (s: string): string =>
  unmarked(s.replace(JSON_ESCAPE, (_, hex: string | undefined, c: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : (({ n: "\n", r: "\n", t: " ", b: " ", f: " " }) as Record<string, string>)[c] ?? c)))
    .replace(IGNORED_ALL, "")
    .toLowerCase();

/** The answer as it is compared, and where each compared character stands in it. */
function answerText(text: string): { s: string; at: number[] } {
  let s = "";
  const at: number[] = [];
  let i = 0;
  for (const c of unmarked(text)) {
    if (!IGNORED.test(c)) {
      const low = c.toLowerCase();
      s += low;
      // Both halves of a surrogate pair stand at its start: it is never cut in two.
      for (let k = 0; k < low.length; k++) at.push(i);
    }
    i += c.length;
  }
  return { s, at };
}

/** For each character of `s`: whether it lies in WINDOW characters that one of `sources` has too. */
function copiedFrom(s: string, sources: readonly string[]): Uint8Array {
  const out = new Uint8Array(s.length);
  const wanted = new Set<string>();
  for (let i = 0; i + WINDOW <= s.length; i++) wanted.add(s.slice(i, i + WINDOW));
  const found = new Set<string>();
  for (const raw of sources) {
    const source = sourceText(raw);
    for (let i = 0; i + WINDOW <= source.length; i++) {
      const w = source.slice(i, i + WINDOW);
      if (wanted.has(w)) found.add(w);
    }
  }
  let until = 0;
  for (let i = 0; i < s.length; i++) {
    if (found.has(s.slice(i, i + WINDOW))) until = i + WINDOW;
    if (i < until) out[i] = 1;
  }
  return out;
}

/** For each character of `text`: whether it lies in a match of `re`. */
function matched(text: string, re: RegExp, ok: (m: string) => boolean = () => true): Uint8Array {
  const out = new Uint8Array(text.length);
  for (const m of text.matchAll(re)) if (ok(m[0])) out.fill(1, m.index, m.index + m[0].length);
  return out;
}

/**
 * `text` without the stretches of QUOTE_CHARS or more that were copied from `sources`. Links, single long names and
 * what `keep` has (the thread's own words) stay, and do not count towards a stretch's length.
 */
export function removeQuoted(text: string, sources: readonly string[], keep: readonly string[] = []): string {
  if (!text || !sources.length) return text;
  const { s, at } = answerText(text);
  const copied = copiedFrom(s, sources);
  if (!copied.includes(1)) return text;
  const kept = copiedFrom(s, keep);
  const link = matched(text, LINKS);
  const name = matched(text, NAMES, (m) => /[a-z0-9][._:/-]+[a-z0-9]/i.test(m));
  const width = (k: number) => (text.codePointAt(at[k]!)! > 0xffff ? 2 : 1);

  const cuts: { start: number; end: number }[] = [];
  for (let k = 0; k < s.length; k++) {
    if (!copied[k]) continue;
    // One copied stretch, in the pieces that links and the thread's words leave of it.
    const pieces: { start: number; end: number }[] = [];
    let open = false;
    let words = 0;
    for (; k < s.length && copied[k]; k++) {
      const i = at[k]!;
      if (kept[k] || link[i]) {
        open = false;
        continue;
      }
      if (!name[i] && LETTER.test(String.fromCodePoint(text.codePointAt(i)!))) words++;
      if (open) pieces.at(-1)!.end = i + width(k);
      else pieces.push({ start: i, end: i + width(k) });
      open = true;
    }
    const length = pieces.reduce((n, p) => n + p.end - p.start, 0);
    if (length >= QUOTE_CHARS && words >= MIN_WORDS_CHARS) cuts.push(...pieces);
  }

  let out = "";
  let pos = 0;
  for (let { start, end } of cuts) {
    // No half words, and no lost punctuation around it.
    while (start > pos && ASCII_WORD.test(text[start]!) && ASCII_WORD.test(text[start - 1]!)) start--;
    while (end < text.length && ASCII_WORD.test(text[end - 1]!) && ASCII_WORD.test(text[end]!)) end++;
    while (start < end && EDGE.test(text[start]!)) start++;
    while (end > start && EDGE.test(text[end - 1]!)) end--;
    if (end <= Math.max(start, pos)) continue;
    out += text.slice(pos, start) + QUOTE_MARK;
    pos = end;
  }
  return out + text.slice(pos);
}
