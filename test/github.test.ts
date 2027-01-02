import { spawn } from "node:child_process";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { reviewHost, reviewHostSchema } from "../runner/review.js";
import { githubSchema } from "../src/config/github.js";
import { loadConfig } from "../src/config/index.js";
import { reviewSchema } from "../src/config/review.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { createGithubEntry, GITHUB_EVENT, GITHUB_WEBHOOK_PATH } from "../src/entries/github.js";
import { parseMention } from "../src/entries/gitlab-mention.js";
import { createPortServer, type PortServer } from "../src/entries/http.js";
import { jobDoneHandler } from "../src/job-queue/done.js";
import { InboxWorker, PgInbox } from "../src/inbox/index.js";
import { GithubApi, GithubError } from "../src/integrations/github.js";
import type { GitlabApi } from "../src/integrations/gitlab.js";
import { PgWorkspaceJobs } from "../src/job-queue/pg-store.js";
import { replyDelivery } from "../src/replies/delivery.js";
import { githubInert, githubReplySender } from "../src/replies/github.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { byProject } from "../src/review/hosts.js";
import { createReview } from "../src/review/index.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Tx } from "../src/store/index.js";
import { BOT, DEV, fakeGithub, OUTSIDER, REPO, type FakeComment } from "./fixtures/fake-github.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const SECRET = "s".repeat(32);
const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const CFG = githubSchema.parse({ appId: 1, installationId: 2, repos: [REPO] });

const apiOf = (gh: ReturnType<typeof fakeGithub>) => new GithubApi({ ...CFG, privateKey: KEY, fetch: gh.fetch });

describe("github api", () => {
  it("asks for a token that cannot merge, of the listed repositories alone", async () => {
    const gh = fakeGithub();
    const api = apiOf(gh);
    expect(await api.me()).toEqual({ id: BOT.id, username: "moose-app" });
    await Promise.all([api.project(REPO), api.project(REPO)]);
    expect(gh.tokens).toEqual([{ permissions: { metadata: "read" } }, { repositories: ["repo"], permissions: { contents: "read", metadata: "read", pull_requests: "write" } }]);
    expect((await api.mergeRequest(REPO, 7))!.user).toEqual({ can_merge: false });
  });

  it("keeps the other repositories working when the App loses one", async () => {
    const gh = fakeGithub();
    const api = new GithubApi({ ...CFG, repos: [REPO, "owner/gone"], privateKey: KEY, fetch: gh.fetch });
    gh.state.lost = "gone";
    await expect(api.project("owner/gone")).rejects.toMatchObject({ status: 422 });
    expect(await api.project(REPO)).toMatchObject({ default_branch: "main" });
    expect(await api.me()).toMatchObject({ username: "moose-app" });
  });

  it.each([
    [403, {}, '{"message":"You have exceeded a secondary rate limit."}', 60],
    [429, {}, "{}", 60],
    [403, { "retry-after": "90" }, "{}", 90],
  ])("waits after HTTP %s %j %s", async (status, headers, error, seconds) => {
    const gh = fakeGithub();
    Object.assign(gh.state, { status, headers, error });
    await expect(apiOf(gh).project(REPO)).rejects.toMatchObject({ status: 429, retryAfterSec: seconds });
  });

  it("asks for no token of a repository that is not configured", async () => {
    const gh = fakeGithub();
    await expect(apiOf(gh).project("owner/other")).rejects.toMatchObject({ status: 422 });
    expect(gh.tokens).toEqual([]);
  });

  it("says when its token could merge after all", async () => {
    const gh = fakeGithub();
    gh.state.granted = { contents: "write" };
    expect((await apiOf(gh).mergeRequest(REPO, 7))!.user).toEqual({ can_merge: true });
  });

  it.each([
    [403, { "x-ratelimit-remaining": "0" }, 429, false],
    [403, { "retry-after": "7" }, 429, false],
    [403, {}, 403, true],
    [500, {}, 500, false],
  ])("reads HTTP %s %j", async (status, headers, as, permanent) => {
    const gh = fakeGithub();
    gh.state.status = status;
    gh.state.headers = headers;
    const err = await apiOf(gh)
      .project(REPO)
      .then(
        () => undefined,
        (e: unknown) => e as GithubError,
      );
    expect(err).toBeInstanceOf(GithubError);
    expect([err!.status, err!.permanent]).toEqual([as, permanent]);
  });

  it("leaves a pull request from a fork to be asked for", async () => {
    const gh = fakeGithub();
    expect((await apiOf(gh).openMergeRequests(REPO, new Date(0)))[0]!.draft).toBe(false);
    gh.state.fork = true;
    expect((await apiOf(gh).openMergeRequests(REPO, new Date(0)))[0]!.draft).toBe(true);
  });
});

