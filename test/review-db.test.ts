import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runQueueRunner } from "../runner/queue-client.js";
import { reviewHost, reviewHostSchema } from "../runner/review.js";
import { reviewSchema } from "../src/config/review.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { createGitlabEntry, GITLAB_EVENT } from "../src/entries/gitlab.js";
import { InboxWorker, PgInbox } from "../src/inbox/index.js";
import { GitlabError, type GitlabNote } from "../src/integrations/gitlab.js";
import { jobDoneHandler } from "../src/job-queue/done.js";
import { PgWorkspaceJobs } from "../src/job-queue/pg-store.js";
import { createJobQueue } from "../src/job-queue/queue.js";
import { gitlabReplySender } from "../src/replies/gitlab.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { createReview, PIPELINE_WAIT_MS, PLAN_WAIT_MS } from "../src/review/index.js";
import { incidentsNaming } from "../src/review/store.js";
import { inFlow } from "../src/sessions/cause.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Tx } from "../src/store/index.js";

// MOOSE_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const V1 = ["def handler(req):", "    user = req.body.user", "    query = 'select ' + user", "    run(query)", "    audit(user)", "    return query"].join("\n");

type Finding = { issue_header: string; start_line: number; end_line: number; confidence?: number; issue_content?: string; relevant_file?: string; existing_code?: string; improved_code?: string };
const finding = (header: string, start: number, end = start, o: Partial<Finding> = {}) => ({
  relevant_file: "app.py",
  issue_header: header,
  issue_content: `${header}.`,
  start_line: start,
  end_line: end,
  confidence: 9,
  ...o,
});

