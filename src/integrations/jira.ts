import { redact } from "./redact.js";

// Jira REST client: search, create an issue, comment. Code calls it, never the model: ticket-create after a person
// clicked Create, src/tickets/ and the reply outbox for whoever wrote a row there.

export interface JiraIssueRef {
  /** Of an issue just created or found by its label. */
  id?: string;
  key: string;
  summary: string;
  status: string;
  url: string;
}

export interface NewIssue {
  project: string;
  /** Issue type name exactly as Jira spells it. */
  type: string;
  summary: string;
  /** Simple Markdown that a person approved (headings, bullets, numbered lists, fenced code, inline code, links), or parts. */
  description: string | JiraPart[];
  labels: string[];
}

/**
 * A piece of a text that nobody approved. `md`: Moose's own words, in that simple Markdown. `text`: anyone else's (a
 * model, an alert's name), shown as it is: no markup, mention or link of it works. Each is redacted by itself, so do
 * not split a text in two.
 */
export type JiraPart = { md: string } | { text: string };

export interface JiraComment {
  id: string;
  /** As `me` names an account. */
  author: string;
  /** Its last line or block, as plain text. */
  end: string;
}

export interface JiraState {
  project: string;
  done: boolean;
  resolution?: string;
  resolvedAt?: Date;
}

export interface JiraClient {
  /** Tickets of `project` that are not done and mention these words, best match first. */
  findOpen(project: string, words: string, limit: number): Promise<JiraIssueRef[]>;
  create(issue: NewIssue): Promise<JiraIssueRef>;
}

/** What writes without a click need beyond ticket-create. */
export interface JiraApi extends JiraClient {
  /** The oldest issue with this label that this account created. Jira's index lags: undefined is no proof that there is none. */
  findByLabel(label: string): Promise<JiraIssueRef | undefined>;
  /** An issue as it is now; undefined when Jira says there is none, which is also what it says of one not visible. */
  issue(issueId: string): Promise<JiraState | undefined>;
  /** This account. */
  me(): Promise<string>;
  /** A page of an issue's comments, oldest first, and where the next one starts. */
  comments(issueId: string, startAt: number): Promise<{ comments: JiraComment[]; next?: number }>;
  /** Adds a comment that ends in the line `end`; returns its id. */
  comment(issueId: string, parts: JiraPart[], end: string): Promise<string>;
}

export class JiraError extends Error {
  constructor(
    message: string,
    /** Undefined when Jira did not answer, or not as Jira does. */
    readonly status?: number,
    /** `notSent`: there was no connection, so nothing happened. */
    private more: { retryAfterMs?: number; notSent?: boolean } = {},
  ) {
    super(message);
    this.name = "JiraError";
  }

  get retryAfterMs(): number | undefined {
    return this.more.retryAfterMs;
  }

  /** What a write came to. `later`: not done, try again. `refused`: not done, and will not be. `lost`: may be done. */
  get outcome(): "later" | "refused" | "lost" {
    // 401: a token being rotated.
    if (this.more.notSent || this.status === 429 || this.status === 401) return "later";
    // 408: a proxy gave up waiting for Jira.
    return this.status !== undefined && this.status >= 400 && this.status < 500 && this.status !== 408 ? "refused" : "lost";
  }
}

