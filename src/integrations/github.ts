import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import type { GithubDiffLines } from "./diff-lines.js";
import { ForgeError } from "./forge-error.js";
import type { GitlabDiff, GitlabDiscussion, GitlabMergeRequest, GitlabNote, GitlabPosition, GitlabUser } from "./gitlab.js";

// The part of GitHub's REST API the GitHub entry and reviews need, as a GitHub App. Answers in the shapes review and
// reply delivery already use (a "merge request" is a pull request, a "discussion" a review thread or one conversation
// comment). There is deliberately no call that merges or approves.

const TIMEOUT_MS = 10_000;
const PER_PAGE = 100;
const MAX_PAGES = 100;
/** Asked for on every token, whatever the App was granted: without `contents: write` it cannot merge or push. */
const PERMISSIONS = { contents: "read", metadata: "read", pull_requests: "write" };
/** A token is renewed this long before it expires. */
const RENEW_MS = 5 * 60_000;
/** Marks a review comment whose lines are gone: resolving a thread would need `contents: write`. */
const FIXED = "<!-- moose_fixed -->";

export class GithubError extends ForgeError {
  override name = "GithubError";
}

export type CommentKind = "issue" | "review";

/** A conversation (`issue`) or diff line (`review`) comment of a pull request. */
export interface GithubComment {
  kind: CommentKind;
  /** The pull request; undefined for a comment on an issue. */
  pr: number | undefined;
  note: GitlabNote;
  /** The author is an App or another bot. */
  bot: boolean;
  /** Of a reply in a review thread: the comment it answers. */
  rootId?: number;
  /** Of a diff line comment: the review it came with. */
  reviewId?: number;
  /** Of a comment on diff lines: where they are now; no `line` once the diff has moved on. */
  diff?: GithubDiffLines;
}

interface Comment {
  id: number;
  body?: string | null;
  user?: { id: number; login: string; type?: string } | null;
  created_at: string;
  html_url?: string;
  pull_request_url?: string;
  in_reply_to_id?: number;
  pull_request_review_id?: number | null;
  path?: string;
  line?: number | null;
  start_line?: number | null;
  side?: string | null;
  start_side?: string | null;
  commit_id?: string;
  subject_type?: string;
}

export const threadId = (rootId: number) => `r${rootId}`;
export const commentId = (id: number) => `i${id}`;

const note = (c: Comment): GitlabNote => ({
  id: c.id,
  body: c.body ?? "",
  system: false,
  author: { id: c.user?.id ?? 0, username: c.user?.login ?? "" },
  created_at: c.created_at,
});

function parsed(kind: CommentKind, c: Comment): GithubComment {
  const pr = kind === "review" ? /\/pulls\/(\d+)$/.exec(c.pull_request_url ?? "")?.[1] : /\/pull\/(\d+)#/.exec(c.html_url ?? "")?.[1];
  const diff = kind === "review" && c.path && c.subject_type !== "file" && { path: c.path, line: c.line, startLine: c.start_line, side: c.side, startSide: c.start_side, commit: c.commit_id };
  return {
    ...(diff && { diff }),
    kind,
    pr: pr ? Number(pr) : undefined,
    note: note(c),
    bot: c.user?.type !== "User",
    ...(c.in_reply_to_id && { rootId: c.in_reply_to_id }),
    ...(c.pull_request_review_id && { reviewId: c.pull_request_review_id }),
  };
}

export interface GithubApiOptions {
  apiUrl: string;
  appId: number;
  installationId: number;
  /** The App's PEM private key. */
  privateKey: string;
  /** `owner/repo`, one owner: a token reaches one of these repositories. */
  repos: readonly string[];
  fetch?: typeof fetch;
}

interface Token {
  value: string;
  expires: number;
  canMerge: boolean;
}

export class GithubApi {
  private key: KeyObject;
  private self: Promise<GitlabUser> | undefined;
  /** By repository name, so that one the App lost does not stop the others; "" reaches no repository's content. */
  private tokens = new Map<string, Promise<Token>>();

  constructor(private o: GithubApiOptions) {
    this.key = createPrivateKey(o.privateKey);
  }

