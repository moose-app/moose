import { projectOfReference } from "../gitlab-projects.js";
import { ForgeError } from "./forge-error.js";

// The part of GitLab's REST API (v4) the GitLab entry needs. Errors name the status, never a response body.

const TIMEOUT_MS = 10_000;
const PER_PAGE = 100;
const MAX_PAGES = 100;
/** Tried in turn when a page is too large (413, docs/design/027 §4). Each divides the one before. */
const PAGE_SIZES = [PER_PAGE, 20, 5, 1];

/** Of an error response that did not come from GitLab: why (src/entries/connector-queue.ts). */
export const REFUSAL_HEADER = "x-moose-refusal";

export interface GitlabUser {
  id: number;
  username: string;
}

export interface GitlabProject {
  default_branch: string;
  visibility: string;
  /** `private`: only its members see merge requests, whoever sees the project. */
  merge_requests_access_level?: string;
  ci_config_path?: string | null;
}

export interface GitlabNote {
  id: number;
  body: string;
  system: boolean;
  /** Only the project's members see it. */
  internal?: boolean;
  author: GitlabUser;
  created_at: string;
  /** Of a comment on a diff line. */
  position?: {
    position_type?: string;
    head_sha?: string;
    old_path?: string;
    new_path?: string;
    old_line?: number | null;
    new_line?: number | null;
    line_range?: { start?: { type?: string | null; old_line?: number | null; new_line?: number | null; line_code?: string | null } | null } | null;
  } | null;
  resolved?: boolean;
  resolved_by?: { id: number } | null;
}

export interface GitlabDiscussion {
  id: string;
  notes: GitlabNote[];
}

export interface GitlabMergeRequest {
  iid: number;
  web_url: string;
  state: string;
  sha?: string;
  source_project_id?: number;
  target_project_id?: number;
  head_pipeline?: { id: number; status: string; sha: string } | null;
  title?: string;
  draft?: boolean;
  diff_refs?: { base_sha: string; start_sha: string; head_sha: string } | null;
  /** Of a single merge request: whether this token's account could merge it. */
  user?: { can_merge?: boolean };
}

export interface GitlabDiff {
  old_path: string;
  new_path: string;
  diff: string;
  renamed_file?: boolean;
  too_large?: boolean;
}

/** Where a comment on a diff line goes. */
export type GitlabPosition = {
  base_sha: string;
  start_sha: string;
  head_sha: string;
  old_path: string;
  new_path: string;
  new_line: number;
  old_line?: number;
};

export interface GitlabCommitAction {
  action: "create" | "update" | "delete";
  file_path: string;
  content?: string;
  encoding?: "base64";
  /** GitLab refuses the commit when the file has changed since. */
  last_commit_id?: string;
}

export class GitlabError extends ForgeError {
  override name = "GitlabError";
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

  /** The merge requests of the projects under a group touched since then. */
  updatedGroupMergeRequests(group: string, since: Date): Promise<{ project: string; iid: number; updated_at?: string }[]> {
    return this.groupMergeRequests(group, "all", since);
  }

  discussions(project: string, iid: number): AsyncGenerator<GitlabDiscussion[]> {
    return this.pages<GitlabDiscussion>(`${path(project)}/merge_requests/${iid}/discussions`);
  }

  /** Replies in the discussion, or comments on the merge request without one. */
  async addNote(project: string, iid: number, discussionId: string | undefined, body: string): Promise<GitlabNote> {
    const at = `${path(project)}/merge_requests/${iid}${discussionId ? `/discussions/${encodeURIComponent(discussionId)}` : ""}/notes`;
    return (await this.call<GitlabNote>(at, { body })).body;
  }

  // For reviews (src/review/).

  /** Open merge requests touched since then. */
  async openMergeRequests(project: string, since: Date): Promise<{ iid: number; sha: string; draft?: boolean; title: string }[]> {
    const all: { iid: number; sha: string; draft?: boolean; title: string }[] = [];
    const q = `scope=all&state=opened&order_by=updated_at&sort=asc&updated_after=${encodeURIComponent(since.toISOString())}`;
    for await (const page of this.pages<(typeof all)[number]>(`${path(project)}/merge_requests?${q}`)) all.push(...page);
    return all;
  }

