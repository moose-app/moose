import { createHash } from "node:crypto";
import type { GitlabCommitAction, GitlabDiscussion, GitlabNote } from "../src/integrations/gitlab.js";

// A GitLab of one project, group/app, with merge request !7: the calls of the connector's route table. It refuses what
// GitLab refuses of a commit or merge request made twice.

export const BOT = { id: 1, username: "moose" };
/** The account of `PUBLISH_TOKEN`; any other token is the bot's. */
export const PUBLISHER = { id: 3, username: "moose-publisher" };
export const PUBLISH_TOKEN = "glpat-publish";
export const DEV = { id: 2, username: "dev" };
export const HEAD = "a".repeat(40);
export const APP = ["def handler(req):", "    user = req.body.user", "    query = 'select ' + user", "    run(query)"].join("\n");
const P = "/projects/group%2Fapp";

type Tree = Map<string, { text: string; last: string }>;
export interface FakeMr {
  iid: number;
  web_url: string;
  title: string;
  state: string;
  sha: string;
  source_branch: string;
  source_project_id: number;
  target_project_id: number;
  description: string;
  head_pipeline: { id: number; status: string; sha: string } | null;
}

export function fakeGitlab() {
  const discussions: GitlabDiscussion[] = [];
  /** Every request, as `METHOD path?search`. */
  const calls: string[] = [];
  /** Those of them made with `PUBLISH_TOKEN`. */
  const publisherCalls: string[] = [];
  const tokens = new Set<string>();
  const posted: { path: string; body: string; position?: { new_line: number; new_path: string } }[] = [];
  /** Each write of the publishing account, as `METHOD path`, with its body. */
  const writes: { call: string; body: any }[] = [];
  const BASE = "0".repeat(40);
  const commits = new Map<string, { id: string; message: string; files: Tree }>([[BASE, { id: BASE, message: "base", files: new Map([["app.py", { text: APP, last: BASE }]]) }]]);
  const branches = new Map<string, { sha: string; protected: boolean }>([["main", { sha: BASE, protected: true }]]);
  const mrs: FakeMr[] = [];
  const project: { ci_config_path?: string } = {};
  let next = 100;

  const note = (author: typeof BOT, body: string, discussion?: string): GitlabNote => {
    const n: GitlabNote = { id: next++, body, system: false, author, created_at: new Date(Date.now() - 120_000).toISOString() };
    const existing = discussions.find((d) => d.id === discussion);
    if (existing) existing.notes.push(n);
    else discussions.push({ id: discussion ?? `d${n.id}`, notes: [n] });
    return n;
  };

  /** What code changes call besides the reads below; undefined for anything else. */
  function publishing(method: string, path: string, search: URLSearchParams, body: any, publisher: boolean): { status: number; body?: unknown } | undefined {
    const branch = path.startsWith(`${P}/repository/branches/`) && branches.get(decodeURIComponent(path.split("/").at(-1)!));
    if (branch) return { status: 200, body: { commit: commits.get(branch.sha), protected: branch.protected, default: path.endsWith("/main") } };
    const start = path.match(/\/repository\/commits\/([0-9a-f]+)\/refs$/)?.[1];
    // Every branch here starts at BASE.
    if (start) return commits.has(start) ? { status: 200, body: [...branches].filter(([, b]) => b.sha === start || start === BASE).map(([name]) => ({ type: "branch", name })) } : { status: 404 };
    if (path === `${P}/repository/tree`) {
      const dir = search.get("path");
      const files: Tree = commits.get(search.get("ref")!)?.files ?? new Map();
      return { status: 200, body: [...files.keys()].filter((f) => (dir ? f.startsWith(`${dir}/`) : !f.includes("/"))).map((f) => ({ name: f.split("/").at(-1), mode: "100644" })) };
    }
    if (path === `${P}/merge_requests` && search.has("source_branch")) return { status: 200, body: mrs.filter((m) => m.source_branch === search.get("source_branch")) };
    const own = mrs.find((m) => path === `${P}/merge_requests/${m.iid}`);
    if (own && method === "GET") return { status: 200, body: own };
    if (method === "GET" || !publisher) return undefined;
    writes.push({ call: `${method} ${path}`, body });
    if (own) {
      own.description = body.description;
      return { status: 200, body: own };
    }
    if (path === `${P}/merge_requests`) {
      if (mrs.some((m) => m.source_branch === body.source_branch && m.state === "opened")) return { status: 409 };
      const iid = 8 + mrs.length;
      mrs.push({
        iid,
        web_url: `https://gitlab.example.com/group/app/-/merge_requests/${iid}`,
        title: body.title,
        state: "opened",
        sha: branches.get(body.source_branch)!.sha,
        source_branch: body.source_branch,
        source_project_id: 1,
        target_project_id: 1,
        description: body.description,
        head_pipeline: null,
      });
      return { status: 201, body: mrs.at(-1) };
    }
    if (path !== `${P}/repository/commits`) return undefined;
    const at = branches.get(body.branch);
    // Without `force`, a branch that exists is not started again.
    if (at ? body.start_sha : !body.start_sha) return { status: 400 };
    const files: Tree = new Map(commits.get(at?.sha ?? body.start_sha)!.files);
    const id = createHash("sha1")
      .update(JSON.stringify([body, commits.size]))
      .digest("hex");
    for (const a of body.actions as GitlabCommitAction[]) {
      const old = files.get(a.file_path);
      if (a.action === "create" ? old : !old || old.last !== a.last_commit_id) return { status: 400 };
      if (a.action === "delete") files.delete(a.file_path);
      else files.set(a.file_path, { text: Buffer.from(a.content!, "base64").toString(), last: id });
    }
    commits.set(id, { id, message: body.commit_message, files });
    branches.set(body.branch, { sha: id, protected: at?.protected ?? false });
    for (const m of mrs) if (m.source_branch === body.branch) m.sha = id;
    return { status: 201, body: { id } };
  }

  function answer(method: string, path: string, search: URLSearchParams, body: unknown, publisher: boolean): { status: number; body?: unknown; headers?: Record<string, string> } {
    const ok = (value: unknown, headers?: Record<string, string>) => ({ status: method === "POST" ? 201 : 200, body: value, ...(headers && { headers }) });
    const published = publishing(method, path, search, body, publisher);
    if (published) return published;
    if (path === "/user") return ok(publisher ? PUBLISHER : BOT);
    if (path === P) return ok({ default_branch: "main", visibility: "private", ...project });
    if (path === `${P}/members/all/${PUBLISHER.id}`) return ok({ state: "active", access_level: 30 });
    if (path === `${P}/pipelines/50/jobs`) return ok([{ id: 60, name: "unit", status: "failed" }]);
    if (path === `${P}/jobs/60/trace`) return ok("expected 2, got 1");
    if (path === `${P}/members/all/${DEV.id}`) return ok({ state: "active", access_level: 30 });
    if (path === `${P}/merge_requests`) return ok([{ iid: 7, sha: HEAD, title: "Add a handler" }]);
    const mr = `${P}/merge_requests/7`;
    if (path === mr) {
      return ok({
        iid: 7,
        web_url: "",
        title: "Add a handler",
        state: "opened",
        sha: HEAD,
        diff_refs: { base_sha: "0".repeat(40), start_sha: "0".repeat(40), head_sha: HEAD },
        user: { can_merge: false },
        head_pipeline: null,
      });
    }
    if (path === `${mr}/diffs`)
      return ok([
        {
          old_path: "app.py",
          new_path: "app.py",
          diff: `@@ -0,0 +1,${APP.split("\n").length} @@\n${APP.split("\n")
            .map((l) => `+${l}`)
            .join("\n")}\n`,
        },
      ]);
    if (path.startsWith(`${P}/repository/files/`)) {
      const files = (commits.get(search.get("ref")!) ?? commits.get(BASE)!).files;
      const file = files.get(decodeURIComponent(path.split("/").at(-1)!));
      return file ? ok({ content: Buffer.from(file.text).toString("base64"), last_commit_id: file.last }) : { status: 404 };
    }
    if (path === `${mr}/discussions` && method === "GET") {
      // One discussion per page, to go through the paging.
      const page = Number(search.get("page"));
      return ok(discussions.slice(page - 1, page), { "x-next-page": page < discussions.length ? String(page + 1) : "" });
    }
    const sent = body as { body?: string; position?: { new_line: number; new_path: string } };
    const reply = /\/merge_requests\/7(?:\/discussions\/(\w+))?\/notes$/.exec(path);
    if (method === "POST" && reply) {
      posted.push({ path, body: sent.body! });
      return ok(note(BOT, sent.body!, reply[1]));
    }
    if (method === "POST" && path === `${mr}/discussions`) {
      posted.push({ path, body: sent.body!, ...(sent.position && { position: sent.position }) });
      const n = note(BOT, sent.body!);
      return ok({ id: `d${n.id}`, notes: [n] });
    }
    const edit = /\/merge_requests\/7\/notes\/(\d+)$/.exec(path);
    if (method === "PUT" && edit) {
      discussions.flatMap((d) => d.notes).find((n) => n.id === Number(edit[1]))!.body = sent.body!;
      return ok({});
    }
    return { status: 404, body: {} };
  }

  /** `url` with /api/v4 under any origin. */
  function handle(method: string, url: URL, token: string | undefined, text: string | undefined): Response {
    tokens.add(token ?? "");
    const call = `${method} ${url.pathname.replace("/api/v4", "")}${url.search}`;
    calls.push(call);
    if (token === PUBLISH_TOKEN) publisherCalls.push(call);
    const r = answer(method, url.pathname.replace("/api/v4", ""), url.searchParams, text ? JSON.parse(text) : undefined, token === PUBLISH_TOKEN);
    return Response.json(r.body ?? {}, { status: r.status, ...(r.headers && { headers: r.headers }) });
  }

  return { publisherCalls, writes, commits, branches, mrs, project, BASE, discussions, calls, tokens, posted, note, handle };
}

/** A comment webhook as GitLab sends it. */
export const hook = (note: { id: number; body: string }, user: { id: number }, o: { project?: string; type?: string; system?: boolean; kind?: string } = {}) => ({
  object_kind: o.kind ?? "note",
  user,
  project: { path_with_namespace: o.project ?? "group/app" },
  merge_request: { iid: 7 },
  object_attributes: { id: note.id, note: note.body, noteable_type: o.type ?? "MergeRequest", system: o.system ?? false, action: "create" },
});
