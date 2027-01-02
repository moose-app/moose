import type { Json } from "../store/index.js";

export interface RedactResult {
  text: string;
  /** Number of redactions made, reported in the summary footer. */
  count: number;
}

const MARK = "[REDACTED]";

// A value may be megabytes long, and V8 overflows its stack after some 4 MB of a repeated group, or of `x{n,}` with
// n over 2. Write `x{n}x*`, and repeat a character class only, lazily up to where the value ends.
/** `n` or more of `c`. */
const atLeast = (c: string, n: number) => `${c}{${n}}${c}*`;
/** `n` or more of `c`, up to the first `stop`. */
const until = (c: string, n: number, stop: string) => `(?!${c}{0,${n - 1}}(?:${stop}))${c}{${n}}${c}*?(?=${stop}|(?!${c}))`;

// A whole variable or placeholder, nothing appended and no fallback or literal inside: not a secret.
const REFERENCE = String.raw`(?:\$\{[\w.]+\}|\$\{\w+:?\?[^}\r\n]{0,200}\}|\$\{\{[ \t]*[\w.-]+[ \t]*\}\}|\$\$?\w+|\$\$\{[\w.]+\}|#?\{[\w.]+\}|\$\{[A-Za-z_][\w.]*\((?:[A-Za-z_][\w.]*(?:, ?[A-Za-z_][\w.]*){0,5})?\)\}|\$\$?\((?![^()\r\n]{0,200}(?:\|\||echo\b))[^()"'\r\n]{0,200}\)|\{\{[^{}"'\r\n]{0,200}\}\}|<[A-Za-z_][\w .-]{0,80}>|%(?:\(\w+\))?s)(?![^\s"'\x60,;|&<>)\]}\\])`;
/** Up to a space or quote, less the `\` of an escaped quote. */
const bare = (min: number) => String.raw`${atLeast(String.raw`[^\s"'\x60]`, min)}(?<!\\(?=["']))`;
/**
 * A quoted value up to its quote, also an escaped one (`\"…\"`), else a bare word. The quote before it may close a
 * flag's string (`"--token " + x`), so a value that begins like the rest of an expression must reach its own quote
 * without a space.
 */
function value(min: number): string {
  const quoted = (q: string) => String.raw`(?<=(?<!\\)${q})(?:(?![\s+),])${atLeast(String.raw`[^${q}\r\n]`, min)}|[+),]${atLeast(String.raw`[^${q}\s]`, min - 1)}(?=${q}))`;
  // Inside `\"…\"`: at least `min` characters or escapes, then all but the `\` of the closing quote.
  const escaped = String.raw`(?<=\\")(?=(?:[^"\\\r\n]|\\[^"\r\n]){${min}})[^"\r\n]*(?<=(?<!\\)(?:\\\\)*)`;
  return String.raw`(?:${escaped}|(?<=\\')${atLeast(String.raw`[^'\\\r\n]`, min)}|${quoted('"')}|${quoted("'")}|(?<!["'])(?!-)${bare(Math.max(min, 4))})`;
}
/** Before a word: also a line break or tab written as an escape (`\nCookie:`). */
const ESCAPE = String.raw`(?<=\\[nrt])`;
/** A token's edges: a word boundary, or the \`_\` of Slack italics, which \`\b\` counts as part of the word. */
const START = String.raw`(?:\b|(?<=(?<![A-Za-z0-9])_))`;
const END = String.raw`(?:\b|(?=_(?![A-Za-z0-9])))`;
/** A token shape between those edges. */
const shape = (re: RegExp) => new RegExp(`${START}(?:${re.source})`, re.flags);

const SECRET_TAG = String.raw`(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key)`;
/** An XML tag, with or without a namespace and attributes, which may wrap. Linear: no run crosses a `<`. */
const XML_TAG = String.raw`<((?:[\w.-]{1,60}:)?${SECRET_TAG})(?:(?:\s|\\[nrt])[^<>]*)?(?<!/)>`;

const CURL_FLAG = String.raw`(?:[ \t]|["'],[ \t]*["'])(?:-[A-Za-z]{0,6}[uU]|--(?:proxy-)?user)(?:[ \t]+|=|["'][ \t]*,[ \t]*)`;
/** `uid:gid`, as `docker run -u` takes it, is no password. */
const IDS = String.raw`(?!(?:\\?["'])?\d+(?:\\?["'])?:(?:\\?["'])?\d+(?![^\s"'\x60\\,\]]))`;

/** A quoted user does not begin like the rest of an expression (`"curl -u " + user + ":"`). */
const NOT_CODE = String.raw`(?![ \t),]|\+[^"'\r\n]{0,100}[+ \t]\\?["'])`;

/**
 * `curl -u user:password`, the pair quoted whole or each half by itself; the user may be empty. The text before the
 * flag is not parsed, so a later command's `-u a:b` on the line is taken too. It stops at the next `curl`, to stay
 * linear.
 */
const CURL_USERS = [
  // "user:password"
  ...['"', "'"].map((q) => [String.raw`\\?${q}[^:${q}\r\n]{0,100}:`, q] as const),
  // user:"password", "user":password
  ...['"', "'", ""].map((q) => [String.raw`(?:\\?"${NOT_CODE}(?:[^":\\\r\n]|\\(?!")){0,100}\\?"|\\?'${NOT_CODE}(?:[^':\\\r\n]|\\(?!')){0,100}\\?'|(?:[^\s:"'\\]|\\(?!["'])){0,100}):${q && String.raw`\\?${q}`}`, q] as const),
].map(([user, q]) => {
  // Up to the quote, less the `\` of an escaped one.
  const password = q ? String.raw`${atLeast(String.raw`[^\r\n${q}]`, 3)}(?<!\\(?=${q}))` : bare(3);
  return new RegExp(String.raw`((?:\b|${ESCAPE})curl\b(?:(?!curl\b)(?:[^\r\n]|\\\r?\n)){0,300}?${CURL_FLAG}${IDS}${user})(?!${REFERENCE})${password}`, "g");
});

// A Chinese label for a password, key or token. The value is ASCII; a quote or comma ends it only where the text
// around it goes on, and `<` where a Slack link begins.
const ZH_LABEL = String.raw`(?:密码|口令|密钥|秘钥|令牌)`;
const ZH_CHAR = "[!-~]";
const ZH_STOP = String.raw`["'\x60](?:[,}\])\s]|$)|,["'\s]|\\["'nrt]|<(?:https?:|mailto:|[/#@!])`;
/** Where a sentence goes on: Chinese punctuation, or `.,;:` with no more ASCII after it. */
const ZH_END = String.raw`(?=$|[^!-~]|[.,;:](?![!-~]))`;
/** A braced reference or an ALL_CAPS variable may end a sentence; `$ecret…!` may be a password. */
const ZH_REFERENCE = String.raw`(?:\$\{[\w.]+\}|\$\{\{[ \t]*[\w.-]+[ \t]*\}\}|\{\{[^{}"'\r\n]{0,200}\}\}|#?\{[\w.]+\}|\$[A-Z][A-Z0-9_]*|[A-Z]+_[A-Z_]+)${ZH_END}`;
/** Not a value: a variable or its name, a link, a string concatenation. */
const ZH_SKIP = String.raw`(?!${REFERENCE}|${ZH_REFERENCE}|https?:|["'\x60\\+])`;
/** Without a colon, prose names algorithms and formats (`密钥是AES-256`): only a password's mix of characters counts. */
const mixed = (s: string) => [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9._/:-]/].filter((r) => r.test(s)).length >= 3;

// The pairs of a Cookie or Set-Cookie header: each begins the header, follows `;`, or begins the next array item.
// Attributes, short values, references and code (`f(x)`) stay.
const COOKIE_NAME = String.raw`[\w.[\]!#$%&*+^|~-]+`;
/** Also `http_cookie`, not `sessionCookie`. */
const COOKIE_KEY = String.raw`(?:(?<![A-Za-z0-9])|${ESCAPE})(?:set[-_])?cookie(?:\\?["'])?[ \t]*:[ \t]*`;
const COOKIE_HEADERS = new RegExp(String.raw`(${COOKIE_KEY}(?:\[[ \t]*(?:\r?\n[ \t]*)?)?)`, "i");
// A space may separate only where the name follows it at once: skipping quotes and spaces after each would rescan a run.
function cookiePair(separator: string, space = ""): RegExp {
  return new RegExp(
    String.raw`((?:(?:^|;|["'\x60],${separator})[\s\\"'\x60]*${space})(?!(?:path|domain|expires|max-age|samesite|str|string)=)${COOKIE_NAME}=(?:\\?")?)(?!${REFERENCE})${atLeast(String.raw`[^\s"'\x60,;\\<>()[\]]`, 6)}(?![^\s"'\x60,;\\\]])`,
    "gi",
  );
}
const COOKIE_PAIR = cookiePair("");
/** Set-Cookie headers may be joined by commas. */
const SET_COOKIE_PAIR = cookiePair("|,");
/** Go prints a header's values as `[a b]`. */
const LISTED_PAIR = cookiePair("|,", String.raw`|[ \t]`);
function redactCookies(first: string, rest: string, mark: (pair: string, prefix: string) => string): string {
  // [before, header, its values, header, …]; the match begins with a header.
  const parts = (first + rest).split(COOKIE_HEADERS);
  for (let i = 2; i < parts.length; i += 2) {
    const header = parts[i - 1]!;
    const values = parts[i]!;
    const pair = /set[-_]cookie/i.test(header) ? SET_COOKIE_PAIR : COOKIE_PAIR;
    const close = values.indexOf("]");
    const listed = header.trimEnd().endsWith("[") && !/^\\?["'\x60]/.test(values);
    const end = !listed ? 0 : close < 0 ? values.length : close;
    parts[i] = values.slice(0, end).replace(LISTED_PAIR, mark) + values.slice(end).replace(pair, mark);
  }
  return parts.join("").slice(first.length);
}

// Where a form below begins: `Cookie:` (not `cookie:opaque`), or curl or redis-cli, also in `$(…)` or by its path.
// After `$(` a name ends at a non-word character; a bare one only where a word does, so `curl@Pw` stays a password.
const COMMAND_PATH = String.raw`(?:[^\s"'\x60,;/=:\\]{0,100}\/){0,20}(?:curl|redis-cli)`;
const WORD_END = String.raw`(?=[\s"'\x60,;]|\\[\\nrt"'\r\n]|(?![\s\S]))`;
const COMMAND = String.raw`(?:(?:\$\(|\x60)${COMMAND_PATH}(?![\w-])|${COMMAND_PATH}(?:\.exe)?${WORD_END})`;
const ANCHOR = String.raw`(?:(?:(?:set|http)[-_]){0,2}cookie:(?:(?![^\s"'\x60,;])|(?=[\w.[\]-]{1,100}[=;]))|${COMMAND})`;
/** The line break of escaped text before an anchor (`\r\nCookie:`). It ends an assigned value. */
const NEXT_ANCHOR = String.raw`(?:\\{1,4}[nrt]){1,2}${ANCHOR}`;
const ASSIGNED = String.raw`[^\s"'\x60,;]`;
/** 6 or more characters, or any that such a line break cuts off. An anchor itself is no value. */
const assignedValue = (c: string) => String.raw`(?!${ANCHOR}|${NEXT_ANCHOR})(?:${c}+?(?=${NEXT_ANCHOR})|${atLeast(c, 6)})`;
/**
 * `<your-api-key>`: a name to fill in. Punctuation or a query's next parameter may follow it; anything else, as in
 * `<a>&b`, is part of a value.
 */
const PLACEHOLDER = String.raw`<[A-Za-z_][\w.-]{0,80}>(?=[.,;:!?*_)\]}|]{0,4}(?:[\s"'\x60]|\\[nrt"']|[^\x00-\x7f]|(?![\s\S]))|&[\w.-]{1,40}=)`;
const assignment = (v: string, skip = "") =>
  new RegExp(
    // A backtick opens inline code; with a `${…}` before it closes, it opens a template literal, which is code.
    String.raw`(?<![A-Za-z0-9])((?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)s?[a-z_-]*)(?:(["']?\s*[:=]\s*(?:["']|\x60(?![^\x60\r\n]*\$\{[^{}\x60\r\n]*\}))?)${skip}${v})?`,
    "gi",
  );
// Slack writes a typed `&`, `<` or `>` as an entity. `knownOnly` reads each as one character, so that its `;` ends no
// value; a raw `<`, `|` or `>` is then a link's own.
const ENTITIES = ["&amp;", "&lt;", "&gt;"];
const readEntities = (s: string) => ENTITIES.reduce((t, e, i) => t.replaceAll(e, String.fromCharCode(i + 1)), s);
const writeEntities = (s: string) => s.replace(/[\x01-\x03]/g, (c) => ENTITIES[c.charCodeAt(0) - 1]!);
/** Just after `?name=` or `&name=`, in a link or a form body. */
const QUERY = String.raw`[?&\x01][\w.%-]{0,80}=`;
const QUERY_CHAR = String.raw`[^\s"'\x60,;&\x01]`;
/** An open Slack link: `<scheme:`. */
const LINK = String.raw`<[a-z][\w+.-]{0,30}:`;
/** Where a Slack link goes on after its URL. `#`, and `|`, `<` or `>` outside a link, may be part of a password. */
const LINK_END = String.raw`\|(?<=${LINK}[^\s<>|]*\|)|>(?<=${LINK}[^<>\r\n]*>)|<(?=https?:|mailto:|[/#@!])`;
// The second part is `assignedValue` that also ends at LINK_END, each scan stopping at the first end to stay linear.
const QUERY_VALUE = String.raw`(?!${ANCHOR}|${NEXT_ANCHOR})(?:${QUERY_CHAR}{1,5}?(?=${NEXT_ANCHOR})|${until(QUERY_CHAR, 6, `${LINK_END}|${NEXT_ANCHOR}`)})`;

// Ordered: specific token shapes first, then generic assignments, then entropy.
// Every pattern must stay linear: a Pod log brings a megabyte at a time. Where the rest of a match is optional
// (`needs`), a failed attempt consumes its run instead of rescanning it from every start inside it.
interface Pattern {
  name: string;
  re: RegExp;
  /** Used instead of `re` with `knownOnly`, on text with its Slack entities read; its links are read again. */
  knownRe?: RegExp;
  /** Used instead of `re` with `placeholders`. */
  placeholderRe?: RegExp;
  replace?: string;
  needs?: number;
  /** Redacts only parts of the match's second group, through `mark`. */
  inside?: (first: string, second: string, mark: (part: string, prefix: string) => string) => string;
  keep?: (value: string) => boolean;
}
const PATTERNS: Pattern[] = [
  // O2's per-turn user token (o2ut.<claims>.<mac>), whole: the claims part alone names the user and org. Also a
  // token cut short (no MAC yet), as a capped log line would leave it.
  { name: "o2-user-token", re: shape(/o2ut\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g) },
  // Without an END the match takes the rest of the text and leaves it: no later BEGIN has one either.
  { name: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----)|[\s\S]*)/g, needs: 1 },
  { name: "aws-access-key", re: shape(new RegExp(`(?:AKIA|ASIA|AGPA|AIDA|AROA)[A-Z0-9]{16}${END}`, "g")) },
  { name: "slack-token", re: shape(new RegExp(`xox[abprso]-[A-Za-z0-9-]{10}[A-Za-z0-9-]*${END}`, "g")) },
  { name: "github-token", re: shape(new RegExp(`(?:gh[pousr]_[A-Za-z0-9]{30}[A-Za-z0-9]*|github_pat_[A-Za-z0-9_]{40}[A-Za-z0-9_]*)${END}`, "g")) },
  { name: "gitlab-token", re: shape(/gl(?:pat|ptt|dt|rt|cbt|soat|ft|imt|agent)-[A-Za-z0-9_-]{20}[A-Za-z0-9_-]*/g) },
  { name: "jwt", re: shape(/eyJ[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*(\.[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8}[A-Za-z0-9_-]*\b)?/g), needs: 1 },
  { name: "bearer", re: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16}[A-Za-z0-9._~+/=-]*/gi, replace: `$1${MARK}` },
  // The next few skip a value that only names a variable or a placeholder: the publish check reads them too.
  { name: "basic-auth", re: /\b(authorization\W{1,8}basic[ \t]+)[A-Za-z0-9+/_-]{6}[A-Za-z0-9+/_-]*={0,2}/gi, replace: `$1${MARK}` },
  {
    // A quoted value runs to its quote; `","` is the next item of an argv array.
    name: "password-flag",
    re: new RegExp(`(--(?:password|passwd|token|secret|api-key)(?:[ \\t]+(?:\\\\?["'])?|=\\\\?["']|["'][ \\t]*,[ \\t]*["']))(?!${REFERENCE}|id=|(?:[a-z_-]{1,40}|[\\w-]{0,40}(?:pass(?:word|wd)?|pwd|secret|token|key)s?)[:=](?![^\\s"']))${value(6)}`, "gi"),
    replace: `$1${MARK}`,
  },
  {
    // `-p<password>` means a password to the MySQL tools only; `-p3306:3306` publishes a port.
    name: "mysql-password",
    re: new RegExp(`\\b((?:mysql(?:dump|admin|check|import|pump|sh)?|mariadb(?:-dump|-admin)?)\\b[^\\r\\n]{0,200}?[ \\t]-p(?!rint[0f]?\\b|rune\\b|arallel\\b)(?:\\\\?["'])?)(?!${REFERENCE}|\\d+:\\d)${value(3)}`, "g"),
    replace: `$1${MARK}`,
  },
  { name: "xml-element", re: new RegExp(`(${XML_TAG})(?!${REFERENCE}|["'][ \\t]*\\+)[^<\\r\\n]+(?=</\\2[ \\t]*>)`, "gi"), replace: `$1${MARK}` },
  {
    // password=..., "api_key": "...", token: ... (keeps the key name so the summary stays useful)
    name: "assignment",
    re: assignment(assignedValue(ASSIGNED)),
    // A query parameter's value ends at `&`, so that the link keeps its other parameters.
    knownRe: assignment(String.raw`(?:(?<=${QUERY})${QUERY_VALUE}|(?<!${QUERY})${assignedValue(ASSIGNED)})`),
    placeholderRe: assignment(assignedValue(ASSIGNED), `(?!${PLACEHOLDER})`),
    replace: `$1$2${MARK}`,
    needs: 2,
  },
  // The scheme is checked backwards from each `://`, not scanned for from every word.
  { name: "url-credentials", re: /(:\/\/(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^\s:@/]*:)[^\s@/]+(?=@)(?:@[^\s/"<>|]*(?=@))?(@)/gi, replace: `$1${MARK}$2` },
  // The forms below come last: one that ran earlier could take a key name, such as `password:`, and leave its value to
  // no other pattern.
  {
    name: "redis-password",
    re: new RegExp(`((?:\\b|${ESCAPE})redis-cli\\b[^\\r\\n]{0,200}?(?:[ \\t]|["'],[ \\t]*["'])(?:-a|--pass)(?:[ \\t]+(?:\\\\?["'])?|["'][ \\t]*,[ \\t]*["']))(?!${REFERENCE})${value(3)}`, "g"),
    replace: `$1${MARK}`,
  },
  ...CURL_USERS.map((re) => ({ name: "curl-user", re, replace: `$1${MARK}` })),
  {
    name: "cookie",
    // To the end of the line, and on through an array printed over several.
    // A first item with no `=` may precede the pairs.
    re: new RegExp(
      String.raw`(${COOKIE_KEY}(?:\[[ \t]*(?:\r?\n[ \t]*)?)?(?:\\?["'\x60])?)(?=(?:${COOKIE_NAME}[ \t]*;[ \t]*){0,10}${COOKIE_NAME}=)([\s\S]*?(?=(?!(?:(?<=,)\r?|(?<=,\r))\n[ \t]*["'])[\r\n]|(?![\s\S])))`,
      "gi",
    ),
    inside: redactCookies,
  },
  {
    name: "chinese-label",
    re: new RegExp(String.raw`(${ZH_LABEL}(?:\\?["'])?[ \t]*(?:[是为][ \t]*)?[:：=＝][ \t]*(?:\\?["'\x60])?)${ZH_SKIP}${until(ZH_CHAR, 6, ZH_STOP)}`, "g"),
    replace: `$1${MARK}`,
  },
  {
    name: "chinese-label",
    re: new RegExp(String.raw`(${ZH_LABEL}[ \t]*[是为][ \t]*(?:\\?["'\x60])?)${ZH_SKIP}(${until(ZH_CHAR, 10, ZH_STOP)})`, "g"),
    replace: `$1${MARK}`,
    keep: (v) => !mixed(v),
  },
  // CDATA may hold `<`. Without its end the match takes the rest of the line and leaves it.
  {
    name: "xml-element",
    re: new RegExp(String.raw`(${XML_TAG}<!\[CDATA\[)(?!${REFERENCE}|["'][ \t]*\+)(?!\]\]>)[^\r\n]+?(?=\]\]>|(?![^\r\n]))(\]\]></\2[ \t]*>)?`, "gi"),
    replace: `$1${MARK}$3`,
    needs: 3,
  },
  // <add key="DbPassword" value="…"/>
  {
    name: "xml-attribute",
    re: new RegExp(
      String.raw`(<[^<>\r\n]{0,200}?\b(?:key|name)=(\\?["'])[\w.:-]{0,60}?${SECRET_TAG}\2[^<>\r\n]{0,100}?\bvalue=(\\?["']))(?!${REFERENCE})${until(String.raw`[^<\r\n]`, 6, String.raw`\3`)}(?=\3)`,
      "gi",
    ),
    replace: `$1${MARK}`,
  },
];

function entropy(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) h -= (n / s.length) * Math.log2(n / s.length);
  return h;
}

/** Long mixed-class tokens with high entropy (random keys). Hashes and plain words stay. */
function looksRandom(tok: string): boolean {
  if (tok.length < 32) return false;
  if (/^[0-9a-f]+$/i.test(tok)) return false; // git/sha hex digests are not secrets
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((r) => r.test(tok)).length;
  return classes >= 2 && entropy(tok) >= 4.2;
}

// An O2 alert's key in `triggers` and alert lists, `<alert name>/<alert id>`, reads as one long mixed token. It is
// kept only when it is one for sure, since a random secret can have the same shape: the id must decode as a KSUID
// (base62 of 20 bytes, the first 4 a timestamp) made between 2020 and now, and the name must read as words. The
// token is what the scan below sees, after the characters it stops at: for `[site]_Rule/<id>` or a name with
// non-ASCII words before `·`, that is `_Rule/<id>` and the ASCII part.
const ALERT_KEY = /^([A-Za-z0-9_.-]+)\/([0-9A-Za-z]{27})$/;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const KSUID_EPOCH = 1_400_000_000;
const KSUID_MIN_TIME = Date.UTC(2020, 0, 1) / 1000;

function isKsuid(id: string): boolean {
  let v = 0n;
  for (const ch of id) v = v * 62n + BigInt(BASE62.indexOf(ch));
  if (v >= 1n << 160n) return false;
  const t = Number(v >> 128n) + KSUID_EPOCH;
  return t >= KSUID_MIN_TIME && t <= Date.now() / 1000 + 86_400;
}

/**
 * Whether a rule name reads as words: at least `share` of its characters (separators aside) are in letter or digit runs
 * of 3 or more (`Node`, `CRUD`, `http`, `404`), or in hex segments of 8 or more. Random base62 has few runs that
 * long; long CamelCase names such as `NodePoolCRUDLatencyBudgetFastBurn` pass, though their entropy is high.
 */
function readsAsWords(name: string, share = 0.7): boolean {
  const segs = name.split(/[-_.]+/).filter(Boolean);
  const total = segs.reduce((n, s) => n + s.length, 0);
  let words = 0;
  for (const seg of segs) {
    if (/^[0-9a-f]{8}[0-9a-f]*$/i.test(seg)) words += seg.length;
    else for (const run of seg.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g) ?? []) if (run.length >= 3) words += run.length;
  }
  return total > 0 && words >= share * total;
}

function isAlertKey(tok: string): boolean {
  const m = ALERT_KEY.exec(tok);
  return !!m && isKsuid(m[2]!) && readsAsWords(m[1]!);
}

/**
 * `text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>,;]+|[A-Za-z0-9+/_=-]{32,}/gi, …)` in linear time: that regex
 * scans for a `://` from every word. Here the URLs are found from their `://` and their scheme walked backwards.
 * Every scan only moves forward, whatever tokens overlap.
 */
function replaceUrlsAndTokens(text: string, urlRest: RegExp, replace: (match: string, isUrl: boolean) => string): string {
  const separator = /:\/\/(?=[^\s"'`<>,;])/g;
  const token = /[A-Za-z0-9+/_=-]{32}[A-Za-z0-9+/_=-]*/g;
  const tokenFrom = (i: number) => ((token.lastIndex = i), token.exec(text));
  /** The first place in [from, to) where a scheme can begin: a letter at a word boundary; -1 when none. */
  const schemeStart = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (/[a-z]/i.test(text[i]!) && !/\w/.test(text[i - 1] ?? "")) return i;
    return -1;
  };
  /** The first URL whose `://` is at or after `from`, starting no earlier than that. */
  const urlFrom = (from: number) => {
    separator.lastIndex = from;
    for (let s = separator.exec(text); s; s = separator.exec(text)) {
      let run = s.index;
      while (run > from && /[a-z0-9+.-]/i.test(text[run - 1]!)) run--;
      const start = schemeStart(run, s.index);
      if (start >= 0) return { start, separator: s.index };
    }
    return null;
  };

  let out = "";
  let pos = 0;
  let url = urlFrom(0);
  let tok = tokenFrom(0);
  for (;;) {
    // What an earlier match ran into is searched for again from where that match ended. A URL whose scheme it ran
    // into starts at the scheme's next possible letter, searched for from there on only.
    if (url && url.start < pos) {
      const start = schemeStart(pos, url.separator);
      url = start >= 0 ? { start, separator: url.separator } : urlFrom(Math.max(pos, url.separator + 1));
    }
    if (tok && tok.index < pos) tok = tokenFrom(pos);
    const isUrl = !!url && (!tok || url.start <= tok.index);
    const start = isUrl ? url!.start : tok?.index;
    if (start === undefined) return out + text.slice(pos);
    let end: number;
    if (isUrl) {
      // Only now: a URL's end can be far off, and one that a token overtakes is never matched.
      urlRest.lastIndex = url!.separator;
      urlRest.exec(text);
      end = urlRest.lastIndex;
    } else end = start + tok![0].length;
    out += text.slice(pos, start) + replace(text.slice(start, end), isUrl);
    pos = end;
  }
}

/** A URL from its `://` on. */
const URL_REST = /:\/\/[^\s"'`<>,;]+/y;
/** In Slack's escaped text too, where `&` is written `&amp;`. */
const ESCAPED_URL_REST = /:\/\/(?!;)[^\s"'`<>,]+?(?=(?<!&amp);|[\s"'`<>,]|$)/y;

/** Every text in a JSON value redacted. One that is only a secret by the name it stands under goes whole. */
export function redactJson(v: Json, name?: string): Json {
  if (typeof v === "string") {
    const { text } = redact(v);
    return text === v && name !== undefined && redact(`${name}: ${v}`).count > 0 ? MARK : text;
  }
  if (Array.isArray(v)) return v.map((x) => redactJson(x, name));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactJson(x, k)]));
  return v;
}

/**
 * `keepUrls` leaves http(s) URLs out of the random-token scan, for text whose links must still open (encoded queries,
 * document ids). The patterns of known secrets apply to them all the same. `names` is for a rule's name or expression:
 * a long token without digits that reads as words, such as `NodePoolCRUDLatencyBudgetFastBurn`, stays. `knownOnly`
 * removes secrets of a known shape alone, for text that code parses; a model gets it redacted again, without.
 * `keepLines` leaves as many lines as there were, for a file whose lines are numbered: a secret of several lines is
 * followed by the line breaks it had. `placeholders` keeps `key=<name>`, for an answer that shows what to fill in.
 */
export function redact(input: string, o: { keepUrls?: boolean; names?: boolean; knownOnly?: boolean; placeholders?: boolean; keepLines?: boolean; onMatch?: (pattern: string) => void } = {}): RedactResult {
  let count = 0;
  let text = input;
  const breaks = (s: string) => s.split("\n").length;
  const kept = (was: string, now: string) => (o.keepLines ? now + "\n".repeat(Math.max(0, breaks(was) - breaks(now))) : now);
  const found = (name: string) => {
    count++;
    o.onMatch?.(name);
  };
  for (const p of PATTERNS) {
    const known = o.knownOnly ? p.knownRe : undefined;
    if (known) text = readEntities(text);
    const re = known ?? ((o.placeholders && p.placeholderRe) || p.re);
    text = text.replace(re, (...args) => {
      if ((p.needs !== undefined && args[p.needs] === undefined) || p.keep?.(String(args[2]))) return String(args[0]);
      const was = String(args[0]);
      if (p.inside) return kept(was, String(args[1]) + p.inside(String(args[1]), String(args[2]), (_, prefix) => (found(p.name), prefix + MARK)));
      found(p.name);
      if (!p.replace) return kept(was, MARK);
      // expand $1/$2 manually so the replacement can keep captured prefixes
      return kept(was, p.replace.replace(/\$(\d)/g, (_, i) => String(args[Number(i)] ?? "")));
    });
    if (known) text = writeEntities(text);
  }
  if (o.knownOnly) return { text, count };
  const random = (tok: string) => {
    if (tok === MARK || isAlertKey(tok) || !looksRandom(tok) || (o.names && !/\d/.test(tok) && readsAsWords(tok, 0.85))) return tok;
    count++;
    o.onMatch?.("random-token");
    return MARK;
  };
  // `/` belongs to base64 keys, but in a URL's path it joins the port and path into one long mixed token
  // (`5080/api/<org>/_search`) that reads as random: there, each path segment is judged alone. Only the path: a URL
  // ends at `,` or `;` (a CSV row goes on with other fields), and its query is judged like any other text.
  text = replaceUrlsAndTokens(text, o.keepUrls ? ESCAPED_URL_REST : URL_REST, (m, isUrl) => {
    if (!isUrl) return random(m);
    if (o.keepUrls && /^https?:/i.test(m)) {
      // Slack's `<url|label>`: the label is ordinary text.
      const bar = m.indexOf("|");
      return bar < 0 ? m : m.slice(0, bar) + m.slice(bar).replace(/[A-Za-z0-9+/_=-]{32}[A-Za-z0-9+/_=-]*/g, random);
    }
    const q = m.search(/[?#]/);
    const [path, rest] = q < 0 ? [m, ""] : [m.slice(0, q), m.slice(q)];
    return path.replace(/[A-Za-z0-9+_=-]{32}[A-Za-z0-9+_=-]*/g, random) + rest.replace(/[A-Za-z0-9+/_=-]{32}[A-Za-z0-9+/_=-]*/g, random);
  });
  return { text, count };
}