/** Failures before a request leaves: no connection, or a certificate that is not trusted. */
const NOT_SENT = new Set([
  ...["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"],
  ...["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"],
  ...["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "ERR_TLS_CERT_ALTNAME_INVALID"],
]);
/** The longest wait taken from an answer. */
const MAX_RETRY_AFTER_SEC = 86_400;

export interface JiraSettings {
  baseUrl: string;
  flavor: "cloud" | "datacenter";
  /** Cloud: the account's email (Basic auth with the API token). */
  email?: string;
  token: string;
  timeoutMs?: number;
}

type Adf = { type: string; [k: string]: unknown };

const INLINE = /(`[^`]+`)|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;

/** Inline Markdown (code spans, links) as ADF text nodes. */
function adfInline(text: string): Adf[] {
  // Jira rejects a text node with no text.
  if (!text.trim()) return [];
  const out: Adf[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push({ type: "text", text: text.slice(last, m.index) });
    if (m[1]) out.push({ type: "text", text: m[1].slice(1, -1), marks: [{ type: "code" }] });
    else out.push({ type: "text", text: m[2]!, marks: [{ type: "link", attrs: { href: m[3] } }] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ type: "text", text: text.slice(last) });
  return out.length ? out : [{ type: "text", text }];
}

/** The small Markdown subset the ticket templates use, as an ADF document (Jira Cloud's REST v3). */
export function markdownToAdf(md: string): Adf {
  const content: Adf[] = [];
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  let list: { kind: "bulletList" | "orderedList"; items: Adf[] } | undefined;
  const flush = () => {
    if (list) content.push({ type: list.kind, content: list.items });
    list = undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^```/.test(l)) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !/^```/.test(lines[i]!)) code.push(lines[i]!);
      content.push({ type: "codeBlock", content: code.length ? [{ type: "text", text: code.join("\n") }] : [] });
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(l);
    const b = /^\s*[-*]\s+(.*)$/.exec(l);
    const n = /^\s*\d+[.)]\s+(.*)$/.exec(l);
    if ((h && !h[2]!.trim()) || (b ?? n)?.[1]?.trim() === "") {
      // An empty heading or bullet says nothing and would be an invalid node.
      flush();
    } else if (h) {
      flush();
      content.push({ type: "heading", attrs: { level: h[1]!.length }, content: adfInline(h[2]!) });
    } else if (b || n) {
      const kind = b ? "bulletList" : "orderedList";
      if (list && list.kind !== kind) flush();
      list ??= { kind, items: [] };
      list.items.push({ type: "listItem", content: [{ type: "paragraph", content: adfInline((b ?? n)![1]!) }] });
    } else if (l.trim()) {
      flush();
      content.push({ type: "paragraph", content: adfInline(l.trim()) });
    } else flush();
  }
  flush();
  return { type: "doc", version: 1, content: content.length ? content : [{ type: "paragraph", content: [] }] };
}

/** The same subset as Jira wiki markup (Data Center's REST v2). */
export function markdownToWiki(md: string): string {
  const out: string[] = [];
  let inCode = false;
  for (const l of md.replace(/\r\n/g, "\n").split("\n")) {
    if (/^```/.test(l)) {
      out.push("{code}");
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      out.push(l);
      continue;
    }
    out.push(
      l
        .replace(/^(#{1,6})\s+/, (_, h: string) => `h${h.length}. `)
        .replace(/^\s*[-*]\s+/, "* ")
        .replace(/^\s*\d+[.)]\s+/, "# ")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "[$1|$2]")
        .replace(/`([^`]+)`/g, "{{$1}}"),
    );
  }
  return out.join("\n");
}

/** Below Jira's default limit of 32,767 characters for a description or comment. */
const MAX_CHARS = 30_000;
const CUT = "… (cut: too long for Jira)";

/** Redacted, and without the control characters Jira or PostgreSQL refuses. Doing it again changes nothing. */
export const safeText = (s: string, o: { keepUrls?: boolean } = {}) =>
  redact(s.replace(/\r\n?/g, "\n"), o)
    .text.replace(/\p{Surrogate}/gu, "\ufffd")
    .replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "\ufffd");

export const safeParts = (parts: JiraPart[]): JiraPart[] => parts.map((p) => ("md" in p ? { md: safeText(p.md, { keepUrls: true }) } : { text: safeText(p.text) }));

/**
 * Text that Jira's wiki renderer shows as it is. Character references instead of backslashes: the renderer leaves some
 * emoticons working after one, and a mention is looked for in the source text.
 */
const wikiPlain = (text: string) =>
  text
    .replace(/[!#&()*+\-:<>?@[\\\]^_{|}~]/g, (c) => `&#${c.charCodeAt(0)};`)
    .replace(/^([^\S\n]*(?:h[1-6]|bq|fn\d*))\./gim, "$1&#46;")
    .replace(/\bwww\./gi, (w) => `${w.slice(0, 3)}&#46;`);

/** Text as ADF, where only marks and nodes have a meaning. */
const adfPlain = (text: string): Adf[] =>
  text
    .split(/\n{2,}/)
    .filter((p) => p.trim())
    .map((p) => ({
      type: "paragraph",
      content: p.split("\n").flatMap((l, i) => [...(i ? [{ type: "hardBreak" }] : []), ...(l.trim() ? [{ type: "text", text: l }] : [])]),
    }));

/** The parts, with other people's text cut where all of it is too long: Moose's own words stay. */
function fit(parts: JiraPart[], size: (text: string) => number): JiraPart[] {
  let room = MAX_CHARS - parts.reduce((n, p) => n + ("md" in p ? p.md.length : CUT.length), 0);
  return parts.map((p) => {
    if ("md" in p) return p;
    let kept = "";
    for (const c of p.text) {
      room -= size(c);
      if (room < 0) return ((room = 0), { text: kept + CUT });
      kept += c;
    }
    return p;
  });
}

