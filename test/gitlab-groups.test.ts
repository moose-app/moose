import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { reviewHost, reviewHostSchema } from "../runner/review.js";
import { codeChangesIssues, codeChangesSchema } from "../src/config/code-changes.js";
import { gitlabSchema, spellingIssues } from "../src/config/gitlab.js";
import { loadConfig } from "../src/config/index.js";
import { reviewIssues, reviewSchema } from "../src/config/review.js";
import { connectorSchema, createConnector } from "../src/connector/connector.js";
import type { ConnectorQuery } from "../src/connector/protocol.js";
import { checkCall } from "../src/connector/routes.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { createConnectors } from "../src/entries/connector-queue.js";
import { createGitlabEntry, GITLAB_EVENT, WEBHOOK_PATH } from "../src/entries/gitlab.js";
import { createPortServer } from "../src/entries/http.js";
import { isProjectEntry, projectList, projectOfReference } from "../src/gitlab-projects.js";
import { PgInbox } from "../src/inbox/index.js";
import { InboxWorker } from "../src/inbox/worker.js";
import { GitlabApi } from "../src/integrations/gitlab.js";
import { PgWorkspaceJobs } from "../src/job-queue/pg-store.js";
import { marker } from "../src/replies/gitlab.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { createReview } from "../src/review/index.js";
import { addFinding } from "../src/review/store.js";
import { PgSessions } from "../src/sessions/pg.js";

// `group/*` in the GitLab project allowlists. MOOSE_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

describe("a group/* entry", () => {
  it.each(["group/*", "group/sub/*", "a.b/c-d_e/*", "group/project"])("accepts %s", (e) => expect(isProjectEntry(e)).toBe(true));
  it.each(["*", "/*", "*/a", "a/*/c", "a/b*", "a/*b", "a/**", "a/*/*", "a//*", "a/../*", "./*", "a/*/", "42/*", "a%2Fb/*", "a b/*", "group"])("refuses %s", (e) =>
    expect(isProjectEntry(e)).toBe(false),
  );

  const list = projectList(["a/b/*", "solo/App"]);
  it.each([
    ["a/b/c", "a/b/c"],
    ["a/b/c/d/e", "a/b/c/d/e"],
    ["A/B/Cee", "A/B/Cee"],
    ["SOLO/app", "solo/App"],
    ["a/b", undefined],
    ["a/bc/x", undefined],
    ["a/x", undefined],
    ["x/a/b/c", undefined],
    ["solo/app/more", undefined],
    ["123", undefined],
    ["a/b/..", undefined],
    ["a/b/../x", undefined],
    ["a/b/./x", undefined],
    ["a/b//x", undefined],
    ["a/b/", undefined],
    ["a/b/x%2F..", undefined],
    ["a/b/%2E%2E", undefined],
    ["a%2Fb%2Fc", undefined],
    ["a/b/c\n", undefined],
    ["a/b/c?x=1", undefined],
    // The Kelvin sign lower-cases to "k".
    ["a/b/\u212a", undefined],
  ])("finds %j as %j", (asked, found) => expect(list.find(asked)).toBe(found));

  it("reads only long hostile paths in linear time", () => {
    const at = Date.now();
    for (const p of [`a/b/${"x/".repeat(500_000)}..`, `a/b/${"-".repeat(1_000_000)}!`, `${"a.".repeat(500_000)}/*/*`]) {
      list.find(p);
      isProjectEntry(p);
    }
    expect(Date.now() - at).toBeLessThan(2_000);
  });

  it("takes the spelling the config uses elsewhere, and drops a group inside another", () => {
    expect(projectList(["g/*"], ["g/App"]).find("G/APP")).toBe("g/App");
    expect(projectList(["g/*"], ["other/App"]).find("other/app")).toBeUndefined();
    expect(projectList(["a/b/*", "a/*", "A/*", "c/*"]).groups).toEqual(["a", "c"]);
  });

  it("names the project of a merge request in a group's list", () => {
    expect(projectOfReference({ references: { full: "g/sub/app!12" } })).toBe("g/sub/app");
    for (const mr of [null, {}, { references: {} }, { references: { full: "!1" } }, { references: { full: "g/app" } }]) expect(projectOfReference(mr)).toBeUndefined();
  });
});

