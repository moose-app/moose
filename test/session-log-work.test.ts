import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ActionService } from "../src/actions/service.js";
import { FollowUps } from "../src/actions/follow-up.js";
import { createSessionLog } from "../src/app/session-log.js";
import { Catalog } from "../src/catalog/catalog.js";
import { actionsSchema } from "../src/config/actions.js";
import { githubSchema } from "../src/config/github.js";
import { gitlabSchema } from "../src/config/gitlab.js";
import { loadConfig } from "../src/config/index.js";
import { writeControlsSchema } from "../src/config/write-controls.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { createGithubEntry, GITHUB_EVENT } from "../src/entries/github.js";
import { createGitlabEntry, GITLAB_EVENT } from "../src/entries/gitlab.js";
import { InboxWorker, PgInbox } from "../src/inbox/index.js";
import { MAX_JOB_ATTEMPTS } from "../src/store/jobs.js";
import { PgWorkspaceJobs } from "../src/job-queue/pg-store.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { cause, inFlow, Withdrawn } from "../src/sessions/cause.js";
import { SessionLog } from "../src/sessions/log.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Tx } from "../src/store/index.js";
import { sessionKey } from "../src/store/sessions.js";
import { PgTasks } from "../src/tasks/store.js";
import { PgTimers } from "../src/timers/store.js";
import { PgWriteControls } from "../src/write-controls/postgres.js";
import { WriteControlService } from "../src/write-controls/service.js";

// What jobs, comments on merge requests and actions write to the session log (docs/design/033), and what a deletion
// stops. Needs MOOSE_TEST_DATABASE_URL (see database.test.ts).
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const SHA = "a".repeat(40);

describe("the session log's switch", () => {
  const load = (yaml: string, env = {}) => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f", DATABASE_URL: "postgres://x", ...env }, () => yaml);
  it("is off by default and needs the database when on", () => {
    expect(load("bot: { name: moose }").sessionLog.enabled).toBe(false);
    expect(() => load("sessionLog: { enabled: true }")).toThrow(/needs database/);
    expect(load("database: { urlFromEnv: DATABASE_URL }\nsessionLog: { enabled: true }").sessionLog).toMatchObject({ enabled: true, runs: "off", triage: false });
    expect(load("database: { urlFromEnv: DATABASE_URL }\nsessionLog: { enabled: true, runs: off }").sessionLog.runs).toBe("off");
    expect(() => load("sessionLog: { runs: record }")).toThrow(/needs sessionLog.enabled/);
  });

  it("stores no run's messages without a key of its own", () => {
    const on = (more = "") => `database: { urlFromEnv: DATABASE_URL }\nsessionLog: { enabled: true, runs: record${more} }`;
    expect(() => load(on())).toThrow("missing required env var SESSION_LOG_KEY");
    expect(() => load(on(), { SESSION_LOG_KEY: "short" })).toThrow("at least 32 characters");
    expect(() => load(`${on()}\no2Gateway: { enabled: true }`, { SESSION_LOG_KEY: "o".repeat(32), O2_AGENT_API_KEY: "o".repeat(32) })).toThrow("is also another credential");
    // A PEM key it would share with another purpose, in another wrapping too.
    const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const github = `${on()}\ngithub: { appId: 1, installationId: 1, repos: [o/r] }`;
    for (const given of [pem, pem.replace(/\n/g, "\r\n")])
      expect(() => load(github, { SESSION_LOG_KEY: given, GITHUB_APP_PRIVATE_KEY: pem, GITHUB_WEBHOOK_SECRET: "w".repeat(32) })).toThrow("is also another credential");
    expect(load(on(", keyFromEnv: K"), { K: "k".repeat(32) }).secrets.sessionLogKey).toBe("k".repeat(32));
    expect(() => new SessionLog({ db: {} as never, places: {} as never, log: quiet, runs: "record" })).toThrow("without a key");
  });
});

