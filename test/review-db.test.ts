import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { reviewSchema } from "../src/config/review.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { GitlabError, type GitlabNote } from "../src/integrations/gitlab.js";
import { PgWorkspaceJobs } from "../src/job-queue/pg-store.js";
import { gitlabReplySender } from "../src/replies/gitlab.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { createReview, PIPELINE_WAIT_MS, PLAN_WAIT_MS } from "../src/review/index.js";
import { incidentsNaming } from "../src/review/store.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Tx } from "../src/store/index.js";

// MOOSE_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const V1 = ["def handler(req):", "    user = req.body.user", "    query = 'select ' + user", "    run(query)", "    audit(user)", "    return query"].join("\n");

type Finding = { issue_header: string; start_line: number; end_line: number; confidence?: number; issue_content?: string; relevant_file?: string };
const finding = (header: string, start: number, end = start, o: Partial<Finding> = {}) => ({ relevant_file: "app.py", issue_header: header, issue_content: `${header}.`, start_line: start, end_line: end, confidence: 9, ...o });

describe.skipIf(!admin)("code review on PostgreSQL", () => {
  const name = `r_${randomBytes(6).toString("hex")}`;
  const jobs = new PgWorkspaceJobs();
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
  function setup(o: { mode?: string; visibility?: string; github?: boolean } = {}) {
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
      diffs: async () => [{ old_path: "app.py", new_path: "app.py", diff: `@@ -0,0 +1,${gl.content.split("\n").length} @@\n${gl.content.split("\n").map((l) => `+${l}`).join("\n")}\n` }],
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
      editNote: async (_p: string, iid: number, id: number, body: string) => void (of(iid).flatMap((d) => d.notes).find((n) => n.id === id)!.body = body),
    };
    const review = createReview({
      cfg: reviewSchema.parse({ mode: o.mode ?? "auto", projects: ["a/b"], context: { incidents: true } }),
      gitlabUrl: "https://gitlab.example.com",
      ...(o.github && { github: { webUrl: "https://github.com", repos: ["a/b"] } }),
      api: api as never,
      db,
      jobs,
      sessions,
      outbox,
      mayWrite: async () => gl.writes,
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
      const result = { schema_version: "1.0", status: "ok", reviewed_commit: o.commit ?? (claimed.job.spec as { headSha: string }).headSha, review: { key_issues_to_review: found }, warnings: o.warnings ?? [] } as never;
      await tx((t) => jobs.complete(t, claimed.lease, { state: "succeeded", result }));
      return claimed.job;
    }
    async function handle(jobId: string) {
      const events = [{ payload: { jobId } }] as never;
      await review.handler.run({ events, signal: new AbortController().signal, complete: async (_e: unknown, commit?: (t: Tx) => Promise<unknown>) => void (await tx(async (t) => commit?.(t))) } as never);
      await deliver();
    }
    const run = async (found: object[], o?: Parameters<typeof complete>[1]) => handle((await complete(found, o)).id);
    let asked = 0;
    const ask = (discussion = "ask", iid = 1) =>
      review.request({ project: "a/b", iid, note: { id: ++asked, body: "@moose review", system: false, author: { id: 5, username: "dev" }, created_at: "" }, discussion: { id: discussion, notes: [] } });
    const push = async (content = gl.content) => {
      gl.content = content;
      gl.head = randomBytes(20).toString("hex");
      commits.set(gl.head, content);
      await review.watch();
    };
    const bodies = (iid = 1) => of(iid).flatMap((d) => d.notes.map((n) => n.body));
    const inline = () => of(1).filter((d) => d.notes[0]!.body.startsWith("**") && !d.notes[0]!.body.startsWith("**Code review"));
    const summary = () => bodies().filter((b) => b.startsWith("**Code review")).at(-1)!;
    const replies = (discussion: string) => of(1).find((d) => d.id === discussion)?.notes.map((n) => n.body) ?? [];
    const states = async () => (await rows<{ header: string; state: string }>("SELECT header, state FROM review_findings ORDER BY header, state")).map((r) => `${r.header}:${r.state}`);
    return { gl, api, review, ask, push, run, complete, handle, deliver, bodies, inline, summary, replies, states };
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
    expect(auto.bodies()).toEqual([]);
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
    expect(auto.bodies()).toEqual([]);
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

  it("tells the engine of incidents, unless the project is public", async () => {
    await rows(
      `INSERT INTO incident_records (session_id, team, channel, thread_ts, state, requester, doc, page, published_at)
       VALUES ($1, 'T', 'C', '1', 'published', 'U', '{"title":"billing outage","sections":{}}', '{"url":"https://wiki.example.com/1"}', now())`,
      [randomUUID()],
    );
    expect(await tx((t) => incidentsNaming(t, ["billing"]))).toHaveLength(1);
    expect(await tx((t) => incidentsNaming(t, ["bill"]))).toHaveLength(0);
    for (const [iid, visibility, want] of [[1, "private", true], [2, "public", false]] as const) {
      const s = setup({ mode: "manual", visibility });
      await s.ask("ask", iid);
      const [job] = await rows<{ context: string }>("SELECT spec->>'context' AS context FROM workspace_jobs WHERE spec->>'iid' = $1", [String(iid)]);
      expect(job!.context.includes("billing outage"), visibility).toBe(want);
    }
  });
});
