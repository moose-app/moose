import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Redis } from "ioredis";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { connectorEnv, connectorSchema, createConnector } from "../src/connector/connector.js";
import { MAX_COMMIT_BYTES, MAX_REQUEST_BYTES, MAX_TRACE_BYTES, type ConnectorQuery, type ConnectorResult } from "../src/connector/protocol.js";
import { checkCall } from "../src/connector/routes.js";
import { DENIED_PATHS } from "../src/guardrails/patch.js";
import { createPublisher } from "../src/code-changes/publisher.js";
import type { CodeChange } from "../src/code-changes/store.js";
import { codeChangesSchema } from "../src/config/code-changes.js";
import { gitlabSchema } from "../src/config/gitlab.js";
import { loadConfig } from "../src/config/index.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { createConnectors } from "../src/entries/connector-queue.js";
import { createGitlabEntry, GITLAB_EVENT } from "../src/entries/gitlab.js";
import { createPortServer, type PortServer } from "../src/entries/http.js";
import { PgInbox } from "../src/inbox/index.js";
import { GitlabApi, GitlabError } from "../src/integrations/gitlab.js";
import { MemoryQueryStore, RedisQueryStore } from "../src/query-store.js";
import { replyDelivery } from "../src/replies/delivery.js";
import { gitlabReplySender, inert } from "../src/replies/gitlab.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Tx } from "../src/store/index.js";
import { APP, BOT, DEV, fakeGitlab, HEAD, hook, PUBLISH_TOKEN, PUBLISHER } from "./connector-fakes.js";

// The private network connector (docs/design/027). MOOSE_TEST_DATABASE_URL: see test/database.test.ts;
// MOOSE_TEST_REDIS_URL: see test/shared-state.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const redisUrl = process.env.MOOSE_TEST_REDIS_URL;

const KEY = "k".repeat(40);
const KEY2 = "j".repeat(40);
const SECRET = "s".repeat(32);
/** The address Moose knows, which it never connects to, and the connector's own. */
const MOOSE_SIDE = "https://gitlab.example.com";
const INSIDE = "https://gitlab.internal.example.com";
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const stoppers: (() => unknown)[] = [];
afterEach(async () => {
  for (const stop of stoppers.splice(0).reverse()) await stop();
});