  openGroupMergeRequests(group: string, since: Date): Promise<{ project: string; iid: number; sha: string; draft?: boolean; title: string }[]> {
    return this.groupMergeRequests(group, "opened", since);
  }

  /** May name projects outside the group (shared with it): the caller filters by its allowlist. */
  private async groupMergeRequests<T>(group: string, state: "all" | "opened", since: Date): Promise<(T & { project: string })[]> {
    const all: (T & { project: string })[] = [];
    const q = `scope=all&state=${state}&order_by=updated_at&sort=asc&updated_after=${encodeURIComponent(since.toISOString())}`;
    for await (const page of this.pages<T>(`/groups/${encodeURIComponent(group)}/merge_requests?${q}`)) {
      for (const mr of page) {
        const project = projectOfReference(mr);
        if (project) all.push({ ...mr, project });
      }
    }
    return all;
  }

  async diffs(project: string, iid: number): Promise<GitlabDiff[]> {
    const all: GitlabDiff[] = [];
    for await (const page of this.pages<GitlabDiff>(`${path(project)}/merge_requests/${iid}/diffs`)) all.push(...page);
    return all;
  }

  /** A new discussion on a diff line. */
  async addDiffNote(project: string, iid: number, position: GitlabPosition, body: string): Promise<{ id: string; notes: GitlabNote[] }> {
    return (await this.call<{ id: string; notes: GitlabNote[] }>(`${path(project)}/merge_requests/${iid}/discussions`, { body, position: { position_type: "text", ...position } })).body;
  }

  async editNote(project: string, iid: number, noteId: number, body: string): Promise<void> {
    await this.call(`${path(project)}/merge_requests/${iid}/notes/${noteId}`, { body }, "PUT");
  }

  async resolveDiscussion(project: string, iid: number, discussionId: string): Promise<void> {
    await this.call(`${path(project)}/merge_requests/${iid}/discussions/${encodeURIComponent(discussionId)}`, { resolved: true }, "PUT");
  }

  // For publishing code changes. There is deliberately no call that merges or approves.

  async project(project: string): Promise<GitlabProject> {
    return (await this.call<GitlabProject>(path(project))).body;
  }

  async branch(project: string, name: string): Promise<{ commit: { id: string; message: string } } | undefined> {
    return this.found(`${path(project)}/repository/branches/${encodeURIComponent(name)}`);
  }

  async file(project: string, file: string, ref: string): Promise<{ content: string; last_commit_id: string } | undefined> {
    return this.found(`${path(project)}/repository/files/${encodeURIComponent(file)}?ref=${encodeURIComponent(ref)}`);
  }

  /** A file's git mode, which the files API leaves out. */
  async fileMode(project: string, file: string, ref: string): Promise<string | undefined> {
    const slash = file.lastIndexOf("/");
    const dir = slash < 0 ? "" : `&path=${encodeURIComponent(file.slice(0, slash))}`;
    for await (const page of this.pages<{ name: string; mode: string }>(`${path(project)}/repository/tree?ref=${encodeURIComponent(ref)}${dir}`)) {
      const entry = page.find((e) => e.name === file.slice(slash + 1));
      if (entry) return entry.mode;
    }
    return undefined;
  }

  async commit(project: string, commit: { branch: string; start_sha?: string; commit_message: string; actions: GitlabCommitAction[] }): Promise<{ id: string }> {
    return (await this.call<{ id: string }>(`${path(project)}/repository/commits`, commit)).body;
  }

  async mergeRequest(project: string, iid: number): Promise<GitlabMergeRequest | undefined> {
    return this.found(`${path(project)}/merge_requests/${iid}`);
  }

  async commitParents(project: string, sha: string): Promise<string[]> {
    return (await this.found<{ parent_ids?: string[] }>(`${path(project)}/repository/commits/${encodeURIComponent(sha)}`))?.parent_ids ?? [];
  }