describe("group/* in the configuration", () => {
  const review = (projects: string[], o: { gitlab?: string[]; github?: string[]; hosts?: string[] } = {}) =>
    reviewIssues({
      review: reviewSchema.parse({ mode: "manual", projects }),
      database: {},
      gitlab: { projects: o.gitlab ?? ["g/*", "solo/app"] },
      ...(o.github && { github: { repos: o.github } }),
      jobQueue: { runners: { r: { kinds: ["review"], ...(o.hosts && { hosts: o.hosts }) } } },
      jira: {},
    }).map((i) => i.message);

  it("lets review list a group, or a project in one", () => {
    expect(review(["g/*", "g/sub/*", "g/sub/app", "solo/app"])).toEqual([]);
    expect(review(["o/repo", "g/*"], { github: ["o/repo"] })).toEqual([]);
  });

  it.each([
    [["solo/*"], {}, "not one of gitlab.projects"],
    [["other/*"], {}, "not one of gitlab.projects"],
    [["g/*"], { gitlab: ["g/sub/*"] }, "not one of gitlab.projects"],
    [["gx/app"], {}, "not one of gitlab.projects"],
    [["g/*"], { github: ["G/repo"] }, "covers G/repo on GitHub"],
    [["g/repo"], { github: ["g/repo"] }, "both on GitLab and on GitHub"],
    [["o/*"], { github: ["o/repo"] }, "covers o/repo on GitHub"],
    [["g/*"], { hosts: ["github"] }, "no jobQueue runner of kind review serves"],
  ])("refuses review.projects %j", (projects, o, message) => expect(review(projects, o).join("; ")).toContain(message));

  it("refuses a wildcard that is not group/*", () => {
    for (const p of ["*", "g/*/x", "g/a*"]) {
      expect(reviewSchema.safeParse({ projects: [p] }).success, p).toBe(false);
      expect(gitlabSchema.safeParse({ baseUrl: "https://gitlab.example.com", projects: [p] }).success, p).toBe(false);
      expect(connectorSchema.safeParse({ moose: { url: "https://relay.example.com" }, gitlab: { url: "https://gitlab.example.com", projects: [p], allow: ["read"] } }).success, p).toBe(false);
      expect(reviewHostSchema.safeParse({ moose: { url: "https://relay.example.com" }, gitlab: { url: "https://gitlab.example.com" }, projects: [p] }).success, p).toBe(false);
    }
  });

  it("lets a group cover a code change's project, which stays one path", () => {
    const issues = (project: string) =>
      codeChangesIssues({
        codeChanges: codeChangesSchema.parse({ repos: { app: { project } } }),
        database: {},
        gitlab: { projects: ["g/*"] },
        jobQueue: { runners: { c: { kinds: ["code"] } } },
        writeControls: { sre: ["U1"] },
      });
    expect(issues("g/sub/app")).toEqual([]);
    for (const p of ["g", "gx/app", "g/*", "g/../x"]) expect(issues(p), p).not.toEqual([]);
  });

  it("refuses one path spelled two ways", () => {
    const places = { gitlab: { projects: ["g/*", "g/App"] }, review: { projects: ["g/app"] }, codeChanges: { repos: { app: { project: "G/APP" } } } };
    expect(spellingIssues(places).map((i) => i.message)).toEqual([
      "g/app differs only in case from g/App at gitlab.projects.1; write the path one way",
      "G/APP differs only in case from g/App at gitlab.projects.1; write the path one way",
    ]);
    expect(spellingIssues({ gitlab: { projects: ["g/*"] }, review: { projects: ["g/*", "g/app"] }, codeChanges: { repos: { app: { project: "g/app" } } } })).toEqual([]);
    expect(spellingIssues({ gitlab: { projects: ["g/*", "G/*", "g/app"] }, review: { mode: "off", projects: ["g/App"] } })).toEqual([]);
    const path = join(mkdtempSync(join(tmpdir(), "gitlab-groups-")), "c.yaml");
    writeFileSync(path, "gitlab: { baseUrl: https://gitlab.example.com, projects: [g/App, g/app] }\n");
    expect(() => loadConfig({ SLACK_BOT_TOKEN: "xoxb-x", SLACK_SIGNING_SECRET: "s", MOOSE_CONFIG: path })).toThrow("differs only in case from g/App");
    rmSync(dirname(path), { recursive: true });
  });

  it("limits a review runner's jobs to the group, on GitLab alone", async () => {
    const config = reviewHostSchema.parse({
      moose: { url: "https://relay.example.com" },
      gitlab: { url: "https://gitlab.example.com" },
      github: {},
      projects: ["g/*", "o/repo"],
      engine: { command: ["true"] },
    });
    const run = (project: string, provider?: "github") =>
      reviewHost({ config, env: {}, log: quiet }).execute(
        { id: "j", spec: { ...(provider && { provider }), project, iid: 1, headSha: "a".repeat(40), context: "", minConfidence: 7 } } as never,
        new AbortController().signal,
      );
    for (const [p, provider] of [["gx/app"], ["g/.."], ["other/app"], ["g/app", "github"]] as const) await expect(run(p, provider), p).rejects.toThrow("not configured");
    await expect(run("g/sub/app")).resolves.toMatchObject({ state: "failed" });
  });
});