  /** The App's bot account. Its `username` is the App's slug, which is what people mention. */
  me(): Promise<GitlabUser> {
    this.self ??= (async () => {
      const { body: app } = await this.send<{ slug: string }>("GET", "/app", this.jwt());
      const user = await this.get<{ id: number }>(`/users/${encodeURIComponent(`${app.slug}[bot]`)}`);
      return { id: user.id, username: app.slug };
    })().catch((err: unknown) => {
      this.self = undefined;
      throw err;
    });
    return this.self;
  }

  /** The user's permission on the repository: admin, write, read or none. */
  async permission(repo: string, login: string): Promise<string> {
    const found = await this.found<{ permission: string }>(`${path(repo)}/collaborators/${encodeURIComponent(login)}/permission`);
    return found?.permission ?? "none";
  }

  async comment(repo: string, kind: CommentKind, id: number): Promise<GithubComment | undefined> {
    const found = await this.found<Comment>(`${path(repo)}/${kind === "review" ? "pulls" : "issues"}/comments/${id}`);
    return found && parsed(kind, found);
  }

  /** When the review was submitted: its comments keep the time they were drafted. */
  async reviewSubmittedAt(repo: string, n: number, id: number): Promise<string | undefined> {
    return (await this.found<{ submitted_at?: string }>(`${path(repo)}/pulls/${n}/reviews/${id}`))?.submitted_at;
  }

  /** Comments of the repository touched since then; those on diff lines since `diffSince`. */
  async commentsSince(repo: string, since: Date, diffSince = since): Promise<GithubComment[]> {
    const all: GithubComment[] = [];
    for (const [kind, at, from] of [
      ["issue", "issues", since],
      ["review", "pulls", diffSince],
    ] as const) {
      const q = `sort=updated&direction=asc&since=${encodeURIComponent(from.toISOString())}`;
      for await (const page of this.pages<Comment>(`${path(repo)}/${at}/comments?${q}`)) all.push(...page.map((c) => parsed(kind, c)));
    }
    return all;
  }

  /** Review threads first, then each conversation comment on its own. */
  async *discussions(repo: string, n: number): AsyncGenerator<GitlabDiscussion[]> {
    // A reply may be pages after the comment it answers.
    const threads = new Map<number, GitlabNote[]>();
    for await (const page of this.pages<Comment>(`${path(repo)}/pulls/${n}/comments`)) {
      for (const c of page) {
        const root = c.in_reply_to_id ?? c.id;
        const notes = threads.get(root);
        if (notes) notes.push(note(c));
        else threads.set(root, [note(c)]);
      }
    }
    if (threads.size) yield [...threads].map(([root, notes]) => ({ id: threadId(root), notes }));
    for await (const page of this.pages<Comment>(`${path(repo)}/issues/${n}/comments`)) {
      yield page.map((c) => ({ id: commentId(c.id), notes: [note(c)] }));
    }
  }

  /** Replies in a review thread; otherwise a conversation comment, which has no threads. */
  async addNote(repo: string, n: number, discussionId: string | undefined, body: string): Promise<GitlabNote> {
    const at = discussionId?.startsWith("r") ? `${path(repo)}/pulls/${n}/comments/${Number(discussionId.slice(1))}/replies` : `${path(repo)}/issues/${n}/comments`;
    return note((await this.call<Comment>("POST", at, { body })).body);
  }

