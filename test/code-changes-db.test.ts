import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodeChanges } from "../src/code-changes/index.js";
import { mergeRequestFlow } from "../src/code-changes/store.js";
import { codeChangesSchema } from "../src/config/code-changes.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { PgInbox } from "../src/inbox/pg.js";
import { GitlabError } from "../src/integrations/gitlab.js";
import { PgWorkspaceJobs } from "../src/job-queue/pg-store.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { cause, flow, inFlow } from "../src/sessions/cause.js";
import { SessionLog } from "../src/sessions/log.js";
import { PgSessions } from "../src/sessions/pg.js";
import { Places } from "../src/sessions/places.js";
import { sessionKey } from "../src/store/sessions.js";
import type { Tx } from "../src/store/index.js";
import type { Task } from "../src/task.js";
import { PgTasks } from "../src/tasks/store.js";
import { PgTimers } from "../src/timers/store.js";

// MOOSE_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

describe.skipIf(!admin)("code changes on PostgreSQL", () => {
  const name = `c_${randomBytes(6).toString("hex")}`;
  const jobs = new PgWorkspaceJobs();
  const tasks = new PgTasks({ jobs, timers: new PgTimers(), inbox: new PgInbox() });
  const sessions = new PgSessions();
  const base = "a".repeat(40);
  const pushed = "b".repeat(40);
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
    const url = new URL(admin!);
    url.pathname = `/${name}`;
    await migrate({ url: url.href, log: quiet });
    db = new Database({ url: url.href, poolSize: 4, queryTimeoutMs: 20_000, log: quiet, migrationsDir: MIGRATIONS_DIR });
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  const rows = async <R extends object>(text: string) => (await tx((t) => pgTx(t).query<R>(text))).rows;
  beforeEach(async () => {
    await rows("TRUNCATE code_changes, tasks, task_events, sessions, session_keys, session_merges, session_entries, session_erasures, run_stops, inbox_events, reply_outbox, workspace_jobs");
  });

  /** Moose with a GitLab that holds one branch and merge request, and a runner whose patch adds a file. */
  function setup() {
    const gitlab = { head: undefined as { id: string; message: string } | undefined, mr: undefined as Record<string, unknown> | undefined, writes: 0 };
    const gate = { open: true, closeAfterCommit: false };
    const api = {
      me: async () => ({ id: 1, username: "publisher" }),
      member: async () => ({ state: "active", access_level: 30 }),
      project: async () => ({ default_branch: "main", visibility: "private" }),
      branch: async (_p: string, b: string) => (b === "main" ? { commit: { id: base, message: "base" } } : gitlab.head && { commit: gitlab.head }),
      file: async () => undefined,
      commit: async (_p: string, c: { commit_message: string }) => {
        gitlab.writes++;
        gitlab.head = { id: pushed, message: c.commit_message };
        if (gate.closeAfterCommit) gate.open = false;
        return { id: pushed };
      },
      mergeRequest: async () => gitlab.mr,
      mergeRequestFrom: async () => gitlab.mr,
      createMergeRequest: async () => (gitlab.mr = { iid: 7, web_url: "https://gitlab.example.com/mr/7", state: "opened", sha: pushed }),
      describeMergeRequest: async () => {},
      commitParents: async () => [] as string[],
      pipelineJobs: async () => [{ id: 1, name: "unit", status: "failed" }],
      jobTrace: async () => "boom",
    };
    const sessionLog = new SessionLog({ db, places: new Places({ slack: () => undefined, log: quiet }), log: quiet });
    const changes = createCodeChanges({
      cfg: codeChangesSchema.parse({ repos: { app: { project: "group/app" } }, gitlabUsers: [5] }),
      botName: "Moose",
      sre: ["U1"],
      gitlabUrl: "https://gitlab.example.com",
      api: api as never,
      commentBot: async () => ({ id: 2 }),
      db,
      jobs: new PgWorkspaceJobs(sessionLog),
      sessions,
      outbox: new PgReplyOutbox(),
      mayWrite: async () => gate.open,
      sessionLog,
      log: quiet,
    });
    return { changes, gitlab, gate, api, sessionLog };
  }
  type Moose = ReturnType<typeof setup>;

  const slack = (kind: "public" | "private") =>
    ({
      botWorkspace: async () => ({ teamId: "T1" }),
      channel: async () => ({ kind, name: "c" }),
      userName: async () => "Sam",
    }) as never;
  const task = (o: Partial<Task> = {}): Task => ({
    id: "e1",
    source: "slack",
    actor: { id: "U1" },
    text: "fix the limit",
    reply: { kind: "slack", channel: "C1", threadTs: "1.0" },
    triggerTs: "2.0",
    thread: { ts: "1.0" },
    ...o,
  });
  const messages = [{ ts: "1.0", userName: "Alex", text: "the Map<string, number> is wrong" }] as never;

  const jobSpecs = () => rows<{ spec: { prompt: string } }>("SELECT spec FROM workspace_jobs ORDER BY seq");
  const replies = async () => (await rows<{ target: { kind: string }; body: { text: string } }>("SELECT target, body FROM reply_outbox ORDER BY seq")).map((r) => `${r.target.kind}: ${r.body.text}`);
  const change = async () => (await rows<{ state: string; ci_fixes: number; head_sha: string | null }>("SELECT state, ci_fixes, head_sha FROM code_changes"))[0]!;

  /** A runner does the queued job, and its job_done is handled. */
  async function run(m: Moose, ok = true, reason?: string) {
    const { job, lease } = (await tx((t) => jobs.claim(t, { kind: "code", runnerId: "r", ttlMs: 60_000 })))!;
    const diff = "diff --git a/n.txt b/n.txt\nnew file mode 100644\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+x\n";
    const spec = job.spec as { baseCommit: string };
    const result = { status: ok ? "finished" : "gave_up", ...(reason && { reason }), patch: { base: spec.baseCommit, diff: Buffer.from(diff).toString("base64") } };
    await tx((t) => jobs.complete(t, lease, { state: ok ? "succeeded" : "failed", result }));
    await m.changes.handler.run({
      events: [{ payload: { jobId: job.id } }],
      signal: new AbortController().signal,
      complete: async (_e: unknown, write?: (t: Tx) => Promise<void>) => tx(async (t) => write?.(t)),
    } as never);
  }
  const failPipeline = (m: Moose, id: number) => Object.assign(m.gitlab.mr!, { head_pipeline: { id, status: "failed", sha: pushed } });

  it("starts nothing when the thread's session is merged or unmerged while it asks GitLab", async () => {
    const m = setup();
    const key = sessionKey.slack("T1", "C1", "1.0");
    const [mine, other] = await tx(async (t) => [(await sessions.resolve(t, key)).sessionId, (await sessions.resolve(t, sessionKey.slack("T1", "C2", "9.0"))).sessionId]);
    const branch = m.api.branch;
    let during: ((t: Tx) => Promise<unknown>) | undefined;
    m.api.branch = async (p, b) => {
      if (during) await tx(during);
      during = undefined;
      return branch(p, b);
    };
    let mergeId = "";
    during = async (t) => ({ mergeId } = await sessions.merge(t, { from: mine!, into: other!, confirmedBy: "u" }));
    expect(await m.changes.request(task(), messages, slack("public"))).toContain("started nothing");
    // Now on `other`, which the undo takes the thread off again.
    during = (t) => sessions.unmerge(t, { mergeId, actor: "u" });
    expect(await m.changes.request(task(), messages, slack("public"))).toContain("started nothing");
    expect(await jobSpecs()).toEqual([]);
    expect(await m.changes.request(task(), messages, slack("public"))).toContain("Working on");
  });

  it("takes requests from SREs in person only, and keeps a private channel's messages out of the job", async () => {
    const m = setup();
    expect(await m.changes.request(task({ actor: { id: "U9" } }), messages, slack("public"))).toContain("Only the SREs");
    expect(await m.changes.request(task({ viaApp: true }), messages, slack("public"))).toContain("Only the SREs");
    expect(await jobSpecs()).toEqual([]);
    await m.changes.request(task(), messages, slack("private"));
    expect((await jobSpecs())[0]!.spec.prompt).not.toContain("Map<");
    await run(m);
    m.gitlab.mr!.state = "closed";
    m.gitlab.head = undefined;
    await m.changes.request(task({ triggerTs: "3.0" }), messages, slack("public"));
    expect((await jobSpecs())[1]!.spec.prompt).toContain("Map<string, number>");
  });

  it("stores no secret of a request, its thread or a failed job's log in a runner's prompt", async () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    const m = setup();
    await m.changes.request(task({ text: `fix the limit ${canary}` }), [{ ts: "1.0", userName: "Alex", text: `the token is ${canary}` }] as never, slack("public"));
    await run(m);
    m.api.jobTrace = async () => `failed with ${canary}`;
    failPipeline(m, 11);
    await m.changes.checkPipelines();
    const prompts = (await jobSpecs()).map((j) => j.spec.prompt);
    expect(prompts[0]).toContain("fix the limit [REDACTED]");
    expect(prompts[0]).toContain("the token is [REDACTED]");
    expect(prompts[1]).toContain("failed with [REDACTED]");
    expect(JSON.stringify(await rows("SELECT * FROM workspace_jobs, code_changes"))).not.toContain(canary);
  });

  it("publishes, fixes a failed pipeline twice, then asks a person", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    await run(m);
    expect(await change()).toMatchObject({ state: "open", head_sha: pushed });
    for (const id of [11, 12]) {
      failPipeline(m, id);
      await m.changes.checkPipelines();
      await m.changes.checkPipelines();
      // The patch adds a file the branch has: what matters here is that the run ends.
      m.gitlab.head = { id: pushed, message: "" };
      await run(m, false);
    }
    expect(await change()).toMatchObject({ state: "open", ci_fixes: 2 });
    // Each fix that published nothing told the Slack thread.
    expect((await replies()).filter((r) => r.startsWith("slack:") && r.includes("A person needs to take this"))).toHaveLength(2);
    failPipeline(m, 13);
    await m.changes.checkPipelines();
    expect(await jobSpecs()).toHaveLength(3);
    expect((await replies()).at(-1)).toContain("after 2 automatic fixes");
  });

  it("fixes a failed pipeline in the flow of the request", async () => {
    const m = setup();
    const flowId = randomUUID();
    await inFlow({ flowId }, () => m.changes.request(task(), [], slack("public")));
    await inFlow({ flowId }, () => run(m));
    expect(await tx((t) => mergeRequestFlow(t, "group/app", 7))).toBe(flowId);
    expect(await tx((t) => mergeRequestFlow(t, "group/app", 8))).toBeUndefined();
    // A check that fails says so there too.
    const { mergeRequest } = m.api;
    m.api.mergeRequest = async () => {
      throw new Error("down");
    };
    const seen: unknown[] = [];
    const warn = vi.spyOn(quiet, "warn").mockImplementation(() => void seen.push(flow.getStore()));
    await m.changes.checkPipelines();
    warn.mockRestore();
    expect(seen).toEqual([flowId]);
    m.api.mergeRequest = mergeRequest;
    failPipeline(m, 11);
    await m.changes.checkPipelines();
    expect(await rows("SELECT flow_id FROM workspace_jobs")).toEqual([{ flow_id: flowId }, { flow_id: flowId }]);
    expect(await rows("SELECT DISTINCT flow_id FROM reply_outbox")).toEqual([{ flow_id: flowId }]);
  });

  it("answers a redelivered comment as it did the first time", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    await run(m);
    const c = { project: "group/app", iid: 7, note: { id: 40, body: "@moose fix it", author: { id: 5 } }, discussion: { id: "d", notes: [] } } as never;
    expect(await m.changes.fix(c)).toContain("Working on it");
    expect(await m.changes.fix(c)).toContain("Working on it");
    expect(await jobSpecs()).toHaveLength(2);
  });

  it("keeps the pushed commit when a stop comes before the merge request", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    m.gate.closeAfterCommit = true;
    await run(m);
    expect(await change()).toMatchObject({ state: "failed", head_sha: pushed });
    expect(m.gitlab.mr).toBeUndefined();
    expect((await replies()).at(-1)).toContain("did not open a merge request");
    expect((await replies()).at(-1)).not.toContain("<");
  });

  async function taskOfSession() {
    const { sessionId } = (await rows<{ sessionId: string }>('SELECT session_id AS "sessionId" FROM code_changes'))[0]!;
    return (await tx((t) => tasks.create(t, { sessionId, title: "change", source: "slack", actor: "t" }))).id;
  }

  it("publishes nothing for a cancelled task, stops watching it as working, and refuses a retry", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    const id = await taskOfSession();
    await tx((t) => tasks.cancel(t, id, "alex"));
    await m.changes.checkPipelines();
    expect(await change()).toMatchObject({ state: "failed" });
    await expect(tx((t) => tasks.retry(t, id, "alex"))).rejects.toThrow("cannot be retried here");
    expect(m.gitlab.writes).toBe(0);
  });

  it("starts nothing for a GitLab user who is not listed", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    await run(m);
    const c = { project: "group/app", iid: 7, note: { id: 41, body: "@moose fix it", author: { id: 6 } }, discussion: { id: "d", notes: [] } } as never;
    expect(await m.changes.fix(c)).toContain("Only the configured SREs");
    expect(await jobSpecs()).toHaveLength(1);
  });

  it("keeps the latest of a long discussion", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    await run(m);
    const notes = [
      { id: 1, body: "old remark. ".repeat(2000), author: { id: 5 } },
      { id: 2, body: "the newest remark", author: { id: 2 } },
    ];
    await m.changes.fix({ project: "group/app", iid: 7, note: { id: 42, body: "@moose fix that", author: { id: 5 } }, discussion: { id: "d", notes } } as never);
    expect((await jobSpecs())[1]!.spec.prompt).toContain("the newest remark");
  });

  it("stays queued and can be cancelled while a finished job waits to be published", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    const id = await taskOfSession();
    const { job, lease } = (await tx((t) => jobs.claim(t, { kind: "code", runnerId: "r", ttlMs: 60_000 })))!;
    const diff = "diff --git a/n.txt b/n.txt\nnew file mode 100644\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+x\n";
    await tx((t) => jobs.complete(t, lease, { state: "succeeded", result: { status: "finished", patch: { base, diff: Buffer.from(diff).toString("base64") } } }));
    // Its job_done, between two attempts.
    await tx((t) => new PgInbox().add(t, { source: "job", dedupeKey: job.id, sessionId: job.sessionId, kind: "job_done", payload: { jobId: job.id } }));
    expect((await tx((t) => tasks.get(t, id)))!.state).toBe("queued");
    await tx((t) => tasks.cancel(t, id, "alex"));
    await m.changes.handler.run({
      events: [{ payload: { jobId: job.id } }],
      signal: new AbortController().signal,
      complete: async (_e: unknown, write?: (t: Tx) => Promise<void>) => tx(async (t) => write?.(t)),
    } as never);
    expect(m.gitlab.writes).toBe(0);
    expect((await replies()).at(-1)).toContain("the task was cancelled");
  });

  it.each(["while its job waits", "once its job is done, before the result is published"])("a request is cancelled %s, by who asked or an admin", async (when) => {
    const m = setup();
    const flowId = randomUUID();
    const key = sessionKey.slack("T1", "C1", "1.0");
    // As the inbox has it: no agent run, and its event is done long before the job.
    await inFlow({ flowId }, () => cause.run({ keys: [key], by: "U1", at: new Date().toISOString() }, () => m.changes.request(task(), [], slack("public"))));
    const cancel = (user: string, admin = false) => tx((t) => m.sessionLog.cancel(t, { key, user, admin, event: `cancel-${user}`, visibility: { kind: "org" } }));
    let jobId: string | undefined;
    if (when.startsWith("once")) {
      const { job, lease } = (await tx((t) => jobs.claim(t, { kind: "code", runnerId: "r", ttlMs: 60_000 })))!;
      const diff = "diff --git a/n.txt b/n.txt\nnew file mode 100644\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+x\n";
      await tx((t) => jobs.complete(t, lease, { state: "succeeded", result: { status: "finished", patch: { base, diff: Buffer.from(diff).toString("base64") } } }));
      await tx((t) => new PgInbox().add(t, { source: "job", dedupeKey: job.id, sessionId: job.sessionId, kind: "job_done", payload: { jobId: job.id } }));
      jobId = job.id;
    }
    expect(await cancel("U2")).toEqual({ stopped: 0, others: true });
    expect(await cancel("U1")).toEqual({ stopped: 1, others: false });
    // Stopped already.
    expect(await cancel("UADMIN", true)).toEqual({ stopped: 0, others: false });
    if (!jobId) {
      expect(await rows("SELECT state, asked_by FROM workspace_jobs")).toEqual([{ state: "cancelled", asked_by: "U1" }]);
      return;
    }
    await inFlow({ flowId }, () =>
      m.changes.handler.run({
        events: [{ flowId, payload: { jobId } }],
        signal: new AbortController().signal,
        complete: async (_e: unknown, write?: (t: Tx) => Promise<void>) => tx(async (t) => write?.(t)),
      } as never),
    );
    expect(m.gitlab.writes).toBe(0);
    expect((await replies()).at(-1)).toContain("it was cancelled");
  });

  it("leaves a job without a known asker to an admin", async () => {
    const m = setup();
    await inFlow({ flowId: randomUUID() }, () => m.changes.request(task(), [], slack("public")));
    const cancel = (admin: boolean) => tx((t) => m.sessionLog.cancel(t, { key: sessionKey.slack("T1", "C1", "1.0"), user: "U1", admin, event: "cancel", visibility: { kind: "org" } }));
    expect(await cancel(false)).toEqual({ stopped: 0, others: true });
    expect(await cancel(true)).toEqual({ stopped: 1, others: false });
  });

  it.each([
    ["it was cancelled", (flowId: string) => `INSERT INTO run_stops (flow_id, event, session_id, stopped_by) SELECT '${flowId}', 'e', session_id, 'slack:U1' FROM session_keys LIMIT 1`],
    [
      "the session's stored content was deleted",
      () => `INSERT INTO session_erasures (session_id, erased_by, entries, key, event, asked_at) SELECT session_id, 'slack:U1', 0, key, 'd', clock_timestamp() FROM session_keys`,
    ],
  ])("publishes nothing of a job that had finished when %s", async (why, happens) => {
    const m = setup();
    const flowId = randomUUID();
    await inFlow({ flowId }, () => m.changes.request(task(), [], slack("public")));
    const { job, lease } = (await tx((t) => jobs.claim(t, { kind: "code", runnerId: "r", ttlMs: 60_000 })))!;
    const diff = "diff --git a/n.txt b/n.txt\nnew file mode 100644\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+x\n";
    await tx((t) => jobs.complete(t, lease, { state: "succeeded", result: { status: "finished", patch: { base, diff: Buffer.from(diff).toString("base64") } } }));
    await rows(happens(flowId));
    await inFlow({ flowId }, () =>
      m.changes.handler.run({
        events: [{ flowId, payload: { jobId: job.id } }],
        signal: new AbortController().signal,
        complete: async (_e: unknown, write?: (t: Tx) => Promise<void>) => tx(async (t) => write?.(t)),
      } as never),
    );
    expect(m.gitlab.writes).toBe(0);
    expect((await replies()).at(-1)).toContain(why);
  });

  const skips = async () => (await rows<{ skip: string }>("SELECT skip FROM reply_outbox WHERE state = 'skipped'")).map((r) => r.skip);

  it("records once why a cancelled task's failed pipeline gets no fix", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    await run(m);
    const id = await taskOfSession();
    await tx((t) => tasks.cancel(t, id, "alex"));
    failPipeline(m, 11);
    await m.changes.checkPipelines();
    await m.changes.checkPipelines();
    expect(await skips()).toEqual(["the task was cancelled: no automatic fix of the failed pipeline"]);
  });

  it("goes on with no automatic fix from a request whose stored content was deleted, until someone asks again", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    await run(m);
    const key = sessionKey.slack("T1", "C1", "1.0");
    const erased = `INSERT INTO session_erasures (session_id, erased_by, entries, key, event, asked_at) SELECT session_id, 'slack:U1', 0, key, 'd', clock_timestamp() FROM session_keys WHERE key = '${key}'`;
    await rows(erased);
    failPipeline(m, 11);
    await m.changes.checkPipelines();
    expect(await skips()).toEqual(["the session's stored content was deleted: no automatic fix of the failed pipeline"]);
    expect(await jobSpecs()).toHaveLength(1);
    await rows("DELETE FROM session_erasures");
    // Deleted while it reads the pipeline's log.
    const jobTrace = m.api.jobTrace;
    m.api.jobTrace = async () => (await rows(erased), "boom");
    await m.changes.checkPipelines();
    m.api.jobTrace = jobTrace;
    expect(await jobSpecs()).toHaveLength(1);
    const note = { id: 9, body: "@moose fix the name", author: { id: 5, username: "sam" }, system: false, created_at: "" };
    await m.changes.fix({ project: "group/app", iid: 7, note, discussion: { id: "d", notes: [note] } });
    await run(m);
    failPipeline(m, 12);
    await m.changes.checkPipelines();
    expect(await jobSpecs()).toHaveLength(3);
  });

  it.each(["a stop", "another run of the session"])("records nothing while %s only delays the fix", async (why) => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    await run(m);
    if (why === "a stop") m.gate.open = false;
    else {
      const { sessionId } = (await rows<{ sessionId: string }>('SELECT session_id AS "sessionId" FROM code_changes'))[0]!;
      await tx((t) => jobs.enqueue(t, { idempotencyKey: "other", sessionId, kind: "code", spec: {} }));
    }
    failPipeline(m, 11);
    await m.changes.checkPipelines();
    expect(await skips()).toEqual([]);
    expect((await change()).ci_fixes).toBe(0);
  });

  it("records a merge request closed while its fix was being queued", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    await run(m);
    failPipeline(m, 11);
    let reads = 0;
    m.api.mergeRequest = async () => (reads++ ? { ...m.gitlab.mr!, state: "merged" } : m.gitlab.mr);
    await m.changes.checkPipelines();
    expect(await skips()).toEqual(["no automatic fix: the merge request is merged or closed"]);
  });

  it("records a branch someone else moved before the fix was queued", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    await run(m);
    failPipeline(m, 11);
    m.gitlab.head = { id: "f".repeat(40), message: "theirs" };
    await m.changes.checkPipelines();
    expect(await skips()).toEqual(["no automatic fix: someone else committed to the branch"]);
  });

  it("fixes the pipeline of a change asked for after a cancel", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    const id = await taskOfSession();
    await tx((t) => tasks.cancel(t, id, "alex"));
    await m.changes.checkPipelines();
    await m.changes.request(task({ triggerTs: "3.0" }), [], slack("public"));
    await run(m);
    failPipeline(m, 11);
    await m.changes.checkPipelines();
    expect(await jobSpecs()).toHaveLength(3);
  });

  it("asks for a person when a failed pipeline has no job log", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    await run(m);
    failPipeline(m, 11);
    m.api.pipelineJobs = async () => [];
    await m.changes.checkPipelines();
    expect(await jobSpecs()).toHaveLength(1);
    expect((await replies()).at(-1)).toContain("no log of a failed job");
  });

  it("sends the runner's reason to Slack with nothing that mentions", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    await run(m, false, "<!channel> boom");
    expect((await replies()).at(-1)).toContain("&lt;!channel&gt; boom");
  });

  it("says why a publish was given up", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    const { jobId } = (await rows<{ jobId: string }>('SELECT job_id AS "jobId" FROM code_changes'))[0]!;
    await tx((t) => m.changes.handler.dead!(t, [{ payload: { jobId } }] as never, "GitLab: HTTP 403"));
    expect((await replies()).at(-1)).toContain("GitLab refused it (HTTP 403)");
  });

  it("says why a private network connector refused a publish, with nothing that mentions", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    const { jobId } = (await rows<{ jobId: string }>('SELECT job_id AS "jobId" FROM code_changes'))[0]!;
    await tx((t) => m.changes.handler.dead!(t, [{ payload: { jobId } }] as never, 'GitLab: HTTP 403 (the private network connector refused it: the branch "<!channel>" (x) is not allowed)'));
    expect((await replies()).at(-1)).toContain('GitLab refused it (HTTP 403: the private network connector refused it: the branch "&lt;!channel&gt;" (x) is not allowed)');
  });

  it("starts nothing, and says why, when the publishing account may not read the project", async () => {
    const m = setup();
    m.api.branch = async () => Promise.reject(new GitlabError("GitLab: HTTP 403 (the private network connector refused it: publish is not allowed)", 403));
    expect(await m.changes.request(task(), [], slack("public"))).toContain("publish is not allowed");
    m.api.branch = async () => Promise.reject(new GitlabError("GitLab: HTTP 503", 503));
    await expect(m.changes.request(task(), [], slack("public"))).rejects.toThrow("503");
    expect(await jobSpecs()).toEqual([]);
  });

  it("says why also when the change has a merge request already, in the thread and on the merge request", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    await run(m);
    const before = (await jobSpecs()).length;
    const refuse = (status: number, text: string) => (m.api.mergeRequest = async () => Promise.reject(new GitlabError(text, status)));
    const comment = { project: "group/app", iid: 7, note: { id: 43, body: "@moose fix that", author: { id: 5 } }, discussion: { id: "d", notes: [] } } as never;
    const again = task({ id: "e2", triggerTs: "3.0" });
    refuse(403, "GitLab: HTTP 403 (the private network connector refused it: publish is not allowed)");
    expect(await m.changes.request(again, [], slack("public"))).toContain("publish is not allowed");
    expect(await m.changes.fix(comment)).toContain("publish is not allowed");
    refuse(503, "GitLab: HTTP 503");
    await expect(m.changes.request(again, [], slack("public"))).rejects.toThrow("503");
    await expect(m.changes.fix(comment)).rejects.toThrow("503");
    expect(await jobSpecs()).toHaveLength(before);
  });

  it("updates the merge request it knows, also when the list of its branch does not show it", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    await run(m);
    const described: number[] = [];
    let created = 0;
    m.api.mergeRequestFrom = async () => undefined;
    m.api.createMergeRequest = async () => (created++, m.gitlab.mr as never);
    m.api.describeMergeRequest = (async (_p: string, iid: number) => void described.push(iid)) as never;
    await m.changes.fix({ project: "group/app", iid: 7, note: { id: 44, body: "@moose fix that", author: { id: 5 } }, discussion: { id: "d", notes: [] } } as never);
    await run(m);
    expect({ created, described }).toEqual({ created: 0, described: [7] });
  });

  it("says a publish too large to read will not mend by asking again", async () => {
    const m = setup();
    await m.changes.request(task(), [], slack("public"));
    const { jobId } = (await rows<{ jobId: string }>('SELECT job_id AS "jobId" FROM code_changes'))[0]!;
    await tx((t) => m.changes.handler.dead!(t, [{ payload: { jobId } }] as never, "GitLab: HTTP 413"));
    expect((await replies()).at(-1)).toContain("GitLab refused it (HTTP 413)");
  });
});