describe.skipIf(!admin)("code review on PostgreSQL", () => {
  const name = `r_${randomBytes(6).toString("hex")}`;
  const jobs = new PgWorkspaceJobs();
  const sessions = new PgSessions();
  const outbox = new PgReplyOutbox();
  const inbox = new PgInbox();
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
  const rows = async <R extends object>(text: string, values: unknown[] = []) => (await tx((t) => pgTx(t).query<R>(text, values))).rows;
  beforeEach(async () => {
    await rows("TRUNCATE merge_reviews, review_findings, sessions, session_keys, session_merges, session_entries, inbox_events, reply_outbox, workspace_jobs, incident_records");
  });

  /** Moose with a GitLab of merge requests that each add app.py. */
  function setup(o: { mode?: string; visibility?: string; github?: boolean; projects?: string[]; commands?: string[]; recordFlow?: string } = {}) {
    const gl = {
      content: V1,
      head: "a".repeat(40),
      canMerge: false,
      writes: true,
      rejectDiffNotes: false,
      planStatus: undefined as string | undefined,
      pipeline: true,
      discussions: new Map<number, { id: string; notes: GitlabNote[] }[]>(),
    };
    let noteId = 0;
    const commits = new Map<string, string>();
    const of = (iid: number) => gl.discussions.get(iid) ?? gl.discussions.set(iid, []).get(iid)!;
    const note = (iid: number, body: string, discussion?: string) => {
      const n = { id: ++noteId, body, system: false, author: { id: 1, username: "moose" }, created_at: "" } as GitlabNote;
      const d = of(iid).find((d) => d.id === discussion);
      if (d) d.notes.push(n);
      else of(iid).push({ id: discussion ?? `d${n.id}`, notes: [n] });
      return n;
    };
    const api = {
      me: async () => ({ id: 1, username: "moose" }),
      project: async () => ({ default_branch: "main", visibility: o.visibility ?? "private" }),
      mergeRequest: async (_p: string, iid: number) => ({
        iid,
        web_url: "",
        title: "Add a handler",
        state: "opened",
        sha: gl.head,
        diff_refs: { base_sha: "0".repeat(40), start_sha: "0".repeat(40), head_sha: gl.head },
        user: { can_merge: gl.canMerge },
        head_pipeline: gl.pipeline ? { id: 1, sha: gl.head, status: "running" } : null,
      }),
      openMergeRequests: async () => [{ iid: 1, sha: gl.head, title: "Add a handler", state: "opened", web_url: "" }],
      diffs: async () => [
        {
          old_path: "app.py",
          new_path: "app.py",
          diff: `@@ -0,0 +1,${gl.content.split("\n").length} @@\n${gl.content
            .split("\n")
            .map((l) => `+${l}`)
            .join("\n")}\n`,
        },
      ],
      file: async (_p: string, _path: string, ref: string) => ({ content: Buffer.from(commits.get(ref) ?? gl.content).toString("base64") }),
      discussions: async function* (_p: string, iid: number) {
        yield of(iid);
      },
      resolveDiscussion: async (_p: string, iid: number, id: string) => void Object.assign(of(iid).find((d) => d.id === id)!.notes[0]!, { resolved: true, resolved_by: { id: 1 } }),
      pipelineJobs: async () => (gl.planStatus ? [{ id: 7, name: "plan", status: gl.planStatus }] : []),
      jobTrace: async () => "Plan: 1 to destroy",
      commitParents: async () => [] as string[],
      addNote: async (_p: string, iid: number, d: string | undefined, body: string) => note(iid, body, d),
      addDiffNote: async (_p: string, iid: number, _at: unknown, body: string) => {
        if (gl.rejectDiffNotes) throw new Error("400 line_code");
        const n = note(iid, body);
        return { id: `d${n.id}`, notes: [n] };
      },
      editNote: async (_p: string, iid: number, id: number, body: string) =>
        void (of(iid)
          .flatMap((d) => d.notes)
          .find((n) => n.id === id)!.body = body),
    };
    const review = createReview({
      cfg: reviewSchema.parse({ mode: o.mode ?? "auto", projects: o.projects ?? ["a/b"], commands: o.commands ?? [], context: { incidents: true } }),
      gitlabUrl: "https://gitlab.example.com",
      ...(o.github && { github: { webUrl: "https://github.com", repos: ["a/b"] } }),
      api: api as never,
      db,
      jobs,
      sessions,
      outbox,
      mayWrite: async () => gl.writes,
      recordFlow: async () => o.recordFlow,
      catalog: { byRepo: () => ({ matched: true, service: { name: "billing", team: "team-billing" } }) },
      log: quiet,
    });
    const sender = gitlabReplySender(api as never, "https://gitlab.example.com");

    /** The reply outbox's worker, in short. */
    async function deliver() {
      for (const { reply, lease } of await tx((t) => outbox.claim(t, { holder: "test", ttlMs: 60_000, limit: 100 }))) {
        const receipt = await sender.send(reply).catch(() => undefined);
        await tx((t) => (receipt ? outbox.sent(t, lease, receipt) : outbox.fail(t, lease, { error: "rejected" })));
      }
    }

    /** The runner's part: the queued job ends with these findings. */
    async function complete(found: object[], o: { commit?: string; warnings?: string[] } = {}) {
      const claimed = (await tx((t) => jobs.claim(t, { kind: "review", runnerId: "r", ttlMs: 60_000 })))!;
      const result = {
        schema_version: "1.0",
        status: "ok",
        reviewed_commit: o.commit ?? (claimed.job.spec as { headSha: string }).headSha,
        review: { key_issues_to_review: found },
        warnings: o.warnings ?? [],
      } as never;
      await tx((t) => jobs.complete(t, claimed.lease, { state: "succeeded", result }));
      return claimed.job;
    }
    async function handle(jobId: string) {
      const events = [{ payload: { jobId } }] as never;
      await review.handler.run({
        events,
        signal: new AbortController().signal,
        complete: async (_e: unknown, commit?: (t: Tx) => Promise<unknown>) => void (await tx(async (t) => commit?.(t))),
      } as never);
      await deliver();
    }
    const run = async (found: object[], o?: Parameters<typeof complete>[1]) => handle((await complete(found, o)).id);
    let asked = 0;
    const ask = (discussion = "ask", iid = 1) =>
      review.request({
        project: "a/b",
        iid,
        note: { id: ++asked, body: "@moose review", system: false, author: { id: 5, username: "dev" }, created_at: "" },
        discussion: { id: discussion, notes: [] },
      });
    let improved = 1000;
    const improve = (discussion = "improve", body = "@moose improve", id = ++improved, iid = 1) =>
      review.improve({ project: "a/b", iid, note: { id, body, system: false, author: { id: 5, username: "dev" }, created_at: "" }, discussion: { id: discussion, notes: [] } });
    const push = async (content = gl.content) => {
      gl.content = content;
      gl.head = randomBytes(20).toString("hex");
      commits.set(gl.head, content);
      await review.watch();
    };
    const bodies = (iid = 1) => of(iid).flatMap((d) => d.notes.map((n) => n.body));
    const inline = () => of(1).filter((d) => d.notes[0]!.body.startsWith("**") && !d.notes[0]!.body.startsWith("**Code review"));
    const summary = () =>
      bodies()
        .filter((b) => b.startsWith("**Code review"))
        .at(-1)!;
    const replies = (discussion: string) =>
      of(1)
        .find((d) => d.id === discussion)
        ?.notes.map((n) => n.body) ?? [];
    const states = async () => (await rows<{ header: string; state: string }>("SELECT header, state FROM review_findings ORDER BY header, state")).map((r) => `${r.header}:${r.state}`);
    return { gl, api, review, ask, improve, push, run, complete, handle, deliver, bodies, inline, summary, replies, states };
  }

  it("tells whoever asked that a merge request is too large to read", async () => {
    const s = setup();
    s.api.diffs = async () => {
      throw new GitlabError("GitLab: HTTP 413", 413);
    };
    expect(await s.ask()).toMatch(/merge request is too large for me to read/);
    const github = setup({ github: true });
    github.api.diffs = s.api.diffs;
    expect(await github.ask()).toMatch(/pull request is too large for me to read/);
  });

  it("comments on two problems that share a line, and on each only once", async () => {
    const s = setup();
    await s.push();
    await s.run([finding("SQL injection", 2, 4), finding("Missing authorization", 2, 6), finding("SQL injection", 2, 4)]);
    expect(s.inline()).toHaveLength(2);
    // The same lines again under another name: listed, not commented.
    await s.push();
    await s.run([finding("Unsafe query", 2, 4)]);
    expect(s.inline()).toHaveLength(2);
    expect(s.summary()).toMatch(/Also found.*\n- `app.py:2` Unsafe query/);
  });

  it("lists every finding outside the diff's lines", async () => {
    const s = setup();
    await s.push();
    await s.run([finding("First", 40), finding("Second", 50), finding("Third", 60)]);
    for (const h of ["First", "Second", "Third"]) expect(s.summary()).toContain(h);
  });

  it("comments at most ten times, and lists the rest", async () => {
    const s = setup();
    await s.push(Array.from({ length: 20 }, (_, i) => `value_number_${i} = ${i}`).join("\n"));
    await s.run(Array.from({ length: 12 }, (_, i) => finding(`Problem ${i}`, i + 1)));
    expect(s.inline()).toHaveLength(10);
    expect(s.summary()).toContain("Problem 11");
  });

  it("leaves a finding open while most of its lines stay, and comments again on one it wrongly closed", async () => {
    const s = setup();
    await s.push();
    const injection = finding("SQL injection", 2, 6);
    await s.run([injection]);
    await s.push(V1.replace("    run(query)", "    log(query)\n    run(query)"));
    await s.run([]);
    expect(await s.states()).toEqual(["SQL injection:posted"]);
    await s.push("def handler(req):\n    return safe_query(req)");
    await s.run([]);
    expect(await s.states()).toEqual(["SQL injection:fixed"]);
    await s.push(V1);
    await s.run([injection]);
    expect(s.inline()).toHaveLength(2);
  });

  it("keeps to a person's resolving, and follows no missing file", async () => {
    const s = setup();
    await s.push();
    await s.run([finding("SQL injection", 2, 4)]);
    s.api.file = async () => undefined as never;
    await s.push();
    await s.run([]);
    expect(await s.states()).toEqual(["SQL injection:posted"]);
    Object.assign(s.inline()[0]!.notes[0]!, { resolved: true, resolved_by: { id: 5 } });
    await s.push();
    await s.run([finding("SQL injection", 2, 4)]);
    expect(s.inline()).toHaveLength(1);
    expect(await s.states()).toEqual(["SQL injection:resolved"]);
  });

  it("lists a finding whose comment GitLab refused", async () => {
    const s = setup();
    s.gl.rejectDiffNotes = true;
    await s.push();
    await s.run([finding("SQL injection", 2, 4)]);
    await s.push();
    await s.run([finding("SQL injection", 2, 4)]);
    expect(await s.states()).toEqual(["SQL injection:undelivered"]);
    expect(s.summary()).toContain("SQL injection");
  });

  it("reviews new commits in the flow of Moose's record of the merge request, else in one of their own", async () => {
    const record = randomUUID();
    const flows = async () => (await rows<{ flow_id: string }>("SELECT DISTINCT flow_id FROM (SELECT flow_id FROM workspace_jobs UNION ALL SELECT flow_id FROM reply_outbox) x")).map((r) => r.flow_id);
    await setup({ recordFlow: record }).push();
    expect(await flows()).toEqual([record]);
    await rows("TRUNCATE merge_reviews, workspace_jobs, reply_outbox");
    // GitHub's are no record of Moose's.
    await setup({ recordFlow: record, github: true }).push();
    const own = await flows();
    expect(own).toEqual([expect.any(String)]);
    expect(own).not.toEqual([record]);
  });

  it("says what became of a replaced run in that run's flow", async () => {
    const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
    const s = setup({ mode: "manual", commands: ["improve"] });
    await inFlow({ flowId: first }, () => s.improve());
    await inFlow({ flowId: second }, () => s.ask());
    s.gl.head = "b".repeat(40);
    // No status line of the new run takes the old one's place.
    s.gl.writes = false;
    await inFlow({ flowId: third }, () => s.ask("later"));
    const said = await rows<{ key: string; flow_id: string }>("SELECT split_part(idempotency_key, ':', 1) AS key, flow_id FROM reply_outbox ORDER BY seq");
    expect(said).toEqual([
      { key: "improve-end", flow_id: first },
      { key: "review-status", flow_id: second },
      { key: "review-skip", flow_id: second },
      { key: "review-status", flow_id: third },
      { key: "review-ended", flow_id: second },
    ]);
  });

  it("answers everyone who asked, once", async () => {
    const s = setup({ mode: "manual" });
    expect(await s.ask("one")).toContain("Reviewing");
    expect(await s.ask("two")).toContain("already running");
    await s.run([]);
    for (const d of ["one", "two"]) expect(s.replies(d)).toEqual([expect.stringContaining("Done")]);
    await s.review.watch();
  });

  it.each([
    ["another commit", (_: ReturnType<typeof setup>) => ({ commit: "f".repeat(40) }), "another commit"],
    ["a new head", (s: ReturnType<typeof setup>) => void (s.gl.head = "e".repeat(40)), "new commits"],
    ["a write stop", (s: ReturnType<typeof setup>) => void (s.gl.writes = false), "stopped or frozen"],
    ["an account that can merge", (s: ReturnType<typeof setup>) => void (s.gl.canMerge = true), "could merge"],
  ])("posts no review after %s, and says so", async (_, arrange, said) => {
    const s = setup({ mode: "manual" });
    await s.ask();
    const o = arrange(s) as { commit?: string } | undefined;
    await s.run([finding("SQL injection", 2, 4)], o);
    expect(s.inline()).toHaveLength(0);
    expect(s.replies("ask")).toEqual([expect.stringContaining(said)]);
  });

  /** The unsent replies on the merge request's session. */
  const skipped = async () => {
    const session = await tx((t) => sessions.find(t, "gitlab:gitlab.example.com:a/b:mr:1"));
    return session ? (await tx((t) => outbox.list(t, session))).filter((r) => r.state === "skipped").map((r) => r.skip) : [];
  };

  it("records why a run nobody asked for posts nothing", async () => {
    const shadow = setup({ mode: "shadow" });
    await shadow.push();
    await shadow.run([finding("SQL injection", 2, 4)]);
    expect(await skipped()).toEqual(["shadow mode: findings are recorded, not posted"]);
    const auto = setup();
    await auto.push();
    await auto.push();
    expect((await skipped()).at(-1)).toBe("a later review replaced this run");
    auto.gl.writes = false;
    await auto.run([]);
    expect((await skipped()).at(-1)).toBe("writes are stopped or frozen");
  });

  it("records why a discarded or replaced run posts nothing", async () => {
    const shadow = setup({ mode: "shadow" });
    await shadow.push();
    const job = await shadow.complete([finding("SQL injection", 2, 4)]);
    shadow.gl.head = "c".repeat(40);
    await shadow.handle(job.id);
    expect(await skipped()).toEqual(["the merge request moved on: the findings were discarded"]);
    const auto = setup();
    await auto.push();
    const done = await auto.complete([]);
    await auto.push();
    await auto.handle(done.id);
    expect((await skipped()).at(-1)).toBe("a later review replaced this run");
    // The later run's status line, and nothing of the replaced one.
    expect(auto.bodies()).toEqual([expect.stringContaining(`\`${auto.gl.head.slice(0, 8)}\` is running`)]);
  });

  it("tells whoever asked when it gives up", async () => {
    const s = setup({ mode: "manual" });
    await s.ask();
    const job = await s.complete([]);
    await tx((t) => s.review.handler.dead!(t, [{ payload: { jobId: job.id } }] as never, "403"));
    await s.deliver();
    expect(s.replies("ask")).toEqual([expect.stringContaining("did not finish")]);
    expect(await skipped()).toEqual(["the review could not be posted"]);
  });

  it("cancels the review a push makes stale", async () => {
    const s = setup({ mode: "manual" });
    await s.ask();
    await s.push();
    await s.deliver();
    expect((await rows<{ state: string }>("SELECT state FROM workspace_jobs"))[0]!.state).toBe("cancelled");
    expect(s.replies("ask")).toEqual([expect.stringContaining("cancelled")]);
    expect(await skipped()).toEqual(["new commits arrived"]);
  });

  it("reviews two merge requests of one Slack thread at once", async () => {
    const s = setup({ mode: "manual" });
    const thread = await tx((t) => sessions.resolve(t, "slack:T:C:1"));
    for (const iid of [1, 2]) await tx((t) => sessions.bind(t, thread.sessionId, `gitlab:gitlab.example.com:a/b:mr:${iid}`));
    expect(await s.ask("one", 1)).toContain("Reviewing");
    expect(await s.ask("two", 2)).toContain("Reviewing");
  });

  it("waits for the CI plan, not for ever", async () => {
    const s = setup();
    s.gl.planStatus = "running";
    const count = async () => (await rows("SELECT 1 FROM workspace_jobs")).length;
    await s.review.watch(1_000);
    expect(await count()).toBe(0);
    await s.review.watch(1_000 + PLAN_WAIT_MS);
    expect(await count()).toBe(1);
    s.gl.planStatus = "success";
    s.gl.head = "d".repeat(40);
    await s.review.watch(2_000);
    expect((await rows<{ context: string }>("SELECT spec->>'context' AS context FROM workspace_jobs ORDER BY seq DESC LIMIT 1"))[0]!.context).toContain("1 to destroy");
  });

  it("cancels a stale run while the plan of the new head is awaited, and promises no answer", async () => {
    const s = setup();
    await s.ask();
    s.gl.planStatus = "running";
    await s.push();
    expect((await rows<{ state: string }>("SELECT state FROM workspace_jobs"))[0]!.state).toBe("cancelled");
    await s.deliver();
    expect(s.replies("ask")).toEqual([expect.stringContaining("cancelled")]);
    s.gl.planStatus = "success";
    await s.review.watch();
    await s.run([]);
    expect(s.replies("ask")).toEqual([expect.stringContaining("ask again")]);
    expect(s.summary()).toContain("No issues");
  });

  it("reports no cancel of a job that finished while the plan was read", async () => {
    const s = setup();
    await s.ask();
    let job: { id: string } | undefined;
    s.api.pipelineJobs = async () => {
      job ??= await s.complete([]);
      return [{ id: 7, name: "plan", status: "running" }];
    };
    await s.push();
    await s.deliver();
    expect(s.replies("ask")).toEqual([]);
    await s.handle(job!.id);
    expect(s.replies("ask")).toEqual([expect.stringContaining("new commits")]);
  });

  it.each([
    ["the commented one of two is fixed", [10, 60], [59]],
    ["a copy appears as the first moves", [10], [11, 60]],
  ])("lists a second case of the same line when %s", async (_, before, after) => {
    const s = setup();
    const at = (lines: number[]) => Array.from({ length: 80 }, (_, i) => (lines.includes(i + 1) ? "acl_setting = public_read" : `value_${i} = ${i}`)).join("\n");
    await s.push(at(before));
    await s.run([finding("Public bucket", 10, 10)]);
    await s.push(at(after));
    const second = after.at(-1)!;
    await s.run([finding("Public bucket", second, second)]);
    expect(s.inline()).toHaveLength(1);
    expect(s.summary()).toContain(`app.py:${second}`);
  });

  it.each([false, true])("does not list a commented finding again once its code has moved (resolved by a person: %s)", async (byPerson) => {
    const s = setup();
    const line = "acl_setting = public_read";
    const at = (n: number) => Array.from({ length: 80 }, (_, i) => (i + 1 === n ? line : `value_${i} = ${i}`)).join("\n");
    await s.push(at(10));
    await s.run([finding("Public bucket", 10, 10)]);
    if (byPerson) Object.assign(s.inline()[0]!.notes[0]!, { resolved: true, resolved_by: { id: 5 } });
    await s.push(at(30));
    await s.run([finding("Public bucket", 30, 30)]);
    expect(s.inline()).toHaveLength(1);
    expect(s.summary()).not.toContain("Also found");
  });

  it("waits a little for a pipeline not made yet", async () => {
    const s = setup();
    s.gl.pipeline = false;
    const count = async () => (await rows("SELECT 1 FROM workspace_jobs")).length;
    await s.review.watch(1_000);
    expect(await count()).toBe(0);
    await s.review.watch(1_000 + PIPELINE_WAIT_MS);
    expect(await count()).toBe(1);
  });

  it("lists a like finding far from a resolved one", async () => {
    const s = setup();
    const line = "acl_setting = public_read";
    const at = (...lines: number[]) => Array.from({ length: 80 }, (_, i) => (lines.includes(i + 1) ? line : `value_${i} = ${i}`)).join("\n");
    await s.push(at(10));
    await s.run([finding("Public bucket", 10)]);
    Object.assign(s.inline()[0]!.notes[0]!, { resolved: true, resolved_by: { id: 5 } });
    await s.push(at(10, 60));
    await s.run([finding("Public bucket", 60)]);
    expect(s.summary()).toContain("`app.py:60` Public bucket");
  });

  it("answers who asked when reviews stop being posted before the run ends", async () => {
    await setup({ mode: "manual" }).ask();
    const s = setup({ mode: "shadow" });
    await s.run([]);
    expect(s.replies("ask")).toEqual([expect.stringContaining("configuration changed")]);
  });

  it("records a shadow finding once, and none of a head that moved on", async () => {
    const s = setup({ mode: "shadow" });
    await s.push();
    await s.run([finding("SQL injection", 2, 4)]);
    await s.push();
    await s.run([finding("SQL injection", 2, 4)]);
    expect(await s.states()).toEqual(["SQL injection:shadow"]);
    await s.push();
    const job = await s.complete([finding("Audit leak", 5)]);
    s.gl.head = "c".repeat(40);
    await s.handle(job.id);
    expect(await s.states()).toEqual(["SQL injection:shadow"]);
    expect(s.bodies()).toEqual([]);
  });

  it("stores no secret and no half character", async () => {
    const s = setup();
    await s.push('password = "hunter2hunter2"\n');
    await s.run([finding("password=hunter2hunter2 " + "x".repeat(175) + "😀", 1, 1, { issue_content: "y".repeat(1999) + "😀" })]);
    const [row] = await rows<{ header: string; code: string; content: string }>("SELECT header, code, content FROM review_findings");
    expect(JSON.stringify(row)).not.toContain("hunter2");
    expect(s.inline()).toHaveLength(1);
  });

  const canary = `glpat-${"c4n4".repeat(6)}`;

  it("keeps a secret of a model's finding and its fix out of the row and the comments", async () => {
    const s = setup();
    await s.push();
    await s.run([finding("Leak", 2, 2, { issue_content: `uses ${canary}`, existing_code: "    user = req.body.user", improved_code: `    user = "${canary}"` })]);
    const [row] = await rows<{ content: string }>("SELECT content FROM review_findings");
    expect(row!.content).toBe("uses [REDACTED]");
    expect(s.inline()).toHaveLength(1);
    expect(s.bodies().join("\n")).toContain("uses [REDACTED]");
    expect(s.bodies().join("\n")).not.toContain(canary);
    // A redacted fix would change the code it replaces: none is offered.
    expect(s.bodies().join("\n")).not.toContain("```suggestion");
  });

  it("keeps a finding open on a line that holds a secret, which the row stores redacted", async () => {
    const s = setup();
    const code = `token = "${canary}"\n`;
    await s.push(code);
    await s.run([finding("Hard-coded token", 1)]);
    await s.push(code);
    await s.run([]);
    expect(await s.states()).toEqual(["Hard-coded token:posted"]);
    expect(JSON.stringify(await rows("SELECT * FROM review_findings"))).not.toContain(canary);
  });

  it("gives the engine no secret of an incident's title or a plan's log", async () => {
    await rows(
      `INSERT INTO incident_records (session_id, team, channel, thread_ts, state, requester, doc, page, published_at)
       VALUES ($1, 'T', 'C', '1', 'published', 'U', $2, '{"url":"https://wiki.example.com/1"}', now())`,
      [randomUUID(), JSON.stringify({ title: `billing outage ${canary}`, sections: {} })],
    );
    const s = setup({ mode: "manual" });
    s.gl.planStatus = "success";
    s.api.jobTrace = async () => `Plan: token ${canary}`;
    await s.ask();
    const [job] = await rows<{ context: string }>("SELECT spec->>'context' AS context FROM workspace_jobs");
    expect(job!.context).toContain("billing outage [REDACTED]");
    expect(job!.context).toContain("Plan: token [REDACTED]");
    expect(job!.context).not.toContain(canary);
  });

  describe("the summary comment's status line", () => {
    type S = ReturnType<typeof setup>;
    const short = (s: S) => s.gl.head.slice(0, 8);
    /** The summary comment, the only comment of its kind. */
    const comment = (s: S) => {
      const found = s.bodies().filter((b) => b.startsWith("**Code review") || b.startsWith("**代码评审") || b.startsWith("**评审中"));
      expect(found).toHaveLength(1);
      return found[0]!;
    };
    /** A review of the head, queued and its status line delivered. */
    const start = async (o?: Parameters<typeof setup>[0]) => {
      const s = setup(o);
      await s.push();
      await s.deliver();
      return s;
    };
    const fail = async (s: S) => {
      const { job, lease } = (await tx((t) => jobs.claim(t, { kind: "review", runnerId: "r", ttlMs: 60_000 })))!;
      await tx((t) => jobs.complete(t, lease, { state: "failed", result: { error: "timeout" } }));
      await s.handle(job.id);
    };

    it("says a review is running, then holds its result, in one comment", async () => {
      const s = await start();
      expect(comment(s)).toMatch(new RegExp(`^\\*\\*Code review\\*\\* of \`${short(s)}\` is running`));
      await s.run([]);
      expect(comment(s)).toContain("No issues");
      expect(comment(s)).not.toContain("is running");
    });

    it("goes above the earlier result, which stays until the next one", async () => {
      const s = await start();
      await s.run([finding("First", 40)]);
      const first = short(s);
      await s.push();
      await s.deliver();
      expect(comment(s).split("\n")[0]).toBe(`**Code review** of \`${short(s)}\` is running; the result will be posted here.`);
      expect(comment(s)).toContain("First");
      await fail(s);
      expect(comment(s).split("\n")[0]).toContain(`\`${short(s)}\`: The review did not finish`);
      expect(comment(s)).toContain(`of \`${first}\``);
      expect(comment(s)).toContain("First");
      // A newer run's line takes the older one's place.
      await s.push();
      await s.deliver();
      expect(comment(s)).not.toContain("did not finish");
      await s.run([]);
      expect(comment(s)).not.toContain("First");
      expect(comment(s)).not.toMatch(/is running|did not finish|moose_status/);
    });

    it("is written in the asker's language", async () => {
      const s = setup({ mode: "manual" });
      await s.review.request({ project: "a/b", iid: 1, note: { id: 1, body: "@moose 评审", system: false, author: { id: 5, username: "dev" }, created_at: "" }, discussion: { id: "ask", notes: [] } });
      await s.deliver();
      expect(comment(s)).toContain(`**评审中**（提交 \`${short(s)}\`）`);
      await fail(s);
      expect(comment(s)).toContain(`**代码评审** \`${short(s)}\`：评审没有完成`);
    });

    it.each<[string, (s: S) => Promise<unknown>, string]>([
      ["the job fails or times out", fail, "did not finish"],
      [
        "the runner is lost",
        async (s) => {
          for (let attempt = 0; attempt < 2; attempt++) {
            await tx((t) => jobs.claim(t, { kind: "review", runnerId: "r", ttlMs: 60_000 }));
            await rows("UPDATE workspace_jobs SET lease_expires_at = now() - interval '1 second'");
          }
          const [lost] = await tx((t) => jobs.reap(t, 10));
          await s.handle(lost!.id);
        },
        "did not finish",
      ],
      [
        "there is nothing to review",
        async (s) => {
          const { job, lease } = (await tx((t) => jobs.claim(t, { kind: "review", runnerId: "r", ttlMs: 60_000 })))!;
          await tx((t) => jobs.complete(t, lease, { state: "succeeded", result: { schema_version: "1.0", status: "skipped" } }));
          await s.handle(job.id);
        },
        "nothing to review",
      ],
      ["the engine reviewed another commit", (s) => s.run([], { commit: "f".repeat(40) }), "another commit"],
      ["the head moved", (s) => ((s.gl.head = "e".repeat(40)), s.run([])), "new commits or was closed"],
      [
        "the merge request was merged",
        async (s) => {
          const open = s.api.mergeRequest;
          s.api.mergeRequest = async (p, iid) => ({ ...(await open(p, iid)), state: "merged" });
          await s.run([]);
        },
        "new commits or was closed",
      ],
      ["writes were stopped", (s) => ((s.gl.writes = false), s.run([])), "stopped or frozen"],
      ["Moose's account could merge", (s) => ((s.gl.canMerge = true), s.run([])), "could merge"],
      [
        "posting is given up",
        async (s) => {
          const job = await s.complete([]);
          await tx((t) => s.review.handler.dead!(t, [{ payload: { jobId: job.id } }] as never, "403"));
          await s.deliver();
        },
        "could not post it",
      ],
      [
        "a push cancels it while the CI plan is awaited",
        async (s) => {
          s.gl.planStatus = "running";
          await s.push();
          await s.deliver();
        },
        "cancelled that review",
      ],
    ])("says why nothing is posted when %s", async (_, end, said) => {
      const s = await start();
      const sha = short(s);
      await end(s);
      expect(comment(s)).toContain(`**Code review** of \`${sha}\`: `);
      expect(comment(s)).toContain(said);
      expect(comment(s)).not.toContain("is running");
    });

    it.each([
      ["in shadow mode", { mode: "shadow" }],
      ["without the project in review.projects", { projects: ["c/d"] }],
    ])("is closed by a Pod %s that handles the run", async (_, config) => {
      const before = await start();
      const s = setup(config);
      Object.assign(s.api, { discussions: before.api.discussions, editNote: before.api.editNote });
      s.gl.head = before.gl.head;
      await s.run([]);
      expect(comment(before)).toContain("configuration changed");
    });

    it.each([
      ["queued while writes were stopped", false],
      ["queued by a version without status lines", true],
    ])("keeps a later run's line and result, when the earlier run was %s", async (_, older) => {
      const s = setup();
      s.gl.writes = false;
      await s.push();
      s.gl.writes = true;
      if (older) await rows("DELETE FROM reply_outbox WHERE idempotency_key LIKE 'review-status:%'");
      const first = await s.complete([finding("First", 40)]);
      // A later run is queued while the earlier result is being posted.
      const list = s.api.discussions;
      let later: Promise<unknown> | undefined;
      s.api.discussions = async function* (p, iid) {
        await (later ??= s.ask("second"));
        yield* list(p, iid);
      };
      await s.handle(first.id);
      expect(comment(s).split("\n")[0]).toContain("is running");
      expect(comment(s)).toContain("First");
      await s.run([finding("Second", 50)]);
      expect(comment(s)).toContain("Second");
      expect(comment(s)).not.toMatch(/First|is running/);
    });

    it("is above the earlier one though this Pod's clock is behind", async () => {
      const s = await start();
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 3_600_000);
      try {
        await s.push();
      } finally {
        clock.mockRestore();
      }
      await s.deliver();
      expect(comment(s)).toContain(`\`${short(s)}\` is running`);
    });

    it("replaces an earlier result though the Pods' clocks are ahead of the database's", async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
      let s: S;
      try {
        s = await start();
        await s.run([finding("First", 40)]);
      } finally {
        clock.mockRestore();
      }
      // The next run gets no line: its version is above the earlier one all the same.
      s.gl.writes = false;
      await s.push();
      s.gl.writes = true;
      await s.run([finding("Second", 50)]);
      expect(comment(s)).toContain("Second");
    });

    it("is closed though a version without status lines posted it", async () => {
      const s = setup();
      await s.push();
      const sender = gitlabReplySender(s.api as never, "https://gitlab.example.com");
      for (const { reply, lease } of await tx((t) => outbox.claim(t, { holder: "old", ttlMs: 60_000, limit: 100 }))) {
        const { status: _, ...target } = reply.target as Record<string, unknown>;
        const receipt = await sender.send({ ...reply, target: target as never });
        await tx((t) => outbox.sent(t, lease, receipt));
      }
      expect(comment(s)).toContain("moose_version");
      await fail(s);
      expect(comment(s)).toContain("did not finish");
      expect(comment(s)).not.toContain("is running");
    });

    it("is closed when the run that replaces it gets none", async () => {
      const s = await start();
      s.gl.writes = false;
      await s.push();
      await s.deliver();
      expect(comment(s)).toContain("A later review replaced this run");
    });

    it("is closed when a finished run is replaced before it is handled, by one that gets none", async () => {
      const s = await start();
      const done = await s.complete([]);
      s.gl.writes = false;
      await s.push();
      await s.handle(done.id);
      expect(comment(s)).toContain("A later review replaced this run");
    });

    it("is not posted while writes are stopped, nor its end", async () => {
      const s = setup();
      s.gl.writes = false;
      await s.push();
      await s.deliver();
      await s.run([]);
      expect(s.bodies()).toEqual([]);
    });

    it("never replaces what came after it, in whatever order replies arrive", async () => {
      const s = setup();
      const claim = () => tx((t) => outbox.claim(t, { holder: "late", ttlMs: 60_000, limit: 100 }));
      const sender = gitlabReplySender(s.api as never, "https://gitlab.example.com");
      // The first status line is held back until its run's result is up.
      await s.push();
      const [held] = await claim();
      await s.run([finding("First", 40)]);
      await sender.send(held!.reply);
      expect(comment(s)).toContain("First");
      expect(comment(s)).not.toContain("is running");

      // A result held back while a later run starts: it goes in under that run's line.
      await s.push();
      await s.deliver();
      const done = await s.complete([finding("Second", 50)]);
      await s.review.handler.run({
        events: [{ payload: { jobId: done.id } }] as never,
        signal: new AbortController().signal,
        complete: async (_e: unknown, commit?: (t: Tx) => Promise<unknown>) => void (await tx(async (t) => commit?.(t))),
      } as never);
      const late = await claim();
      await s.push();
      await s.deliver();
      const head = short(s);
      for (const { reply } of late) await sender.send(reply);
      expect(comment(s).split("\n")[0]).toContain(`\`${head}\` is running`);
      expect(comment(s)).toContain("Second");

      // Its end, then the line it ends.
      s.gl.planStatus = "running";
      const running = (await tx(async (t) => outbox.list(t, (await sessions.find(t, "gitlab:gitlab.example.com:a/b:mr:1:review"))!)))
        .filter((r) => r.idempotencyKey.startsWith("review-status:"))
        .at(-1)!;
      await s.push();
      await s.deliver();
      await sender.send(running);
      expect(comment(s)).toContain("cancelled that review");
      expect(comment(s)).not.toContain("is running");
    });

    it("leaves a later run's result alone when an earlier run's end arrives after it", async () => {
      const s = await start();
      const done = await s.complete([], { commit: "f".repeat(40) });
      // The end is written and held back.
      await s.review.handler.run({
        events: [{ payload: { jobId: done.id } }] as never,
        signal: new AbortController().signal,
        complete: async (_e: unknown, commit?: (t: Tx) => Promise<unknown>) => void (await tx(async (t) => commit?.(t))),
      } as never);
      const held = await tx((t) => outbox.claim(t, { holder: "late", ttlMs: 60_000, limit: 100 }));
      expect(held.map((h) => h.reply.idempotencyKey)).toEqual([`review-ended:${done.id}`]);
      await s.push();
      await s.deliver();
      await s.run([finding("Second", 50)]);
      const before = comment(s);
      expect(before).toContain("Second");
      await gitlabReplySender(s.api as never, "https://gitlab.example.com").send(held[0]!.reply);
      expect(comment(s)).toBe(before);
    });

    it("that GitLab refuses holds up no review", async () => {
      const s = setup();
      const add = s.api.addNote;
      s.api.addNote = async () => {
        throw new GitlabError("GitLab: HTTP 403", 403);
      };
      await s.push();
      await s.deliver();
      s.api.addNote = add;
      await s.run([]);
      expect(comment(s)).toContain("No issues");
    });

    it("is posted once when two Pods see the same push", async () => {
      const [one, two] = [setup(), setup()];
      await Promise.all([one.review.watch(), two.review.watch()]);
      expect(await rows("SELECT 1 FROM reply_outbox WHERE idempotency_key LIKE 'review-status:%'")).toHaveLength(1);
    });
  });

  describe("improve", () => {
    const LINES = V1.split("\n");
    /** A finding whose fix a click applies to line `n`. */
    const fix = (header: string, n: number, o: Partial<Finding> = {}) => finding(header, n, n, { existing_code: LINES[n - 1]!, improved_code: `${LINES[n - 1]!}  # checked`, ...o });
    const on = { mode: "manual", commands: ["improve"] };
    const jobStates = async () => (await rows<{ state: string }>("SELECT state FROM workspace_jobs ORDER BY seq")).map((j) => j.state);
    const suggestions = (s: ReturnType<typeof setup>) => s.inline().filter((d) => d.notes[0]!.body.includes("```suggestion"));

    it("posts only one-click suggestions, counts the rest, and leaves review's records and summary alone", async () => {
      const s = setup(on);
      await s.ask();
      await s.run([finding("Gone later", 3), fix("Known", 2)]);
      const before = { summary: s.summary(), row: await rows("SELECT * FROM merge_reviews"), ids: s.inline().length };
      // The head moved and line 3 with it: a review would now mark `Gone later` fixed.
      await s.push(V1.replace("    query = 'select ' + user", "    query = safe(user)"));
      expect(await s.improve()).toContain("I will look for one-click suggestions");
      await s.run([
        fix("Known", 2),
        fix("Audit", 5),
        finding("No fix", 4),
        finding("Wrong lines", 6, 6, { existing_code: "something else", improved_code: "x" }),
        finding("Outside the diff", 40, 40, { existing_code: "a", improved_code: "b" }),
        fix("Unsure", 1, { confidence: 3 }),
        // About the lines of `Known` under another header: never commented itself.
        fix("Unescaped name", 2),
      ]);
      expect(s.inline()).toHaveLength(before.ids + 1);
      expect(s.inline().at(-1)!.notes[0]!.body).toMatch(/^\*\*Audit\*\*[\s\S]*```suggestion:-0\+0\n {4}audit\(user\) {2}# checked\n```/);
      expect(s.replies("improve")).toEqual([
        "One-click suggestions posted for `" +
          s.gl.head.slice(0, 8) +
          "`: 1.\n\nAlready commented on: 1.\n\nSimilar to an earlier comment, not posted: 1. Ask `review` to see them.\n\nWithout a one-click fix, not posted: 3. Ask `review` to see them.\n\n" +
          s.replies("improve")[0]!.match(/<!--[\s\S]*/)![0],
      ]);
      expect(s.summary()).toBe(before.summary);
      expect(await rows("SELECT * FROM merge_reviews")).toEqual(before.row);
      expect(await s.states()).toEqual(["Audit:posted", "Gone later:posted", "Known:posted"]);
      expect(s.inline().some((d) => (d.notes[0] as { resolved?: boolean }).resolved)).toBe(false);
      expect(s.review.render()).toContain('moose_commands_total{command="improve",outcome="posted"} 1');
    });

    it("posts at most ten a run, and says how many are left", async () => {
      const s = setup(on);
      const content = Array.from({ length: 20 }, (_, i) => `value_number_${i} = ${i}`).join("\n");
      await s.push(content);
      const found = Array.from({ length: 12 }, (_, i) => finding(`Problem ${i}`, i + 1, i + 1, { existing_code: content.split("\n")[i]!, improved_code: "fixed = 1" }));
      await s.improve();
      await s.run(found);
      expect(suggestions(s)).toHaveLength(10);
      expect(s.replies("improve").at(-1)).toContain("Over the limit of 10 a run, not posted: 2.");
      await s.improve();
      await s.run(found);
      expect(suggestions(s)).toHaveLength(12);
    });

    it("and a review do not comment on the same opinion again, whichever is first", async () => {
      const s = setup(on);
      await s.improve("first");
      await s.run([fix("SQL injection", 2)]);
      await s.ask();
      await s.run([fix("SQL injection", 2)]);
      expect(s.inline()).toHaveLength(1);
      expect(s.summary()).toContain("Earlier ones still open: 1");
      await s.improve("second");
      await s.run([fix("SQL injection", 2)]);
      expect(s.inline()).toHaveLength(1);
      expect(s.replies("second").at(-1)).toContain("Already commented on: 1.");
    });

    it("and a review that finish before either is posted comment once", async () => {
      const s = setup(on);
      await s.improve();
      const first = await s.complete([fix("SQL injection", 2)]);
      await s.ask();
      const second = await s.complete([fix("SQL injection", 2)]);
      // One session: the inbox hands them over one at a time.
      expect(await rows("SELECT DISTINCT session_id FROM workspace_jobs")).toHaveLength(1);
      await s.handle(first.id);
      await s.handle(second.id);
      expect(s.inline()).toHaveLength(1);
      expect(s.replies("ask").at(-1)).toContain("Done");
    });

    it("is refused while a review or another improve runs, and gives way to a review", async () => {
      const s = setup(on);
      await s.ask();
      expect(await s.improve()).toContain("A review of this merge request is running");
      await s.run([]);
      expect(await s.improve("one")).toContain("I will look");
      expect(await s.improve("two")).toContain("already looking");
      expect(await s.ask("again")).toContain("Reviewing");
      await s.deliver();
      expect(await jobStates()).toEqual(["succeeded", "cancelled", "queued"]);
      const replaced = expect.stringContaining("replaced this `improve` run: its comments carry the fixes");
      expect(s.replies("one")).toEqual([replaced]);
      await s.run([]);
      for (const [d, want] of [
        ["one", [replaced, expect.stringContaining("Done")]],
        ["again", [expect.stringContaining("Done")]],
      ] as const)
        expect(s.replies(d)).toEqual(want);
    });

    it("answers one discussion that asked for both once", async () => {
      const s = setup(on);
      await s.improve("d");
      await s.ask("d");
      await s.run([]);
      expect(s.replies("d").filter((b) => b.startsWith("Done"))).toHaveLength(1);
    });

    it.each<[string, (s: ReturnType<typeof setup>) => Promise<unknown>, string]>([
      [
        "fails",
        async (s) => {
          const { job, lease } = (await tx((t) => jobs.claim(t, { kind: "review", runnerId: "r", ttlMs: 60_000 })))!;
          await tx((t) => jobs.complete(t, lease, { state: "failed", result: { error: "timeout" } }));
          await s.handle(job.id);
        },
        "did not finish",
      ],
      ["is withheld", (s) => ((s.gl.writes = false), s.run([])), "stopped or frozen"],
      [
        "is cancelled by a push",
        async (s) => {
          await s.push();
          await s.deliver();
        },
        "cancelled that review",
      ],
    ])("tells who asked for a superseded run when the review %s", async (_, end, said) => {
      const s = setup(on);
      await s.improve("one");
      await s.ask("again");
      await end(s);
      expect(s.replies("one")).toEqual([expect.stringContaining("replaced this"), expect.stringContaining(said)]);
    });

    it("keeps owing an answer through a later automatic review", async () => {
      const s = setup({ commands: ["improve"] });
      await s.improve();
      await s.push();
      await s.push();
      await s.run([]);
      expect(s.replies("improve")).toEqual([expect.stringContaining("replaced this"), expect.stringContaining("Done")]);
    });

    it("promises no comments from a review that posts none", async () => {
      await setup(on).improve();
      const shadow = setup({ mode: "shadow" });
      await shadow.push();
      await shadow.deliver();
      expect(shadow.replies("improve")).toEqual([expect.stringContaining("reviews are not posted here, so no comments will follow")]);
      await shadow.run([]);
      expect(shadow.replies("improve").at(-1)).toContain("configuration changed");
    });

    it("counts a finding GitLab refused as that, not as one without a fix", async () => {
      const s = setup(on);
      s.gl.rejectDiffNotes = true;
      await s.improve("first");
      await s.run([fix("SQL injection", 2)]);
      s.gl.rejectDiffNotes = false;
      await s.improve("second");
      await s.run([fix("SQL injection", 2)]);
      expect(s.inline()).toEqual([]);
      expect(s.replies("second")[0]).toContain("Matching a comment GitLab refused before, not posted: 1.");
      expect(s.replies("second")[0]).not.toContain("Without a one-click fix");
    });

    it("counts a failed or dropped run under improve, not under review", async () => {
      const s = setup(on);
      await s.improve();
      const job = await s.complete([]);
      await tx((t) => s.review.handler.dead!(t, [{ payload: { jobId: job.id } }] as never, "403"));
      // The repository has moved to the other host: the run is dropped.
      const moved = setup({ ...on, github: true });
      await moved.handle(job.id);
      for (const r of [s.review, moved.review])
        expect(
          r
            .render()
            .filter((l) => l.startsWith("moose_review_runs_dropped_total"))
            .map((l) => l.split(" ")[1]),
        ).toEqual(["0", "0"]);
      expect(s.review.render()).toContain('moose_commands_total{command="improve",outcome="failed"} 1');
      expect(moved.review.render()).toContain('moose_commands_total{command="improve",outcome="not_posted"} 1');
    });

    it("gives way to the automatic review of a new head, and tells who asked", async () => {
      const s = setup({ commands: ["improve"] });
      await s.improve();
      await s.push();
      await s.deliver();
      expect(await jobStates()).toEqual(["cancelled", "queued"]);
      expect(s.replies("improve")).toEqual([expect.stringContaining("replaced this `improve` run")]);
    });

    it("starts one run for a note, however often it arrives, on any replica", async () => {
      const [one, two] = [setup(on), setup(on)];
      const made = await Promise.all([one.improve("d", "@moose improve", 7), two.improve("d", "@moose improve", 7), two.improve("e", "@moose improve", 8)]);
      expect(await jobStates()).toEqual(["queued"]);
      expect(made[0]).toBe(made[1]);
      // A retried event: no gate that has closed since turns it away.
      one.gl.writes = false;
      const open = one.api.mergeRequest;
      one.api.mergeRequest = async (p, iid) => ({ ...(await open(p, iid)), state: "merged" });
      expect(await one.improve("d", "@moose improve", 7)).toBe(made[0]!.includes("I will look") ? made[0] : await one.improve("d", "@moose improve", 7));
      if (made[2]!.includes("I will look")) expect(await one.improve("e", "@moose improve", 8)).toBe(made[2]);
      expect(made.filter((m) => m!.includes("already looking"))).toHaveLength(made[2]!.includes("I will look") ? 2 : 1);
    });

    it("never turns a review away, asked at the same moment on another replica", async () => {
      const [one, two] = [setup(on), setup(on)];
      for (let i = 0; i < 10; i++) {
        const [, reviewed] = await Promise.all([one.improve(`i${i}`, "@moose improve", 100 + i, i + 1), two.ask(`a${i}`, i + 1)]);
        expect(reviewed).toContain("Reviewing");
        expect((await jobStates()).filter((x) => x === "queued")).toHaveLength(i + 1);
      }
    });

    it("posts nothing after a push during the run, and says so", async () => {
      const s = setup(on);
      await s.improve();
      s.gl.head = "e".repeat(40);
      await s.run([fix("SQL injection", 2)]);
      expect(s.inline()).toEqual([]);
      expect(s.replies("improve")).toEqual([expect.stringContaining("got new commits")]);
      expect(await s.states()).toEqual([]);
    });

    it.each([
      ["a write stop", (s: ReturnType<typeof setup>) => void (s.gl.writes = false), "stopped or frozen"],
      ["an account that can merge", (s: ReturnType<typeof setup>) => void (s.gl.canMerge = true), "could merge"],
    ])("posts nothing after %s, and says so", async (_, arrange, said) => {
      const s = setup(on);
      await s.improve();
      const job = await s.complete([fix("SQL injection", 2)]);
      arrange(s);
      await s.handle(job.id);
      expect(s.inline()).toEqual([]);
      expect(s.replies("improve")).toEqual([expect.stringContaining(said)]);
    });

    it.each([
      ["a failed run", { schema_version: "1.0", status: "error", error: { type: "over_budget" } }, "did not finish (over_budget)"],
      ["a push before a GitHub run", { schema_version: "1.0", status: "error", error: { type: "commit_mismatch" } }, "got new commits"],
      ["a skipped run", { schema_version: "1.0", status: "skipped" }, "nothing to review"],
      ["an unreadable result", { junk: true }, "did not finish"],
    ])("tells whoever asked of %s", async (_, result, said) => {
      const s = setup(on);
      await s.improve();
      const { job, lease } = (await tx((t) => jobs.claim(t, { kind: "review", runnerId: "r", ttlMs: 60_000 })))!;
      await tx((t) => jobs.complete(t, lease, { state: "succeeded", result: result as never }));
      await s.handle(job.id);
      expect(s.replies("improve")).toEqual([expect.stringContaining(said)]);
      expect(s.bodies()).toHaveLength(1);
    });

    it("says that files are missing from the result", async () => {
      const s = setup(on);
      await s.improve();
      await s.run([], { warnings: ["invalid_findings_dropped"] });
      expect(s.replies("improve")[0]).toContain("did not finish (unreadable_findings)");
      await s.improve("partial");
      await s.run([fix("SQL injection", 2)], { warnings: ["invalid_findings_dropped"] });
      expect(s.replies("partial")[0]).toContain("This run is incomplete");
    });

    it("tells whoever asked when the posting is given up, or improve is turned off", async () => {
      const s = setup(on);
      await s.improve("give", "@moose improve 一下");
      const job = await s.complete([]);
      await tx((t) => s.review.handler.dead!(t, [{ payload: { jobId: job.id } }] as never, "403"));
      await s.deliver();
      expect(s.replies("give")).toEqual([expect.stringContaining("没能发布")]);
      await s.improve("late");
      const later = await s.complete([fix("SQL injection", 2)]);
      const off = setup({ mode: "manual" });
      await off.handle(later.id);
      expect(off.replies("late")).toEqual([expect.stringContaining("configuration changed")]);
      expect(off.inline()).toEqual([]);
    });

    it("is not taken while writes are stopped or the merge request is closed", async () => {
      const s = setup(on);
      s.gl.writes = false;
      expect(await s.improve()).toContain("stopped or frozen");
      s.gl.writes = true;
      s.api.diffs = async () => {
        throw new GitlabError("GitLab: HTTP 413", 413);
      };
      expect(await s.improve()).toContain("too large");
      const open = s.api.mergeRequest;
      s.api.mergeRequest = async (p, iid) => ({ ...(await open(p, iid)), state: "merged" });
      expect(await s.improve()).toContain("merged or closed");
      expect(await jobStates()).toEqual([]);
    });

    it("is nothing where it is off", async () => {
      expect(await setup({ mode: "manual" }).improve()).toBeUndefined();
      expect(await setup({ mode: "manual", commands: ["ask"] }).improve()).toBeUndefined();
    });

    it("goes from a comment to suggestions through the GitLab entry, the runner and a fake engine", async () => {
      const s = setup(on);
      Object.assign(s.api, { member: async () => ({ state: "active", access_level: 30 }) });
      const entry = createGitlabEntry({
        cfg: { baseUrl: "https://gitlab.example.com", projects: ["a/b"], minAccessLevel: "developer", port: 0, reconcileSec: 60 } as never,
        api: s.api as never,
        db,
        inbox,
        sessions,
        outbox,
        log: quiet,
        review: s.review,
      });
      const worker = new InboxWorker({ db, inbox, holder: "t", log: quiet, settleMs: 0, concurrency: 1, pollMs: 10 });
      worker.handle(GITLAB_EVENT, entry.handler);
      worker.handle("job_done", jobDoneHandler({ db, jobs, byKind: { review: s.review.handler }, log: quiet }));
      const drain = () => expect.poll(async () => (await rows<{ n: number }>("SELECT count(*)::int AS n FROM inbox_events WHERE state <> 'done'"))[0]!.n, { timeout: 5000, interval: 10 }).toBe(0);
      const key = "r".repeat(40);
      const queue = createJobQueue({ runners: { review01: { keys: [key], kinds: ["review"] } }, db, jobs, inbox, mayClaim: async () => true, isDraining: () => false, log: quiet, pollWaitMs: 100 });
      const http = createServer((req, res) => void queue.route(req, res));
      await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
      const dir = mkdtempSync(join(tmpdir(), "improve-"));
      const stop = new AbortController();
      try {
        const engine = join(dir, "engine.mjs");
        const found = [fix("SQL injection", 3)];
        writeFileSync(
          engine,
          `import { writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const flag = (n) => argv.find((a) => a.startsWith(n + "="))?.slice(n.length + 1);
if (argv.some((a) => a.startsWith("--command") || a.startsWith("--input-file"))) process.exit(1);
writeFileSync(flag("--json-output"), JSON.stringify({ schema_version: "1.0", status: "ok", reviewed_commit: flag("--head-commit"), review: { key_issues_to_review: ${JSON.stringify(found)} }, warnings: [] }));
`,
        );
        worker.start();
        const mention = await s.api.addNote("a/b", 1, "thread", "@moose improve");
        mention.author.id = 2;
        await entry.relayed({ project: "a/b", iid: 1, noteId: mention.id });
        await drain();
        const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
        const config = reviewHostSchema.parse({ moose: { url, allowHttp: true }, gitlab: { url: "https://gitlab.example.com" }, projects: ["a/b"], engine: { command: [process.execPath, engine] } });
        const running = runQueueRunner({
          url,
          allowHttp: true,
          key,
          kind: config.kind,
          execute: reviewHost({ config, env: { PATH: process.env.PATH }, log: quiet }).execute,
          signal: stop.signal,
          log: quiet,
        });
        await expect.poll(jobStates, { timeout: 8000 }).toEqual(["succeeded"]);
        stop.abort();
        await running;
        await drain();
        await s.deliver();
        await s.deliver();
        expect(suggestions(s)).toHaveLength(1);
        expect(s.replies("thread").slice(1)).toEqual([expect.stringContaining("I will look"), expect.stringContaining("posted for `aaaaaaaa`: 1.")]);
      } finally {
        stop.abort();
        await worker.drain(1000);
        http.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("tells the engine of incidents, unless the project is public", async () => {
    await rows(
      `INSERT INTO incident_records (session_id, team, channel, thread_ts, state, requester, doc, page, published_at)
       VALUES ($1, 'T', 'C', '1', 'published', 'U', '{"title":"billing outage","sections":{}}', '{"url":"https://wiki.example.com/1"}', now())`,
      [randomUUID()],
    );
    expect(await tx((t) => incidentsNaming(t, ["billing"]))).toHaveLength(1);
    expect(await tx((t) => incidentsNaming(t, ["bill"]))).toHaveLength(0);
    for (const [iid, visibility, want] of [
      [1, "private", true],
      [2, "public", false],
    ] as const) {
      const s = setup({ mode: "manual", visibility });
      await s.ask("ask", iid);
      const [job] = await rows<{ context: string }>("SELECT spec->>'context' AS context FROM workspace_jobs WHERE spec->>'iid' = $1", [String(iid)]);
      expect(job!.context.includes("billing outage"), visibility).toBe(want);
    }
  });
});