describe("the connector with group/*", () => {
  const to = { base: "https://gitlab.example.com/api/v4", projects: ["group/*", "solo/app"], allow: ["read", "comment"] as const };
  const get = (path: string, search = ""): ConnectorQuery => ({ method: "GET", path, search });
  const list = "scope=all&state=opened&order_by=updated_at&sort=asc&updated_after=2026-01-01T00%3A00%3A00.000Z";

  it.each(["/projects/group%2Fapp", "/projects/Group%2Fsub%2Fapp", "/projects/solo%2Fapp", "/groups/group/merge_requests", "/groups/group%2Fsub/merge_requests"])("passes %s", (path) =>
    expect(checkCall(get(path, path.startsWith("/groups/") ? list : ""), to)).toMatchObject({ ok: true }),
  );

  it.each<[string, ConnectorQuery]>([
    ["a project by number", get("/projects/42")],
    ["the group as a project", get("/projects/group")],
    ["a sibling of the group", get("/projects/groupx%2Fapp")],
    ["a project outside", get("/projects/other%2Fapp")],
    ["a .. in the project", get("/projects/group%2F..%2Fother%2Fapp")],
    ["an encoded .. in the project", get("/projects/group%2F%2E%2E%2Fapp")],
    ["a . in the project", get("/projects/group%2F.%2Fapp")],
    ["an empty segment in the project", get("/projects/group%2F%2Fapp")],
    ["a trailing slash in the project", get("/projects/group%2Fapp%2F")],
    ["a doubly encoded project", get("/projects/group%252Fapp")],
    ["a doubly encoded .. below the group", get("/projects/group%2F%252E%252E")],
    ["an unlisted group", get("/groups/other/merge_requests", list)],
    ["a sibling group", get("/groups/groupx/merge_requests", list)],
    ["a group by number", get("/groups/42/merge_requests", list)],
    ["a .. in the group", get("/groups/group%2F../merge_requests", list)],
    ["a doubly encoded group", get("/groups/group%252Fsub/merge_requests", list)],
    ["the group of an exact entry", get("/groups/solo/merge_requests", list)],
    ["an unlisted field of a group's list", get("/groups/group/merge_requests", "with_shared=true")],
    ["a group itself", get("/groups/group")],
    ["a group's projects", get("/groups/group/projects")],
    ["a group's variables", get("/groups/group/variables")],
    ["a write to a group's list", { method: "POST", path: "/groups/group/merge_requests", search: "", body: {} }],
  ])("refuses %s", (_, q) => expect(checkCall(q, to)).toMatchObject({ ok: false }));

  it("refuses every group without a wildcard", () => expect(checkCall(get("/groups/group/merge_requests", list), { ...to, projects: ["group/app"] })).toMatchObject({ ok: false }));

  const answer = (body: string) => {
    const cfg = connectorSchema.parse({ moose: { url: "https://relay.example.com" }, gitlab: { url: "https://gitlab.example.com", projects: ["group/*"], allow: ["read"] } });
    return createConnector({ cfg, secrets: { key: "k".repeat(40), token: "t" }, log: quiet, signal: new AbortController().signal, fetch: async () => new Response(body) }).answer(
      get("/groups/group/merge_requests", list),
      1000,
    );
  };

  it("leaves unlisted projects out of a group's list, and passes on no other answer", async () => {
    const mrs = ["group/app!1", "other/shared!2", "groupx/app!3"].map((full) => ({ references: { full } }));
    expect(await answer(JSON.stringify([...mrs, { iid: 4 }]))).toEqual({ status: 200, body: JSON.stringify([mrs[0]]) });
    expect(await answer(JSON.stringify({ message: "other/shared" }))).toEqual({ status: 502, body: "" });
    expect(await answer("<html>")).toEqual({ status: 502, body: "" });
  });
});

