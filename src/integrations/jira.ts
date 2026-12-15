// Jira REST client for ticket-create: search for open duplicates, create one issue. Code calls it, never the model,
// and only after a person clicked Create.

export interface JiraIssueRef {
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
  /** Simple Markdown: headings, bullets, numbered lists, fenced code, inline code, links. */
  description: string;
  labels: string[];
}

export interface JiraClient {
  /** Tickets of `project` that are not done and mention these words, best match first. */
  findOpen(project: string, words: string, limit: number): Promise<JiraIssueRef[]>;
  create(issue: NewIssue): Promise<JiraIssueRef>;
}

export class JiraError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "JiraError";
  }
}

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

/** A phrase safe inside a JQL string literal: no quotes, backslashes or JQL text-search operators. */
export function jqlText(words: string): string {
  return words
    .replace(/[\\"'+\-&|!(){}[\]^~*?:/]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

export class HttpJiraClient implements JiraClient {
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
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: { Authorization: this.auth, Accept: "application/json", ...(body !== undefined && { "Content-Type": "application/json" }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.s.timeoutMs ?? 15_000),
      });
    } catch (err) {
      throw new JiraError(`Jira is unreachable: ${(err as Error).message}`);
    }
    const text = await res.text();
    if (!res.ok) {
      // Jira's field errors name what it refused (a label, an issue type); the token is never in a response.
      let detail = text.slice(0, 300);
      try {
        const j = JSON.parse(text) as { errorMessages?: string[]; errors?: Record<string, string> };
        detail = [...(j.errorMessages ?? []), ...Object.entries(j.errors ?? {}).map(([k, v]) => `${k}: ${v}`)].join("; ") || detail;
      } catch {
        /* not JSON */
      }
      throw new JiraError(`Jira answered ${res.status}: ${detail}`, res.status);
    }
    return text ? JSON.parse(text) : {};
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
        description: this.s.flavor === "cloud" ? markdownToAdf(issue.description) : markdownToWiki(issue.description),
        ...(issue.labels.length && { labels: issue.labels }),
      },
    })) as { key: string };
    return { key: r.key, summary: issue.summary, status: "", url: `${this.base}/browse/${r.key}` };
  }
}