  /** The newest merge request of the project's own branch: the list also holds those of forks' branches of that name. */
  async mergeRequestFrom(project: string, branch: string): Promise<GitlabMergeRequest | undefined> {
    const { body } = await this.call<GitlabMergeRequest[]>(`${path(project)}/merge_requests?scope=all&state=all&source_branch=${encodeURIComponent(branch)}`);
    return body.find((mr) => mr.source_project_id === mr.target_project_id);
  }

  async createMergeRequest(project: string, mr: { source_branch: string; target_branch: string; title: string; description: string; remove_source_branch: boolean }): Promise<GitlabMergeRequest> {
    return (await this.call<GitlabMergeRequest>(`${path(project)}/merge_requests`, mr)).body;
  }

  async describeMergeRequest(project: string, iid: number, description: string): Promise<void> {
    await this.call(`${path(project)}/merge_requests/${iid}`, { description }, "PUT");
  }

  async pipelineJobs(project: string, pipelineId: number): Promise<{ id: number; name: string; status: string; allow_failure?: boolean }[]> {
    return (await this.call<{ id: number; name: string; status: string }[]>(`${path(project)}/pipelines/${pipelineId}/jobs?per_page=${PER_PAGE}`)).body;
  }

  async jobTrace(project: string, jobId: number): Promise<string> {
    return (await this.call<string>(`${path(project)}/jobs/${jobId}/trace`, undefined, "GET", "text")).body;
  }

  private async found<T>(url: string): Promise<T | undefined> {
    try {
      return (await this.call<T>(url)).body;
    } catch (err) {
      if (err instanceof GitlabError && err.status === 404) return undefined;
      throw err;
    }
  }

  private async *pages<T>(url: string): AsyncGenerator<T[]> {
    let size = 0;
    // A page counts as its full size, however many items it held; a 413 and its retry count as nothing.
    for (let page = "1", asked = 0; page; ) {
      // Named as too large, so that whoever asked is told.
      if (asked >= MAX_PAGES * PER_PAGE) throw new GitlabError(`GitLab: HTTP 413 (more than ${MAX_PAGES * PER_PAGE} items)`, 413);
      let r: { body: T[]; nextPage: string };
      try {
        r = await this.call<T[]>(`${url}${url.includes("?") ? "&" : "?"}per_page=${PAGE_SIZES[size]}&page=${page}`);
      } catch (err) {
        if (!(err instanceof GitlabError && err.status === 413) || size === PAGE_SIZES.length - 1) throw err;
        // The same first item, in smaller pages.
        page = String((Number(page) - 1) * (PAGE_SIZES[size]! / PAGE_SIZES[++size]!) + 1);
        continue;
      }
      asked += PAGE_SIZES[size]!;
      yield r.body;
      page = r.nextPage;
      // Past the large items: back to a larger size where its pages line up.
      const larger = PAGE_SIZES[size - 1];
      const read = (Number(page) - 1) * PAGE_SIZES[size]!;
      if (page && larger && read % larger === 0) [page, size] = [String(read / larger + 1), size - 1];
    }
  }

  private async call<T>(url: string, post?: unknown, method = post === undefined ? "GET" : "POST", as: "json" | "text" = "json"): Promise<{ body: T; nextPage: string }> {
    let res: Response;
    try {
      res = await (this.o.fetch ?? fetch)(`${this.o.baseUrl}/api/v4${url}`, {
        method,
        headers: { "private-token": this.o.token, ...(post !== undefined && { "content-type": "application/json" }) },
        ...(post !== undefined && { body: JSON.stringify(post) }),
        // The token must not follow a redirect elsewhere.
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return { body: (await res[as]()) as T, nextPage: res.headers.get("x-next-page") ?? "" };
    } catch (err) {
      throw new GitlabError(`GitLab: ${(err as Error).message}`);
    }
    await res.body?.cancel();
    const why = res.headers.get(REFUSAL_HEADER);
    throw new GitlabError(`GitLab: HTTP ${res.status}${why ? ` (${why})` : ""}`, res.status, Number(res.headers.get("retry-after")) || undefined);
  }
}

const path = (project: string) => `/projects/${encodeURIComponent(project)}`;
