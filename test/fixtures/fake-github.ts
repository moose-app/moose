// A GitHub with one repository and pull request 7, as far as Moose and the review engine's calls go.

export const REPO = "owner/repo";
export const BOT = { id: 1, login: "moose-app[bot]", type: "Bot" };
export const DEV = { id: 2, login: "dev", type: "User" };
export const OUTSIDER = { id: 3, login: "outsider", type: "User" };
const PERMISSIONS: Record<string, string> = { dev: "write", outsider: "read" };

export interface FakeComment {
  id: number;
  body: string;
  user: typeof BOT;
  created_at: string;
  updated_at: string;
  html_url?: string;
  pull_request_url?: string;
  in_reply_to_id?: number;
  path?: string;
  line?: number;
  start_line?: number;
  commit_id?: string;
  pull_request_review_id?: number;
}

export function fakeGithub(o: { webUrl?: string; apiUrl?: string } = {}) {
  const web = o.webUrl ?? "https://github.com";
  const api = o.apiUrl ?? "https://api.github.com";
  let next = 100;
  const state = {
    head: "a".repeat(40),
    base: "b".repeat(40),
    content: "def handler(req):\n    user = req.body.user\n    query = 'select ' + user\n    run(query)\n",
    open: true,
    fork: false,
    visibility: "private",
    /** What the installation token answers it holds. */
    granted: undefined as Record<string, string> | undefined,
    status: 200,
    headers: {} as Record<string, string>,
    /** The body of a failed answer. */
    error: "{}",
    /** A repository the App can no longer be given a token for. */
    lost: "",
    /** By review id: when it was submitted. */
    reviews: {} as Record<number, string>,
  };
  const issue: FakeComment[] = [];
  const review: FakeComment[] = [];
  const tokens: { repositories?: string[]; permissions: Record<string, string> }[] = [];
  const requests: string[] = [];

  const comment = (user: typeof BOT, body: string, at: { review?: boolean; replyTo?: number; path?: string; line?: number; agoMs?: number; start_line?: number; commit_id?: string; reviewId?: number } = {}) => {
    const id = next++;
    const inline = at.review || at.replyTo !== undefined || at.path !== undefined;
    const c: FakeComment = {
      id,
      body,
      user,
      created_at: new Date(Date.now() - (at.agoMs ?? 0)).toISOString(),
      // As if submitting a review left it: the worst case for reconciliation.
      updated_at: new Date(Date.now() - (at.agoMs ?? 0)).toISOString(),
      ...(inline ? { pull_request_url: `${api}/repos/${REPO}/pulls/7`, html_url: `${web}/${REPO}/pull/7#discussion_r${id}` } : { html_url: `${web}/${REPO}/pull/7#issuecomment-${id}` }),
      ...(at.replyTo !== undefined && { in_reply_to_id: at.replyTo }),
      ...(at.reviewId !== undefined && { pull_request_review_id: at.reviewId }),
      ...(at.path && { path: at.path, line: at.line, start_line: at.start_line, commit_id: at.commit_id }),
    };
    (inline ? review : issue).push(c);
    return c;
  };

  const lines = () => state.content.replace(/\n$/, "").split("\n");
  const pull = () => ({
    number: 7,
    html_url: `${web}/${REPO}/pull/7`,
    url: `${api}/repos/${REPO}/pulls/7`,
    state: state.open ? "open" : "closed",
    title: "Add the handler",
    draft: false,
    updated_at: new Date().toISOString(),
    head: { sha: state.head, ref: "feature", repo: { full_name: state.fork ? "stranger/repo" : REPO } },
    base: { sha: state.base, ref: "main", repo: { full_name: REPO } },
  });

  /** Answers one request; `path` includes the query. */
  function handle(method: string, path: string, headers: Record<string, string>, body?: string): Response {
    const url = new URL(path, api);
    const p = url.pathname;
    requests.push(`${method} ${p}`);
    const json = (v: unknown, status = 200, extra: Record<string, string> = {}) => Response.json(v as object, { status, headers: extra });
    const none = () => new Response("{}", { status: 404 });
    const auth = headers.authorization ?? "";
    if (p === "/app" || p.startsWith("/app/")) {
      if (!/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(auth)) return new Response("{}", { status: 401 });
      if (p === "/app") return json({ slug: "moose-app" });
      const asked = JSON.parse(body!) as (typeof tokens)[number];
      tokens.push(asked);
      if (asked.repositories?.includes(state.lost)) return new Response("{}", { status: 422 });
      return json({ token: "installation-token", expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: state.granted ?? asked.permissions }, 201);
    }
    if (auth !== "Bearer installation-token") return new Response("{}", { status: 401 });
    if (state.status !== 200) return new Response(state.error, { status: state.status, headers: state.headers });
    if (decodeURIComponent(p) === `/users/${BOT.login}`) return json(BOT);
    if (!p.startsWith(`/repos/${REPO}`)) return none();
    const at = p.slice(`/repos/${REPO}`.length);
    // One item a page, to go through the paging.
    const paged = <T>(items: T[]) => {
      const page = Number(url.searchParams.get("page") ?? 1);
      return json(items.slice(page - 1, page), 200, page < items.length ? { link: `<${api}${p}?page=${page + 1}>; rel="next"` } : {});
    };
    const since = Date.parse(url.searchParams.get("since") ?? "") || 0;
    const touched = (items: FakeComment[]) => paged(items.filter((c) => Date.parse(c.updated_at) >= since));
    let m: RegExpExecArray | null;
    if (at === "") return json({ default_branch: "main", visibility: state.visibility, private: state.visibility !== "public", full_name: REPO });
    if ((m = /^\/collaborators\/([^/]+)\/permission$/.exec(at))) return PERMISSIONS[m[1]!] ? json({ permission: PERMISSIONS[m[1]!] }) : none();
    if (at === "/pulls") return paged(state.open ? [pull()] : []);
    if (at === "/pulls/7") return json(pull());
    if (at === "/pulls/7/files") return paged([{ filename: "app.py", status: "added", patch: `@@ -0,0 +1,${lines().length} @@\n${lines().map((l) => `+${l}`).join("\n")}` }]);
    if (at === "/contents/app.py") return json({ encoding: "base64", sha: "c".repeat(40), content: Buffer.from(state.content).toString("base64") });
    if ((m = /^\/pulls\/7\/reviews\/(\d+)$/.exec(at))) return state.reviews[Number(m[1])] ? json({ submitted_at: state.reviews[Number(m[1])] }) : none();
    if (at === "/issues/comments") return touched(issue);
    if (at === "/pulls/comments") return touched(review);
    if ((m = /^\/(issues|pulls)\/comments\/(\d+)$/.exec(at))) {
      const found = (m[1] === "issues" ? issue : review).find((c) => c.id === Number(m![2]));
      if (!found) return none();
      if (method === "PATCH") found.body = (JSON.parse(body!) as { body: string }).body;
      return json(found);
    }
    if (at === "/issues/7/comments") return method === "POST" ? json(comment(BOT, (JSON.parse(body!) as { body: string }).body), 201) : paged(issue);
    if ((m = /^\/pulls\/7\/comments\/(\d+)\/replies$/.exec(at))) return json(comment(BOT, (JSON.parse(body!) as { body: string }).body, { replyTo: Number(m[1]) }), 201);
    if (at === "/pulls/7/comments") {
      if (method !== "POST") return paged(review);
      const c = JSON.parse(body!) as { body: string; path: string; line: number; start_line?: number; commit_id: string };
      if (c.commit_id !== state.head || c.line > lines().length) return new Response("{}", { status: 422 });
      return json(comment(BOT, c.body, c), 201);
    }
    return none();
  }

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    return handle(init?.method ?? "GET", url.pathname + url.search, init?.headers as Record<string, string>, init?.body as string | undefined);
  };

  return { fetch, handle, state, issue, review, comment, tokens, requests };
}