const partsToAdf = (parts: JiraPart[], end?: string): Adf => ({
  type: "doc",
  version: 1,
  content: [...fit(safeParts(parts), (c) => c.length).flatMap((p) => ("md" in p ? (markdownToAdf(p.md).content as Adf[]) : adfPlain(p.text))), ...(end ? adfPlain(end) : [])],
});

const partsToWiki = (parts: JiraPart[], end?: string): string =>
  [...fit(safeParts(parts), (c) => (c === "." ? 5 : wikiPlain(c).length)).map((p) => ("md" in p ? markdownToWiki(p.md) : wikiPlain(p.text))), ...(end ? [end] : [])].join("\n\n");

const adfText = (n: Adf | undefined): string => (n ? `${typeof n.text === "string" ? n.text : ""}${((n.content as Adf[] | undefined) ?? []).map(adfText).join("")}` : "");

/** The last line of a comment's body, as `end` was given. */
function endOf(body: unknown): string {
  if (typeof body === "string") return body.trimEnd().split("\n").at(-1)!;
  return adfText((body as Adf | null)?.content instanceof Array ? ((body as Adf).content as Adf[]).at(-1) : undefined).trim();
}

/** A phrase safe inside a JQL string literal: no quotes, backslashes or JQL text-search operators. */
export function jqlText(words: string): string {
  return words
    .replace(/[\\"'+\-&|!(){}[\]^~*?:/]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

interface User {
  accountId?: string;
  name?: string;
}

export class HttpJiraClient implements JiraApi {
  private base: string;
  private api: string;
  private auth: string;

  constructor(
    private s: JiraSettings,
    private fetchImpl: typeof fetch = fetch,
  ) {
    this.base = s.baseUrl.replace(/\/+$/, "");
    this.api = `${this.base}/rest/api/${s.flavor === "cloud" ? 3 : 2}`;
    this.auth = s.flavor === "cloud" ? `Basic ${Buffer.from(`${s.email ?? ""}:${s.token}`).toString("base64")}` : `Bearer ${s.token}`;
  }

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: { Authorization: this.auth, Accept: "application/json", ...(body !== undefined && { "Content-Type": "application/json" }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.s.timeoutMs ?? 15_000),
      });
      text = await res.text();
    } catch (err) {
      const code = ((err as Error).cause as { code?: string } | undefined)?.code;
      throw new JiraError(this.clean(`Jira is unreachable: ${(err as Error).message}${code ? ` (${code})` : ""}`), undefined, { notSent: NOT_SENT.has(code ?? "") });
    }
    if (!res.ok) {
      // Jira's field errors name what it refused (a label, an issue type).
      // Cleaned before it is cut: half a credential is not recognized.
      let detail = this.clean(text.slice(0, 10_000)).slice(0, 300);
      try {
        const j = JSON.parse(text) as { errorMessages?: string[]; errors?: Record<string, string> };
        detail = [...(j.errorMessages ?? []), ...Object.entries(j.errors ?? {}).map(([k, v]) => `${k}: ${v}`)].join("; ") || detail;
      } catch {
        /* not JSON */
      }
      const after = Number(res.headers.get("retry-after"));
      throw new JiraError(this.clean(`Jira answered ${res.status}: ${detail}`), res.status, after > 0 ? { retryAfterMs: Math.min(after, MAX_RETRY_AFTER_SEC) * 1000 } : {});
    }
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      throw new JiraError("the answer is not Jira's");
    }
  }

  /** An error's text without the credentials, which a proxy may echo and `fetch` names in a header it refuses. */
  private clean(message: string): string {
    const secrets = [this.auth.replace(/^\w+ /, ""), this.s.token].filter(Boolean);
    return redact(secrets.reduce((m, s) => m.replaceAll(s, "[REDACTED]"), message)).text;
  }

  private user(u: User | undefined): string {
    return (this.s.flavor === "cloud" ? u?.accountId : u?.name) ?? "";
  }

  private ref(i: { key: string; fields?: { summary?: string; status?: { name?: string } } }): JiraIssueRef {
    return { key: i.key, summary: i.fields?.summary ?? "", status: i.fields?.status?.name ?? "", url: `${this.base}/browse/${i.key}` };
  }

  async findOpen(project: string, words: string, limit: number): Promise<JiraIssueRef[]> {
    const text = jqlText(words);
    if (!text || limit <= 0) return [];
    const jql = `project = "${project}" AND statusCategory != Done AND text ~ "${text}" ORDER BY updated DESC`;
    const q = `jql=${encodeURIComponent(jql)}&fields=summary,status&maxResults=${limit}`;
    // Cloud retired /search (removed from v3); /search/jql replaces it.
    const r = (await this.call("GET", `${this.s.flavor === "cloud" ? "/search/jql" : "/search"}?${q}`)) as { issues?: Parameters<HttpJiraClient["ref"]>[0][] };
    return (r.issues ?? []).map((i) => this.ref(i));
  }

  async create(issue: NewIssue): Promise<JiraIssueRef> {
    const r = (await this.call("POST", "/issue", {
      fields: {
        project: { key: issue.project },
        issuetype: { name: issue.type },
        summary: issue.summary,
        description: this.text(issue.description),
        ...(issue.labels.length && { labels: issue.labels }),
      },
    })) as { id?: string; key?: string };
    if (!r.key) throw new JiraError("Jira's answer names no issue");
    return { ...(r.id && { id: r.id }), key: r.key, summary: issue.summary, status: "", url: `${this.base}/browse/${r.key}` };
  }

  private text(t: string | JiraPart[], end?: string): Adf | string {
    const cloud = this.s.flavor === "cloud";
    if (typeof t === "string") return cloud ? markdownToAdf(t) : markdownToWiki(t);
    return cloud ? partsToAdf(t, end) : partsToWiki(t, end);
  }

  async findByLabel(label: string): Promise<JiraIssueRef | undefined> {
    // Not by project: an automation rule may have moved it. By creator: a clone keeps the labels.
    const jql = `labels = "${label}" AND creator = currentUser() ORDER BY created ASC`;
    const q = `jql=${encodeURIComponent(jql)}&fields=summary,status&maxResults=1`;
    const r = (await this.call("GET", `${this.s.flavor === "cloud" ? "/search/jql" : "/search"}?${q}`)) as { issues?: (Parameters<HttpJiraClient["ref"]>[0] & { id: string })[] };
    // Another service's answer must not pass for "none".
    if (!Array.isArray(r.issues)) throw new JiraError("Jira's answer lists no issues");
    const i = r.issues[0];
    return i && { id: i.id, ...this.ref(i) };
  }

  async issue(issueId: string): Promise<JiraState | undefined> {
    let r: { fields?: { project?: { key?: string }; status?: { statusCategory?: { key?: string } }; resolution?: { name?: string } | null; resolutiondate?: string | null } };
    try {
      r = (await this.call("GET", `/issue/${encodeURIComponent(issueId)}?fields=project,status,resolution,resolutiondate`)) as typeof r;
    } catch (err) {
      if (err instanceof JiraError && err.status === 404) return undefined;
      // 403: an issue this account may not see. A proxy, an allowlist or a CAPTCHA answers it to every request, and then
      // `me` throws too.
      if (err instanceof JiraError && err.status === 403) {
        await this.me();
        return;
      }
      throw err;
    }
    const f = r.fields;
    const category = f?.status?.statusCategory?.key;
    // Another service's answer must not pass for an open or a closed issue.
    if (!f?.project?.key || !category) throw new JiraError("Jira's answer describes no issue");
    return {
      project: f.project.key,
      done: category === "done",
      ...(f.resolution?.name && { resolution: f.resolution.name }),
      ...(f.resolutiondate && { resolvedAt: new Date(f.resolutiondate) }),
    };
  }

  async me(): Promise<string> {
    const me = this.user((await this.call("GET", "/myself")) as User);
    if (!me) throw new JiraError("Jira's answer names no account");
    return me;
  }

  async comments(issueId: string, startAt: number): Promise<{ comments: JiraComment[]; next?: number }> {
    const path = `/issue/${encodeURIComponent(issueId)}/comment?startAt=${startAt}&maxResults=100`;
    const r = (await this.call("GET", path)) as { total?: number; comments?: { id: string; author?: User; body?: unknown }[] };
    if (!Array.isArray(r.comments)) throw new JiraError("Jira's answer lists no comments");
    const next = startAt + r.comments.length;
    return {
      comments: r.comments.map((c) => ({ id: c.id, author: this.user(c.author), end: endOf(c.body) })),
      ...(r.comments.length > 0 && next < (r.total ?? Infinity) && { next }),
    };
  }

  async comment(issueId: string, parts: JiraPart[], end: string): Promise<string> {
    const r = (await this.call("POST", `/issue/${encodeURIComponent(issueId)}/comment`, { body: this.text(parts, end) })) as { id?: string };
    if (!r.id) throw new JiraError("Jira's answer names no comment");
    return r.id;
  }
}
