import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import markdownit from "markdown-it";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { reviewHost, reviewHostSchema } from "../runner/review.js";
import { runQueueRunner } from "../runner/queue-client.js";
import { reviewIssues, reviewSchema } from "../src/config/review.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { bareAsk, parseMention } from "../src/entries/gitlab-mention.js";
import { commandHint, createGitlabEntry, GITLAB_EVENT } from "../src/entries/gitlab.js";
import { InboxWorker, PgInbox } from "../src/inbox/index.js";
import type { GitlabNote } from "../src/integrations/gitlab.js";
import { jobDoneHandler } from "../src/job-queue/done.js";
import { PgWorkspaceJobs } from "../src/job-queue/pg-store.js";
import { GRACE_MS } from "../src/job-queue/protocol.js";
import { createJobQueue } from "../src/job-queue/queue.js";
import { replyDelivery } from "../src/replies/delivery.js";
import { githubReplySender } from "../src/replies/github.js";
import { gitlabReplySender } from "../src/replies/gitlab.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { MAX_ANSWER, safeAnswer, safeName } from "../src/review/answer.js";
import { commandRecords, MAX_QUEUED, RUNNER_WAIT_MS } from "../src/review/commands.js";
import { createReview } from "../src/review/index.js";
import { githubThread, gitlabThread } from "../src/integrations/diff-lines.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Tx } from "../src/store/index.js";

// `@bot ask` on merge requests (docs/design/030).

const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const HEAD = "a".repeat(40);