const BOT = { id: 1, username: "moose" };
const DEV = { id: 2, username: "dev" };
const HEAD = "a".repeat(40);
const INSIDE = "https://gitlab.internal.example.com";
const MOOSE_SIDE = "https://gitlab.example.com";
const SECRET = "s".repeat(32);
const KEY = "k".repeat(40);

/** A GitLab whose group listing also names a project shared with the group. */
function fakeGitlab(projects = ["group/app", "group/sub/web", "other/shared"]) {
  const notes = new Map(projects.map((p) => [p, [] as object[]]));
  const calls: string[] = [];
  let next = 100;
  /** Projects whose discussions answer with this status, and how long ago the merge requests were updated. */
  const failing = new Map<string, number>();
  // A project with more than one merge request lists it that many times.
  const state = { updatedAgoMs: 5 * 60_000, listed: new Map<string, number>() };
  const note = (project: string, agoMs = 0, author = DEV, body = "@moose review", under?: number) => {
    const n = { id: next++, body, system: false, author, created_at: new Date(Date.now() - agoMs).toISOString(), ...(under !== undefined && { under }) };
    notes.get(project)!.push(n);
    return n;
  };
  const handle = (method: string, url: URL, sent?: string): Response => {
    const path = url.pathname.replace("/api/v4", "");
    calls.push(`${method} ${path}`);
    if (path === "/user") return Response.json(BOT);
    const mr = (project: string) => ({
      iid: 7,
      sha: HEAD,
      title: "Add a handler",
      state: "opened",
      web_url: "",
      head_pipeline: null,
      user: { can_merge: false },
      references: { full: `${project}!7` },
      updated_at: new Date(Date.now() - state.updatedAgoMs).toISOString(),
    });
    if (path === "/groups/group/merge_requests") return Response.json(projects.flatMap((p) => Array.from({ length: state.listed.get(p) ?? 1 }, () => mr(p))));
    const at = /^\/projects\/([^/]+)(\/.*)?$/.exec(path);
    const asked = at && decodeURIComponent(at[1]!).toLowerCase();
    const project = projects.find((p) => p.toLowerCase() === asked);
    if (!project) return Response.json({}, { status: 404 });
    const rest = at![2] ?? "";
    if (!rest) return Response.json({ default_branch: "main", visibility: "private" });
    if (rest.startsWith("/members/all/")) return Response.json({ state: "active", access_level: 30 });
    if (rest === "/merge_requests") return Response.json([mr(project)]);
    if (rest === "/merge_requests/7") return Response.json(mr(project));
    if (rest === "/merge_requests/7/diffs") return Response.json([{ old_path: "app.py", new_path: "app.py", diff: "@@ -0,0 +1 @@\n+run()\n" }]);
    if (rest === "/merge_requests/7/discussions") {
      const status = failing.get(project);
      if (status) return Response.json({}, { status });
      const all = notes.get(project) as { id: number; under?: number }[];
      return Response.json(all.filter((n) => n.under === undefined).map((n) => ({ id: `d${n.id}`, notes: [n, ...all.filter((r) => r.under === n.id)] })));
    }
    if (method === "POST") return Response.json(note(project, 0, BOT, (JSON.parse(sent!) as { body: string }).body), { status: 201 });
    return Response.json({}, { status: 404 });
  };
  return { note, calls, handle, failing, state };
}

const hook = (project: string, n: { id: number; body: string }) => ({
  object_kind: "note",
  user: DEV,
  project: { path_with_namespace: project },
  merge_request: { iid: 7 },
  object_attributes: { id: n.id, note: n.body, noteable_type: "MergeRequest", system: false },
});