describe.skipIf(!admin)("the session log of jobs, comments and actions", { timeout: 30_000 }, () => {
  const name = `t_work_${randomBytes(6).toString("hex")}`;
  const sessions = new PgSessions();
  const inbox = new PgInbox();
  const gitlab = gitlabSchema.parse({ baseUrl: "https://git.example.com", projects: ["g/p"] });
  const github = githubSchema.parse({ appId: 1, installationId: 1, repos: ["acme/app"] });
  let db: Database;
  let logOf: (more?: object) => SessionLog;
  let log: SessionLog;
  let jobs: PgWorkspaceJobs;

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
    const url = new URL(admin!);
    url.pathname = `/${name}`;
    await migrate({ url: url.href, log: quiet });
    db = new Database({ url: url.href, poolSize: 12, queryTimeoutMs: 5000, log: quiet });
    const project = async () => ({ visibility: "internal", merge_requests_access_level: "enabled", default_branch: "main" });
    logOf = (more = {}) =>
      createSessionLog({
        cfg: { sessionLog: { enabled: true }, gitlab, github, codeChanges: { repos: { app: { project: "g/p" } } }, review: { mode: "auto" }, ...more } as never,
        db,
        log: quiet,
        gitlab: { project },
        github: { project },
        slack: () => ({ channel: async (id) => ({ id, name: id, kind: id === "CPRIV" ? "private" : "public" }), botWorkspace: async () => ({ teamId: "T1" }) }),
      })!;
    log = logOf();
    jobs = new PgWorkspaceJobs(log);
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  const sql = async (text: string, values: unknown[] = []) => (await tx((t) => pgTx(t).query(text, values))).rows as Record<string, any>[];
  beforeEach(() =>
    sql(
      "TRUNCATE sessions, session_keys, session_entries, session_merges, session_erasures, runs, inbox_events, session_leases, reply_outbox, workspace_jobs, actions, action_audit, action_follow_ups, write_controls, tasks, task_events CASCADE",
    ),
  );

  const MR = sessionKey.gitlabMr("git.example.com", "g/p", 7);
  const resolve = (key: string) => tx(async (t) => (await sessions.resolve(t, key)).sessionId);
  const entries = (key?: string) =>
    sql(`SELECT e.key, e.kind, e.body, e.visibility FROM session_entries e ${key ? "JOIN session_keys k ON k.session_id = e.session_id AND k.key = $1" : ""} ORDER BY e.seq`, key ? [key] : []);
  /** The database's time. A Date has milliseconds: the wait keeps two calls from being the same one. */
  const clock = async () => (await sql("SELECT clock_timestamp() AS at FROM pg_sleep(0.002)"))[0]!.at as Date;
  const erase = async (key: string) => {
    const sessionId = await resolve(key);
    const askedAt = await clock();
    return tx((t) => log.erase(t, { sessionId, actor: "slack:U1", may: () => true, mayStop: () => true, event: randomUUID(), askedAt }));
  };
  /** Merges two sessions and takes it back, over and over, while `work` goes on; then `work`'s errors. */
  async function whileMerging(ids: string[], work: Promise<unknown>[]): Promise<unknown[]> {
    let going = true;
    const errors: unknown[] = [];
    const merging = Promise.all(
      [0, 1].map(async (i) => {
        while (going) {
          const [from, into] = i ? [ids[0]!, ids[1]!] : [ids[2]!, ids[3]!];
          try {
            const { mergeId } = await tx((t) => sessions.merge(t, { from, into, confirmedBy: "U1" }));
            await tx((t) => sessions.unmerge(t, { mergeId, actor: "U1" }));
          } catch (err) {
            errors.push(err);
          }
          // One that never pauses would keep whoever needs several sessions at once waiting for good.
          await new Promise((r) => setTimeout(r, 10));
        }
      }),
    );
    for (const r of await Promise.allSettled(work)) if (r.status === "rejected") errors.push(r.reason);
    going = false;
    await merging;
    return errors;
  }

  describe("jobs", () => {
    const enqueue = (sessionId: string, more: { kind?: "code" | "review"; spec?: object } = {}) =>
      tx((t) => jobs.enqueue(t, { idempotencyKey: randomUUID(), sessionId, kind: more.kind ?? "code", spec: (more.spec ?? { repo: "app", prompt: "secret plan" }) as never }));
    const claim = (kind: "code" | "review" = "code") => tx((t) => jobs.claim(t, { kind, runnerId: "r1", ttlMs: 60_000 }));

    it("writes how each ended, once: completed, cancelled or given up", async () => {
      const [a, b, c] = [await resolve("slack:T1:C1:1.1"), await resolve("slack:T1:C1:2.2"), await resolve("slack:T1:C1:3.3")];
      await enqueue(a);
      const { lease, job } = (await claim())!;
      await log.jobAudience(job);
      for (let i = 0; i < 2; i++) await tx((t) => jobs.complete(t, lease, { state: "succeeded", result: { status: "changed", diff: "secret diff" } }));
      const cancelled = await enqueue(b);
      for (let i = 0; i < 2; i++) await tx((t) => jobs.cancel(t, cancelled.id));
      const lost = await enqueue(c);
      await sql("UPDATE workspace_jobs SET state = 'running', attempts = $2, lease_expires_at = now() - interval '1 second' WHERE id = $1", [lost.id, MAX_JOB_ATTEMPTS]);
      for (const n of [1, 0]) expect(await tx((t) => jobs.reap(t, 20))).toHaveLength(n);
      const all = await entries();
      expect(all.map((e) => [e.kind, e.body.state, e.body.repo])).toEqual([
        ["job", "succeeded", "app"],
        ["job", "cancelled", "app"],
        ["job", "failed", "app"],
      ]);
      expect(all[0]).toMatchObject({ visibility: { kind: "org" }, body: { job: job.id, kind: "code", status: "changed" } });
      expect(JSON.stringify(all)).not.toContain("secret");
    });

    it("writes a review's end to its merge request's session", async () => {
      await resolve(MR);
      await enqueue(await resolve(`${MR}:review`), { kind: "review", spec: { project: "g/p", iid: 7, headSha: SHA, context: "x", minConfidence: 5 } });
      const { lease } = (await claim("review"))!;
      await tx((t) => jobs.complete(t, lease, { state: "failed", result: { status: "failed", reason: "no such commit" } }));
      expect(await entries(MR)).toEqual([{ key: MR, kind: "job", visibility: { kind: "org" }, body: expect.objectContaining({ kind: "review", project: "g/p", iid: 7, reason: "no such commit" }) }]);
    });

    it("starts none for what was asked before its session's content was deleted", async () => {
      const key = "slack:T1:C1:1.1";
      const sessionId = await resolve(key);
      const asked = { keys: [key], at: (await clock()).toISOString() };
      await erase(key);
      await expect(cause.run(asked, () => enqueue(sessionId))).rejects.toThrow(Withdrawn);
      expect(await sql("SELECT 1 FROM workspace_jobs")).toEqual([]);
      const since = { keys: [key], at: (await clock()).toISOString() };
      expect(await cause.run(since, () => enqueue(sessionId))).toMatchObject({ duplicate: false });
    });

    it("keep a session from being deleted while a review or question on its merge request goes on, or its result is on its way", async () => {
      const thread = "slack:T1:C1:1.1";
      const sessionId = await resolve(thread);
      await tx((t) => sessions.bind(t, sessionId, MR));
      const own = await resolve(`${MR}:review`);
      await enqueue(own, { kind: "review", spec: { project: "g/p", iid: 8, headSha: SHA, context: "x", minConfidence: 5 } });
      // Another merge request's.
      expect(await erase(thread)).toEqual({ entries: 0 });
      await sql("DELETE FROM workspace_jobs");
      const { id } = await enqueue(own, { kind: "review", spec: { project: "g/p", iid: 7, headSha: SHA, context: "x", minConfidence: 5 } });
      expect(await erase(thread)).toEqual({ refused: "job" });
      const { lease } = (await claim("review"))!;
      await tx((t) => jobs.complete(t, lease, { state: "succeeded", result: {} }));
      await tx((t) => inbox.add(t, { source: "job", dedupeKey: id, sessionId: own, kind: "job_done", payload: { jobId: id } }));
      expect(await erase(thread)).toEqual({ refused: "job" });
      await sql("UPDATE inbox_events SET created_at = now() - interval '25 hours'");
      expect(await erase(thread)).toEqual({ entries: 1 });
      // One that no runner takes does not keep it for good.
      const flowId = randomUUID();
      const { id: waiting } = await inFlow({ flowId }, () => enqueue(own, { kind: "review", spec: { project: "g/p", iid: 7, headSha: SHA, context: "x", minConfidence: 5 } }));
      expect(await erase(thread)).toEqual({ refused: "job" });
      await sql("ALTER TABLE workspace_jobs DISABLE TRIGGER USER");
      await sql("UPDATE workspace_jobs SET changed_at = now() - interval '61 minutes'");
      // Started long ago, and touched by its runner a moment ago: `changed_at` does not tell.
      await sql("UPDATE workspace_jobs SET state = 'running', lease_expires_at = now() - interval '1 minute' WHERE id = $1", [waiting]);
      expect(await erase(thread)).toEqual({ refused: "job" });
      const code = await enqueue(sessionId);
      await sql("UPDATE workspace_jobs SET lease_expires_at = now() - interval '61 minutes' WHERE id = $1", [waiting]);
      // All or none.
      expect(await erase(thread)).toEqual({ refused: "job" });
      expect((await tx((t) => jobs.get(t, waiting)))!.state).toBe("running");
      await tx((t) => jobs.cancel(t, code.id));
      await sql("ALTER TABLE workspace_jobs ENABLE TRIGGER USER");
      await sql("DELETE FROM inbox_events");
      expect(await erase(thread)).toEqual({ entries: 1 });
      expect((await tx((t) => jobs.get(t, waiting)))!.state).toBe("failed");
      // Its handler tells whoever waits for it.
      expect(await sql("SELECT kind, session_id, payload, flow_id FROM inbox_events")).toEqual([{ kind: "job_done", session_id: own, payload: { jobId: waiting }, flow_id: flowId }]);
      // With code changes switched off, nothing would take the event, and the thread's next messages would wait behind it.
      await sql("DELETE FROM inbox_events");
      const left = await enqueue(sessionId);
      await sql("ALTER TABLE workspace_jobs DISABLE TRIGGER USER");
      await sql("UPDATE workspace_jobs SET changed_at = now() - interval '61 minutes' WHERE id = $1", [left.id]);
      await sql("ALTER TABLE workspace_jobs ENABLE TRIGGER USER");
      const off = logOf({ codeChanges: undefined });
      await tx(async (t) => off.erase(t, { sessionId, actor: "slack:U1", may: () => true, mayStop: () => true, event: randomUUID() }));
      expect((await tx((t) => jobs.get(t, left.id)))!.state).toBe("cancelled");
      expect(await sql("SELECT 1 FROM inbox_events")).toEqual([]);
    });

    it("ends jobs without a deadlock while their sessions are merged and separated", async () => {
      const ids = await Promise.all([1, 2, 3, 4].map((n) => resolve(`slack:T1:C1:${n}.1`)));
      const errors = await whileMerging(
        ids,
        ids.map(async (sessionId) => {
          for (let i = 0; i < 12; i++) {
            const { id } = await enqueue(sessionId);
            if (i % 3 === 0) await tx((t) => jobs.cancel(t, id));
            else if (i % 3 === 1) {
              await sql("UPDATE workspace_jobs SET state = 'running', epoch = 1, lease_expires_at = now() + interval '1 minute' WHERE id = $1", [id]);
              await tx((t) => jobs.complete(t, { jobId: id, epoch: 1 }, { state: "succeeded", result: {} }));
            } else {
              await sql("UPDATE workspace_jobs SET state = 'running', attempts = $2, lease_expires_at = now() - interval '1 second' WHERE id = $1", [id, MAX_JOB_ATTEMPTS]);
              await expect.poll(async () => (await tx((t) => jobs.reap(t, 20)), (await tx((t) => jobs.get(t, id)))!.state), { timeout: 10_000 }).toBe("failed");
            }
          }
        }),
      );
      expect(errors).toEqual([]);
      expect((await sql("SELECT count(*)::int AS n, count(DISTINCT dedupe_key)::int AS jobs FROM session_entries"))[0]).toEqual({ n: 48, jobs: 48 });
    });
  });

  describe("comments", () => {
    const note = (id: number, body: string, author = { id: 2, username: "dev" }) => ({ id, body, system: false, author, created_at: new Date().toISOString() });
    const asked: string[] = [];
    let notes: ReturnType<typeof note>[];
    const review = {
      asks: () => false,
      ask: async () => undefined,
      improves: () => false,
      improve: async () => undefined,
      verdict: async () => undefined,
      request: async (c: { note: { id: number } }) => (asked.push(String(c.note.id)), "Reviewing."),
    };
    const common = () => ({ db, inbox, sessions, outbox: new PgReplyOutbox(), sessionLog: log, log: quiet, review });
    const onGitlab = () =>
      createGitlabEntry({
        ...common(),
        cfg: gitlab,
        api: {
          me: async () => ({ id: 1, username: "moose" }),
          member: async (_p: string, user: number) => ({ state: "active", access_level: user === 2 ? 30 : 10 }),
          discussions: async function* () {
            yield notes.map((n) => ({ id: `d${n.id}`, notes: [n] }));
          },
        } as never,
      });
    const onGithub = () =>
      createGithubEntry({
        ...common(),
        cfg: github,
        secret: "s",
        api: {
          me: async () => ({ id: 1, username: "moose" }),
          permission: async () => "write",
          comment: async (_r: string, _k: string, id: number) => ({ note: notes.find((n) => n.id === id), bot: false, pr: 9 }),
        } as never,
      });
    /** Handles all stored events. */
    async function handle() {
      const worker = new InboxWorker({ db, inbox, holder: "w", log: quiet, settleMs: 0, concurrency: 4, pollMs: 10 });
      worker.handle(GITLAB_EVENT, onGitlab().handler);
      worker.handle(GITHUB_EVENT, onGithub().handler);
      worker.start();
      await expect.poll(() => sql("SELECT 1 FROM inbox_events WHERE state <> 'done'"), { timeout: 10_000 }).toEqual([]);
      await worker.drain(1000);
    }
    const replies = async () => (await sql("SELECT body->>'text' AS text FROM reply_outbox WHERE state <> 'skipped' ORDER BY seq")).map((r) => r.text);
    beforeEach(() => void ((notes = []), (asked.length = 0)));

    it("are written with a command, once, only from who may give it", async () => {
      notes = [note(11, "@moose review please"), note(12, "@moose review", { id: 3, username: "guest" })];
      for (const n of notes) await onGitlab().relayed({ project: "g/p", iid: 7, noteId: n.id });
      await handle();
      // The Pod was lost before the event was done.
      await sql("UPDATE inbox_events SET state = 'queued', attempts = 0");
      await handle();
      expect(await entries(MR)).toEqual([{ key: MR, kind: "message", visibility: { kind: "org" }, body: { from: "dev", text: "@moose review please" } }]);
      expect(asked).toEqual(["11", "11"]);
    });

    it("are handled when somebody cancelled the flow that they are in", async () => {
      notes = [note(21, "@moose review")];
      await onGitlab().relayed({ project: "g/p", iid: 7, noteId: 21 });
      await sql("INSERT INTO run_stops (flow_id, event, session_id, stopped_by) SELECT flow_id, 'e', gen_random_uuid(), 'slack:U1' FROM inbox_events");
      await handle();
      expect(asked).toEqual(["21"]);
      expect(await replies()).toEqual(["Reviewing."]);
    });

    it("are left out when the merge request's content was deleted after them, which the reply says", async () => {
      notes = [note(21, "@moose review"), note(22, "@moose review 一下"), note(23, "@moose review again")];
      for (const id of [21, 22]) await onGitlab().relayed({ project: "g/p", iid: 7, noteId: id });
      await erase(MR);
      await onGitlab().relayed({ project: "g/p", iid: 7, noteId: 23 });
      await handle();
      expect(asked).toEqual(["23"]);
      expect(await replies()).toEqual([expect.stringContaining("was deleted after your comment"), expect.stringContaining("被删除"), "Reviewing."]);
      expect((await entries(MR)).map((e) => e.body.text)).toEqual(["@moose review again"]);
    });

    it("keep an internal note to the project's members, and a long one short", async () => {
      notes = [{ ...note(41, "@moose review quietly"), internal: true } as ReturnType<typeof note>, note(42, `@moose review ${"x".repeat(50_000)}`)];
      for (const n of notes) await onGitlab().relayed({ project: "g/p", iid: 7, noteId: n.id });
      await handle();
      const [internal, long] = await entries(MR);
      expect(internal!.visibility).toEqual({ kind: "place", place: "gitlab:git.example.com:g/p#members" });
      expect(long!.visibility).toEqual({ kind: "org" });
      expect(long!.body.text.length).toBeLessThan(17_000);
    });

    it("on GitHub are written under the pull request", async () => {
      notes = [note(31, "@moose review")];
      const key = sessionKey.githubPr("github.com", "acme/app", 9);
      const sessionId = await resolve(key);
      await tx((t) => inbox.add(t, { source: "github", dedupeKey: "github.com:issue:31", sessionId, kind: GITHUB_EVENT, payload: { repo: "acme/app", number: 9, kind: "issue", commentId: 31 } }));
      await handle();
      expect((await entries(key)).map((e) => [e.key, e.body])).toEqual([[key, { from: "dev", text: "@moose review" }]]);
    });
  });

  describe("actions", () => {
    const OWNER = "U0OWNER";
    const THREAD = "slack:T1:C1:1.1";
    const catalog = Catalog.from([
      {
        name: "c.yaml",
        text: `
default: { team: d, channels: [C0DEF], oncall: { name: d, url: "https://example.com/d" } }
services:
  - { name: api, team: pay, channels: [C0PAY], oncall: { name: o, slack: ${OWNER} }, runtime: [{ cluster: prod-1, namespaces: [pay] }] }
`,
      },
    ]);
    function make({ logged = true } = {}) {
      const sessionLog = logged ? log : undefined;
      const wc = writeControlsSchema.parse({ sre: [OWNER], onCall: [OWNER], freezes: [] });
      const controls = new PgWriteControls(wc.freezes);
      const cards: string[] = [];
      const post = async (_c: string, _t: string | undefined, card: { text: string }) => String(cards.push(card.text));
      const service = new ActionService({
        cfg: actionsSchema.parse({ clusters: { "prod-1": { environment: "production", namespaces: ["pay"] } }, verify: { enabled: true } }),
        db,
        controls,
        catalog,
        sessionLog,
        log: quiet,
        auditors: [OWNER],
        exemptions: new WriteControlService({ cfg: wc, db, controls, post: async () => {}, log: quiet }),
        cards: { post, update: async () => {}, notice: async () => {} },
        groupMembers: async () => [],
      });
      const checks = new FollowUps({
        db,
        service,
        cards: { post },
        sessionLog,
        log: quiet,
        settleMinutes: 0,
        recheckMinutes: 0,
        cluster: async () => ({ status: "ok", detail: "secret detail", pods: [] }),
        alert: async () => ({ status: "clear", detail: "x" }),
      });
      return { service, checks, cards };
    }
    const propose = async (s: ActionService, more: { threadTs?: string; channel?: string; name?: string } = {}) => {
      const p = await s.propose({ namespace: "pay", name: "api", requester: OWNER, reason: "secret reason", channel: "C1", threadTs: "1.1", ...more });
      if (!p.ok) throw new Error(p.message);
      return p.action;
    };
    const steps = async (key?: string) => (await entries(key)).map((e) => e.body.event);
    const run = async (s: ActionService, a: { id: string; paramsHash: string }, channel = "C1") => {
      expect(await s.approve(a.id, a.paramsHash, OWNER, channel)).toMatchObject({ ok: true });
      expect(await s.claim("prod-1", "x1")).toMatchObject({ id: a.id });
      expect(await s.finish(a.id, "x1", "succeeded", "secret result")).toBe(true);
    };

    it("have each step in their thread's session, for whom the channel is, without reason or detail", async () => {
      await resolve(THREAD);
      const { service, checks } = make();
      const a = await propose(service);
      await run(service, a);
      expect(await checks.runOne()).toBe(true);
      expect(await steps(THREAD)).toEqual(["proposed", "approved", "claimed", "succeeded", "verified"]);
      const all = await entries(THREAD);
      expect(all.every((e) => e.visibility.kind === "org" && e.key === THREAD)).toBe(true);
      expect(all[0]!.body).toEqual({ action: a.id, event: "proposed", actor: OWNER, type: a.type, cluster: "prod-1", namespace: "pay", name: "api" });
      expect(JSON.stringify(all)).not.toContain("secret");
      await resolve("slack:T1:CPRIV:1.1");
      await propose(service, { channel: "CPRIV" });
      expect((await entries("slack:T1:CPRIV:1.1"))[0]!.visibility).toEqual({ kind: "place", place: "slack:T1:CPRIV" });
    });

    it("work without entries when the proposal was made before the log was on, or its content was deleted", async () => {
      await resolve(THREAD);
      const before = await propose(make({ logged: false }).service);
      const { service } = make();
      await run(service, before);
      expect(await steps()).toEqual([]);
      const deleted = await propose(service);
      expect(await erase(THREAD)).toEqual({ entries: 1 });
      await run(service, deleted);
      expect(await steps()).toEqual([]);
    });

    it("are not proposed for what was asked before a deletion", async () => {
      await resolve(THREAD);
      const { service, cards } = make();
      const asked = { keys: [THREAD], at: (await clock()).toISOString() };
      await erase(THREAD);
      const p = await cause.run(asked, () => service.propose({ namespace: "pay", name: "api", requester: OWNER, reason: "x", channel: "C1", threadTs: "1.1" }));
      expect(p).toMatchObject({ ok: false, message: expect.stringContaining("was deleted after that was asked") });
      expect([cards, await sql("SELECT 1 FROM actions")]).toEqual([[], []]);
    });

    it("are gone with a deletion that came after they were asked for, though they were proposed after it", async () => {
      await resolve(THREAD);
      const { service } = make();
      const asked = { keys: [THREAD], at: (await clock()).toISOString() };
      const deletedAt = await clock();
      const a = await cause.run(asked, () => propose(service));
      expect(await steps(THREAD)).toEqual(["proposed"]);
      const sessionId = await resolve(THREAD);
      await tx((t) => log.erase(t, { sessionId, actor: "slack:U1", may: () => true, mayStop: () => true, event: "d", askedAt: deletedAt }));
      await run(service, a);
      expect(await steps(THREAD)).toEqual([]);
    });

    it("write what the sweep ends", async () => {
      await resolve(THREAD);
      const { service } = make();
      const a = await propose(service);
      // Its time to expire cannot be changed, so it is run and never heard of again.
      await service.approve(a.id, a.paramsHash, OWNER, "C1");
      await service.claim("prod-1", "x1");
      await sql("UPDATE actions SET claimed_at = clock_timestamp() - interval '1 day' WHERE id = $1", [a.id]);
      await service.sweep();
      expect(await steps(THREAD)).toEqual(["proposed", "approved", "claimed", "unknown"]);
    });

    it("go on without a deadlock while their sessions are merged and separated", async () => {
      const ids = await Promise.all([1, 2, 3, 4].map((n) => resolve(`slack:T1:C1:${n}.1`)));
      const { service } = make();
      const errors = await whileMerging(ids, [
        ...[1, 2, 3, 4].map(async (n) => {
          for (let i = 0; i < 5; i++) {
            const a = await propose(service, { threadTs: `${n}.1`, name: `api-${n}` });
            expect(await service.approve(a.id, a.paramsHash, OWNER, "C1")).toMatchObject({ ok: true });
            // Whichever is first of the cluster's, until this one has run.
            await expect
              .poll(
                async () => {
                  const got = await service.claim("prod-1", "x1");
                  if (got) await service.finish(got.id, "x1", "succeeded");
                  return (await sql("SELECT state FROM actions WHERE id = $1", [a.id]))[0]!.state;
                },
                { timeout: 15_000 },
              )
              .toBe("succeeded");
          }
        }),
        (async () => {
          for (let i = 0; i < 10; i++) await service.sweep();
        })(),
      ]);
      expect(errors).toEqual([]);
      expect(await sql("SELECT body->>'event' AS event, count(*)::int AS n FROM session_entries GROUP BY 1 ORDER BY 1")).toEqual([
        { event: "approved", n: 20 },
        { event: "claimed", n: 20 },
        { event: "proposed", n: 20 },
        { event: "succeeded", n: 20 },
      ]);
    });
  });

  describe("tasks", () => {
    const tasks = new PgTasks({ jobs: new PgWorkspaceJobs(), timers: new PgTimers(), inbox });
    const task = async (key: string) => {
      const sessionId = await resolve(key);
      return { sessionId, id: (await tx((t) => tasks.create(t, { sessionId, title: "t", source: "slack", actor: "test" }))).id };
    };
    const state = async (id: string) => (await tx((t) => tasks.get(t, id)))!.state;
    const start = (key: string, age = "0") =>
      sql(
        "INSERT INTO runs (origin, keys, work, route, state, asked_at, created_at) VALUES (gen_random_uuid()::text, $1, 'chat', 'kb', 'running', now(), clock_timestamp() - $2::interval) RETURNING id",
        [[key], age],
      );

    it("are running while a run of theirs is open, also one of a session merged in, for a day at most", async () => {
      const a = await task("slack:T1:C1:1.1");
      expect(await state(a.id)).toBe("waiting_human");
      const [run] = await start("slack:T1:C1:1.1");
      expect(await state(a.id)).toBe("running");
      await sql("UPDATE runs SET state = 'done', ended_at = clock_timestamp() WHERE id = $1", [run!.id]);
      expect(await state(a.id)).toBe("waiting_human");
      const other = await resolve("slack:T1:C1:2.2");
      await tx((t) => sessions.merge(t, { from: other, into: a.sessionId, confirmedBy: "U1" }));
      await start("slack:T1:C1:2.2");
      expect(await state(a.id)).toBe("running");
      await sql("UPDATE runs SET created_at = now() - interval '25 hours'");
      expect(await state(a.id)).toBe("waiting_human");
    });

    it("are changed by a run that starts or ends", async () => {
      const a = await task("slack:T1:C1:1.1");
      await sql("UPDATE tasks SET updated_at = now() - interval '1 hour'");
      const changed = async () => (await tx((t) => tasks.changed(t))).map((x) => x.id);
      expect(await changed()).toEqual([]);
      const [run] = await start("slack:T1:C1:1.1", "1 hour");
      expect(await changed()).toEqual([]);
      await sql("UPDATE runs SET state = 'done', ended_at = clock_timestamp() WHERE id = $1", [run!.id]);
      expect(await changed()).toEqual([a.id]);
      expect(Date.now() - Date.parse((await tx((t) => tasks.get(t, a.id)))!.updatedAt)).toBeLessThan(60_000);
    });

    it("list a job once, beside the other entries", async () => {
      const a = await task("slack:T1:C1:1.1");
      const { id } = await tx((t) => jobs.enqueue(t, { idempotencyKey: "k", sessionId: a.sessionId, kind: "code", spec: { repo: "app" } }));
      await tx((t) => jobs.cancel(t, id));
      await tx((t) => sessions.append(t, { sessionId: a.sessionId, kind: "result", body: { answer: "x" }, visibility: { kind: "org" } }));
      const items = (await tx((t) => tasks.timeline(t, a.id)))!;
      expect(items.filter((i) => i.type !== "change").map((i) => [i.type, i.type === "entry" ? i.kind : undefined])).toEqual([
        ["job", undefined],
        ["entry", "result"],
      ]);
    });
  });
});