async function until(what: () => unknown) {
  for (let i = 0; i < 300; i++) {
    if (await what()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out");
}

/** Moose's relay with the connectors' routes. */
async function moose(o: Partial<Parameters<typeof createConnectors>[0]> = {}) {
  const connectors = createConnectors({ keys: { site1: [KEY], site2: [KEY2] }, pollWaitSec: 1, isDraining: () => false, log: quiet, waitMs: 1_500, ...o });
  const server = createPortServer({ routes: { "/connectors/v1/": connectors.route }, log: quiet, name: "relay" });
  await server.listen(0, "127.0.0.1");
  const url = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
  stoppers.push(() => (connectors.stop(), server.close(0), connectors.close()));
  const api = new GitlabApi({ baseUrl: MOOSE_SIDE, token: "", fetch: connectors.fetchVia("site1", MOOSE_SIDE) });
  /** The publishing account's client. */
  const publisher = new GitlabApi({ baseUrl: MOOSE_SIDE, token: "", fetch: connectors.fetchVia("site1", MOOSE_SIDE, "publish") });
  return { connectors, url, api, publisher };
}

const cfgFor = (mooseUrl: string, o: { allow?: string[]; projects?: string[]; webhook?: boolean; branchPrefix?: string } = {}) =>
  connectorSchema.parse({
    moose: { url: mooseUrl, allowHttp: true },
    gitlab: { url: INSIDE, projects: o.projects ?? ["group/app"], allow: o.allow ?? ["read", "comment"], branchPrefix: o.branchPrefix ?? "moose/", ...(o.webhook !== false && { webhook: {} }) },
  });

/** A real connector: Moose over HTTP, GitLab the fake. */
function connector(
  url: string,
  gl: ReturnType<typeof fakeGitlab>,
  o: { key?: string; lose?: (query: ConnectorQuery) => boolean; hold?: (query: ConnectorQuery) => boolean; log?: typeof quiet; allow?: string[]; branchPrefix?: string } = {},
) {
  /** Queries taken and not worked on, for the test to run later. */
  const held: ConnectorQuery[] = [];
  const stop = new AbortController();
  const logs: unknown[] = [];
  const log = o.log ?? { info: (...a: unknown[]) => void logs.push(a), warn: (...a: unknown[]) => void logs.push(a), error: (...a: unknown[]) => void logs.push(a) };
  const lost = new Set<string>();
  const doFetch: typeof fetch = async (input, init) => {
    const at = String(input);
    if (new URL(at).origin === INSIDE) {
      expect(init?.redirect).toBe("error");
      return gl.handle(init?.method ?? "GET", new URL(at), (init?.headers as Record<string, string>)["private-token"], init?.body as string | undefined);
    }
    const id = /\/results\/(.+)$/.exec(at)?.[1];
    // The result of a call that was made, lost on the way back.
    if (id && lost.has(id)) return Response.json({});
    const res = await fetch(input, init);
    if (at.endsWith("/poll") && res.ok && o.hold) {
      const { queries } = (await res.json()) as { queries: { query: ConnectorQuery }[] };
      return Response.json({ queries: queries.filter((q) => !(o.hold!(q.query) && held.push(q.query))) });
    }
    if (at.endsWith("/poll") && res.ok && o.lose) {
      for (const q of ((await res.clone().json()) as { queries: { id: string; query: ConnectorQuery }[] }).queries) if (o.lose(q.query)) lost.add(q.id);
    }
    return res;
  };
  const c = createConnector({
    cfg: cfgFor(url, o),
    secrets: { key: o.key ?? KEY, token: "glpat-inside", publishToken: PUBLISH_TOKEN, webhookSecret: SECRET },
    log,
    signal: stop.signal,
    fetch: doFetch,
  });
  const running = c.run();
  const end = async () => (stop.abort(), await running);
  stoppers.push(end);
  return { c, logs, held, stop: end };
}

describe("the route table", () => {
  const to = { base: `${INSIDE}/api/v4`, projects: ["group/app", "wild/*"], allow: ["read", "comment", "publish"] as const, branchPrefix: "moose/" };
  /** The query Moose's fetch would make of a GitlabApi call. */
  async function calls(run: (api: GitlabApi) => Promise<unknown>): Promise<ConnectorQuery[]> {
    const seen: ConnectorQuery[] = [];
    const api = new GitlabApi({
      baseUrl: MOOSE_SIDE,
      token: "",
      fetch: async (input, init) => {
        const rest = new URL(String(input));
        seen.push({
          method: (init?.method ?? "GET") as ConnectorQuery["method"],
          path: rest.pathname.replace("/api/v4", ""),
          search: rest.search.slice(1),
          ...(init?.body !== undefined && { body: JSON.parse(String(init.body)) as unknown }),
        });
        return Response.json([]);
      },
    });
    await run(api);
    return seen;
  }
  const P = "group/app";
  const position = { base_sha: HEAD, start_sha: HEAD, head_sha: HEAD, old_path: "a/b.py", new_path: "a/b.py", new_line: 3 };
  const drain = async (pages: AsyncGenerator<unknown>) => void (await pages.next());
  /** Every call review, the entry and the reply outbox make. */
  const USED: Record<string, (api: GitlabApi) => Promise<unknown>> = {
    me: (a) => a.me(),
    project: (a) => a.project(P),
    member: (a) => a.member(P, 2),
    updatedMergeRequests: (a) => a.updatedMergeRequests(P, new Date()),
    openMergeRequests: (a) => a.openMergeRequests(P, new Date()),
    updatedGroupMergeRequests: (a) => a.updatedGroupMergeRequests("wild/sub", new Date()),
    openGroupMergeRequests: (a) => a.openGroupMergeRequests("wild", new Date()),
    mergeRequest: (a) => a.mergeRequest(P, 7),
    diffs: (a) => a.diffs(P, 7),
    discussions: (a) => drain(a.discussions(P, 7)),
    file: (a) => a.file(P, ".config/dir one/app.py", HEAD),
    commitParents: (a) => a.commitParents(P, HEAD),
    pipelineJobs: (a) => a.pipelineJobs(P, 5),
    jobTrace: (a) => a.jobTrace(P, 9),
    addNote: async (a) => {
      await a.addNote(P, 7, undefined, "a comment\n\\/merge is text, and so is // this");
      await a.addNote(P, 7, "0123abc", "a reply");
    },
    addDiffNote: async (a) => {
      await a.addDiffNote(P, 7, position, "on the line");
      await a.addDiffNote(P, 7, { ...position, old_line: 2 }, "on an unchanged line");
    },
    editNote: (a) => a.editNote(P, 7, 11, "edited"),
    resolveDiscussion: (a) => a.resolveDiscussion(P, 7, "0123abc"),
  };
  const commit = { branch: "moose/ab12-3", start_sha: HEAD, commit_message: "m", actions: [{ action: "create" as const, file_path: "a/b", content: "eA==", encoding: "base64" as const }] };
  const draft = { source_branch: "moose/ab12-3", target_branch: "main", title: "Draft: t", description: "d", remove_source_branch: true };
  /** Code changes' own. */
  const PUBLISH: Record<string, (api: GitlabApi) => Promise<unknown>> = {
    branch: (a) => a.branch(P, "moose/x"),
    fileMode: (a) => a.fileMode(P, "a/b", "main"),
    commit: (a) => a.commit(P, commit),
    mergeRequestFrom: (a) => a.mergeRequestFrom(P, "moose/x"),
    createMergeRequest: (a) => a.createMergeRequest(P, draft),
    describeMergeRequest: (a) => a.describeMergeRequest(P, 7, "d"),
  };

  it("knows every method of GitlabApi", () => {
    const methods = Object.getOwnPropertyNames(GitlabApi.prototype).filter((m) => !["constructor", "call", "found", "pages", "groupMergeRequests"].includes(m));
    expect([...Object.keys(USED), ...Object.keys(PUBLISH)].sort()).toEqual(methods.sort());
  });

  it.each(Object.keys(USED))("passes %s", async (name) => {
    const made = await calls(USED[name]!);
    expect(made.length).toBeGreaterThan(0);
    for (const q of made) {
      const checked = checkCall(q, to);
      expect(checked, JSON.stringify(q)).toMatchObject({ ok: true });
      if (checked.ok) expect(checked.url.startsWith(`${INSIDE}/api/v4/`)).toBe(true);
    }
  });

  /** The reads code changes make besides (src/code-changes/). */
  const SHARED = ["me", "member", "project", "file", "mergeRequest", "commitParents", "pipelineJobs", "jobTrace"];

  it.each([...Object.keys(PUBLISH), ...SHARED])("passes %s for the publishing account, with `publish` alone", async (name) => {
    const made = await calls({ ...USED, ...PUBLISH }[name]!);
    expect(made.length).toBeGreaterThan(0);
    for (const q of made) {
      expect(checkCall({ ...q, as: "publish" }, to), JSON.stringify(q)).toMatchObject({ ok: true });
      expect(checkCall({ ...q, as: "publish" }, { ...to, allow: ["read", "comment"] })).toMatchObject({ ok: false, reason: "publish is not allowed" });
    }
  });

  it.each(Object.keys(PUBLISH))("refuses %s for the account that comments", async (name) => {
    for (const q of await calls(PUBLISH[name]!))
      expect(checkCall(q, to), JSON.stringify(q)).toMatchObject({ ok: false, reason: expect.stringMatching(/only the publishing account|a query field is not allowed/) });
  });

  it.each(Object.keys(USED).filter((n) => !SHARED.includes(n)))("refuses %s for the publishing account", async (name) => {
    for (const q of await calls(USED[name]!)) expect(checkCall({ ...q, as: "publish" }, to), JSON.stringify(q)).toMatchObject({ ok: false });
  });

  it("is spoken to in a way a connector before phase 3 refuses", async () => {
    // Its query schema was strict and had no `as`.
    const before = z.strictObject({ method: z.string(), path: z.string(), search: z.string(), body: z.unknown().optional() });
    const seen: unknown[] = [];
    const store = new MemoryQueryStore<ConnectorQuery, ConnectorResult>();
    vi.spyOn(store, "submit").mockImplementation(async (_, q) => (seen.push(q), undefined));
    await store.seen("site1");
    const m = await moose({ store });
    await m.publisher.me().catch(() => {});
    await m.api.me().catch(() => {});
    expect(seen.map((q) => before.safeParse(q).success)).toEqual([false, true]);
  });

  const P7 = "/projects/group%2Fapp/merge_requests/7";
  const get = (path: string, search = ""): ConnectorQuery => ({ method: "GET", path, search });
  const post = (path: string, body: unknown): ConnectorQuery => ({ method: "POST", path, search: "", body });
  const REFUSED: [string, unknown][] = [
    ["an unlisted project", get("/projects/group%2Fother")],
    ["a project by number", get("/projects/42")],
    ["another host in the path", get("//evil.example.com/api/v4/user")],
    ["a full URL", get("https://evil.example.com/user")],
    ["a method no row has", { method: "DELETE", path: `${P7}/notes/1`, search: "" }],
    ["merging", { method: "PUT", path: `${P7}/merge`, search: "" }],
    ["approving", post(`${P7}/approve`, {})],
    ["a project's variables", get("/projects/group%2Fapp/variables")],
    ["an unlisted query field", get("/projects/group%2Fapp", "statistics=true")],
    ["a token in the query", get("/user", "private_token=x")],
    ["a repeated query field", get(`${P7}/diffs`, "page=1&page=2")],
    ["an unlisted body field", post(`${P7}/notes`, { body: "hi", confidential: true })],
    ["a body where none goes", { method: "GET", path: "/user", search: "", body: {} }],
    ["an edit of the title", { method: "PUT", path: P7, search: "", body: { title: "x" } }],
    ["a .. segment", get("/projects/group%2Fapp/merge_requests/../variables")],
    ["an encoded .. segment", get("/projects/group%2Fapp/%2e%2e/%2E%2E/admin")],
    ["a . segment", get("/projects/./user")],
    ["a .. inside a file path", get("/projects/group%2Fapp/repository/files/a%2F..%2Fb", "ref=main")],
    ["a quick action", post(`${P7}/notes`, { body: "/merge" })],
    ["a quick action below text", post(`${P7}/notes`, { body: "Looks good.\n  /approve" })],
    ["a quick action after a carriage return", post(`${P7}/discussions/abc/notes`, { body: "x\r/close" })],
    ["a quick action on a diff line", post(`${P7}/discussions`, { body: "/label ~x", position: { position_type: "text", ...position } })],
    ["a quick action in an edit", { method: "PUT", path: `${P7}/notes/1`, search: "", body: { body: "/unassign" } }],
  ];

  it.each(REFUSED)("lets %s reach no GitLab", async (_, query) => {
    const gl = fakeGitlab();
    const c = createConnector({
      cfg: cfgFor("https://relay.example.com"),
      secrets: { key: KEY, token: "t" },
      log: quiet,
      signal: new AbortController().signal,
      fetch: async () => (gl.calls.push("made"), Response.json({})),
    });
    expect(await c.answer(query, 1000)).toEqual({ status: 403, body: "" });
    expect(gl.calls).toEqual([]);
  });

  const PROJECT = "/projects/group%2Fapp";
  const publish = (method: "POST" | "PUT", path: string, body: unknown): ConnectorQuery => ({ method, path: `${PROJECT}${path}`, search: "", body, as: "publish" });
  const commitOf = (over: object) => publish("POST", "/repository/commits", { ...commit, ...over });
  const file = (over: object) => commitOf({ actions: [{ ...commit.actions[0], ...over }] });
  const mr = (over: object) => publish("POST", "/merge_requests", { ...draft, ...over });
  const NOT_PUBLISHED: [string, ConnectorQuery, string][] = [
    ["a branch outside the prefix", commitOf({ branch: "main" }), "is not under gitlab.branchPrefix"],
    ["a branch of another bot's name", commitOf({ branch: "mybot/ab12" }), 'the branch "mybot/ab12" is not under gitlab.branchPrefix "moose/"'],
    ["a branch in another case", commitOf({ branch: "Moose/ab12" }), "branchPrefix"],
    ["the prefix alone", commitOf({ branch: "moose/" }), "branchPrefix"],
    ["a branch below the prefix that climbs", commitOf({ branch: "moose/../main" }), "branchPrefix"],
    ["a branch that is a full ref", commitOf({ branch: "refs/heads/moose/x" }), "branchPrefix"],
    ["a forced commit", commitOf({ force: true }), "body is not allowed"],
    ["a commit started from a branch", commitOf({ start_branch: "main" }), "body is not allowed"],
    ["a commit started from another project", commitOf({ start_project: "group/other" }), "body is not allowed"],
    ["a start that is no full commit id", commitOf({ start_sha: "main" }), "body is not allowed"],
    ["another author", commitOf({ author_email: "x@example.com" }), "body is not allowed"],
    ["a quick action in the commit message", commitOf({ commit_message: "m\n/tag v1" }), "quick action"],
    ["no action", commitOf({ actions: [] }), "body is not allowed"],
    ["a move", file({ action: "move", previous_path: ".gitlab-ci.yml" }), "body is not allowed"],
    ["a previous path", file({ previous_path: "x" }), "body is not allowed"],
    ["a change of mode", commitOf({ actions: [{ action: "chmod", file_path: "a", execute_filemode: true }] }), "body is not allowed"],
    ["a new executable", file({ execute_filemode: true }), "body is not allowed"],
    ["an update that would apply twice", file({ action: "update" }), "body is not allowed"],
    ...[".gitlab-ci.yml", ".GitLab-CI.yml", "deploy/x.gitlab-ci.yml", ".github/workflows/a.yml", ".gitlab/ci/a.yml", "ci/run.sh", "Jenkinsfile", "docs/CODEOWNERS", ".gitmodules"].map(
      (p): [string, ConnectorQuery, string] => [`the CI or protected file ${p}`, file({ file_path: p }), "CI or protected"],
    ),
    ...[
      "./.gitlab-ci.yml",
      "a/../.gitlab-ci.yml",
      "/.gitlab-ci.yml",
      "a//b",
      ".gitlab%2Dci.yml",
      "%2e%2e/x",
      "a\\..\\.gitlab-ci.yml",
      ".gitlab-ci.yml ",
      " ci/run.sh",
      ".gitlab-ci.yml\n",
      ".git/config",
      "a/./b",
      "ci/a\u2028b.yml",
      ".github/a\u2029b",
    ].map((p): [string, ConnectorQuery, string] => [`the path ${JSON.stringify(p)}`, file({ file_path: p }), "not plain"]),
    ["a denied file behind an allowed one", commitOf({ actions: [commit.actions[0], { ...commit.actions[0], file_path: "ci/x" }] }), "CI or protected"],
    ["a merge request from another branch", mr({ source_branch: "main" }), "branchPrefix"],
    ["a merge request to another project", mr({ target_project_id: 2 }), "body is not allowed"],
    ["one that is no draft", mr({ title: "t" }), "Draft:"],
    ["a title that only looks like a draft's", mr({ title: "draft:t" }), "Draft:"],
    ["a title of two lines", mr({ title: "Draft: t\n/merge" }), "Draft:"],
    ["reviewers, labels and the like", mr({ labels: "x" }), "body is not allowed"],
    ["a quick action in a description", mr({ description: "Fine.\n/merge" }), "quick action"],
    ["one in a code block", mr({ description: "```\n/approve\n```" }), "quick action"],
    ["one in a new description", publish("PUT", "/merge_requests/8", { description: "x\r/merge" }), "quick action"],
    ["a new title", publish("PUT", "/merge_requests/8", { description: "d", title: "ready" }), "body is not allowed"],
    ["closing a merge request", publish("PUT", "/merge_requests/8", { state_event: "close" }), "body is not allowed"],
    ["merging as the publishing account", publish("PUT", "/merge_requests/8/merge", {}), "no such call"],
    ["a comment as the publishing account", publish("POST", "/merge_requests/8/notes", { body: "hi" }), "not a call of the publishing account"],
    ["another account's name", { ...commitOf({}), as: "comment" as never }, ""],
  ];
  const publishing = (gl: ReturnType<typeof fakeGitlab>, allow = ["read", "comment", "publish"]) =>
    createConnector({
      cfg: cfgFor("https://relay.example.com", { allow }),
      secrets: { key: KEY, token: "t", publishToken: PUBLISH_TOKEN },
      log: quiet,
      signal: new AbortController().signal,
      fetch: async (input, init) => gl.handle(init?.method ?? "GET", new URL(String(input)), (init?.headers as Record<string, string>)["private-token"], init?.body as string | undefined),
    });

  it.each(NOT_PUBLISHED)("lets %s reach no GitLab, and says why", async (_, query, why) => {
    const gl = fakeGitlab();
    const r = await publishing(gl).answer(query, 1000);
    expect(r.status).toBe(403);
    expect(r.body).toContain(why);
    expect(gl.calls).toEqual([]);
  });

  it("counts the reads before a write towards the 600", async () => {
    const gl = fakeGitlab();
    const c = publishing(gl);
    // Three reads and the write each.
    for (let i = 0; i < 150; i++) await c.answer(commitOf({ branch: `moose/n${i}`, start_sha: gl.BASE }), 1000);
    expect(gl.calls).toHaveLength(600);
    expect(await c.answer(commitOf({ branch: "moose/last" }), 1000)).toMatchObject({ status: 429 });
    expect(gl.calls).toHaveLength(600);
  });

  /** Every call that carries text of Moose's. */
  const TEXTS: Record<string, (s: string) => ConnectorQuery> = {
    "a new description": (s) => mr({ description: s }),
    "a changed description": (s) => publish("PUT", "/merge_requests/8", { description: s }),
    "a note": (s) => post(`${P7}/notes`, { body: s }),
    "an edited note": (s) => ({ method: "PUT", path: `${P7}/notes/1`, search: "", body: { body: s } }),
    "a comment on a line": (s) => post(`${P7}/discussions`, { body: s, position: { position_type: "text", ...position } }),
    "a reply": (s) => post(`${P7}/discussions/abc/notes`, { body: s }),
    "a commit message": (s) => commitOf({ commit_message: s }),
  };
  // GitLab deletes every carriage return before it looks for quick actions.
  const SPLIT = ["/\rready", "a\n/\r\rready", " /r\ready"];

  it.each(Object.keys(TEXTS))("refuses a quick action split by carriage returns in %s, and passes CRLF", (name) => {
    for (const s of SPLIT) expect(checkCall(TEXTS[name]!(s), to), JSON.stringify(s)).toMatchObject({ ok: false, reason: "the text holds a quick action" });
    for (const s of ["a\r\nb\r\n", "see a/b\r\n\r\n- c/\r\nd", "/\r\nready", "\\/ready\r\n// x"]) expect(checkCall(TEXTS[name]!(s), to), JSON.stringify(s)).toMatchObject({ ok: true });
  });

  it("passes such a line once Moose has defused it", () => {
    for (const s of [...SPLIT, "\n \r/ready", "\r\r/\rready"]) {
      expect(inert(s).replaceAll("\r", ""), JSON.stringify(s)).not.toMatch(/^\s*\/[a-z]/im);
      expect(checkCall(post(`${P7}/notes`, { body: inert(s) }), to), JSON.stringify(s)).toMatchObject({ ok: true });
    }
  });

  it("denies every pattern a patch is denied", () => {
    for (const p of DENIED_PATHS)
      expect(checkCall(file({ file_path: p.replaceAll("**/", "x/").replaceAll("**", "x").replaceAll("*", "x") }), to), p).toMatchObject({ ok: false, reason: "it changes a CI or protected file" });
  });

  it("writes nothing where the branch, the project's CI file or the merge request forbids it", async () => {
    const gl = fakeGitlab();
    const c = publishing(gl);
    const refused = async (q: ConnectorQuery, why: string) => expect(await c.answer(q, 1000), why).toMatchObject({ status: 403, body: expect.stringContaining(why) });
    await refused(commitOf({ start_sha: undefined }), "does not exist");
    gl.branches.set("moose/ab12-3", { sha: gl.BASE, protected: false });
    await refused(commitOf({}), "start_sha is for a new branch");
    gl.branches.set("moose/ab12-3", { sha: gl.BASE, protected: true });
    await refused(commitOf({ start_sha: undefined }), "the default or a protected one");
    gl.branches.delete("moose/ab12-3");
    gl.project.ci_config_path = "build/pipeline.yml";
    await refused(file({ file_path: "Build/pipeline.yml" }), "the project's CI file");
    gl.project.ci_config_path = "x.yml@group/pipelines";
    await refused(commitOf({}), "outside this repository");
    gl.project.ci_config_path = undefined;
    await refused(commitOf({ start_sha: "f".repeat(40) }), "on no branch");
    const fork = "e".repeat(40);
    gl.commits.set(fork, { id: fork, message: "a fork's", files: new Map() });
    await refused(commitOf({ start_sha: fork }), "on no branch");
    await refused({ ...commitOf({}), later: 1 } as never, "not a query this version knows");
    await refused(publish("PUT", "/merge_requests/8", { description: "d" }), "no such merge request");
    const other = { iid: 8, web_url: "", title: "t", state: "opened", sha: HEAD, source_branch: "feature", source_project_id: 1, target_project_id: 1, description: "", head_pipeline: null };
    gl.mrs.push(other);
    await refused(publish("PUT", "/merge_requests/8", { description: "d" }), "branchPrefix");
    Object.assign(other, { source_branch: "moose/ab12", source_project_id: 2 });
    await refused(publish("PUT", "/merge_requests/8", { description: "d" }), "another project");
    expect(gl.writes).toEqual([]);
    other.source_project_id = 1;
    expect(await c.answer(publish("PUT", "/merge_requests/8", { description: "d" }), 1000)).toMatchObject({ status: 200 });
  });

  it("writes nothing when what it reads first does not answer, and passes on the status", async () => {
    const made: string[] = [];
    const answer = (status: number) =>
      createConnector({
        cfg: cfgFor("https://relay.example.com", { allow: ["read", "publish"] }),
        secrets: { key: KEY, token: "t", publishToken: "p" },
        log: quiet,
        signal: new AbortController().signal,
        fetch: async (_, init) => (made.push(init?.method ?? "GET"), new Response(null, { status, headers: { "retry-after": "5" } })),
      }).answer(commitOf({}), 1000);
    expect(await answer(503)).toEqual({ status: 503, retryAfterSec: 5, body: "" });
    expect(await answer(429)).toMatchObject({ status: 429, retryAfterSec: 5 });
    expect(new Set(made)).toEqual(new Set(["GET"]));
  });

  it("reads a hostile description, title and path quickly", () => {
    const started = Date.now();
    for (const s of ["\n ".repeat(150_000), "\u2028".repeat(150_000), " ".repeat(400_000), "/".repeat(400_000), "\r".repeat(400_000), "/\r".repeat(200_000)]) {
      checkCall(mr({ description: s }), to);
      checkCall(mr({ title: `Draft: ${s}` }), to);
    }
    for (const s of ["a/".repeat(500), "x".repeat(1000), ".gitlab-ci".repeat(100)])
      checkCall(commitOf({ actions: Array.from({ length: 100 }, () => ({ ...commit.actions[0], file_path: `${s}z` })) }), to);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("allows no comment with `read` alone", () => {
    expect(checkCall(post(`${P7}/notes`, { body: "hi" }), { ...to, allow: ["read"] })).toMatchObject({ ok: false, reason: "comment is not allowed" });
  });

  it("takes the project's spelling from its own list", () => {
    expect(checkCall(get("/projects/GROUP%2FApp"), to)).toMatchObject({ ok: true, url: `${INSIDE}/api/v4/projects/group%2Fapp` });
  });
});

describe("the connector's calls", () => {
  const make = (fetch: typeof globalThis.fetch, o: { url?: string; now?: () => number } = {}) => {
    const cfg = cfgFor("https://relay.example.com");
    return createConnector({
      cfg: { ...cfg, gitlab: { ...cfg.gitlab, url: o.url ?? INSIDE } },
      secrets: { key: KEY, token: "t" },
      log: quiet,
      signal: new AbortController().signal,
      fetch,
      ...(o.now && { now: o.now }),
    });
  };
  const get: ConnectorQuery = { method: "GET", path: "/user", search: "" };
  const post: ConnectorQuery = { method: "POST", path: "/projects/group%2Fapp/merge_requests/7/notes", search: "", body: { body: "hi" } };

  it("follows no redirect", async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url!);
      res.writeHead(302, { location: "/elsewhere" }).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    stoppers.push(() => void server.close());
    const c = make(fetch, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    expect(await c.answer(get, 1000)).toEqual({ status: 502, body: "" });
    expect(hits).toEqual(["/api/v4/user"]);
  });

  it("makes at most 600 calls a minute", async () => {
    let now = 1_000_000;
    let made = 0;
    const c = make(async () => (made++, Response.json({})), { now: () => now });
    for (let i = 0; i < 600; i++) await c.answer(get, 1000);
    expect(await c.answer(get, 1000)).toMatchObject({ status: 429, retryAfterSec: 60 });
    expect(made).toBe(600);
    now += 60_000;
    expect(await c.answer(get, 1000)).toMatchObject({ status: 200 });
  });

  it("refuses an answer over 8 MB, a write's as maybe done, and keeps the end of a long job log", async () => {
    const big = "x".repeat(8 * 1024 * 1024 + 1);
    const c = make(async () => new Response(big));
    expect(await c.answer(get, 5000)).toEqual({ status: 413, body: "" });
    expect(await c.answer(post, 5000)).toEqual({ status: 502, body: "" });
    const log = `start${"y".repeat(9 * 1024 * 1024)}the end`;
    const trace = await make(async () => new Response(log)).answer({ method: "GET", path: "/projects/group%2Fapp/jobs/1/trace", search: "" }, 5000);
    expect(trace.status).toBe(200);
    expect(trace.body).toHaveLength(MAX_TRACE_BYTES);
    expect(trace.body.endsWith("the end")).toBe(true);
  });

  it("passes on GitLab's status, next page and wait, and no error body", async () => {
    const c = make(async () => new Response("secret detail", { status: 429, headers: { "retry-after": "7" } }));
    expect(await c.answer(get, 1000)).toEqual({ status: 429, retryAfterSec: 7, body: "" });
    expect(await make(async () => new Response("[]", { headers: { "x-next-page": "2" } })).answer(get, 1000)).toEqual({ status: 200, nextPage: "2", body: "[]" });
  });

  it("starts only with https for GitLab and Moose, a long key and `read`", () => {
    const file = (moose: string, gitlab = "https://gitlab.example.com", allow = "[read]") =>
      `moose: { url: ${moose} }\ngitlab: { url: ${gitlab}, projects: [group/app], allow: ${allow}, webhook: {} }`;
    const env = { MOOSE_CONNECTOR_CONFIG: "f", MOOSE_CONNECTOR_KEY: KEY, GITLAB_TOKEN: "t", GITLAB_WEBHOOK_SECRET: SECRET };
    const load = (text: string, over: Record<string, string> = {}) => connectorEnv({ ...env, ...over }, () => text);
    expect(load(file("https://relay.example.com"))).toMatchObject({ cfg: { gitlab: { webhook: { port: 3003 } } } });
    expect(load(file("http://relay.example.com"))).toContain("https");
    expect(load(file("https://relay.example.com", "http://gitlab.example.com"))).toContain("gitlab.url");
    expect(load(file("https://relay.example.com", undefined, "[comment]"))).toContain("needs read");
    expect(load(file("https://relay.example.com", undefined, "[read, publish]"))).toContain("gitlab.branchPrefix: is needed");
    const publishes = (prefix = "moose/") => file("https://relay.example.com", undefined, `[read, publish], branchPrefix: "${prefix}"`);
    expect(load(publishes())).toContain("needs GITLAB_PUBLISH_TOKEN");
    expect(load(publishes(), { GITLAB_PUBLISH_TOKEN: "t" })).toContain("another account's token");
    expect(load(publishes(), { GITLAB_PUBLISH_TOKEN: "p" })).toMatchObject({ secrets: { token: "t", publishToken: "p" } });
    for (const prefix of ["", "/", "moose", "a/b/", "../", "Moose/"]) expect(load(publishes(prefix), { GITLAB_PUBLISH_TOKEN: "p" }), prefix).toContain("gitlab.branchPrefix");
    // Without `publish`, the token goes nowhere.
    expect(load(file("https://relay.example.com"), { GITLAB_PUBLISH_TOKEN: "p" })).toMatchObject({ secrets: expect.not.objectContaining({ publishToken: "p" }) });
    expect(load(file("https://relay.example.com"), { MOOSE_CONNECTOR_KEY: "short" })).toContain("32");
    expect(load(file("https://relay.example.com"), { GITLAB_WEBHOOK_SECRET: "short" })).toContain("GITLAB_WEBHOOK_SECRET");
  });
});

describe("a page too large for the connector", () => {
  /** 250 diffs; a page that holds the 150th is too large while it holds more than `most`. */
  const gitlab = (most: number) =>
    new GitlabApi({
      baseUrl: MOOSE_SIDE,
      token: "",
      fetch: async (input) => {
        const q = new URL(String(input)).searchParams;
        const [size, page] = [Number(q.get("per_page")), Number(q.get("page"))];
        const from = (page - 1) * size;
        if (from <= 149 && 149 < from + size && size > most) return new Response(null, { status: 413 });
        const items = Array.from({ length: Math.min(size, 250 - from) }, (_, i) => ({ new_path: `f${from + i}` }));
        return Response.json(items, { headers: { "x-next-page": from + size < 250 ? String(page + 1) : "" } });
      },
    });

  it("is asked for again in smaller pages, each item once", async () => {
    expect((await gitlab(1).diffs("group/app", 7)).map((d) => d.new_path)).toEqual(Array.from({ length: 250 }, (_, i) => `f${i}`));
  });

  it("is bounded by the items read, not by the requests", async () => {
    let requests = 0;
    const api = new GitlabApi({
      baseUrl: MOOSE_SIDE,
      token: "",
      fetch: async (input) => {
        const q = new URL(String(input)).searchParams;
        requests++;
        if (Number(q.get("per_page")) > 20) return new Response(null, { status: 413 });
        return Response.json([{ new_path: "f" }], { headers: { "x-next-page": String(Number(q.get("page")) + 1) } });
      },
    });
    await expect(api.diffs("group/app", 7)).rejects.toMatchObject({ status: 413, permanent: true, message: "GitLab: HTTP 413 (more than 10000 items)" });
    // 500 pages of 20, and a refused try at 100 first and wherever the pages line up.
    expect(requests).toBeGreaterThan(500);
  });

  it("is given up for good when one item is too large", async () => {
    await expect(gitlab(0).diffs("group/app", 7)).rejects.toMatchObject({ status: 413, permanent: true });
  });
});

describe("gitlab.via in Moose's configuration", () => {
  const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f", DATABASE_URL: "postgres://x", KEY };
  const yaml = (more = "", via = "site1") => `
database: { urlFromEnv: DATABASE_URL }
connectors: { site1: { keyFromEnv: KEY } }
gitlab: { baseUrl: "https://gitlab.example.com", projects: [group/app], via: ${via} }
${more}`;
  const load = (over: Record<string, string> = {}, text = yaml()) => loadConfig({ ...env, ...over }, () => text);

  it("starts with no GitLab token and no webhook secret", () => {
    const cfg = load();
    expect(cfg.secrets.gitlab).toEqual({});
    expect(cfg.secrets.connectorKeys).toEqual({ site1: [KEY] });
    expect(load({ GITLAB_WEBHOOK_SECRET: SECRET }).secrets.gitlab).toEqual({ webhookSecret: SECRET });
  });

  it.each(["GITLAB_TOKEN", "GITLAB_PUBLISH_TOKEN"])("refuses %s", (name) => {
    expect(() => load({ [name]: "glpat-x" })).toThrow(`${name} must not be set`);
  });

  it("takes code changes with a code runner inside, and still no token", () => {
    const changes = (runner: string) =>
      yaml(`writeControls: { sre: [UAAA, UBBB], notifyChannel: CSRE }
jobQueue: { runners: { code: { keyFromEnv: RUNNER, ${runner} } } }
codeChanges: { repos: { app: { project: group/app } } }`);
    const cfg = load({ RUNNER: KEY2 }, changes("kinds: [code], hosts: [gitlab]"));
    expect(cfg.codeChanges).toBeDefined();
    expect(cfg.secrets.gitlabPublishToken).toBeUndefined();
    expect(() => load({ RUNNER: KEY2 }, changes("kinds: [code]"))).toThrow("must be stated with gitlab.via");
    expect(() => load({ RUNNER: KEY2 }, changes("kinds: [code], hosts: [github]"))).toThrow("serves gitlab");
    expect(() => load({ RUNNER: KEY2 }, changes("kinds: [review], hosts: [gitlab]"))).toThrow("kind code");
    expect(() => load({ RUNNER: KEY2, GITLAB_PUBLISH_TOKEN: "p" }, changes("kinds: [code], hosts: [gitlab]"))).toThrow("GITLAB_PUBLISH_TOKEN must not be set");
  });

  it("refuses an unknown connector, and a key that is another's or short", () => {
    expect(() => load({}, yaml("", "elsewhere"))).toThrow("not in connectors");
    expect(() => load({ RUNNER: KEY }, yaml("jobQueue: { runners: { r: { keyFromEnv: RUNNER, kinds: [review], hosts: [gitlab] } } }"))).toThrow("also");
    expect(() => load({ KEY: "short" })).toThrow("32");
  });

  it("keeps the relay port apart from the Slack and O2 ports with connectors alone", () => {
    expect(() => load({}, yaml("peerRelay: { port: 3000 }"))).toThrow("must differ from slack.port");
  });

  it.each(["review", "code"])("refuses a %s runner that does not state hosts", (kind) => {
    const runner = (hosts: string) => yaml(`jobQueue: { runners: { r: { keyFromEnv: RUNNER, kinds: [${kind}]${hosts} } } }`);
    expect(() => load({ RUNNER: KEY2 }, runner(""))).toThrow("must be stated with gitlab.via");
    expect(load({ RUNNER: KEY2 }, runner(", hosts: [github]")).secrets.runners!.r!.hosts).toEqual(["github"]);
    // Without via, both hosts as before.
    const direct = runner("").replace(", via: site1", "");
    expect(load({ RUNNER: KEY2, GITLAB_TOKEN: "t", GITLAB_WEBHOOK_SECRET: SECRET }, direct).secrets.runners!.r!.hosts).toEqual(["github", "gitlab"]);
  });
});

describe("Moose and a connector", () => {
  it("reads and comments through it, sending no headers", async () => {
    const gl = fakeGitlab();
    const m = await moose();
    const viaConnector = m.connectors.fetchVia("site1", MOOSE_SIDE);
    connector(m.url, gl);
    await until(async () => (await m.api.me().catch(() => undefined)) !== undefined);
    expect(await m.api.me()).toEqual(BOT);
    gl.note(DEV, "one");
    gl.note(DEV, "two");
    const pages = [];
    for await (const page of m.api.discussions("group/app", 7)) pages.push(...page);
    expect(pages.map((d) => d.notes[0]!.body)).toEqual(["one", "two"]);
    await expect(m.api.project("group/other")).rejects.toMatchObject({ status: 403, permanent: true });
    await expect(m.api.mergeRequest("group/app", 8)).resolves.toBeUndefined();
    expect([...gl.tokens]).toEqual(["glpat-inside"]);
    expect(await (await viaConnector(`${MOOSE_SIDE}/api/v4/user`, { headers: { "private-token": "leaked" } })).json()).toEqual(BOT);
    expect([...gl.tokens]).toEqual(["glpat-inside"]);
    expect(m.connectors.render()).toContain('moose_connector_up{connector="site1"} 1');
    expect(m.connectors.render()).toContain('moose_connector_up{connector="site2"} 0');
    expect(m.connectors.render().join("\n")).toMatch(/moose_connector_calls_total\{connector="site1",outcome="rejected"\} 2/);
  });

  it("says a call was not sent when no connector polls, and maybe sent when one took it and said nothing", async () => {
    const gl = fakeGitlab();
    const m = await moose();
    await expect(m.api.addNote("group/app", 7, undefined, "x")).rejects.toMatchObject({ status: 429, retryAfterSec: 30 });
    const c = connector(m.url, gl, { lose: (q) => q.method === "POST" });
    await until(() => m.connectors.render().includes('moose_connector_up{connector="site1"} 1'));
    const lost = (await m.api.addNote("group/app", 7, undefined, "x").catch((e: unknown) => e)) as GitlabError;
    expect(lost.status).toBeUndefined();
    expect(gl.posted).toHaveLength(1);
    await c.stop();
    // Queued and never taken.
    await expect(m.api.addNote("group/app", 7, undefined, "y")).rejects.toMatchObject({ status: 429 });
    expect(gl.posted).toHaveLength(1);
  });

  it("drops a query whose poll was sent more than 30 s ago", async () => {
    let now = 1_000_000;
    let made = 0;
    const stop = new AbortController();
    const c = createConnector({
      cfg: cfgFor("http://relay.example.com"),
      secrets: { key: KEY, token: "t" },
      log: quiet,
      signal: stop.signal,
      now: () => now,
      fetch: async (input) => {
        if (new URL(String(input)).origin === INSIDE) return (made++, Response.json({}));
        now += 31_000;
        stop.abort();
        return Response.json({ queries: [{ id: randomUUID(), query: { method: "GET", path: "/user", search: "" }, timeoutMs: 1000 }] });
      },
    });
    await c.run();
    expect(made).toBe(0);
  });

  it("says a query polled too late to run was not sent", async () => {
    let skew = 0;
    const store = new MemoryQueryStore<ConnectorQuery, ConnectorResult>(() => Date.now() + skew);
    const m = await moose({ store });
    await store.seen("site1");
    const submit = vi.spyOn(store, "submit");
    const sent = m.api.addNote("group/app", 7, undefined, "x").catch((e: unknown) => e);
    await until(() => submit.mock.calls.length);
    // 1.5 s of its 10 are left.
    skew = 8_500;
    const poll = await fetch(`${m.url}/connectors/v1/poll`, { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify({ slots: 1 }) });
    expect(await poll.json()).toEqual({ queries: [] });
    expect(await sent).toMatchObject({ status: 429, retryAfterSec: 30 });
    expect(m.connectors.render()).toContain('moose_connector_calls_total{connector="site1",outcome="not_sent"} 1');
  });

  it("counts a 429 from GitLab or the connector's limit as rejected", async () => {
    const m = await moose();
    const stop = new AbortController();
    stoppers.push(() => stop.abort());
    const c = createConnector({
      cfg: cfgFor(m.url),
      secrets: { key: KEY, token: "t" },
      log: quiet,
      signal: stop.signal,
      fetch: async (input, init) => (new URL(String(input)).origin === INSIDE ? new Response(null, { status: 429 }) : fetch(input, init)),
    });
    const running = c.run();
    stoppers.push(async () => (stop.abort(), await running));
    await until(() => m.connectors.render().includes('moose_connector_up{connector="site1"} 1'));
    await expect(m.api.me()).rejects.toMatchObject({ status: 429 });
    expect(m.connectors.render()).toContain('moose_connector_calls_total{connector="site1",outcome="rejected"} 1');
    expect(m.connectors.render()).toContain('moose_connector_calls_total{connector="site1",outcome="not_sent"} 0');
  });

  it("says a GET was not sent when the store fails, and that a write may have been", async () => {
    const down = () => Promise.reject(new Error("down"));
    const store = new MemoryQueryStore<ConnectorQuery, ConnectorResult>();
    vi.spyOn(store, "up").mockImplementation(down);
    const m = await moose({ store });
    await expect(m.api.me()).rejects.toMatchObject({ status: 429 });
    await expect(m.api.addNote("group/app", 7, undefined, "x")).rejects.toMatchObject({ status: 429 });
    vi.mocked(store.up).mockResolvedValue(true);
    vi.spyOn(store, "submit").mockImplementation(down);
    await expect(m.api.me()).rejects.toMatchObject({ status: 429 });
    // No status: the reply outbox searches before it posts again.
    await expect(m.api.addNote("group/app", 7, undefined, "x")).rejects.toMatchObject({ status: undefined });
    expect(m.connectors.render()).toContain('moose_connector_calls_total{connector="site1",outcome="unsure"} 1');
  });

  it("refuses a wrong key, and a key's queries stay its own", async () => {
    const gl = fakeGitlab();
    const m = await moose();
    const bad = connector(m.url, gl, { key: "w".repeat(40) });
    await until(() => JSON.stringify(bad.logs).includes("HTTP 401: Moose does not know this key"));
    connector(m.url, gl, { key: KEY2 });
    await until(() => m.connectors.render().includes('moose_connector_up{connector="site2"} 1'));
    // Only site1 may answer for site1.
    await expect(m.api.me()).rejects.toMatchObject({ status: 429 });
    expect(gl.calls).toEqual([]);
  });

  it("receives four results of a connector at once, and a refused one is sent again", async () => {
    const m = await moose();
    const post = (body: BodyInit, key = KEY) =>
      fetch(`${m.url}/connectors/v1/results/${randomUUID()}`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body, duplex: "half" } as RequestInit).then((r) => r.status);
    const held: ReadableStreamDefaultController<Uint8Array>[] = [];
    const slow = Array.from({ length: 4 }, () => post(new ReadableStream<Uint8Array>({ start: (c) => (held.push(c), c.enqueue(new TextEncoder().encode('{"status":200,'))) })));
    const result = JSON.stringify({ status: 200, body: "x".repeat(2 * 1024 * 1024) });
    await until(async () => (await post(result)) === 429);
    // Another connector is not held up: nobody waits for its id.
    expect(await post(result, KEY2)).toBe(404);
    for (const c of held) (c.enqueue(new TextEncoder().encode('"body":""}')), c.close());
    expect(await Promise.all(slow)).toEqual([404, 404, 404, 404]);
    expect(await post(result)).toBe(404);

    // The connector's side of a 429.
    const gl = fakeGitlab();
    let asked = false;
    let refused = 0;
    let delivered = 0;
    const stop = new AbortController();
    const c = createConnector({
      cfg: cfgFor("http://relay.example.com"),
      secrets: { key: KEY, token: "t" },
      log: quiet,
      signal: stop.signal,
      fetch: async (input, init) => {
        const at = String(input);
        if (new URL(at).origin === INSIDE) return gl.handle("GET", new URL(at), "t", undefined);
        if (at.endsWith("/poll")) {
          const queries = asked ? [] : [{ id: randomUUID(), query: { method: "GET", path: "/user", search: "" }, timeoutMs: 1000 }];
          asked = true;
          // A poll that answers at once would leave no time for anything else.
          if (!queries.length) await new Promise((r) => setTimeout(r, 20));
          return Response.json({ queries });
        }
        if (!refused++) return new Response("{}", { status: 429 });
        delivered++;
        stop.abort();
        return Response.json({});
      },
    });
    await c.run();
    expect([refused > 0, delivered]).toEqual([true, 1]);
  });

  it.skipIf(!redisUrl)("serves a call of one replica by a connector polling the other, with Redis", async () => {
    const clients = [new Redis(redisUrl!), new Redis(redisUrl!)] as const;
    stoppers.push(() => clients.forEach((c) => c.disconnect()));
    await clients[0].del("connector:{site1}:q", "connector:{site1}:seen");
    const own = clients.map((c) => vi.spyOn(c, "duplicate"));
    const [a, b] = [await moose({ redis: clients[0] }), await moose({ redis: clients[1] })];
    // Results of up to 16 MB do not fit the shared client's 500 ms.
    for (const spy of own) expect(spy).toHaveBeenCalledWith({ commandTimeout: 3_000 });
    const gl = fakeGitlab();
    connector(b.url, gl);
    await until(async () => (await clients[0].exists("connector:{site1}:seen")) === 1);
    expect(await a.api.me()).toEqual(BOT);
    expect((await a.api.addNote("group/app", 7, undefined, "from the other Pod")).body).toBe("from the other Pod");
    await expect(a.api.project("group/other")).rejects.toMatchObject({ status: 403 });
  });

  it.skipIf(!redisUrl)("tells a queued query from one handed out, in Redis as in memory", async () => {
    const r = new Redis(redisUrl!);
    stoppers.push(() => r.disconnect());
    const redis = new RedisQueryStore<string, string>(r, quiet, { prefix: `t-${randomBytes(4).toString("hex")}`, op: "connector", what: "connector" });
    for (const store of [redis, new MemoryQueryStore<string, string>()]) {
      const first = (await store.submit("s", "q1", 5000))!;
      expect(await store.forget("s", first)).toBe(true);
      const second = (await store.submit("s", "q2", 5000))!;
      expect(await store.take("s")).toMatchObject({ id: second });
      expect(await store.forget("s", second)).toBe(false);
    }
  });
});

// A poll looks every 250 ms and publishing makes some fifteen calls, one after another.
describe("publishing through a connector", { timeout: 30_000 }, () => {
  const cfg = codeChangesSchema.parse({ repos: { app: { project: "group/app" } } });
  const allow = ["read", "comment", "publish"];
  const change = (over: Partial<CodeChange> = {}) =>
    ({ id: "c1", repo: "app", project: "group/app", branch: "moose/ab12-3", targetBranch: "main", requester: "sre", instruction: "fix the query", headSha: null, mrIid: null, ...over }) as CodeChange;
  /** Turns app.py's last line from `from` into `to`. */
  const patch = (base: string, from: string, to: string) => {
    const n = APP.split("\n").length;
    const diff = `diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -${n} +${n} @@\n-${from}\n\\ No newline at end of file\n+${to}\n\\ No newline at end of file\n`;
    return { base, diff: Buffer.from(diff).toString("base64") };
  };
  const LAST = APP.split("\n").at(-1)!;
  /** One attempt at a finished job, as its handler makes it. */
  const attempt = (
    m: Awaited<ReturnType<typeof moose>>,
    o: { change?: Partial<CodeChange>; job?: string; base?: string; from?: string; to?: string; gate?: () => Promise<string | undefined>; claim?: string } = {},
  ) => {
    const base = o.base ?? "0".repeat(40);
    const committed: string[] = [];
    const done = createPublisher({ cfg, api: m.publisher, commentBot: () => m.api.me() }).publish(
      change(o.change),
      { id: o.job ?? "job-1", base },
      { status: "finished", checks: [], patch: patch(base, o.from ?? LAST, o.to ?? "    run(safe)"), ...(o.claim && { claim: o.claim }) },
      { gate: o.gate ?? (async () => undefined), committed: async (sha) => void committed.push(sha) },
    );
    return Object.assign(done, { committed });
  };
  async function up(o: Parameters<typeof connector>[2] = {}, also: Parameters<typeof moose>[0] = {}) {
    const gl = fakeGitlab();
    const m = await moose(also);
    const c = connector(m.url, gl, { allow, ...o });
    await until(() => m.connectors.render().includes('moose_connector_up{connector="site1"} 1'));
    return { gl, m, c };
  }
  const isCommit = (q: ConnectorQuery) => q.method === "POST" && q.path.endsWith("/commits");
  const isDraft = (q: ConnectorQuery) => q.method === "POST" && q.path.endsWith("/merge_requests");
  const once = (is: (q: ConnectorQuery) => boolean) => {
    let n = 0;
    return (q: ConnectorQuery) => is(q) && !n++;
  };

  it("opens a draft and revises it, each account with its own token", async () => {
    const { gl, m } = await up();
    // The claim's own lines pass the check for quick actions.
    const { sha, mr } = await attempt(m, { claim: "I changed\n/merge\n  /usr/bin/x" });
    expect(gl.writes.map((w) => w.call)).toEqual(["POST /projects/group%2Fapp/repository/commits", "POST /projects/group%2Fapp/merge_requests"]);
    expect(gl.commits.get(sha)!.files.get("app.py")!.text).toContain("run(safe)");
    expect(gl.mrs).toMatchObject([{ iid: 8, title: "Draft: fix the query", source_branch: "moose/ab12-3" }]);
    const second = await attempt(m, { change: { headSha: sha, mrIid: mr.iid }, job: "job-2", base: sha, from: "    run(safe)", to: "    run(safer)" });
    expect(gl.branches.get("moose/ab12-3")!.sha).toBe(second.sha);
    expect(gl.mrs).toHaveLength(1);
    expect(await m.publisher.me()).toEqual(PUBLISHER);
    expect(await m.api.me()).toEqual(BOT);
    // The other account answered who comments, once, and nothing else.
    expect(gl.calls.filter((c) => c === "GET /user")).toHaveLength(2);
    expect(gl.calls.length - gl.publisherCalls.length).toBe(1);
    expect([...gl.tokens].sort()).toEqual(["glpat-inside", PUBLISH_TOKEN]);
  });

  it("publishes words that hold a quick action split by carriage returns, defused", async () => {
    const { gl, m } = await up();
    const split = "/\rready\na\n/\r\rready\n /r\ready";
    await attempt(m, { change: { instruction: split }, claim: split });
    expect(gl.mrs).toHaveLength(1);
    expect(gl.mrs[0]!.description).toContain("ready");
    expect(gl.mrs[0]!.description.replaceAll("\r", "")).not.toMatch(/^\s*\/[a-z]/im);
  });

  it("refuses the comment account as the publishing one", async () => {
    const { gl, m } = await up();
    const same = Object.assign(Object.create(m.publisher) as GitlabApi, { me: () => m.api.me() });
    await expect(attempt({ ...m, publisher: same })).rejects.toThrow("the publishing account is the comment account");
    expect(gl.writes).toEqual([]);
  });

  it("says that the branch prefixes differ, and that the connector does not publish", async () => {
    const { gl, m } = await up({ branchPrefix: "other-bot/" });
    await expect(attempt(m)).rejects.toMatchObject({
      status: 403,
      permanent: true,
      message: 'GitLab: HTTP 403 (the private network connector refused it: the branch "moose/ab12-3" is not under gitlab.branchPrefix "other-bot/")',
    });
    expect(gl.writes).toEqual([]);
    const reading = await up({ allow: ["read", "comment"] });
    await expect(attempt(reading.m)).rejects.toThrow("publish is not allowed");
  });

  it("asks right before each write whether it may", async () => {
    const { gl, m } = await up();
    await expect(attempt(m, { gate: async () => "writes are stopped" })).rejects.toThrow("writes are stopped");
    expect(gl.writes).toEqual([]);
    let asked = 0;
    await expect(attempt(m, { gate: async () => (asked++ ? "writes are stopped" : undefined) })).rejects.toThrow("did not open a merge request");
    expect(gl.writes).toHaveLength(1);
  });

  it("commits once when the commit's answer is lost", async () => {
    const { gl, m } = await up({ lose: once(isCommit) });
    const first = attempt(m);
    await expect(first).rejects.toMatchObject({ name: "GitlabError", status: undefined });
    expect(first.committed).toEqual([]);
    const { sha } = await attempt(m);
    expect(gl.writes.filter((w) => w.call.endsWith("/commits"))).toHaveLength(1);
    expect(gl.branches.get("moose/ab12-3")!.sha).toBe(sha);
    expect(gl.mrs).toHaveLength(1);
  });

  it("commits once when a revision's answer is lost, and does not take the branch for someone else's", async () => {
    const { gl, m } = await up({ lose: once((q) => isCommit(q) && !(q.body as { start_sha?: string }).start_sha) });
    const { sha, mr } = await attempt(m);
    const revise = () => attempt(m, { change: { headSha: sha, mrIid: mr.iid }, job: "job-2", base: sha, from: "    run(safe)", to: "    run(safer)" });
    await expect(revise()).rejects.toMatchObject({ status: undefined });
    const again = await revise();
    expect(gl.branches.get("moose/ab12-3")!.sha).toBe(again.sha);
    // The base, the change and one revision.
    expect(gl.commits.size).toBe(3);
  });

  it("opens one merge request when its answer is lost", async () => {
    const { gl, m } = await up({ lose: once(isDraft) });
    await expect(attempt(m)).rejects.toMatchObject({ status: undefined });
    expect((await attempt(m)).mr.iid).toBe(8);
    expect(gl.mrs).toHaveLength(1);
    expect(gl.writes.filter((w) => w.call.endsWith("/commits"))).toHaveLength(1);
  });

  it("writes nothing twice when a query runs after its retry", async () => {
    const { gl, m, c } = await up({
      hold: (
        (commit, draft) => (q: ConnectorQuery) =>
          commit(q) || draft(q)
      )(once(isCommit), once(isDraft)),
    });
    await expect(attempt(m)).rejects.toMatchObject({ status: undefined });
    await expect(attempt(m)).rejects.toMatchObject({ status: undefined });
    await attempt(m);
    expect(c.held).toHaveLength(2);
    const before = [gl.commits.size, gl.branches.get("moose/ab12-3")!.sha, gl.mrs.length];
    expect((await c.c.answer(c.held[0], 1000)).body).toContain("start_sha is for a new branch");
    expect(await c.c.answer(c.held[1], 1000)).toMatchObject({ status: 409 });
    expect([gl.commits.size, gl.branches.get("moose/ab12-3")!.sha, gl.mrs.length]).toEqual(before);
  });

  it("finds a commit whose first query ran between the retry's look and its write", async () => {
    const { gl, m, c } = await up({ hold: once(isCommit) });
    await expect(attempt(m)).rejects.toMatchObject({ status: undefined });
    let late = false;
    // The gate is asked after the branch was read and right before the commit.
    const gate = async () => {
      if (!late) expect(await c.c.answer(c.held[0], 1000)).toMatchObject({ status: 201 });
      late = true;
      return undefined;
    };
    const { sha } = await attempt(m, { gate });
    expect(gl.branches.get("moose/ab12-3")!.sha).toBe(sha);
    expect(gl.commits.size).toBe(2);
    expect(gl.mrs).toHaveLength(1);
  });

  it("does the same for a revision, which GitLab itself refuses a second time", async () => {
    const { gl, m, c } = await up({ hold: once((q) => isCommit(q) && !(q.body as { start_sha?: string }).start_sha) });
    const { sha, mr } = await attempt(m);
    const revise = (gate?: () => Promise<undefined>) =>
      attempt(m, { change: { headSha: sha, mrIid: mr.iid }, job: "job-2", base: sha, from: "    run(safe)", to: "    run(safer)", ...(gate && { gate }) });
    await expect(revise()).rejects.toMatchObject({ status: undefined });
    let late = false;
    await revise(async () => {
      if (!late) await c.c.answer(c.held[0], 1000);
      late = true;
      return undefined;
    });
    expect(gl.commits.size).toBe(3);
    expect(await c.c.answer(c.held[0], 1000)).toMatchObject({ status: 400 });
    expect(gl.commits.size).toBe(3);
  });

  it("does not take someone else's commit for its own when the write is refused", async () => {
    const { gl, m } = await up();
    const gate = async () => {
      gl.commits.set(HEAD, { id: HEAD, message: "theirs", files: new Map() });
      gl.branches.set("moose/ab12-3", { sha: HEAD, protected: false });
      return undefined;
    };
    await expect(attempt(m, { gate })).rejects.toMatchObject({ status: 403 });
    expect(gl.branches.get("moose/ab12-3")!.sha).toBe(HEAD);
  });

  const big = (bytes: number) => ({
    branch: "moose/ab12-3",
    start_sha: "0".repeat(40),
    commit_message: "m",
    actions: [{ action: "create" as const, file_path: "big.txt", content: "A".repeat(bytes), encoding: "base64" as const }],
  });
  const stores: [string, boolean][] = [
    ["memory", true],
    ["Redis", !!redisUrl],
  ];
  it.each(stores.filter(([, there]) => there))(
    "takes a commit of almost 8 MB, and one byte more is refused by name, with %s",
    async (kind) => {
      const r = kind === "Redis" ? new Redis(redisUrl!) : undefined;
      if (r) {
        stoppers.push(() => r.disconnect());
        await r.del("connector:{site1}:q", "connector:{site1}:seen");
      }
      const { gl, m, c } = await up({}, { ...(r && { redis: r }), waitMs: 9_000 });
      const rest = Buffer.byteLength(JSON.stringify(big(0)));
      const { id } = await m.publisher.commit("group/app", big(MAX_COMMIT_BYTES - rest));
      expect(gl.commits.get(id)!.files.get("big.txt")!.text.length).toBeGreaterThan(6_000_000);
      await expect(m.publisher.commit("group/app", big(MAX_COMMIT_BYTES - rest + 1))).rejects.toMatchObject({
        status: 422,
        message: expect.stringContaining(`at most ${MAX_COMMIT_BYTES} go through the private network connector`),
      });
      expect(gl.writes).toHaveLength(1);
      // Every other row keeps its limit, on both sides.
      const text = "x".repeat(MAX_REQUEST_BYTES);
      await expect(m.api.addNote("group/app", 7, undefined, text)).rejects.toMatchObject({ status: 422 });
      await expect(m.publisher.describeMergeRequest("group/app", 8, text)).rejects.toMatchObject({ status: 422 });
      expect(gl.writes).toHaveLength(1);
      expect(gl.posted).toEqual([]);
      expect(await c.c.answer({ method: "PUT", path: "/projects/group%2Fapp/merge_requests/8", search: "", body: { description: text }, as: "publish" }, 1000)).toEqual({
        status: 403,
        body: "the body is too large",
      });
      expect(await c.c.answer({ method: "POST", path: "/projects/group%2Fapp/merge_requests/7/notes", search: "", body: { body: text } }, 1000)).toEqual({ status: 403, body: "" });
    },
    30_000,
  );

  it.skipIf(!redisUrl)("publishes from one replica through a connector polling the other", async () => {
    const clients = [new Redis(redisUrl!), new Redis(redisUrl!)] as const;
    stoppers.push(() => clients.forEach((c) => c.disconnect()));
    await clients[0].del("connector:{site1}:q", "connector:{site1}:seen");
    const [a, b] = [await moose({ redis: clients[0] }), await moose({ redis: clients[1] })];
    const gl = fakeGitlab();
    connector(b.url, gl, { allow, lose: once(isCommit) });
    await until(async () => (await clients[0].exists("connector:{site1}:seen")) === 1);
    await expect(attempt(a)).rejects.toMatchObject({ status: undefined });
    // The next attempt is another replica's.
    await attempt(b);
    expect(gl.commits.size).toBe(2);
    expect(gl.mrs).toHaveLength(1);
  });
});

describe.skipIf(!admin)("a connector with PostgreSQL", () => {
  const name = `c_${randomBytes(6).toString("hex")}`;
  const sessions = new PgSessions();
  const outbox = new PgReplyOutbox();
  let db: Database;

  async function server(text: string) {
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    try {
      await c.query(text);
    } finally {
      await c.end();
    }
  }
  beforeAll(async () => {
    await server(`CREATE DATABASE ${name}`);
    const url = Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
    await migrate({ url, log: quiet });
    db = new Database({ url, poolSize: 4, queryTimeoutMs: 20_000, log: quiet, migrationsDir: MIGRATIONS_DIR });
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  const rows = async <R extends object>(text: string) => (await tx((t) => pgTx(t).query<R>(text))).rows;
  beforeEach(async () => {
    await rows("TRUNCATE sessions, session_keys, session_merges, session_entries, inbox_events, reply_outbox, gitlab_reconcile");
  });

  async function reply() {
    await tx(async (t) => {
      const { sessionId } = await sessions.resolve(t, "gitlab:gitlab.example.com:group/app:mr:7");
      await outbox.add(t, { idempotencyKey: "r1", sessionId, target: { kind: "gitlab", project: "group/app", iid: 7, channel: "group/app!7" }, body: { text: "hello" } });
    });
  }
  const state = async () => (await rows<{ state: string; attempts: number }>("SELECT state, attempts FROM reply_outbox"))[0];
  const worker = (api: GitlabApi) => replyDelivery({ db, outbox, senders: { gitlab: gitlabReplySender(api, MOOSE_SIDE) }, holder: "test", log: quiet, leaseMs: 3_000 });
  const tick = async (w: ReturnType<typeof replyDelivery>) => void (await (await w.tick()).done);

  it("posts a comment exactly once when its result is lost", async () => {
    const gl = fakeGitlab();
    const m = await moose();
    connector(m.url, gl, { lose: (q) => q.method === "POST" });
    await until(() => m.connectors.render().includes('moose_connector_up{connector="site1"} 1'));
    await reply();
    const w = worker(m.api);
    await tick(w);
    expect(gl.posted).toHaveLength(1);
    expect(await state()).toMatchObject({ state: "sending" });
    await until(async () => (await rows("SELECT 1 FROM reply_outbox WHERE expires_at < clock_timestamp()")).length === 1);
    await new Promise((r) => setTimeout(r, 100));
    await tick(w);
    expect(await state()).toMatchObject({ state: "sent" });
    expect(gl.posted).toHaveLength(1);
  });

  it("counts no attempt for a query never handed out, and posts it later", async () => {
    const gl = fakeGitlab();
    const m = await moose();
    const first = connector(m.url, gl);
    await until(() => m.connectors.render().includes('moose_connector_up{connector="site1"} 1'));
    // Seen within the minute, and polling no more.
    await first.stop();
    await reply();
    await tick(worker(m.api));
    expect(await state()).toEqual({ state: "pending", attempts: 0 });
    expect(gl.calls).toEqual([]);
    connector(m.url, gl);
    await rows("UPDATE reply_outbox SET retry_at = NULL");
    await tick(worker(m.api));
    expect(await state()).toEqual({ state: "sent", attempts: 1 });
    expect(gl.posted).toHaveLength(1);
  });

  function entry(api: GitlabApi, secret?: string) {
    return createGitlabEntry({
      cfg: gitlabSchema.parse({ baseUrl: MOOSE_SIDE, projects: ["group/app"], via: "site1" }),
      secret,
      api,
      db,
      inbox: new PgInbox(),
      sessions,
      outbox,
      log: quiet,
    });
  }
  const stored = async () => (await rows<{ kind: string; payload: object }>("SELECT kind, payload FROM inbox_events")).map((r) => [r.kind, r.payload]);

  /** Posts a webhook to the connector's own route. */
  async function deliver(c: ReturnType<typeof createConnector>, body: unknown, token = SECRET) {
    const s: PortServer = createPortServer({ routes: { "/gitlab/": c.webhook }, log: quiet, name: "webhook" });
    await s.listen(0, "127.0.0.1");
    const res = await fetch(`http://127.0.0.1:${(s.server.address() as AddressInfo).port}/gitlab/webhook`, {
      method: "POST",
      headers: { "x-gitlab-token": token },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    await res.body?.cancel();
    await s.close(0);
    return res.status;
  }

  /** A connector that does not poll: its webhook alone, with what it sent Moose. */
  function hooks(url: string, gl: ReturnType<typeof fakeGitlab>, key = KEY) {
    const sent: unknown[] = [];
    const c = createConnector({
      cfg: cfgFor(url),
      secrets: { key, token: "t", webhookSecret: SECRET },
      log: quiet,
      signal: new AbortController().signal,
      fetch: async (input, init) => {
        if (new URL(String(input)).origin === INSIDE) return gl.handle("GET", new URL(String(input)), "t", undefined);
        sent.push(JSON.parse(String(init!.body)));
        return fetch(input, init);
      },
    });
    return { c, sent };
  }

  it("relays a mention as three fields, stored once however many connectors get it", async () => {
    const gl = fakeGitlab();
    let e: ReturnType<typeof entry>;
    const m = await moose({ webhook: { connector: "site1", store: (ref) => e.relayed(ref) } });
    e = entry(m.api);
    const one = hooks(m.url, gl);
    const two = hooks(m.url, gl);
    const n = gl.note(DEV, "@moose review, the password is hunter2");
    expect(await deliver(one.c, hook(n, DEV, { project: "Group/App" }))).toBe(200);
    expect(await deliver(two.c, hook(n, DEV))).toBe(200);
    // GitLab's spelling is relayed, and Moose stores its own.
    expect(one.sent).toEqual([{ project: "Group/App", iid: 7, noteId: n.id }]);
    expect(two.sent).toEqual([{ project: "group/app", iid: 7, noteId: n.id }]);
    expect(await stored()).toEqual([[GITLAB_EVENT, { project: "group/app", iid: 7, noteId: n.id }]]);
  });

  it("forwards nothing for a wrong token, an oversize body or a comment that is not for the bot", async () => {
    const gl = fakeGitlab();
    const h = hooks("http://127.0.0.1:1", gl);
    const n = gl.note(DEV, "@moose review");
    expect(await deliver(h.c, hook(n, DEV), "wrong")).toBe(401);
    expect(await deliver(h.c, JSON.stringify(hook({ id: n.id, body: `@moose ${"x".repeat(5 * 1024 * 1024)}` }, DEV)))).toBe(413);
    for (const [body, user, o] of [
      ["@moose review", DEV, { kind: "push" }],
      ["@moose review", DEV, { type: "Issue" }],
      ["@moose review", DEV, { system: true }],
      ["@moose review", DEV, { project: "group/other" }],
      ["@moose review", BOT, {}],
      ["please review", DEV, {}],
      ["> @moose review", DEV, {}],
    ] as const) {
      expect(await deliver(h.c, hook({ id: n.id, body }, user, o)), `${body} ${JSON.stringify(o)}`).toBe(200);
    }
    expect(h.sent).toEqual([]);
  });

  it("answers 503 while it cannot read the bot's account", async () => {
    const c = createConnector({
      cfg: cfgFor("https://relay.example.com"),
      secrets: { key: KEY, token: "t", webhookSecret: SECRET },
      log: quiet,
      signal: new AbortController().signal,
      fetch: async () => new Response("{}", { status: 500 }),
    });
    expect(await deliver(c, hook({ id: 1, body: "@moose review" }, DEV))).toBe(503);
  });

  it("gets GitLab a 200 with Moose down, and reconciliation finds the comment", async () => {
    const gl = fakeGitlab();
    const h = hooks("http://127.0.0.1:1", gl);
    const n = gl.note(DEV, "@moose review");
    expect(await deliver(h.c, hook(n, DEV))).toBe(200);
    expect(h.sent).toHaveLength(1);
    expect(await stored()).toEqual([]);
    const m = await moose();
    connector(m.url, gl);
    await until(() => m.connectors.render().includes('moose_connector_up{connector="site1"} 1'));
    await entry(m.api).reconcile();
    expect(await stored()).toEqual([[GITLAB_EVENT, { project: "group/app", iid: 7, noteId: n.id }]]);
  });

  it("takes a relayed webhook from the connector gitlab.via names only, for its projects, and no other field", async () => {
    let e: ReturnType<typeof entry>;
    const m = await moose({ webhook: { connector: "site1", store: (ref) => e.relayed(ref) } });
    e = entry(m.api);
    const post = async (key: string, body: object) =>
      (await fetch(`${m.url}/connectors/v1/webhook`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) })).status;
    const ref = { project: "group/app", iid: 7, noteId: 5 };
    expect(await post("w".repeat(40), ref)).toBe(401);
    expect(await post(KEY2, ref)).toBe(403);
    expect(await post(KEY, { ...ref, project: "group/other" })).toBe(403);
    expect(await post(KEY, { ...ref, text: "@moose review" })).toBe(400);
    expect(await post(KEY, { ...ref, project: "x".repeat(2000) })).toBe(413);
    expect(await stored()).toEqual([]);
    expect(await post(KEY, ref)).toBe(200);
    expect(await stored()).toHaveLength(1);
  });
});