describe.skipIf(!admin)("group/* from a comment to a queued review", () => {
  const name = `gg_${randomBytes(6).toString("hex")}`;
  const jobs = new PgWorkspaceJobs();
  const sessions = new PgSessions();
  const outbox = new PgReplyOutbox();
  const inbox = new PgInbox();
  let db: Database;
  const stoppers: (() => unknown)[] = [];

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
    db = new Database({ url, poolSize: 5, queryTimeoutMs: 20_000, log: quiet, migrationsDir: MIGRATIONS_DIR });
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });
  const rows = async <R extends object>(text: string) => (await db.transaction((t) => pgTx(t).query<R>(text))).rows;
  beforeEach(async () => {
    await rows("TRUNCATE inbox_events, session_leases, reply_outbox, gitlab_reconcile, workspace_jobs, merge_reviews, review_findings, sessions CASCADE");
  });
  afterEach(async () => {
    for (const stop of stoppers.splice(0).reverse()) await stop();
  });

  const notesStored = async () => (await rows<{ id: number }>("SELECT (payload->>'noteId')::int AS id FROM inbox_events ORDER BY 1")).map((r) => r.id);
  const marks = async () =>
    Object.fromEntries(
      (await rows<{ project: string; at: Date }>("SELECT project, reconciled_at AS at FROM gitlab_reconcile")).map((r) => [r.project.replace("gitlab.example.com:", ""), r.at.getTime()]),
    );
  const mark = (project: string, agoMs: number) => rows(`INSERT INTO gitlab_reconcile VALUES ('gitlab.example.com:${project}', now() - interval '${agoMs} milliseconds')`);
  const MIN = 60_000;

  /** The entry alone, on `group/*`. */
  function entryOn(gl: ReturnType<typeof fakeGitlab>, o: Partial<Parameters<typeof createGitlabEntry>[0]> = {}) {
    const api = new GitlabApi({ baseUrl: MOOSE_SIDE, token: "t", fetch: async (input, init) => gl.handle(init?.method ?? "GET", new URL(String(input)), init?.body as string | undefined) });
    return createGitlabEntry({ cfg: gitlabSchema.parse({ baseUrl: MOOSE_SIDE, projects: ["group/*"] }), secret: SECRET, api, db, inbox, sessions, outbox, log: quiet, ...o });
  }
  const read = (gl: ReturnType<typeof fakeGitlab>) => gl.calls.splice(0).flatMap((c) => (c.endsWith("/discussions") ? [decodeURIComponent(c.split("/")[2]!)] : []));
  const GROUP = ["group/app", "group/sub/web", "group/last"];

  describe("reconciling a group", () => {
    /** An hour behind, with a comment missed half an hour ago in each project. */
    async function behind() {
      const gl = fakeGitlab(GROUP);
      gl.state.updatedAgoMs = 30 * MIN;
      await mark("group/*", 60 * MIN);
      return { gl, ids: GROUP.map((p) => gl.note(p, 30 * MIN).id), entry: entryOn(gl) };
    }

    it("advances each project read in full, and the group only with all of them", async () => {
      const { gl, ids, entry } = await behind();
      gl.failing.set("group/app", 500);
      await entry.reconcile();
      expect(await notesStored()).toEqual(ids.slice(1));
      const first = await marks();
      expect(Object.keys(first).sort()).toEqual(["group/*", "group/last", "group/sub/web"]);
      expect(Date.now() - first["group/*"]!).toBeGreaterThan(59 * MIN);
      expect(entry.render()).toContain("moose_gitlab_reconcile_failures_total 1");
      read(gl);

      await entry.reconcile();
      expect(read(gl)).toEqual(["group/app"]);

      gl.failing.clear();
      await entry.reconcile();
      expect(await notesStored()).toEqual(ids);
      expect(Date.now() - (await marks())["group/*"]!).toBeLessThan(MIN);
    });

    it("stops at a rate limit, and goes on with the projects left", async () => {
      const { gl, ids, entry } = await behind();
      gl.failing.set("group/sub/web", 429);
      await entry.reconcile();
      expect(read(gl)).toEqual(["group/app", "group/sub/web"]);
      expect(await notesStored()).toEqual(ids.slice(0, 1));

      gl.failing.clear();
      await entry.reconcile();
      expect(read(gl)).toEqual(["group/sub/web", "group/last"]);
      expect(await notesStored()).toEqual(ids);
      expect(Date.now() - (await marks())["group/*"]!).toBeLessThan(MIN);
    });

    it("reads the smallest projects first, so a large one cannot starve them", async () => {
      const { gl, ids, entry } = await behind();
      gl.state.listed.set("group/app", 2);
      gl.failing.set("group/app", 429);
      await entry.reconcile();
      expect(read(gl)).toEqual(["group/sub/web", "group/last", "group/app"]);
      expect(await notesStored()).toEqual(ids.slice(1));
    });

    it("starts a newly listed group where its furthest behind project stopped", async () => {
      const gl = fakeGitlab(GROUP);
      gl.state.updatedAgoMs = 30 * MIN;
      const id = gl.note("group/app", 30 * MIN).id;
      await mark("Group/app", 60 * MIN);
      await mark("group/sub/web", 20 * MIN);
      await entryOn(gl).reconcile();
      expect(await notesStored()).toEqual([id]);
    });

    it("looks back only the overlap for a group with no record", async () => {
      const gl = fakeGitlab(GROUP);
      gl.note("group/app", 30 * MIN);
      await mark("other/app", 60 * MIN);
      await entryOn(gl).reconcile();
      expect(await notesStored()).toEqual([]);
    });
  });

  it("takes `fix` and a rating on a project the config spells another way than GitLab", async () => {
    const gl = fakeGitlab();
    const fixed: string[] = [];
    const api = new GitlabApi({ baseUrl: MOOSE_SIDE, token: "t", fetch: async (input, init) => gl.handle(init?.method ?? "GET", new URL(String(input)), init?.body as string | undefined) });
    const spelled = ["Group/App"];
    const review = createReview({
      cfg: reviewSchema.parse({ mode: "manual", projects: ["group/*"] }),
      spelled,
      gitlabUrl: MOOSE_SIDE,
      api,
      db,
      jobs,
      sessions,
      outbox,
      mayWrite: async () => true,
      log: quiet,
    });
    const entry = entryOn(gl, { spelled, review, fix: async (c) => (fixed.push(c.project), "on it") });
    const id = await db.transaction((t) =>
      addFinding(t, { project: "Group/App", mrIid: 7, headSha: HEAD }, { path: "app.py", line: 1, header: "h", content: "c", code: "run()", confidence: 9, state: "posted" }),
    );
    const finding = gl.note("group/app", 0, BOT, `A finding ${marker(`review:${id}`)}`);
    const webhook = await listen("/gitlab/", entry.route);
    for (const n of [gl.note("group/app", 0, DEV, "@moose fix it"), gl.note("group/app", 0, DEV, "@moose useful", finding.id)]) {
      const res = await fetch(webhook + WEBHOOK_PATH, { method: "POST", headers: { "x-gitlab-token": SECRET }, body: JSON.stringify(hook("group/app", n)) });
      expect(res.status).toBe(200);
    }
    const worker = new InboxWorker({ db, inbox, holder: "w", log: quiet, settleMs: 0, concurrency: 1, pollMs: 10 });
    worker.handle(GITLAB_EVENT, entry.handler);
    worker.start();
    stoppers.push(() => worker.drain(1000));
    await expect.poll(() => rows<{ verdict: string }>("SELECT verdict FROM review_findings"), { timeout: 10_000 }).toEqual([{ verdict: "useful" }]);
    expect(fixed).toEqual(["Group/App"]);
  });

  async function listen(path: string, route: Parameters<typeof createPortServer>[0]["routes"][string]) {
    const s = createPortServer({ routes: { [path]: route }, log: quiet, name: "test" });
    await s.listen(0, "127.0.0.1");
    stoppers.push(() => s.close(0));
    return `http://127.0.0.1:${(s.server.address() as AddressInfo).port}`;
  }

  /** Moose with `group/*`, calling GitLab itself or through a connector. */
  async function moose(way: "direct" | "connector", mode = "manual") {
    const gl = fakeGitlab();
    const inGitlab = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      expect(init?.redirect).toBe("error");
      return gl.handle(init?.method ?? "GET", new URL(String(input)), init?.body as string | undefined);
    };
    const connectors = createConnectors({ keys: { site1: [KEY] }, pollWaitSec: 1, isDraining: () => false, log: quiet, webhook: { connector: "site1", store: (ref) => entry.relayed(ref) } });
    stoppers.push(() => (connectors.stop(), connectors.close()));
    const api = new GitlabApi({ baseUrl: MOOSE_SIDE, token: way === "direct" ? "t" : "", fetch: way === "direct" ? inGitlab : connectors.fetchVia("site1", MOOSE_SIDE) });
    const gitlab = gitlabSchema.parse({ baseUrl: MOOSE_SIDE, projects: ["group/*"] });
    const review = createReview({ cfg: reviewSchema.parse({ mode, projects: ["group/*"] }), gitlabUrl: MOOSE_SIDE, api, db, jobs, sessions, outbox, mayWrite: async () => true, log: quiet });
    const entry = createGitlabEntry({ cfg: gitlab, secret: SECRET, api, db, inbox, sessions, outbox, review, log: quiet });
    let webhook: string;
    if (way === "direct") webhook = await listen("/gitlab/", entry.route);
    else {
      const relay = await listen("/connectors/v1/", connectors.route);
      const stop = new AbortController();
      const cfg = connectorSchema.parse({ moose: { url: relay, allowHttp: true }, gitlab: { url: INSIDE, projects: ["group/*"], allow: ["read", "comment"], webhook: {} } });
      const c = createConnector({
        cfg,
        secrets: { key: KEY, token: "t", webhookSecret: SECRET },
        log: quiet,
        signal: stop.signal,
        fetch: (input, init) => (new URL(String(input)).origin === INSIDE ? inGitlab(input, init) : fetch(input, init)),
      });
      const running = c.run();
      stoppers.push(async () => (stop.abort(), await running));
      webhook = await listen("/gitlab/", c.webhook);
      await expect.poll(async () => (await api.me().catch(() => undefined))?.id, { timeout: 5000 }).toBe(BOT.id);
    }
    const send = async (project: string, n: { id: number; body: string }) =>
      (await fetch(webhook + WEBHOOK_PATH, { method: "POST", headers: { "x-gitlab-token": SECRET }, body: JSON.stringify(hook(project, n)) })).status;
    const queued = async () => (await rows<{ project: string }>("SELECT spec->>'project' AS project FROM workspace_jobs ORDER BY 1")).map((r) => r.project);
    return { gl, entry, review, send, queued };
  }

  describe.each(["direct", "connector"] as const)("%s", (way) => {
    it("queues reviews for the group's projects, by webhook and by reconciliation, and for no other", async () => {
      const m = await moose(way);
      expect(await m.send("group/app", m.gl.note("group/app"))).toBe(200);
      expect(await m.send("other/shared", m.gl.note("other/shared", 5 * 60_000))).toBe(200);
      expect(await m.send("group/..", m.gl.note("other/shared", 5 * 60_000))).toBe(200);
      // No webhook for this one.
      m.gl.note("group/sub/web", 5 * 60_000);
      await m.entry.reconcile();
      expect(await m.entry.relayed({ project: "other/shared", iid: 7, noteId: 1 })).toBe(false);
      expect((await rows<{ project: string }>("SELECT payload->>'project' AS project FROM inbox_events ORDER BY 1")).map((r) => r.project)).toEqual(["group/app", "group/sub/web"]);

      const worker = new InboxWorker({ db, inbox, holder: "w", log: quiet, settleMs: 0, concurrency: 1, pollMs: 10 });
      worker.handle(GITLAB_EVENT, m.entry.handler);
      worker.start();
      stoppers.push(() => worker.drain(1000));
      await expect.poll(m.queued, { timeout: 10_000 }).toEqual(["group/app", "group/sub/web"]);
      expect(m.gl.calls.filter((c) => c.includes("shared"))).toEqual([]);
      expect(Object.keys(await marks()).sort()).toEqual(["group/*", "group/app", "group/sub/web"]);
    });

    it("reviews new commits of the group's projects alone", async () => {
      const m = await moose(way, "auto");
      // A project without CI is reviewed two minutes after it is first seen.
      await m.review.watch();
      await m.review.watch(Date.now() + 3 * 60_000);
      expect(await m.queued()).toEqual(["group/app", "group/sub/web"]);
      expect(m.gl.calls.filter((c) => c.includes("shared"))).toEqual([]);
    });
  });
});