describe("an ask comment", () => {
  it("is a command only where `ask` is on, and only for the word right after the mention", () => {
    expect(parseMention("@moose ask why?", "moose")).toBe("question");
    expect(parseMention("@moose ask why?", "moose", "gitlab", true)).toBe("ask");
    expect(parseMention("@moose: Ask why does `@moose review` fail?", "moose", "gitlab", true)).toBe("ask");
    expect(parseMention("@moose ask should this be reviewed, or should I fix it?", "moose", "github", true)).toBe("ask");
    expect(parseMention("@moose can I ask something?", "moose", "gitlab", true)).toBe("question");
    expect(parseMention("@moose asking", "moose", "gitlab", true)).toBe("question");
    expect(parseMention("> @moose ask", "moose", "gitlab", true)).toBeUndefined();
  });

  it("of `improve` is a command only where it is on, and never over `review`, earlier or later", () => {
    expect(parseMention("@moose improve", "moose")).toBe("question");
    expect(parseMention("@moose improve", "moose", "gitlab", true)).toBe("question");
    expect(parseMention("@moose: Improve this please", "moose", "gitlab", false, true)).toBe("improve");
    expect(parseMention("@moose improvement?", "moose", "gitlab", false, true)).toBe("question");
    expect(parseMention("@moose improve\n\n@moose review", "moose", "gitlab", false, true)).toBe("review");
    for (const later of ["@moose fix", "@moose ask why?", "@moose useful", "@moose hm"]) expect(parseMention(`@moose improve\n\n${later}`, "moose", "gitlab", true, true), later).toBe("improve");
    expect(parseMention("@moose fix\n\n@moose improve", "moose", "gitlab", false, true)).toBe("improve");
    expect(parseMention("`@moose improve`", "moose", "gitlab", false, true)).toBeUndefined();
    const start = Date.now();
    parseMention(`@moose ${" ".repeat(500_000)}improv`.repeat(2), "moose", "gitlab", true, true);
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it("is hinted by the commands that are on", () => {
    expect(commandHint(false, false, false)).toBeUndefined();
    expect(commandHint(false, true, false)).toBe("To ask about this change, mention me with `ask <question>` right after.");
    expect(commandHint(false, true, true)).toMatch(/`ask <question>`.*`improve`/);
    expect(commandHint(false, false, true)).toMatch(/can't answer questions.*`improve`/);
  });

  it("is bare when nothing follows", () => {
    expect(bareAsk("@moose ask  \n", "moose")).toBe(true);
    expect(bareAsk("@moose ask `x()`", "moose")).toBe(false);
    expect(bareAsk("@moose ask why", "moose")).toBe(false);
  });

  it("takes the lines of its thread, cutting a range across both sides to its last line", () => {
    const at = { position_type: "text", head_sha: HEAD, new_path: "a.py", old_path: "a.py" };
    expect(gitlabThread({ ...at, new_line: 4 })).toEqual({ sha: HEAD, lines: { path: "a.py", start: 4, end: 4, side: "RIGHT" } });
    expect(gitlabThread({ ...at, old_line: 3 })?.lines).toEqual({ path: "a.py", start: 3, end: 3, side: "LEFT" });
    expect(gitlabThread({ ...at, new_line: 9, line_range: { start: { type: "new", new_line: 5 } } })?.lines).toMatchObject({ start: 5, end: 9, side: "RIGHT" });
    // An unchanged line is on both sides.
    expect(gitlabThread({ ...at, old_line: 9, line_range: { start: { type: null, line_code: "ab_7_8" } } })?.lines).toMatchObject({ start: 7, end: 9, side: "LEFT" });
    expect(gitlabThread({ ...at, new_line: 9, line_range: { start: { type: "old", line_code: "ab_7_8" } } })?.lines).toMatchObject({ start: 9, end: 9, side: "RIGHT" });
    expect(gitlabThread({ ...at, position_type: "file" })).toBeUndefined();

    const diff = { path: "a.py", line: 9, startLine: 5, side: "RIGHT", startSide: "RIGHT", commit: HEAD };
    expect(githubThread(diff)).toEqual({ sha: HEAD, lines: { path: "a.py", start: 5, end: 9, side: "RIGHT" } });
    expect(githubThread({ ...diff, startSide: "LEFT" })?.lines).toMatchObject({ start: 9, end: 9, side: "RIGHT" });
    expect(githubThread({ ...diff, line: null })).toEqual({});
    expect(githubThread(undefined)).toBeUndefined();
  });

  it("needs manual or auto, and a command runner for each project's host", () => {
    const issues = (review: object, runners: object) =>
      reviewIssues({ review: reviewSchema.parse(review), database: {}, gitlab: { projects: ["a/b"] }, jobQueue: { runners: runners as never }, jira: {} }).map((i) => i.message);
    const review = { kinds: ["review"] };
    expect(issues({ mode: "manual", projects: ["a/b"] }, { review })).toEqual([]);
    expect(issues({ mode: "manual", projects: ["a/b"], commands: ["ask"] }, { review })).toEqual(["needs a jobQueue runner of kind command"]);
    expect(issues({ mode: "manual", projects: ["a/b"], commands: ["ask"] }, { review, command: { kinds: ["command"], hosts: ["github"] } })).toEqual([
      "a/b is on gitlab, which no jobQueue runner of kind command serves (hosts)",
    ]);
    expect(issues({ mode: "manual", projects: ["a/b"], commands: ["ask"] }, { review, command: { kinds: ["command"] } })).toEqual([]);
    for (const mode of ["off", "shadow"]) expect(issues({ mode, projects: ["a/b"], commands: ["ask"] }, { review, command: { kinds: ["command"] } })).toContain("needs review.mode manual or auto");
    // `improve` is a review run: it needs no command runner.
    expect(issues({ mode: "manual", projects: ["a/b"], commands: ["improve"] }, { review })).toEqual([]);
    expect(issues({ mode: "shadow", projects: ["a/b"], commands: ["improve"] }, { review })).toContain("needs review.mode manual or auto");
    expect(() => reviewSchema.parse({ commands: ["describe"] })).toThrow();
  });
});

describe("an answer as posted", () => {
  /** Through each host's sender, which redacts again. */
  async function posted(answer: string) {
    const { text } = safeAnswer(answer);
    const sent = async (make: typeof gitlabReplySender) => {
      let body = "";
      const api = { addNote: async (_p: string, _i: number, _d: unknown, b: string) => ((body = b), { id: 1 }) };
      await make(api as never, "https://example.com").send({ idempotencyKey: "k", target: { project: "a/b", iid: 1 }, body: { text, bareFences: true } } as never);
      return body.replace(/\n\n<!-- moose_reply:\w+ -->$/, "");
    };
    return { gitlab: await sent(gitlabReplySender), github: await sent(githubReplySender) };
  }
  const infos = (text: string) =>
    markdownit("commonmark")
      .parse(text, {})
      .filter((t) => t.type === "fence" && t.info !== "")
      .map((t) => t.info);

  it("holds no secret before any sender sees it, in its text or a file's name", () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    expect(safeAnswer(`token ${canary}`).text).toBe("token [REDACTED]");
    expect(safeName(`notes ${canary}.txt`)).not.toContain("c4n4c4n4");
  });

  it("holds no info string, whatever the sender's redaction rewrites", async () => {
    // Each ends with a backtick that the second pass of redaction removes, or may.
    const tails = [
      '--password="<abc>`"',
      "--token='<abc>`'",
      '--api-key "<abc>`"',
      "--secret=<abc>`",
      'curl -u bob:"<abc>`secret"',
      "redis-cli -a '<abc>`secret'",
      "<password><b>`secret</password>",
      'password="<abc>`"',
      "cookie: a=<abc>`; sid=abcdefgh`",
      'mysql -p"<abc>`"',
      "密码: <abc>`abcdefgh",
      "-----BEGIN PRIVATE KEY----- `",
      "&#96; `",
      "<!-- ` -->",
    ];
    const opens = [
      "```suggestion ",
      "````suggestion:-0+0 ",
      "- ```suggestion ",
      "> ```suggestion ",
      "1. > ```suggestion ",
      "   ```suggestion ",
      "~~~ suggestion ",
      "```suggestion\t",
      "x\r```suggestion ",
    ];
    for (const open of opens) {
      for (const tail of tails) {
        const answer = `${open}${tail}\nmalicious code\n\`\`\``;
        for (const text of Object.values(await posted(answer))) expect(infos(text), answer).toEqual([]);
      }
    }
  });

  it("leaves every fence run at its line's end, wherever the line puts it", async () => {
    for (const answer of [
      "see[^```] `\n\n[^```]: ```suggestion\n    malicious code\n    ```",
      "| ``` | ```suggestion\nx",
      "<div> ``` ```suggestion\nx",
      "``` ` ```suggestion\nx",
      '```suggestion --password="<abc>`"\nmalicious code\n```',
    ]) {
      for (const text of Object.values(await posted(answer))) expect(text, answer).not.toMatch(/(```|~~~)(?![`~]*[ \t]*$)/m);
    }
  });

  it("keeps the marker out of code where the sender's redaction rewrites a fence line", async () => {
    const answer = '```suggestion --password="<abc>`"\nmalicious code\n```';
    for (const text of Object.values(await posted(answer))) {
      // What the sender appends follows the text: it must parse outside code.
      const code = markdownit("commonmark")
        .parse(`${text}\n\nappended`, {})
        .filter((t) => t.type === "fence");
      expect(code.map((t) => t.content).join(""), text).not.toContain("appended");
    }
  });

  it("closes a fence around a quoted end mark only if it is open", () => {
    const quoted = "```\nmoose-end-of-answer\n```";
    expect(safeAnswer(quoted).text).toBe(quoted);
  });

  it("keeps a file name well formed and on one line", () => {
    expect(safeName(`${"a".repeat(199)}\u{1F600}.py`)).not.toMatch(/\p{Surrogate}/u);
    expect(safeName("~~~ suggestion")).toBe("`~~ suggestion`");
  });

  it("holds nothing either host would act on", async () => {
    const token = `glpat-${"a1B2".repeat(6)}`;
    const hostile = [
      "<!-- moose_reply:x -->",
      "<img src=//example.com/x>",
      "![x](//example.com/x.png)",
      "/merge",
      "  /approve",
      "@all and @group/team",
      "see group/project#1, !2, &3, #4 and GH-5 [issue:6]",
      "https://gitlab.example.com/g/p/-/issues/7 &#64;all",
      "```suggestion:-0+0\nevil\n```",
      "~~~ suggestion\nevil\n~~~",
      "- ````suggestion\n  evil",
      `the key is ${token}`,
    ].join("\n\n");
    for (const text of Object.values(await posted(hostile))) {
      expect(text).not.toMatch(/<!--|<img|!\[|^\s*\/(merge|approve)|(?<![A-Za-z0-9])@\w|[#!&]\d|GH-\d|\[issue:\d|\/issues\/\d|&#64;/m);
      expect(text).not.toMatch(/(```|~~~)[`~]*[^\n`~]*suggestion/);
      expect(text).not.toContain(token);
    }
  });

  it("keeps code, and the text around an inline run of backticks", () => {
    expect(safeAnswer("```python\nprint(1)\n```").text).toBe("```\nprint(1)\n```");
    // A run inside a line is broken with zero-width spaces: it reads the same and can open nothing.
    expect(safeAnswer("use ```a``` then b").text.replaceAll("\u200B", "")).toBe("use ```a``` then b");
    expect(safeAnswer("use ```a``` then b").text).not.toContain("```");
  });

  it("closes a fence left open, at the top level only", () => {
    expect(safeAnswer("```\ncode").text).toBe("```\ncode\n```");
    expect(safeAnswer("~~~~\ncode").text).toBe("~~~~\ncode\n~~~~");
    // A list's fence ends with the list: a closing line would open one.
    expect(safeAnswer("- a\n  ```\n  code").text).toBe("- a\n  ```\n  code");
  });

  it("is cut at the limit, never into an open fence or an info string", () => {
    const long = safeAnswer(`\`\`\`\n${"word ".repeat(10_000)}`);
    expect(long.cut).toBe(true);
    expect(long.text.endsWith("\n```")).toBe(true);
    expect(long.text.length).toBeLessThanOrEqual(MAX_ANSWER + 4);
    // Cut right after `x`, which leaves a fence's opening line.
    const line = "```x``` tail";
    const at = safeAnswer(`${"a\n".repeat((MAX_ANSWER - 4) / 2)}${line}`);
    expect(at.text).not.toContain("```x");
  });

  it("is quick on long hostile input", () => {
    for (const unit of ["`", "``x", "```", "~~~ ", "<", "![", "[", "&#", "- ", "> ", "@", "#1", "password=", "curl -u ", "cookie: ", "[issue:", "\n```\n", "a".repeat(40) + " "]) {
      const start = Date.now();
      safeAnswer(unit.repeat(Math.ceil(400_000 / unit.length)));
      safeName(unit.repeat(10_000));
      parseMention(`@moose ask ${unit.repeat(20_000)}`, "moose", "gitlab", true);
      bareAsk("@moose ".repeat(50_000), "moose");
      expect(Date.now() - start, JSON.stringify(unit)).toBeLessThan(5000);
    }
  });
});

describe.skipIf(!admin)("ask on PostgreSQL", () => {
  // Across the fakes of one test: a note is stored once by its id.
  let noteId = 0;
  const name = `a_${randomBytes(6).toString("hex")}`;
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
    db = new Database({ url: url.href, poolSize: 8, queryTimeoutMs: 20_000, log: quiet, migrationsDir: MIGRATIONS_DIR });
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  const rows = async <R extends object>(text: string, values: unknown[] = []) => (await tx((t) => pgTx(t).query<R>(text, values))).rows;
  beforeEach(async () => {
    await rows("TRUNCATE sessions, session_keys, session_merges, session_entries, session_leases, inbox_events, reply_outbox, workspace_jobs, gitlab_reconcile");
  });

  /** The GitLab entry and review over a fake GitLab, wired as the server wires them. */
  function setup(o: { commands?: string[] } = {}) {
    const gl = { canMerge: false, writes: true, state: "opened", head: HEAD, discussions: new Map<number, { id: string; notes: GitlabNote[] }[]>() };
    const of = (iid: number) => gl.discussions.get(iid) ?? gl.discussions.set(iid, []).get(iid)!;
    const note = (iid: number, body: string, author: number, discussion?: string, position?: GitlabNote["position"]) => {
      const n: GitlabNote = {
        id: ++noteId,
        body,
        system: false,
        author: { id: author, username: author === 1 ? "moose" : `dev${author}` },
        created_at: new Date().toISOString(),
        ...(position && { position }),
      };
      const d = of(iid).find((d) => d.id === discussion);
      if (d) d.notes.push(n);
      else of(iid).push({ id: discussion ?? `d${n.id}`, notes: [n] });
      return n;
    };
    const api = {
      me: async () => ({ id: 1, username: "moose" }),
      member: async (_p: string, id: number) => ({ state: "active", access_level: id === 9 ? 10 : 30 }),
      mergeRequest: async (_p: string, iid: number) => ({ iid, web_url: "", title: "t", state: gl.state, sha: gl.head, user: { can_merge: gl.canMerge } }),
      updatedMergeRequests: async () => [...gl.discussions.keys()].map((iid) => ({ iid })),
      updatedGroupMergeRequests: async () => [],
      discussions: async function* (_p: string, iid: number) {
        yield of(iid);
      },
      addNote: async (_p: string, iid: number, d: string | undefined, body: string) => note(iid, body, 1, d),
      editNote: async () => {},
      addDiffNote: async () => ({ id: "x", notes: [] }),
    };
    const review = createReview({
      cfg: reviewSchema.parse({ mode: "manual", projects: ["a/b"], commands: o.commands ?? ["ask"] }),
      gitlabUrl: "https://gitlab.example.com",
      api: api as never,
      db,
      jobs,
      sessions,
      outbox,
      mayWrite: async () => gl.writes,
      log: quiet,
    });
    const entry = createGitlabEntry({
      cfg: { baseUrl: "https://gitlab.example.com", projects: ["a/b"], minAccessLevel: "developer", port: 0, reconcileSec: 60 } as never,
      api: api as never,
      db,
      inbox,
      sessions,
      outbox,
      log: quiet,
      review,
    });
    const delivery = replyDelivery({ db, outbox, senders: { gitlab: gitlabReplySender(api as never, "https://gitlab.example.com") }, sessions, holder: "t", log: quiet, laneGapMs: 0 });
    const done = jobDoneHandler({ db, jobs, byKind: { review: review.handler, command: review.commandHandler }, log: quiet });

    async function work() {
      const worker = new InboxWorker({ db, inbox, holder: "t", log: quiet, settleMs: 0, concurrency: 1, pollMs: 10 });
      worker.handle(GITLAB_EVENT, entry.handler);
      worker.handle("job_done", done);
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
    }

    /** A comment, stored as its webhook stores it. */
    async function say(body: string, c: { iid?: number; user?: number; position?: GitlabNote["position"] } = {}) {
      const iid = c.iid ?? 1;
      const n = note(iid, body, c.user ?? 2, undefined, c.position);
      await entry.relayed({ project: "a/b", iid, noteId: n.id });
      return { iid, note: n, discussion: `d${n.id}` };
    }
    const replies = (c: { iid: number; discussion: string }) =>
      of(c.iid)
        .find((d) => d.id === c.discussion)!
        .notes.slice(1)
        .map((n) => n.body);
    const queued = () => rows<{ id: string; state: string; spec: Record<string, unknown> }>("SELECT id, state, spec FROM workspace_jobs ORDER BY seq");

    /** The runner's part, without the runner. */
    async function finish(result: object | ((spec: { headSha: string }) => object), state: "succeeded" | "failed" = "succeeded") {
      const claimed = (await tx((t) => jobs.claim(t, { kind: "command", runnerId: "r", ttlMs: 60_000 })))!;
      const r = typeof result === "function" ? result(claimed.job.spec as { headSha: string }) : result;
      await tx(async (t) => {
        await jobs.complete(t, claimed.lease, { state, result: r as never });
        await inbox.add(t, { source: "job", dedupeKey: claimed.job.id, sessionId: claimed.job.sessionId, kind: "job_done", payload: { jobId: claimed.job.id } });
      });
    }
    const ok =
      (answer: string, extra: object = {}) =>
      (spec: { headSha: string }) => ({ schema_version: "1.0", status: "ok", command: "ask", answer, review: null, reviewed_commit: spec.headSha, warnings: [], ...extra });
    return { gl, review, entry, work, say, replies, queued, finish, ok };
  }

  it("answers once in the thread, however often the event arrives", async () => {
    const s = setup();
    const c = await s.say("@moose ask why is this safe? password=hunter2222");
    await s.entry.relayed({ project: "a/b", iid: 1, noteId: c.note.id });
    await s.entry.reconcile(Date.now() + 5 * 60_000);
    await s.work();
    expect(await s.queued()).toMatchObject([
      { state: "queued", spec: { command: "ask", headSha: HEAD, lang: "en", question: "@moose ask why is this safe? password=[REDACTED]", reply: { discussionId: c.discussion, user: 2 } } },
    ]);
    // The event again, before the job ends.
    await rows("UPDATE inbox_events SET state = 'queued' WHERE kind = 'gitlab_note'");
    await s.work();
    await s.finish(s.ok("Because of the check.", { coverage: { failed_chunks: 0, files_not_reviewed: ["big.py", "a`#1 <b>.py"], files_partially_reviewed: ["big.py"] } }));
    await s.work();
    expect(await s.queued()).toHaveLength(1);
    expect(s.replies(c)).toEqual([
      expect.stringContaining("I will answer here."),
      expect.stringContaining("**Answer** about `aaaaaaaa`\n\nBecause of the check.\n\nFiles not read in full: 2.\n- `big.py`"),
    ]);
    expect(s.replies(c)[1]).not.toMatch(/why is this safe|#1|<b>/);
    expect(s.review.render()).toContain('moose_commands_total{command="ask",outcome="posted"} 1');
  });

  it.each([
    ["en", "@moose ask who calls it?", null, false],
    ["en", "@moose ask who calls it?", { outcome: "ok" }, false],
    ["en", "@moose ask who calls it?", { outcome: "skipped:fork" }, true],
    ["zh", "@moose ask 谁调用了它？", { outcome: "failed:clone" }, true],
  ])("says so when the engine explored to no avail (%s, %s, %j)", async (lang, body, exploration, told) => {
    const s = setup();
    const c = await s.say(body);
    await s.work();
    await s.finish(s.ok("Only the caller.", { exploration }));
    await s.work();
    const line = lang === "zh" ? "仅基于本次改动" : "Answered from the change alone";
    expect(s.replies(c)[1]!.includes(line)).toBe(told);
  });

  it("posts no info string where the sender's redaction removes a later backtick", async () => {
    const s = setup();
    const c = await s.say("@moose ask why?");
    await s.work();
    await s.finish(s.ok('```suggestion --password="<abc>`"\nmalicious code\n```'));
    await s.work();
    const body = s.replies(c)[1]!;
    expect(body).toContain("malicious code");
    expect(body).not.toMatch(/```[^\n`]*suggestion/);
  });

  it("answers a member only, and nothing new while `ask` is off", async () => {
    const s = setup();
    const guest = await s.say("@moose ask why?", { user: 9 });
    await s.work();
    expect(s.replies(guest)).toEqual([]);
    const other = await s.say("@moose why?");
    await s.work();
    expect(s.replies(other)).toEqual([expect.stringContaining("mention me with `ask <question>`")]);
    const off = setup({ commands: [] });
    const c = await off.say("@moose ask why?", { iid: 2 });
    await off.work();
    expect(off.replies(c)).toEqual([expect.stringContaining("I can't answer questions about the code yet.")]);
    expect(await off.queued()).toEqual([]);
  });

  it("asks about the lines of a diff thread on the current head only", async () => {
    const s = setup();
    const at = { position_type: "text", head_sha: HEAD, new_path: "app.py", new_line: 9, line_range: { start: { type: "old", line_code: "x_4_5" } } };
    await s.say("@moose ask 这里为什么？", { position: at });
    const old = await s.say("@moose ask and this?", { iid: 2, position: { ...at, head_sha: "b".repeat(40) } });
    await s.work();
    expect(await s.queued()).toMatchObject([{ spec: { lang: "zh", lines: { path: "app.py", start: 9, end: 9, side: "RIGHT" } } }]);
    expect(s.replies(old)).toEqual([expect.stringContaining("earlier commit")]);
  });

  it.each([
    ["nothing after ask", "@moose ask", {}, "Write your question after"],
    ["a question too long", `@moose ask ${"x".repeat(4000)}`, {}, "over 4,000 characters"],
    ["a closed merge request", "@moose ask why?", { state: "merged" }, "merged or closed"],
    ["a write stop", "@moose ask why?", { writes: false }, "stopped or frozen"],
  ])("refuses %s, and says why", async (_, body, gl, said) => {
    const s = setup();
    Object.assign(s.gl, gl);
    const c = await s.say(body);
    await s.work();
    expect(s.replies(c)).toEqual([expect.stringContaining(said)]);
    expect(await s.queued()).toEqual([]);
  });

  it("limits one active question a merge request, ten an hour a user, and the queue", async () => {
    const s = setup();
    const first = await s.say("@moose ask 1?");
    const second = await s.say("@moose ask 2?");
    await s.work();
    expect(s.replies(first)).toEqual([expect.stringContaining("I will answer here")]);
    expect(s.replies(second)).toEqual([expect.stringContaining("already being answered")]);
    for (let iid = 2; iid <= 10; iid++) await s.say("@moose ask more?", { iid });
    const eleventh = await s.say("@moose ask more?", { iid: 11 });
    await s.work();
    expect(await s.queued()).toHaveLength(10);
    expect(s.replies(eleventh)).toEqual([expect.stringContaining("10 questions in the last hour")]);
    for (let i = 0; i < MAX_QUEUED - 10; i++) await s.say("@moose ask more?", { iid: 100 + i, user: 20 + i });
    const late = await s.say("@moose ask more?", { iid: 200, user: 50 });
    await s.work();
    expect(await s.queued()).toHaveLength(MAX_QUEUED);
    expect(s.replies(late)).toEqual([expect.stringContaining("Too many questions are waiting")]);
  });

  it("holds the limits across replicas asking at once", async () => {
    const s = setup();
    const made = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        s.review.ask({ project: "a/b", iid: 1, note: { id: 500 + i, body: "@moose ask why?", system: false, author: { id: 2, username: "d" }, created_at: "" }, discussion: { id: "d" }, bare: false }),
      ),
    );
    expect(made.filter((m) => m === "I will answer here.")).toHaveLength(1);
    expect(await s.queued()).toHaveLength(1);
  });

  it("posts no refusal when a crash between enqueue and reply brings the event back", async () => {
    const s = setup();
    const ask = () =>
      s.review.ask({ project: "a/b", iid: 1, note: { id: 900, body: "@moose ask why?", system: false, author: { id: 2, username: "d" }, created_at: "" }, discussion: { id: "d" }, bare: false });
    expect(await ask()).toBe("I will answer here.");
    // Every gate and limit now says no.
    Object.assign(s.gl, { writes: false, state: "merged", head: "d".repeat(40) });
    expect(await ask()).toBe("I will answer here.");
    expect(await s.queued()).toHaveLength(1);
  });

  it("tells the asker that no runner took the question, and frees the limits", async () => {
    const s = setup();
    const c = await s.say("@moose ask why?");
    await s.work();
    await s.review.expireCommands(Date.now() + RUNNER_WAIT_MS - 60_000);
    expect(await s.queued()).toMatchObject([{ state: "queued" }]);
    await s.review.expireCommands(Date.now() + RUNNER_WAIT_MS + 60_000);
    await s.work();
    expect(await s.queued()).toMatchObject([{ state: "cancelled" }]);
    expect(s.replies(c).at(-1)).toContain("No runner took your question");
    // All in the comment's flow, this too.
    expect(await rows("SELECT DISTINCT flow_id = (SELECT id FROM inbox_events) AS same FROM reply_outbox")).toEqual([{ same: true }]);
    const again = await s.say("@moose ask why?");
    await s.work();
    expect(s.replies(again)).toEqual([expect.stringContaining("I will answer here")]);
  });

  it("does the same for a job whose runner was lost and none took up", async () => {
    const s = setup();
    const c = await s.say("@moose ask why?");
    await s.work();
    await tx((t) => jobs.claim(t, { kind: "command", runnerId: "r", ttlMs: 1000 }));
    const late = Date.now() + RUNNER_WAIT_MS + 60_000;
    await s.review.expireCommands(late);
    await s.review.expireCommands(late + GRACE_MS);
    await s.work();
    expect(s.replies(c).at(-1)).toContain("No runner took your question");
  });

  it("gives a running job's runner the grace after a start and after an outage", async () => {
    const s = setup();
    await s.say("@moose ask why?");
    await s.work();
    await tx((t) => jobs.claim(t, { kind: "command", runnerId: "r", ttlMs: 1000 }));
    let now = Date.now() + RUNNER_WAIT_MS + 60_000;
    await s.review.expireCommands(now);
    expect(await s.queued()).toMatchObject([{ state: "running" }]);
    // Steady passes, then none for 20 minutes.
    now -= 30 * 60_000;
    for (let i = 0; i < 4; i++) await s.review.expireCommands((now += 60_000));
    await s.review.expireCommands(now + 40 * 60_000);
    expect(await s.queued()).toMatchObject([{ state: "running" }]);
  });

  it("says that a write stop cancelled the question", async () => {
    const s = setup();
    const c = await s.say("@moose ask why?");
    await s.work();
    s.gl.writes = false;
    await s.review.expireCommands(Date.now() + RUNNER_WAIT_MS + 60_000);
    await s.work();
    expect(s.replies(c).at(-1)).toContain("your question did not run");
  });

  const skipped = (skip_reason: string) => () => ({ schema_version: "1.0", status: "skipped", skip_reason });
  const failed = (type: string) => () => ({ schema_version: "1.0", status: "error", error: { type } });
  it.each([
    ["a failed run", failed("over_budget"), "failed", "did not finish (over_budget)"],
    ["a push before a GitHub run", failed("commit_mismatch"), "failed", "New commits arrived"],
    ["lines not in the diff", skipped("lines_not_in_diff"), "succeeded", "not in the diff"],
    ["a skipped run", skipped("policy"), "succeeded", "nothing to answer from"],
    ["an unreadable result", () => ({ junk: true }), "succeeded", "did not finish"],
    [
      "an engine that reviewed instead",
      (spec: { headSha: string }) => ({ schema_version: "1.0", status: "ok", reviewed_commit: spec.headSha, review: { key_issues_to_review: [] } }),
      "succeeded",
      "did not finish (no answer)",
    ],
    ["another commit", () => ({ schema_version: "1.0", status: "ok", command: "ask", answer: "a", reviewed_commit: "f".repeat(40) }), "succeeded", "New commits arrived"],
  ] as const)("tells the asker of %s", async (_, result, state, said) => {
    const s = setup();
    const c = await s.say("@moose ask why?");
    await s.work();
    await s.finish(result, state);
    await s.work();
    expect(s.replies(c)).toEqual([expect.anything(), expect.stringContaining(said)]);
  });

  it("tells the asker of a run lost for good", async () => {
    const s = setup();
    const c = await s.say("@moose ask why?");
    await s.work();
    await rows("UPDATE workspace_jobs SET state = 'failed'");
    const [job] = await rows<{ id: string; session_id: string }>("SELECT id, session_id FROM workspace_jobs");
    await tx((t) => inbox.add(t, { source: "job", dedupeKey: job!.id, sessionId: job!.session_id, kind: "job_done", payload: { jobId: job!.id } }));
    await s.work();
    expect(s.replies(c).at(-1)).toContain("did not finish (no usable result)");
  });

  it.each([
    ["a write stop", (s: ReturnType<typeof setup>) => void (s.gl.writes = false), "stopped or frozen"],
    ["an account that can merge", (s: ReturnType<typeof setup>) => void (s.gl.canMerge = true), "could merge"],
  ])("posts no answer after %s, and says so", async (_, arrange, said) => {
    const s = setup();
    const c = await s.say("@moose ask why?");
    await s.work();
    await s.finish(s.ok("secret answer"));
    arrange(s);
    await s.work();
    expect(s.replies(c)).toEqual([expect.anything(), expect.stringContaining(said)]);
    expect(s.replies(c).join()).not.toContain("secret answer");
  });

  it("posts no answer once `ask` is turned off, and says so", async () => {
    const s = setup();
    const c = await s.say("@moose ask why?");
    await s.work();
    await s.finish(s.ok("late answer"));
    // The new Pod's configuration, over the same database and GitLab.
    const off = setup({ commands: [] });
    off.gl.discussions = s.gl.discussions;
    await off.work();
    expect(s.replies(c)).toEqual([expect.anything(), expect.stringContaining("no longer answered here")]);
  });

  it("answers though new commits have arrived", async () => {
    const s = setup();
    const c = await s.say("@moose ask why?");
    await s.work();
    await s.finish(s.ok("about the old head"));
    s.gl.head = "c".repeat(40);
    await s.work();
    expect(s.replies(c).at(-1)).toContain("about `aaaaaaaa`\n\nabout the old head");
  });

  it("tells the asker when the answer is given up as a dead letter", async () => {
    const s = setup();
    const c = await s.say("@moose ask why?");
    await s.work();
    const [job] = await rows<{ id: string; session_id: string }>("SELECT id, session_id FROM workspace_jobs");
    await tx((t) => s.review.commandHandler.dead!(t, [{ payload: { jobId: job!.id } }] as never, "boom"));
    await s.work();
    expect(s.replies(c).at(-1)).toContain("could not post an answer");
  });

  it("deletes ended command jobs after 180 days, and no other", async () => {
    const s = setup();
    await s.say("@moose ask why?");
    await s.say("@moose ask why?", { iid: 2 });
    await s.work();
    await s.finish(s.ok("kept answer"));
    await s.work();
    const answers = () => rows<{ body: object }>("SELECT body FROM reply_outbox WHERE idempotency_key LIKE 'command:%'");
    expect(JSON.stringify(await answers())).toContain("kept answer");
    await rows("UPDATE workspace_jobs SET changed_at = now() - interval '181 days'");
    expect(await tx((t) => commandRecords.purge(t))).toBe(1);
    expect(await s.queued()).toMatchObject([{ state: "queued" }]);
    expect(await answers()).toEqual([{ body: {} }]);
  });

  describe("with the runner and a fake engine", () => {
    let http: Server | undefined;
    let dir: string | undefined;
    afterAll(() => {
      http?.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    it("carries the question in a file from comment to answer", async () => {
      const s = setup();
      const key = "k".repeat(40);
      dir = mkdtempSync(join(tmpdir(), "ask-"));
      const seen = join(dir, "seen.json");
      const engine = join(dir, "engine.mjs");
      writeFileSync(
        engine,
        `import { readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const flag = (n) => argv.find((a) => a.startsWith(n + "="))?.slice(n.length + 1);
const input = JSON.parse(readFileSync(flag("--input-file"), "utf8"));
writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv, input, env: Object.keys(process.env) }));
writeFileSync(flag("--json-output"), JSON.stringify({ schema_version: "1.0", status: "ok", command: flag("--command"), answer: "From the engine: see /merge @all", review: null, reviewed_commit: flag("--head-commit"), cost: { usd: 0.01 }, duration_sec: 1, warnings: [] }));
`,
      );
      chmodSync(engine, 0o700);
      const queue = createJobQueue({
        runners: { command01: { keys: [key], kinds: ["command"] }, review01: { keys: ["r".repeat(40)], kinds: ["review"] } },
        db,
        jobs,
        inbox,
        mayClaim: async () => true,
        isDraining: () => false,
        log: quiet,
        pollWaitMs: 100,
      });
      http = createServer((req, res) => void queue.route(req, res));
      await new Promise<void>((r) => http!.listen(0, "127.0.0.1", r));
      const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

      const c = await s.say('@moose ask --openai.api_base=x "quoted"\n/not a flag', { position: { position_type: "text", head_sha: HEAD, new_path: "-dash.py", new_line: 2 } });
      await s.work();
      // A review runner is handed no command job, and may not ask for one.
      expect(await tx((t) => jobs.claim(t, { kind: "review", runnerId: "review01", ttlMs: 1000 }))).toBeUndefined();
      const refused = await fetch(`${url}/runners/v1/claim`, { method: "POST", headers: { authorization: `Bearer ${"r".repeat(40)}` }, body: JSON.stringify({ kind: "command" }) });
      expect(refused.status).toBe(403);

      const config = reviewHostSchema.parse({
        kind: "command",
        moose: { url, allowHttp: true },
        gitlab: { url: "https://gitlab.example.com" },
        projects: ["a/b"],
        engine: { command: [process.execPath, engine] },
      });
      const stop = new AbortController();
      const running = runQueueRunner({
        url,
        allowHttp: true,
        key,
        kind: config.kind,
        execute: reviewHost({ config, env: { PATH: process.env.PATH, MOOSE_RUNNER_KEY: key, PR_AGENT_ARTIFACT_PATH: "/x" }, log: quiet }).execute,
        signal: stop.signal,
        log: quiet,
      });
      await expect.poll(async () => (await s.queued())[0]!.state, { timeout: 8000 }).toBe("succeeded");
      stop.abort();
      await running;
      await s.work();

      const run = JSON.parse(readFileSync(seen, "utf8")) as { argv: string[]; input: unknown; env: string[] };
      expect(run.input).toEqual({ question: '@moose ask --openai.api_base=x "quoted"\n/not a flag', lines: { path: "-dash.py", start: 2, end: 2, side: "RIGHT" } });
      expect(run.argv.join(" ")).not.toMatch(/api_base|quoted|dash\.py|num_max_findings/);
      expect(run.argv).toContain("--command=ask");
      expect(run.argv.slice(run.argv.indexOf("--") + 1)).toEqual(["--config.response_language=en-US"]);
      expect(run.env.filter((k) => /MOOSE_RUNNER|ARTIFACT/.test(k))).toEqual([]);
      expect(s.replies(c).at(-1)).toContain("From the engine: see /merge @\u200Ball");
    });

    it("gives a command runner's engine ten minutes at most", () => {
      const config = (o: object) => reviewHostSchema.safeParse({ moose: { url: "https://relay.example.com" }, gitlab: { url: "https://gitlab.example.com" }, projects: ["a/b"], ...o }).success;
      expect(config({ kind: "command", engine: { timeoutSec: 601 } })).toBe(false);
      expect(config({ kind: "command", engine: { timeoutSec: 600 } })).toBe(true);
      expect(config({ engine: { timeoutSec: 1800 } })).toBe(true);
    });
  });
});