it("leaves nothing GitHub would act on in a comment", () => {
  const out = githubInert("/merge\n  /approve\n@octocat @org/team fixes #12, GH-13 https://github.com/o/r/issues/14 &#64;x &commat;y");
  expect(out).not.toMatch(/(^|\n)\s*\/[a-z]/);
  for (const live of [/@\w/, /#\d/, /GH-\d/, /issues\/\d/, /&#?\w+;/]) expect(out).not.toMatch(live);
});

it("reads a `>>>` line as GitHub does: what follows is the commenter's own", () => {
  const text = ">>>\n\n@moose-app review";
  expect(parseMention(text, "moose-app", "github")).toBe("review");
  expect(parseMention(text, "moose-app")).toBeUndefined();
});

it("needs both addresses of another host, or neither", () => {
  const url = "https://ghe.example.com";
  const runner = { moose: { url: "https://moose.example.com" }, projects: [REPO] };
  const given = { appId: 1, installationId: 2, repos: [REPO] };
  expect(() => githubSchema.parse({ ...given, webUrl: url })).toThrow(/token/);
  expect(() => githubSchema.parse({ ...given, apiUrl: `${url}/api/v3` })).toThrow(/token/);
  // No scheme: a config error, not a crash.
  expect(githubSchema.safeParse({ ...given, webUrl: "ghe.example.com" }).success).toBe(false);
  expect(reviewHostSchema.safeParse({ ...runner, github: { url: "ghe.example.com" } }).success).toBe(false);
  expect(() => reviewHostSchema.parse({ ...runner, github: { url } })).toThrow(/token/);
  expect(() => reviewHostSchema.parse({ ...runner, github: { apiUrl: `${url}/api/v3` } })).toThrow(/token/);
  expect(reviewHostSchema.parse({ ...runner, github: { url, apiUrl: `${url}/api/v3` } }).github!.apiUrl).toBe(`${url}/api/v3`);
});

describe("github config", () => {
  const load = (yaml: string, env: Record<string, string> = {}) => {
    const file = join(mkdtempSync(join(tmpdir(), "github-")), "config.yaml");
    writeFileSync(file, yaml);
    return loadConfig({
      MOOSE_CONFIG: file,
      SLACK_BOT_TOKEN: "x",
      SLACK_SIGNING_SECRET: "y",
      DATABASE_URL: "postgres://x@localhost/x",
      GITHUB_APP_PRIVATE_KEY: KEY,
      GITHUB_WEBHOOK_SECRET: SECRET,
      ...env,
    });
  };
  const db = "database: { urlFromEnv: DATABASE_URL }\n";
  const gh = `${db}github: { appId: 1, installationId: 2, repos: [owner/repo] }\n`;
  const runner = "jobQueue: { runners: { r: { keyFromEnv: K, kinds: [review] } } }\n";

  it("is off unless configured, and needs a key and a long secret", () => {
    expect(load(db).github).toBeUndefined();
    expect(load(gh).secrets.github).toEqual({ privateKey: KEY, webhookSecret: SECRET });
    expect(() => load(gh, { GITHUB_WEBHOOK_SECRET: "short" })).toThrow(/at least 32/);
    expect(() => load(gh, { GITHUB_APP_PRIVATE_KEY: "no" })).toThrow(/PEM/);
    expect(() => load("github: { appId: 1, installationId: 2, repos: [owner/repo] }")).toThrow(/needs database/);
    expect(() => load(`${db}github: { appId: 1, installationId: 2, repos: [a/x, b/y] }`)).toThrow(/one owner/);
    expect(() => load(`${db}github: { appId: 1, installationId: 2, repos: [a/x], apiUrl: "http://gh.example.com" }`)).toThrow();
  });

  it("lets review run on GitHub alone, and refuses a path both hosts have", () => {
    const review = "review: { mode: manual, projects: [owner/repo] }\n";
    expect(load(gh + runner + review, { K: "k".repeat(32) }).review!.mode).toBe("manual");
    const both = 'gitlab: { baseUrl: "https://gitlab.example.com", projects: [Owner/Repo] }\n';
    expect(() => load(gh + runner + both + review, { K: "k".repeat(32), GITLAB_TOKEN: "t", GITLAB_WEBHOOK_SECRET: SECRET })).toThrow(/cannot tell apart/);
    expect(() => load(db + runner + review, { K: "k".repeat(32) })).toThrow(/needs gitlab or github/);
  });
});

it("runs the engine on the pull request, without the other host's token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "engine-"));
  const engine = join(dir, "engine.mjs");
  writeFileSync(
    engine,
    `import { writeFileSync } from "node:fs";
const out = process.argv.find((a) => a.startsWith("--json-output=")).split("=")[1];
writeFileSync(out, JSON.stringify({ status: "ok", argv: process.argv.slice(2), env: process.env }));`,
  );
  const config = reviewHostSchema.parse({ moose: { url: "https://moose.example.com" }, github: {}, projects: [REPO], engine: { command: [process.execPath, engine] } });
  const { execute } = reviewHost({ config, log: quiet, env: { PATH: process.env.PATH, GITHUB__USER_TOKEN: "read", GITLAB__PERSONAL_ACCESS_TOKEN: "other", MOOSE_RUNNER_KEY: "k" } });
  const spec = { provider: "github", project: REPO, iid: 7, headSha: "a".repeat(40), context: "", minConfidence: 7 };
  const outcome = await execute({ id: "j", kind: "review", attempt: 1, spec }, new AbortController().signal);
  const { argv, env } = outcome.result as { argv: string[]; env: Record<string, string> };
  expect(argv).toContain("--pr_url=https://github.com/owner/repo/pull/7");
  expect(env).toMatchObject({ CONFIG__GIT_PROVIDER: "github", GITHUB__BASE_URL: "https://api.github.com", GITHUB__DEPLOYMENT_TYPE: "user", GITHUB__USER_TOKEN: "read" });
  expect(env.GITLAB__PERSONAL_ACCESS_TOKEN).toBeUndefined();
  expect(env.MOOSE_RUNNER_KEY).toBeUndefined();
  // A GitLab job on this runner is refused.
  await expect(execute({ id: "k", kind: "review", attempt: 1, spec: { project: REPO, iid: 7, headSha: spec.headSha, context: "", minConfidence: 7 } }, new AbortController().signal)).rejects.toThrow(
    /gitlab is not configured/,
  );
});

// MOOSE_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

const signed = (body: string, secret = SECRET) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

const hook = (c: FakeComment, o: { repo?: string; action?: string; issue?: boolean } = {}) =>
  c.pull_request_url
    ? { event: "pull_request_review_comment", body: { action: o.action ?? "created", repository: { full_name: o.repo ?? REPO }, pull_request: { number: 7 }, comment: c } }
    : { event: "issue_comment", body: { action: o.action ?? "created", repository: { full_name: o.repo ?? REPO }, issue: { number: 7, ...(!o.issue && { pull_request: {} }) }, comment: c } };

describe.skipIf(!admin)("github on PostgreSQL", () => {
  const name = `gh_${randomBytes(6).toString("hex")}`;
  const sessions = new PgSessions();
  const outbox = new PgReplyOutbox();
  const jobs = new PgWorkspaceJobs();
  const inbox = new PgInbox();
  let db: Database;
  let url: string;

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
    const u = new URL(admin!);
    u.pathname = `/${name}`;
    url = u.href;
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
    await rows("TRUNCATE merge_reviews, review_findings, sessions, session_keys, session_merges, session_entries, inbox_events, reply_outbox, workspace_jobs, gitlab_reconcile");
  });

  let port: PortServer | undefined;
  afterAll(() => port?.close());

  /** The GitHub entry and review over a fake GitHub, wired as the server wires them. */
  async function setup(commands: string[] = []) {
    await port?.close();
    const gh = fakeGithub();
    const api = apiOf(gh);
    const review = createReview({
      cfg: reviewSchema.parse({ mode: "manual", projects: [REPO], commands }),
      github: CFG,
      api: byProject({ github: api, githubRepos: CFG.repos }),
      db,
      jobs,
      sessions,
      outbox,
      mayWrite: async () => true,
      log: quiet,
    });
    const entry = createGithubEntry({ cfg: CFG, secret: SECRET, api, db, inbox, sessions, outbox, log: quiet, review });
    port = createPortServer({ routes: { "/github/": entry.route }, log: quiet, name: "github webhook" });
    await port.listen(0, "127.0.0.1");
    const at = `http://127.0.0.1:${(port.server.address() as AddressInfo).port}${GITHUB_WEBHOOK_PATH}`;
    const delivery = replyDelivery({ db, outbox, senders: { github: githubReplySender(api, CFG.webUrl) }, sessions, holder: "t", log: quiet, laneGapMs: 0 });
    const work = async () => {
      const worker = new InboxWorker({ db, inbox, holder: "t", log: quiet, settleMs: 0, concurrency: 1, pollMs: 10 });
      worker.handle(GITHUB_EVENT, entry.handler);
      worker.handle("job_done", jobDoneHandler({ db, jobs, byKind: { review: review.handler, command: review.commandHandler }, log: quiet }));
      worker.start();
      await expect.poll(async () => (await rows<{ n: number }>("SELECT count(*)::int AS n FROM inbox_events WHERE state <> 'done'"))[0]!.n, { timeout: 5000, interval: 10 }).toBe(0);
      await worker.drain(1000);
      for (;;) {
        await (
          await delivery.tick()
        ).done;
        await delivery.idle();
        if (!(await rows<{ n: number }>("SELECT count(*)::int AS n FROM reply_outbox WHERE state = 'pending'"))[0]!.n) break;
      }
    };
    const post = async (body: string, headers: Record<string, string>) => (await fetch(at, { method: "POST", body, headers })).status;
    const send = (c: FakeComment, o: Parameters<typeof hook>[1] = {}, secret = SECRET) => {
      const { event, body } = hook(c, o);
      const text = JSON.stringify(body);
      return post(text, { "x-github-event": event, "x-hub-signature-256": signed(text, secret) });
    };
    const events = () => rows<{ payload: unknown }>("SELECT payload FROM inbox_events WHERE kind = 'github_comment'");
    /** What the review runner and the job queue do. */
    const runJob = async (findings: object[]) => {
      const claimed = await tx((t) => jobs.claim(t, { kind: "review", runnerId: "runner", ttlMs: 60_000 }));
      const spec = claimed!.job.spec as { headSha: string };
      await tx(async (t) => {
        await jobs.complete(t, claimed!.lease, {
          state: "succeeded",
          result: { schema_version: "1.0", status: "ok", reviewed_commit: spec.headSha, review: { key_issues_to_review: findings }, warnings: [] } as never,
        });
        const { sessionId } = await sessions.resolve(t, `job:${claimed!.job.id}`);
        await inbox.add(t, { source: "job", dedupeKey: claimed!.job.id, sessionId, kind: "job_done", payload: { jobId: claimed!.job.id } });
      });
      return claimed!.job.spec;
    };
    return { gh, api, entry, work, send, post, events, runJob };
  }

  it("answers a member once, in the conversation and in a review thread", async () => {
    const { gh, send, work, events } = await setup();
    const top = gh.comment(DEV, "@moose-app why?");
    for (let i = 0; i < 3; i++) expect(await send(top)).toBe(200);
    const inline = gh.comment(DEV, "@moose-app fix this", { path: "app.py", line: 3 });
    expect(await send(inline)).toBe(200);
    await work();
    expect(await send(top)).toBe(200);
    await work();
    expect(gh.issue.filter((c) => c.user === BOT).map((c) => c.body)).toEqual([expect.stringContaining("can't answer questions")]);
    expect(gh.review.filter((c) => c.user === BOT)).toMatchObject([{ in_reply_to_id: inline.id, body: expect.stringContaining("can't change code on GitHub") }]);
    expect((await events())[0]!.payload).toEqual({ repo: REPO, number: 7, kind: "issue", commentId: top.id });
  });

  it("refuses a wrong, missing or misplaced signature and stores nothing", async () => {
    const { gh, send, post, events } = await setup();
    const c = gh.comment(DEV, "@moose-app review");
    expect(await send(c, {}, "x".repeat(32))).toBe(401);
    const body = JSON.stringify(hook(c).body);
    expect(await post(body, { "x-github-event": "issue_comment" })).toBe(401);
    expect(await post(`${body} `, { "x-github-event": "issue_comment", "x-hub-signature-256": signed(body) })).toBe(401);
    expect(await events()).toEqual([]);
  });

  it("stores nothing for another repository, a bot, an issue, an edit or no mention", async () => {
    const { gh, send, events } = await setup();
    const c = gh.comment(DEV, "@moose-app review");
    expect(await send(c, { repo: "owner/other" })).toBe(200);
    expect(await send(c, { action: "edited" })).toBe(200);
    expect(await send(c, { issue: true })).toBe(200);
    expect(await send(gh.comment(BOT, "@moose-app review"))).toBe(200);
    expect(await send(gh.comment(DEV, "> @moose-app review"))).toBe(200);
    expect(await events()).toEqual([]);
  });

  it("acts on GitHub's author and text, and ignores those without write permission", async () => {
    const { gh, send, work } = await setup();
    const stranger = gh.comment(OUTSIDER, "@moose-app review");
    // The webhook claims a member wrote it.
    await send({ ...stranger, user: DEV });
    await work();
    expect(gh.issue.filter((c) => c.user === BOT)).toEqual([]);
    expect(await tx((t) => jobs.claim(t, { kind: "review", runnerId: "runner", ttlMs: 60_000 }))).toBeUndefined();
  });

  it("finds a comment whose webhook never came", async () => {
    const { gh, entry, work } = await setup();
    gh.comment(DEV, "@moose-app hello", { agoMs: 120_000 });
    await entry.reconcile();
    await entry.reconcile();
    await work();
    expect(gh.issue.filter((c) => c.user === BOT)).toHaveLength(1);
  });

  it("finds a mention in a review drafted before the last pass and submitted since", async () => {
    const { gh, entry, work } = await setup();
    await entry.reconcile();
    const drafted = { path: "app.py", line: 3, agoMs: 3 * 24 * 3_600_000 };
    gh.comment(DEV, "@moose-app hello", { ...drafted, reviewId: 5 });
    gh.comment(DEV, "@moose-app edited", { ...drafted, reviewId: 6 });
    gh.state.reviews = { 5: new Date(Date.now() - 120_000).toISOString(), 6: new Date(Date.now() - 3 * 24 * 3_600_000).toISOString() };
    await entry.reconcile();
    await work();
    expect(gh.review.filter((c) => c.user === BOT)).toHaveLength(1);
  });

  /** Review alone, in auto mode, over GitHub and a GitLab of one merge request. */
  const autoReview = (gh: ReturnType<typeof fakeGithub>, repos: string[], projects = [REPO, "group/app"]) => {
    const sha = "e".repeat(40);
    const gitlab = {
      me: async () => ({ id: 9, username: "bot" }),
      openMergeRequests: async () => [{ iid: 3, sha, draft: false, title: "t" }],
      mergeRequest: async () => ({ iid: 3, sha, state: "opened", web_url: "", head_pipeline: { id: 1, status: "success", sha } }),
      pipelineJobs: async () => [],
      diffs: async () => [],
    } as unknown as GitlabApi;
    return createReview({
      cfg: reviewSchema.parse({ mode: "auto", projects }),
      gitlabUrl: "https://gitlab.example.com",
      github: { webUrl: CFG.webUrl, repos },
      api: byProject({ gitlab, github: apiOf(gh), githubRepos: repos }),
      db,
      jobs,
      sessions,
      outbox,
      mayWrite: async () => true,
      log: quiet,
    });
  };

  it("answers `ask` once, in a review thread about its lines and in the conversation", async () => {
    const { gh, send, work } = await setup(["ask"]);
    const head = (await apiOf(gh).mergeRequest(REPO, 7))!.sha!;
    const inline = gh.comment(DEV, "@moose-app ask why this line?", { path: "app.py", line: 3 });
    Object.assign(inline, { side: "RIGHT", start_line: 1, start_side: "LEFT", commit_id: head });
    await send(inline);
    await send(inline);
    await work();
    const spec = (await rows<{ spec: { lines?: unknown; reply: { discussionId: string } } }>("SELECT spec FROM workspace_jobs"))[0]!.spec;
    expect(spec).toMatchObject({ provider: "github", command: "ask", lines: { path: "app.py", start: 3, end: 3, side: "RIGHT" }, reply: { discussionId: `r${inline.id}` } });
    const finish = async () => {
      const claimed = (await tx((t) => jobs.claim(t, { kind: "command", runnerId: "runner", ttlMs: 60_000 })))!;
      await tx(async (t) => {
        await jobs.complete(t, claimed.lease, {
          state: "succeeded",
          result: { schema_version: "1.0", status: "ok", command: "ask", answer: "Because of #12, @dev.", reviewed_commit: head, warnings: [] },
        });
        await inbox.add(t, { source: "job", dedupeKey: claimed.job.id, sessionId: claimed.job.sessionId, kind: "job_done", payload: { jobId: claimed.job.id } });
      });
    };
    await finish();
    await work();
    const thread = gh.review.filter((c) => c.user === BOT);
    expect(thread).toMatchObject([
      { in_reply_to_id: inline.id, body: expect.stringContaining("I will answer here") },
      { in_reply_to_id: inline.id, body: expect.stringContaining("**Answer** about") },
    ]);
    expect(thread[1]!.body).not.toMatch(/#1|@dev/);
    // A conversation comment has no thread: the answer is a new comment.
    await send(gh.comment(DEV, "@moose-app ask and overall?"));
    await work();
    await finish();
    await work();
    expect(gh.issue.filter((c) => c.user === BOT).map((c) => c.body)).toEqual([expect.stringContaining("I will answer here"), expect.stringContaining("**Answer** about")]);
  });

  it("answers `improve` with a one-click suggestion on the line", async () => {
    const { gh, send, work } = await setup(["improve"]);
    await send(gh.comment(DEV, "@moose-app improve"));
    await work();
    expect(gh.issue.at(-1)!.body).toContain("I will look for one-click suggestions");
    const [job] = await rows<{ id: string; session_id: string }>("SELECT id, session_id FROM workspace_jobs");
    const claimed = (await tx((t) => jobs.claim(t, { kind: "review", runnerId: "runner", ttlMs: 60_000 })))!;
    const found = {
      relevant_file: "app.py",
      issue_header: "SQL injection",
      issue_content: "Concatenated.",
      start_line: 3,
      end_line: 3,
      confidence: 9,
      existing_code: "    query = 'select ' + user",
      improved_code: "    query = bind(user)",
    };
    await tx(async (t) => {
      await jobs.complete(t, claimed.lease, {
        state: "succeeded",
        result: { schema_version: "1.0", status: "ok", reviewed_commit: gh.state.head, review: { key_issues_to_review: [found] }, warnings: [] },
      });
      await inbox.add(t, { source: "job", dedupeKey: job!.id, sessionId: job!.session_id, kind: "job_done", payload: { jobId: job!.id } });
    });
    await work();
    expect(gh.review.filter((c) => c.user === BOT)).toMatchObject([{ path: "app.py", line: 3, body: expect.stringContaining("```suggestion\n    query = bind(user)\n```") }]);
    expect(gh.issue.at(-1)!.body).toContain("posted for `aaaaaaaa`: 1.");
  });

  it("reviews new commits on both hosts by itself", async () => {
    await autoReview(fakeGithub(), [REPO]).watch();
    const specs = await rows<{ spec: { project: string; provider?: string } }>("SELECT spec FROM workspace_jobs ORDER BY spec->>'project'");
    expect(specs.map((r) => [r.spec.project, r.spec.provider])).toEqual([
      ["group/app", undefined],
      [REPO, "github"],
    ]);
  });

  it("drops the result of a repository that is no longer configured, reading nothing", async () => {
    const { gh, send, work, runJob } = await setup();
    await send(gh.comment(DEV, "@moose-app review"));
    await work();
    await runJob([]);
    const later = createReview({
      cfg: reviewSchema.parse({ mode: "manual", projects: ["owner/other"] }),
      github: { webUrl: CFG.webUrl, repos: ["owner/other"] },
      api: byProject({ github: apiOf(gh), githubRepos: ["owner/other"] }),
      db,
      jobs,
      sessions,
      outbox,
      mayWrite: async () => true,
      log: quiet,
    });
    const before = { requests: gh.requests.length, comments: gh.issue.length };
    const worker = new InboxWorker({ db, inbox, holder: "t2", log: quiet, settleMs: 0, concurrency: 1, pollMs: 10 });
    worker.handle("job_done", later.handler);
    worker.start();
    await expect.poll(async () => (await rows<{ state: string }>("SELECT state FROM inbox_events WHERE kind = 'job_done'"))[0]!.state, { timeout: 5000, interval: 10 }).toBe("done");
    await worker.drain(1000);
    expect({ requests: gh.requests.length, comments: gh.issue.length }).toEqual(before);
    expect(await rows("SELECT askers FROM merge_reviews")).toEqual([{ askers: [] }]);
    expect(await rows("SELECT skip, target->>'kind' AS kind FROM reply_outbox WHERE state = 'skipped'")).toEqual([{ skip: "the repository is no longer configured", kind: "github" }]);
  });

  it.each(["run", "dead"] as const)("drops the answer of a repository that is no longer configured (%s)", async (path) => {
    const { gh, send, work } = await setup(["ask"]);
    await send(gh.comment(DEV, "@moose-app ask why?"));
    await work();
    const claimed = (await tx((t) => jobs.claim(t, { kind: "command", runnerId: "runner", ttlMs: 60_000 })))!;
    await tx((t) => jobs.complete(t, claimed.lease, { state: "succeeded", result: {} }));
    const later = createReview({
      cfg: reviewSchema.parse({ mode: "manual", projects: ["owner/other"], commands: ["ask"] }),
      github: { webUrl: CFG.webUrl, repos: ["owner/other"] },
      api: byProject({ github: apiOf(gh), githubRepos: ["owner/other"] }),
      db,
      jobs,
      sessions,
      outbox,
      mayWrite: async () => true,
      log: quiet,
    });
    const before = { requests: gh.requests.length, comments: gh.issue.length };
    const events = [{ payload: { jobId: claimed.job.id } }] as never;
    if (path === "run") await later.commandHandler.run({ events, signal: new AbortController().signal, complete: async (_: unknown, commit: (t: Tx) => Promise<void>) => tx(commit) } as never);
    else await tx((t) => later.commandHandler.dead!(t, events, "boom"));
    expect({ requests: gh.requests.length, comments: gh.issue.length }).toEqual(before);
    expect(await rows("SELECT skip FROM reply_outbox WHERE state = 'skipped'")).toEqual([{ skip: "the repository is no longer configured" }]);
  });

  it("reviews on request: inline with a suggestion, one summary, rating, and marks a fixed finding", async () => {
    const { gh, send, work, runJob } = await setup();
    await send(gh.comment(DEV, "@moose-app review"));
    await work();
    const finding = {
      relevant_file: "app.py",
      issue_header: "SQL injection",
      issue_content: "@octocat see #3: the user's text reaches the query.",
      start_line: 3,
      end_line: 4,
      confidence: 9,
      existing_code: "    query = 'select ' + user\n    run(query)",
      improved_code: "    run('select ?', user)",
    };
    expect(await runJob([finding])).toMatchObject({ provider: "github", project: REPO, iid: 7 });
    await work();
    const inline = gh.review.filter((c) => c.user === BOT);
    expect(inline).toMatchObject([{ path: "app.py", line: 4, start_line: 3, commit_id: gh.state.head }]);
    expect(inline[0]!.body).toContain("```suggestion\n    run('select ?', user)\n```");
    expect(inline[0]!.body).not.toMatch(/@octocat|#3/);
    const said = () => gh.issue.filter((c) => c.user === BOT).map((c) => c.body);
    // The summary comment is there from the start, saying the review is running.
    expect(said()).toEqual([expect.stringContaining("**Code review** of `aaaaaaaa`"), expect.stringContaining("Reviewing `aaaaaaaa`"), expect.stringContaining("Done")]);
    expect(said()[0]).toContain("New comments: 1");

    await send(gh.comment(DEV, "@moose-app false-positive", { replyTo: inline[0]!.id }));
    await work();
    expect(await rows("SELECT verdict, verdict_by::int AS by FROM review_findings")).toEqual([{ verdict: "false_positive", by: DEV.id }]);

    // New commits remove the lines: the comment is marked, and the one summary is edited.
    gh.state.head = "d".repeat(40);
    gh.state.content = "def handler(req):\n    run('select ?', req.body.user)\n";
    await send(gh.comment(DEV, "@moose-app review"));
    await work();
    await runJob([]);
    await work();
    expect(gh.review.find((c) => c.id === inline[0]!.id)!.body).toMatch(/^\*\*Fixed\*\*/);
    expect(said().filter((b) => b.includes("**Code review**"))).toEqual([expect.stringContaining("`dddddddd`")]);
    expect(said().find((b) => b.includes("`dddddddd`"))).toContain("Marked as fixed: 1");
    // One channel for the pull request, whoever writes.
    expect(await rows("SELECT DISTINCT target->>'channel' AS channel FROM reply_outbox")).toEqual([{ channel: `${REPO}#7` }]);
  });

  it("posts nothing when its token could merge", async () => {
    const { gh, send, work, runJob } = await setup();
    gh.state.granted = { contents: "write" };
    await send(gh.comment(DEV, "@moose-app review"));
    await work();
    await runJob([{ relevant_file: "app.py", issue_header: "h", issue_content: "c", start_line: 3, end_line: 3, confidence: 9 }]);
    await work();
    expect(gh.review).toEqual([]);
    expect(gh.issue.at(-1)!.body).toContain("GitHub account could merge this pull request");
  });

  it("is wired up by the server, on its own port", async () => {
    const config = join(mkdtempSync(join(tmpdir(), "github-")), "config.yaml");
    const listen = await freePort();
    writeFileSync(
      config,
      `slack: { port: ${await freePort()} }\ndatabase: { urlFromEnv: DATABASE_URL }\ngithub: { appId: 1, installationId: 2, repos: [owner/repo], apiUrl: "https://github.invalid/api/v3", webUrl: "https://github.invalid", port: ${listen} }`,
    );
    const env = { PATH: process.env.PATH, MOOSE_CONFIG: config, SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", DATABASE_URL: url, GITHUB_APP_PRIVATE_KEY: KEY, GITHUB_WEBHOOK_SECRET: SECRET };
    const bot = spawn(process.execPath, ["--import", "tsx", "--import", "./test/fixtures/slack-stub.mjs", "src/index.ts"], { env, stdio: "ignore" });
    try {
      const post = (secret: string) =>
        fetch(`http://127.0.0.1:${listen}${GITHUB_WEBHOOK_PATH}`, { method: "POST", headers: { "x-hub-signature-256": signed("{}", secret) }, body: "{}" }).then(
          (r) => r.status,
          () => 0,
        );
      await expect.poll(() => post("x".repeat(32)), { timeout: 30_000, interval: 100 }).toBe(401);
      expect(await post(SECRET)).toBe(200);
    } finally {
      bot.kill("SIGKILL");
    }
  }, 40_000);
});