  /** A new review thread on a diff line, or on the lines a GitLab-style suggestion (`suggestion:-a+b`) replaces. */
  async addDiffNote(repo: string, n: number, position: GitlabPosition, body: string): Promise<{ id: string; notes: GitlabNote[] }> {
    let start = position.new_line;
    let line = position.new_line;
    const text = body.replace(/^```suggestion:-(\d+)\+(\d+)$/m, (_, before: string, after: string) => {
      start -= Number(before);
      line += Number(after);
      return "```suggestion";
    });
    const { body: c } = await this.call<Comment>("POST", `${path(repo)}/pulls/${n}/comments`, {
      body: text,
      commit_id: position.head_sha,
      path: position.new_path,
      line,
      side: "RIGHT",
      ...(start < line && { start_line: start, start_side: "RIGHT" }),
    });
    return { id: threadId(c.id), notes: [note(c)] };
  }

  /** A conversation comment only. */
  async editNote(repo: string, _n: number, noteId: number, body: string): Promise<void> {
    await this.call("PATCH", `${path(repo)}/issues/comments/${noteId}`, { body });
  }

  async resolveDiscussion(repo: string, _n: number, discussionId: string): Promise<void> {
    const at = `${path(repo)}/pulls/comments/${Number(discussionId.slice(1))}`;
    const c = await this.found<Comment>(at);
    if (!c || c.body?.includes(FIXED)) return;
    await this.call("PATCH", at, { body: `**Fixed**: the commented lines are gone. ${FIXED}\n\n${c.body}` });
  }

  async project(repo: string): Promise<{ default_branch: string; visibility: string }> {
    const r = await this.get<{ default_branch: string; visibility?: string; private: boolean }>(path(repo));
    return { default_branch: r.default_branch, visibility: r.visibility ?? (r.private ? "private" : "public") };
  }

  async mergeRequest(repo: string, n: number): Promise<GitlabMergeRequest | undefined> {
    const p = await this.found<{ number: number; html_url: string; state: string; title: string; draft?: boolean; head: { sha: string }; base: { sha: string } }>(`${path(repo)}/pulls/${n}`);
    if (!p) return undefined;
    const sha = p.head.sha;
    return {
      iid: p.number,
      web_url: p.html_url,
      state: p.state === "open" ? "opened" : p.state,
      title: p.title,
      draft: !!p.draft,
      sha,
      diff_refs: { base_sha: p.base.sha, start_sha: p.base.sha, head_sha: sha },
      // Checks are not read yet: an ended pipeline without jobs, so that a review waits for none.
      head_pipeline: { id: 0, status: "success", sha },
      user: { can_merge: (await this.installationToken(repo.split("/")[1]!)).canMerge },
    };
  }

  async pipelineJobs(): Promise<{ id: number; name: string; status: string }[]> {
    return [];
  }

  async jobTrace(): Promise<string> {
    return "";
  }

  async commitParents(): Promise<string[]> {
    return [];
  }

  /**
   * Open pull requests touched since then. One from a fork counts as a draft: its author need not be a member, so only
   * a member's `review` starts its review.
   */
  async openMergeRequests(repo: string, since: Date): Promise<{ iid: number; sha: string; draft: boolean; title: string }[]> {
    type Pull = { number: number; title: string; draft?: boolean; updated_at: string; head: { sha: string; repo?: { full_name: string } | null } };
    const all: { iid: number; sha: string; draft: boolean; title: string }[] = [];
    for await (const page of this.pages<Pull>(`${path(repo)}/pulls?state=open&sort=updated&direction=desc`)) {
      for (const p of page) {
        if (Date.parse(p.updated_at) < since.getTime()) return all;
        const fork = p.head.repo?.full_name.toLowerCase() !== repo.toLowerCase();
        all.push({ iid: p.number, sha: p.head.sha, draft: !!p.draft || fork, title: p.title });
      }
    }
    return all;
  }

  async diffs(repo: string, n: number): Promise<GitlabDiff[]> {
    const all: GitlabDiff[] = [];
    type File = { filename: string; previous_filename?: string; status: string; patch?: string };
    for await (const page of this.pages<File>(`${path(repo)}/pulls/${n}/files`)) {
      all.push(...page.map((f) => ({ old_path: f.previous_filename ?? f.filename, new_path: f.filename, diff: f.patch ?? "", renamed_file: f.status === "renamed" })));
    }
    return all;
  }

  /** Undefined for none, and for a file over the 1 MB the contents API returns. */
  async file(repo: string, file: string, ref: string): Promise<{ content: string; last_commit_id: string } | undefined> {
    const found = await this.found<{ content?: string; encoding?: string; sha: string }>(`${path(repo)}/contents/${file.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`);
    return found?.encoding === "base64" ? { content: found.content!, last_commit_id: found.sha } : undefined;
  }

  private jwt(): string {
    const now = Math.floor(Date.now() / 1000);
    const part = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
    // A minute back: clocks differ. GitHub takes ten minutes at most.
    const data = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 540, iss: String(this.o.appId) })}`;
    return `${data}.${sign("RSA-SHA256", Buffer.from(data), this.key).toString("base64url")}`;
  }

  private async installationToken(name: string): Promise<Token> {
    const held = this.tokens.get(name);
    const current = await held?.catch(() => undefined);
    if (current && current.expires - Date.now() > RENEW_MS) return current;
    // Unless another caller has started one meanwhile.
    let token = this.tokens.get(name);
    if (!token || token === held) this.tokens.set(name, (token = this.mint(name)));
    return token;
  }

  private async mint(name: string): Promise<Token> {
    const { body } = await this.send<{ token: string; expires_at: string; permissions?: Record<string, string> }>("POST", `/app/installations/${this.o.installationId}/access_tokens`, this.jwt(), {
      // Without `repositories` a token reaches them all, so that one gets metadata alone.
      ...(name ? { repositories: [name], permissions: PERMISSIONS } : { permissions: { metadata: PERMISSIONS.metadata } }),
    });
    return {
      value: body.token,
      expires: Date.parse(body.expires_at),
      canMerge: body.permissions?.contents === "write" || body.permissions?.administration === "write",
    };
  }

  private async call<T>(method: string, url: string, post?: unknown): Promise<{ body: T; next: boolean }> {
    const [, owner, name = ""] = /^\/repos\/([^/]+)\/([^/?]+)/.exec(url)?.map(decodeURIComponent) ?? [];
    const repo = `${owner}/${name}`.toLowerCase();
    if (name && !this.o.repos.some((r) => r.toLowerCase() === repo)) throw new GithubError(`GitHub: ${repo} is not a configured repository`, 422);
    const token = await this.installationToken(name);
    try {
      return await this.send<T>(method, url, token.value, post);
    } catch (err) {
      // Revoked, or the App reinstalled: the next call gets a new one.
      if (err instanceof GithubError && err.status === 401) this.tokens.delete(name);
      throw err;
    }
  }

  private async get<T>(url: string): Promise<T> {
    return (await this.call<T>("GET", url)).body;
  }

  private async found<T>(url: string): Promise<T | undefined> {
    try {
      return await this.get<T>(url);
    } catch (err) {
      if (err instanceof GithubError && err.status === 404) return undefined;
      throw err;
    }
  }

  private async *pages<T>(url: string): AsyncGenerator<T[]> {
    for (let page = 1; ; page++) {
      if (page > MAX_PAGES) throw new GithubError(`GitHub: more than ${MAX_PAGES} pages`, undefined, undefined, true);
      const r = await this.call<T[]>("GET", `${url}${url.includes("?") ? "&" : "?"}per_page=${PER_PAGE}&page=${page}`);
      yield r.body;
      if (!r.next) return;
    }
  }

  private async send<T>(method: string, url: string, token: string, post?: unknown): Promise<{ body: T; next: boolean }> {
    let res: Response;
    try {
      res = await (this.o.fetch ?? fetch)(`${this.o.apiUrl}${url}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "moose",
          ...(post !== undefined && { "content-type": "application/json" }),
        },
        ...(post !== undefined && { body: JSON.stringify(post) }),
        // The token must not follow a redirect elsewhere.
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return { body: (await res.json()) as T, next: /rel="next"/.test(res.headers.get("link") ?? "") };
    } catch (err) {
      throw new GithubError(`GitHub: ${(err as Error).message}`);
    }
    // Read only to tell a rate limit from a refusal; never repeated.
    const said = await res.text().catch(() => "");
    // GitHub answers a rate limit with 403 or 429; a secondary one may come with no header at all.
    const after = Number(res.headers.get("retry-after")) || undefined;
    const spent = res.headers.get("x-ratelimit-remaining") === "0";
    const reset = Number(res.headers.get("x-ratelimit-reset")) - Math.floor(Date.now() / 1000);
    const limited = res.status === 429 || (res.status === 403 && (after !== undefined || spent || /rate limit|abuse detection/i.test(said)));
    // GitHub asks for a minute at least when it names no time.
    const wait = after ?? (limited ? (spent && reset > 0 ? reset : 60) : undefined);
    throw new GithubError(`GitHub: HTTP ${res.status}`, limited ? 429 : res.status, wait);
  }
}

const path = (repo: string) => `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`;
