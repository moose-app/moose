import type { GitlabDiscussion, GitlabNote } from "../src/integrations/gitlab.js";

// A GitLab of one project, group/app, with merge request !7: the calls of the connector's `read` and `comment` levels.

export const BOT = { id: 1, username: "moose" };
export const DEV = { id: 2, username: "dev" };
export const HEAD = "a".repeat(40);
export const APP = ["def handler(req):", "    user = req.body.user", "    query = 'select ' + user", "    run(query)"].join("\n");
const P = "/projects/group%2Fapp";

export function fakeGitlab() {
  const discussions: GitlabDiscussion[] = [];
  /** Every request, as `METHOD path?search`. */
  const calls: string[] = [];
  const tokens = new Set<string>();
  const posted: { path: string; body: string; position?: { new_line: number; new_path: string } }[] = [];
  let next = 100;

  const note = (author: typeof BOT, body: string, discussion?: string): GitlabNote => {
    const n: GitlabNote = { id: next++, body, system: false, author, created_at: new Date(Date.now() - 120_000).toISOString() };
    const existing = discussions.find((d) => d.id === discussion);
    if (existing) existing.notes.push(n);
    else discussions.push({ id: discussion ?? `d${n.id}`, notes: [n] });
    return n;
  };

  function answer(method: string, path: string, search: URLSearchParams, body: unknown): { status: number; body?: unknown; headers?: Record<string, string> } {
    const ok = (value: unknown, headers?: Record<string, string>) => ({ status: method === "POST" ? 201 : 200, body: value, ...(headers && { headers }) });
    if (path === "/user") return ok(BOT);
    if (path === P) return ok({ default_branch: "main", visibility: "private" });
    if (path === `${P}/members/all/${DEV.id}`) return ok({ state: "active", access_level: 30 });
    if (path === `${P}/merge_requests`) return ok([{ iid: 7, sha: HEAD, title: "Add a handler" }]);
    const mr = `${P}/merge_requests/7`;
    if (path === mr) {
      return ok({ iid: 7, web_url: "", title: "Add a handler", state: "opened", sha: HEAD, diff_refs: { base_sha: "0".repeat(40), start_sha: "0".repeat(40), head_sha: HEAD }, user: { can_merge: false }, head_pipeline: null });
    }
    if (path === `${mr}/diffs`) return ok([{ old_path: "app.py", new_path: "app.py", diff: `@@ -0,0 +1,${APP.split("\n").length} @@\n${APP.split("\n").map((l) => `+${l}`).join("\n")}\n` }]);
    if (path.startsWith(`${P}/repository/files/`)) return ok({ content: Buffer.from(APP).toString("base64") });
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
    calls.push(`${method} ${url.pathname.replace("/api/v4", "")}${url.search}`);
    const r = answer(method, url.pathname.replace("/api/v4", ""), url.searchParams, text ? JSON.parse(text) : undefined);
    return Response.json(r.body ?? {}, { status: r.status, ...(r.headers && { headers: r.headers }) });
  }

  return { discussions, calls, tokens, posted, note, handle };
}

/** A comment webhook as GitLab sends it. */
export const hook = (note: { id: number; body: string }, user: { id: number }, o: { project?: string; type?: string; system?: boolean; kind?: string } = {}) => ({
  object_kind: o.kind ?? "note",
  user,
  project: { path_with_namespace: o.project ?? "group/app" },
  merge_request: { iid: 7 },
  object_attributes: { id: note.id, note: note.body, noteable_type: o.type ?? "MergeRequest", system: o.system ?? false, action: "create" },
});
