// The part of GitLab's REST API (v4) the GitLab entry needs. Errors name the status, never a response body.

const TIMEOUT_MS = 10_000;
const PER_PAGE = 100;
const MAX_PAGES = 100;

export interface GitlabUser {
  id: number;
  username: string;
}

export interface GitlabNote {
  id: number;
  body: string;
  system: boolean;
  author: GitlabUser;
  created_at: string;
}

export interface GitlabDiscussion {
  id: string;
  notes: GitlabNote[];
}

export class GitlabError extends Error {
  constructor(
    message: string,
    /** Undefined when GitLab did not answer. */
    public readonly status?: number,
    public readonly retryAfterSec?: number,
    private capped = false,
  ) {
    super(message);
    this.name = "GitlabError";
  }

  /** Another attempt meets the same answer. Not 401: a token being rotated. */
  get permanent(): boolean {
    return this.capped || this.status === 400 || this.status === 403 || this.status === 422;
  }

  /** GitLab is rate limiting or not answering, so further calls now are wasted. */
  get unavailable(): boolean {
    return this.status === 429 || (this.status === undefined && !this.capped);
  }

  /** Read by the inbox worker. */
  get retryAfterMs(): number {
    return (this.retryAfterSec ?? 0) * 1000;
  }
}

export class GitlabApi {
  private self: Promise<GitlabUser> | undefined;

  constructor(
    private o: { baseUrl: string; token: string; fetch?: typeof fetch },
  ) {}

  /** The token's own account: the bot. */
  me(): Promise<GitlabUser> {
    this.self ??= this.call<GitlabUser>("/user").then(
      (r) => r.body,
      (err: unknown) => {
        this.self = undefined;
        throw err;
      },
    );
    return this.self;
  }

  /** The user's membership of the project, inherited ones included; undefined for none. */
  async member(project: string, userId: number): Promise<{ state: string; access_level: number } | undefined> {
    try {
      return (await this.call<{ state: string; access_level: number }>(`${path(project)}/members/all/${userId}`)).body;
    } catch (err) {
      if (err instanceof GitlabError && err.status === 404) return undefined;
      throw err;
    }
  }

  /** The iids of merge requests touched since then. */
  async updatedMergeRequests(project: string, since: Date): Promise<number[]> {
    const all: number[] = [];
    const q = `scope=all&state=all&order_by=updated_at&sort=asc&updated_after=${encodeURIComponent(since.toISOString())}`;
    for await (const page of this.pages<{ iid: number }>(`${path(project)}/merge_requests?${q}`)) all.push(...page.map((m) => m.iid));
    return all;
  }

  discussions(project: string, iid: number): AsyncGenerator<GitlabDiscussion[]> {
    return this.pages<GitlabDiscussion>(`${path(project)}/merge_requests/${iid}/discussions`);
  }

  /** Replies in the discussion, or comments on the merge request without one. */
  async addNote(project: string, iid: number, discussionId: string | undefined, body: string): Promise<GitlabNote> {
    const at = `${path(project)}/merge_requests/${iid}${discussionId ? `/discussions/${encodeURIComponent(discussionId)}` : ""}/notes`;
    return (await this.call<GitlabNote>(at, { body })).body;
  }

  private async *pages<T>(url: string): AsyncGenerator<T[]> {
    for (let page = "1", n = 0; page; n++) {
      if (n >= MAX_PAGES) throw new GitlabError(`GitLab: more than ${MAX_PAGES} pages`, undefined, undefined, true);
      const r = await this.call<T[]>(`${url}${url.includes("?") ? "&" : "?"}per_page=${PER_PAGE}&page=${page}`);
      yield r.body;
      page = r.nextPage;
    }
  }

  private async call<T>(url: string, post?: unknown): Promise<{ body: T; nextPage: string }> {
    let res: Response;
    try {
      res = await (this.o.fetch ?? fetch)(`${this.o.baseUrl}/api/v4${url}`, {
        method: post === undefined ? "GET" : "POST",
        headers: { "private-token": this.o.token, ...(post !== undefined && { "content-type": "application/json" }) },
        ...(post !== undefined && { body: JSON.stringify(post) }),
        // The token must not follow a redirect elsewhere.
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return { body: (await res.json()) as T, nextPage: res.headers.get("x-next-page") ?? "" };
    } catch (err) {
      throw new GitlabError(`GitLab: ${(err as Error).message}`);
    }
    await res.body?.cancel();
    throw new GitlabError(`GitLab: HTTP ${res.status}`, res.status, Number(res.headers.get("retry-after")) || undefined);
  }
}

const path = (project: string) => `/projects/${encodeURIComponent(project)}`;
