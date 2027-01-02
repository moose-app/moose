import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { gitlabSchema } from "../src/config/gitlab.js";
import { loadConfig } from "../src/config/index.js";
import { Database } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { createGitlabEntry, GITLAB_EVENT, WEBHOOK_PATH } from "../src/entries/gitlab.js";
import { parseMention } from "../src/entries/gitlab-mention.js";
import { createPortServer, type PortServer } from "../src/entries/http.js";
import { InboxWorker, PgInbox } from "../src/inbox/index.js";
import { GitlabApi, type GitlabDiscussion } from "../src/integrations/gitlab.js";
import { replyDelivery } from "../src/replies/delivery.js";
import { gitlabReplySender, inert, marker } from "../src/replies/gitlab.js";
import { SendError } from "../src/replies/sender.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { PgSessions } from "../src/sessions/pg.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const BASE = "https://gitlab.example.com";
const SECRET = "s".repeat(32);
const BOT = { id: 1, username: "moose" };
const DEV = { id: 2, username: "dev" };
const GUEST = { id: 3, username: "guest" };
const OUTSIDER = { id: 4, username: "outsider" };
const LEVELS: Record<number, number> = { [DEV.id]: 30, [GUEST.id]: 10 };

/** The part of GitLab the entry calls, for one project with merge request !7. */
function fakeGitlab() {
  const discussions: GitlabDiscussion[] = [];
  const posted: { url: string; body: string }[] = [];
  let next = 100;
  let status = 200;
  /** Merge requests whose discussions fail, and users whose membership does. */
  const broken = { mrs: [] as number[], users: [] as number[], status: 500 };
  let calls = 0;

  const comment = (author: typeof BOT, body: string, o: { system?: boolean; agoMs?: number; discussion?: string } = {}) => {
    const note = { id: next++, body, system: o.system ?? false, author, created_at: new Date(Date.now() - (o.agoMs ?? 0)).toISOString() };
    const existing = discussions.find((d) => d.id === o.discussion);
    if (existing) existing.notes.push(note);
    else discussions.push({ id: `d${note.id}`, notes: [note] });
    return note;
  };

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    expect((init?.headers as Record<string, string>)["private-token"]).toBe("tok");
    expect(init?.redirect).toBe("error");
    calls++;
    if (status !== 200) return new Response("{}", { status, headers: status === 429 ? { "retry-after": "7" } : {} });
    const path = url.pathname.replace("/api/v4", "");
    if (path === "/user") return Response.json(BOT);
    const member = /^\/projects\/group%2Fproject\/members\/all\/(\d+)$/.exec(path);
    if (member) {
      if (broken.users.includes(Number(member[1]))) return new Response("{}", { status: 500 });
      const level = LEVELS[Number(member[1])];
      return level ? Response.json({ state: "active", access_level: level }) : new Response("{}", { status: 404 });
    }
    if (path === "/projects/group%2Fproject/merge_requests") return Response.json([...new Set([...broken.mrs, 7])].map((iid) => ({ iid })));
    if (broken.mrs.some((iid) => path.startsWith(`/projects/group%2Fproject/merge_requests/${iid}/`))) return new Response("{}", { status: broken.status });
    const mr = /^\/projects\/group%2Fproject\/merge_requests\/7(\/discussions(?:\/(\w+))?(\/notes)?|\/notes)$/.exec(path);
    if (!mr) return new Response("{}", { status: 404 });
    if (init?.method === "POST") {
      const { body } = JSON.parse(String(init.body)) as { body: string };
      posted.push({ url: path, body });
      return Response.json(comment(BOT, body, { discussion: mr[2] }), { status: 201 });
    }
    // One discussion per page, to go through the paging.
    const page = Number(url.searchParams.get("page"));
    return Response.json(discussions.slice(page - 1, page), { headers: { "x-next-page": page < discussions.length ? String(page + 1) : "" } });
  };

  return { api: new GitlabApi({ baseUrl: BASE, token: "tok", fetch }), discussions, posted, comment, broken, calls: () => calls, fail: (s: number) => (status = s) };
}

const hook = (note: { id: number; body: string }, user: { id: number }, o: { project?: string; type?: string } = {}) => ({
  object_kind: "note",
  user,
  project: { path_with_namespace: o.project ?? "group/project" },
  merge_request: { iid: 7 },
  object_attributes: { id: note.id, note: note.body, noteable_type: o.type ?? "MergeRequest", system: false, action: "create" },
});

describe("mentions", () => {
  it.each([
    ["@moose review", "review"],
    ["please @Moose, review this", "review"],
    ["@moose why does this retry?", "question"],
    ["thanks @moose.", "question"],
    ["@moose what do you think? @moose review", "review"],
    ["@moose-bot review", undefined],
    ["@moose.dev review", undefined],
    ["mail a@moose review", undefined],
    ["> @moose review", undefined],
    ["run `@moose review`", undefined],
    ["```\n@moose review\n```", undefined],
    ["```\n@moose review", undefined],
    [">>>\n@moose review\n>>>\nok", undefined],
    ["<!-- @moose review -->", undefined],
    ["<!--\n\n@moose review\n-->", undefined],
    ["<!--\n@moose review", undefined],
    ["text <!-- @moose review --> text", undefined],
    // A literal `<!--` in code or mid-sentence is no comment.
    ["why is `<!--` not escaped here? @moose review", "review"],
    ["```\n<!--\n```\n@moose review", "review"],
    ["we print <!-- here\n\n@moose review", "review"],
    ["<!-- `x --> @moose review", undefined],
    ["<!-- `x -->\n@moose review", "review"],
    ["``@moose review``", undefined],
    ["`` a ` @moose review ``", undefined],
    ["`a\n@moose review\nb`", undefined],
    ["a ` alone\n\n@moose review `", "review"],
    ["```@moose review```", undefined],
    ["  ```\n  @moose review\n  ```", undefined],
    ["- item\n\n      ```\n      @moose review\n      ```", undefined],
    ["- ```\n  @moose review\n  ```", undefined],
    ["````\n```\n@moose review\n````", undefined],
    ["```\ncode\n```\n@moose review", "review"],
    ["text\n\n    @moose review", undefined],
    ["    @moose review", undefined],
    ["text\n    @moose review", "review"],
    ["- item\n\n    @moose review", "review"],
    ["> quoted\r@moose review", undefined],
    ["> quoted\r\r@moose review", "review"],
    ["> quoted\r\n\r\n@moose review", "review"],
    ["> quoted\u2028@moose review", undefined],
    // A block comment is an HTML block, to the end of its closing line.
    ["<!--\n```\n``` -->\n\n@moose review", "review"],
    ["<!--\n> old --> @moose review", undefined],
    ["<!--\n> old -->\n@moose review", "review"],
    // A stray backtick pairs with none in another block, and an escaped one opens nothing.
    ["- fix the ` key\n- @moose review `bar`", "review"],
    ["# the ` key\n@moose review `bar`", "review"],
    ["| ` |\n|---|\n| @moose review `bar` |", "review"],
    // Without a delimiter row it is one paragraph, and the backticks pair.
    ["| ` |\n| @moose review `bar` |", undefined],
    ["\\` @moose review `", "review"],
    ["\\\\`@moose review`", undefined],
    ["\\```@moose review``", undefined],
    ["`a\\` @moose review", "review"],
    // A list item's fence closes at its content column, and ends with the item.
    ["10. ```\n    code\n    ```\n\n@moose review", "review"],
    ["- ```\n  code\n\n@moose review", "review"],
    ["- item\n\n  ```\n@moose review", "review"],
    ["- ```\n\n  @moose review", undefined],
    // Indented code needs no blank line where no paragraph is open.
    ["```\nx\n```\n    @moose review", undefined],
    ["# title\n    @moose review", undefined],
    ["<!-- x -->\n    @moose review", undefined],
    // HTML elements around code or quoted text.
    ["<pre>\n@moose review\n</pre>", undefined],
    ["Type <code>@moose review</code> to try.", undefined],
    ["<blockquote>\n@moose review\n</blockquote>", undefined],
    ["<BlockQuote cite=x>\n\n@moose review\n\n</BlockQuote>", undefined],
    ["<pre><code>x</code>\n@moose review\n</pre>", undefined],
    ["<pre>\n@moose review", undefined],
    ["<pre>x</pre>\n@moose review", "review"],
    ["use `<pre>` here, @moose review", "review"],
    // Indented code in a list item.
    ["- step\n\n        @moose review", undefined],
    ["10. step\n\n       @moose review", "review"],
    ["- a\n  - b\n\n  c\n\n      @moose review", undefined],
    ["-      @moose review", undefined],
    ["-\tstep\n\n        @moose review", undefined],
    ["- ```\n  x\ny\n\n    @moose review", undefined],
    ["- step\n\n@moose review", "review"],
    // A quote's lazy continuation.
    ["> someone wrote\n@moose review", undefined],
    ["> a\nb\n    @moose review", undefined],
    ["- > a\n@moose review", undefined],
    ["> a\n<pre>\n\n@moose review\n</pre>", undefined],
    ["> a\n>>>\n\n@moose review", "review"],
    ["> a\n\n@moose review", "review"],
    ["> a\n- @moose review", "review"],
    ["> a\n# h\n@moose review", "review"],
    // A quote with no open paragraph is not continued.
    ["> a\n>\n@moose review", "review"],
    ["> ```\n> code\n> ```\n@moose why does this fail?", "question"],
    ["text\n    > x\n@moose review", "review"],
    ["> a\n```\nx\n```\n@moose review", "review"],
    ["> a\n<!-- c -->\n@moose review", "review"],
    ["> their claim\n---\n@moose review", "review"],
    ["1. > quote\n2. @moose review", "review"],
    ["> a\n2. @moose review", "review"],
    // Blocks that end a list leave indented code after them.
    ["- item\n```\nx\n```\n\n    @moose review", undefined],
    ["* * *\n\n    @moose review", undefined],
    [">>>\nq\n>>>\n    @moose review", undefined],
    // Not a tag.
    ["Why is i<q wrong here? @moose", "question"],
    ["Does \\<pre> get stripped? @moose review", "review"],
    // HTML blocks are the parser's, whatever Markdown they hold.
    ["a ` b\n<pre>\nx ` y\n@moose review\n</pre>", undefined],
    ["<pre>\n> npm test\nfailed</pre>\n\n@moose review", "review"],
    ["<div>\n@moose review\n</div>", undefined],
    ["<details>\n<summary>log</summary>\n\n@moose review\n</details>", "review"],
    ["<!-- <pre> -->\n\n@moose review", "review"],
    ['<a title="@moose review">x</a>', undefined],
    ['[x](http://example.com "@moose review")', undefined],
    ["![@moose review](x.png)", undefined],
    ["$$\n@moose review\n$$", undefined],
    ["- >>>\n  a\n\n@moose review", "review"],
    ["**@moose** review", "review"],
    // An indented marker closes nothing.
    [">>>\nexample:\n\n    >>>\n@moose review\n>>>", undefined],
    // Longer quote markers.
    [">>>>\n@moose review\n>>>>", undefined],
    [">>>>\n>>>\n@moose review\n>>>>", undefined],
    [">>>>\nq\n>>>>\n@moose review", "review"],
    // An unpaired `$$` is text.
    ["$$\n\n@moose review", "review"],
    // A lone tag starts an HTML block up to the next blank line, which is not read.
    ['<img src="a.png" width="300">\n@moose review', undefined],
    ["<br>\n@moose review", undefined],
    ["<br>\n\n@moose review", "review"],
    // Deep lists don't end the reading.
    [`${Array.from({ length: 12 }, (_, i) => `${"  ".repeat(i)}- a`).join("\n")}\n\n@moose review`, "review"],
    ["<!--\nx\n-->\n    @moose review", undefined],
  ])("%j -> %s", (text, want) => {
    expect(parseMention(text, "moose")).toBe(want);
  });

  it.each([
    ["\n", "\n"],
    ["\r", "\r"],
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
    ["spaces", " "],
    ["a backtick run", "`"],
    ["backtick pairs", "` `` "],
    ["unclosed comments", "a <!--"],
    ["comment ends", "-->"],
    ["quotes", "> "],
    ["fences", "```\n"],
    ["multiline quotes", ">>>\n"],
    ["list items", "- "],
    ["mentions", "@moose "],
    ["HTML tags", "<pre></q>"],
    ["unfinished HTML tags", "<code "],
    ["nested list items", "- a\n  - b\n\n"],
    ["tabs", "\t"],
    ["headings", "# `\n"],
    ["table rows", "| `\n"],
    ["list fences", "- ```\n"],
    ["backslashes", "\\"],
    ["escaped backticks", "\\`"],
    ["backslash runs before backticks", "\\\\\\`` "],
    ["unclosed processing instructions", "<?"],
    ["unclosed CDATA", "<![CDATA["],
    ["unclosed declarations", "<!A"],
    ["brackets", "["],
    ["image openers", "!["],
    ["unclosed links", "[a]("],
    ["quote markers", ">"],
    ["math markers in list items", "- $$\n"],
  ])("reads and defuses a hostile megabyte of %s quickly", (_, filler) => {
    const text = `@moose${filler.repeat(1_000_000 / filler.length)}x`;
    const started = Date.now();
    parseMention(text, "moose");
    inert(text);
    // Quadratic parsing takes minutes; the slack is for a loaded test run.
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("reads a rating followed by a megabyte of spaces quickly", () => {
    const started = Date.now();
    expect(parseMention(`@moose useful${" ".repeat(1_000_000)}x`, "moose")).toBe("question");
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it.each(["`", "~"])("reads a fence of a megabyte of %s before U+2028 quickly", (c) => {
    const started = Date.now();
    parseMention(`${c.repeat(1_000_000)}\u2028x`, "moose");
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("leaves nothing GitLab would act on in a comment", () => {
    expect(inert("/merge\n  /approve\n@all see a/b and x@example.com")).toBe("\\/merge\n  \\/approve\n@\u200Ball see a/b and x@example.com");
    expect(inert("a\r/merge\u2028\t/close")).toBe("a\r\\/merge\u2028\t\\/close");
    expect(inert("see `@all for details")).toBe("see `@\u200Ball for details");
    expect(inert("_@all_")).toBe("_@\u200Ball_");
  });
});

describe("gitlab config", () => {
  const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "x", DATABASE_URL: "postgres://x", GITLAB_TOKEN: "t", GITLAB_WEBHOOK_SECRET: SECRET };
  const load = (yaml: string, e: Record<string, string> = env) => loadConfig({ ...e, MOOSE_CONFIG: "c" }, () => yaml);
  const gitlab = `gitlab: { baseUrl: "${BASE}/", projects: [group/project] }\n`;
  const database = "database: { urlFromEnv: DATABASE_URL }\n";

  it("is off unless configured", () => {
    expect(load("{}", { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "x" }).gitlab).toBeUndefined();
  });
  it("needs the database, https, projects and a long secret", () => {
    expect(load(database + gitlab).gitlab).toMatchObject({ baseUrl: BASE, minAccessLevel: "developer", port: 3003 });
    expect(() => load(gitlab)).toThrow(/needs database/);
    expect(() => load(database + gitlab, { ...env, GITLAB_WEBHOOK_SECRET: "short" })).toThrow(/32 characters/);
    expect(() => load(database + gitlab.replace("https", "http"))).toThrow();
    expect(() => load(database + gitlab.replace("group/project", ""))).toThrow();
    expect(() => load(database + gitlab.replace("] }", "], port: 3000 }"))).toThrow(/other ports/);
  });
});

const admin = process.env.MOOSE_TEST_DATABASE_URL;

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

describe.skipIf(!admin)("gitlab entry", () => {
  const name = `t_gitlab_${randomBytes(6).toString("hex")}`;
  const cfg = gitlabSchema.parse({ baseUrl: BASE, projects: ["group/project"] });
  const inbox = new PgInbox();
  const outbox = new PgReplyOutbox();
  const sessions = new PgSessions();
  let db: Database;
  let url: string;
  let port: PortServer;
  let at: string;
  let gitlab: ReturnType<typeof fakeGitlab>;
  let entry: ReturnType<typeof createGitlabEntry>;

  async function sql(to: string, text: string) {
    const c = new pg.Client({ connectionString: to });
    await c.connect();
    try {
      return await c.query(text);
    } finally {
      await c.end();
    }
  }
  const events = async () => (await sql(url, "SELECT payload, state FROM inbox_events ORDER BY seq")).rows;

  beforeAll(async () => {
    await sql(admin!, `CREATE DATABASE ${name}`);
    const u = new URL(admin!);
    u.pathname = `/${name}`;
    url = u.href;
    await migrate({ url, log: quiet });
    db = new Database({ url, poolSize: 5, queryTimeoutMs: 2000, log: quiet });
    port = createPortServer({ routes: { "/gitlab/": (req, res) => entry.route(req, res) }, log: quiet, name: "gitlab" });
    await port.listen(0, "127.0.0.1");
    at = `http://127.0.0.1:${(port.server.address() as AddressInfo).port}${WEBHOOK_PATH}`;
  });
  beforeEach(async () => {
    await sql(url, "TRUNCATE inbox_events, session_leases, reply_outbox, gitlab_reconcile, sessions CASCADE");
    gitlab = fakeGitlab();
    entry = createGitlabEntry({ cfg, secret: SECRET, api: gitlab.api, db, inbox, sessions, outbox, log: quiet });
  });
  afterAll(async () => {
    await port.close(0);
    await db.close();
    await sql(admin!, `DROP DATABASE ${name} WITH (FORCE)`);
  });

  const send = async (body: unknown, token: string | undefined = SECRET) =>
    (await fetch(at, { method: "POST", headers: { ...(token !== undefined && { "x-gitlab-token": token }) }, body: JSON.stringify(body) })).status;

  /** A worker with the entry's retries, each after `ms`. */
  function retrying(ms: number) {
    const worker = new InboxWorker({ db, inbox, holder: "w", log: quiet, settleMs: 0, concurrency: 1, pollMs: 10 });
    worker.handle(GITLAB_EVENT, { ...entry.handler, ...(entry.handler.backoffMs && { backoffMs: entry.handler.backoffMs.map(() => ms) }) });
    worker.start();
    return worker;
  }
  const replies = async () => (await sql(url, "SELECT idempotency_key FROM reply_outbox")).rows.length;

  it("stores a webhook's comment in the flow of Moose's record of the merge request, else in its own", async () => {
    const id = randomUUID();
    let record: string | undefined = id;
    entry = createGitlabEntry({
      cfg,
      secret: SECRET,
      api: gitlab.api,
      db,
      inbox,
      sessions,
      outbox,
      log: quiet,
      recordFlow: async (_tx, project, iid) => (project === "group/project" && iid === 7 ? record : undefined),
    });
    await send(hook(gitlab.comment(DEV, "@moose review"), DEV));
    record = undefined;
    await send(hook(gitlab.comment(DEV, "@moose review"), DEV));
    const rows = (await sql(url, "SELECT id, flow_id FROM inbox_events ORDER BY seq")).rows;
    expect(rows.map((r: { flow_id: string }) => r.flow_id)).toEqual([id, rows[1].id]);
  });

  it("keeps a comment through more failures than the inbox's usual three retries", async () => {
    await send(hook(gitlab.comment(DEV, "@moose review"), DEV));
    gitlab.fail(502);
    const worker = retrying(50);
    await expect.poll(async () => (await sql(url, "SELECT attempts FROM inbox_events")).rows[0].attempts, { timeout: 5000, interval: 10 }).toBeGreaterThanOrEqual(5);
    gitlab.fail(200);
    await expect.poll(replies, { timeout: 5000 }).toBe(1);
    await worker.drain(1000);
  });

  it("waits as long as GitLab's Retry-After asks", async () => {
    await send(hook(gitlab.comment(DEV, "@moose review"), DEV));
    gitlab.fail(429); // retry-after: 7
    const worker = retrying(20);
    const first = async () => (await sql(url, "SELECT attempts, extract(epoch FROM not_before - now())::float8 AS s FROM inbox_events")).rows[0];
    await expect.poll(async () => (await first()).s, { timeout: 5000, interval: 10 }).not.toBeNull();
    const { attempts, s } = await first();
    expect(attempts).toBe(1);
    expect(s).toBeGreaterThan(5);
    await worker.drain(1000);
  });

  it("answers the others while one comment keeps failing, then gives that one up with a count", async () => {
    await send(hook(gitlab.comment(GUEST, "@moose review"), GUEST));
    await send(hook(gitlab.comment(DEV, "@moose review"), DEV));
    gitlab.broken.users.push(GUEST.id);
    const worker = retrying(20);
    await expect.poll(replies, { timeout: 5000 }).toBe(1);
    await expect.poll(async () => (await events()).map((e) => e.state), { timeout: 5000 }).toEqual(["dead", "done"]);
    await worker.drain(1000);
    expect(entry.render()).toContain("moose_gitlab_dead_total 1");
  });

  it("gives up at once what GitLab forbids", async () => {
    await send(hook(gitlab.comment(DEV, "@moose review"), DEV));
    gitlab.fail(403);
    const worker = retrying(20);
    await expect.poll(async () => (await events())[0]!.state, { timeout: 5000 }).toBe("dead");
    expect((await sql(url, "SELECT attempts FROM inbox_events")).rows[0].attempts).toBe(1);
    await worker.drain(1000);
  });

  it("asks a rate-limiting GitLab no more, for the notes or merge requests left", async () => {
    for (let i = 0; i < 3; i++) await send(hook(gitlab.comment(DEV, "@moose review"), DEV));
    gitlab.fail(429);
    const before = gitlab.calls();
    const worker = retrying(60_000);
    await expect.poll(async () => (await sql(url, "SELECT count(*)::int AS n FROM inbox_events WHERE not_before IS NOT NULL")).rows[0].n).toBe(3);
    await worker.drain(1000);
    expect(gitlab.calls() - before).toBe(1);
    gitlab.fail(200);
    gitlab.broken.mrs.push(12, 13);
    gitlab.broken.status = 429;
    const then = gitlab.calls();
    await entry.reconcile();
    // The list of merge requests, then the first one's discussions.
    expect(gitlab.calls() - then).toBe(2);
  });

  it("comes back to what a failed first pass could not read", async () => {
    const missed = gitlab.comment(DEV, "@moose review", { agoMs: 9 * 60_000 });
    gitlab.broken.mrs.push(7);
    await entry.reconcile();
    gitlab.broken.mrs.length = 0;
    await entry.reconcile(Date.now() + 5 * 60_000);
    expect((await events()).map((e) => e.payload.noteId)).toEqual([missed.id]);
  });

  it("reads the merge requests after one that fails", async () => {
    gitlab.broken.mrs.push(12);
    const missed = gitlab.comment(DEV, "@moose review", { agoMs: 5 * 60_000 });
    await entry.reconcile();
    expect((await events()).map((e) => e.payload.noteId)).toEqual([missed.id]);
    expect(entry.render()).toContain("moose_gitlab_reconcile_failures_total 1");
    // Held at the first pass's start, not moved to its end.
    const held = (await sql(url, "SELECT extract(epoch FROM now() - reconciled_at)::float8 AS age FROM gitlab_reconcile")).rows[0].age;
    expect(held).toBeGreaterThan(9 * 60);
  });

  /** Runs what is queued, then delivers the replies. */
  async function work() {
    const worker = new InboxWorker({ db, inbox, holder: "w", log: quiet, settleMs: 0, concurrency: 1, pollMs: 10 });
    worker.handle(GITLAB_EVENT, entry.handler);
    worker.start();
    await expect.poll(async () => (await events()).every((e) => e.state === "done")).toBe(true);
    await worker.drain(1000);
    const delivery = replyDelivery({ db, outbox, sessions, holder: "w", log: quiet, senders: { gitlab: gitlabReplySender(gitlab.api, BASE) }, laneGapMs: 0 });
    await (
      await delivery.tick()
    ).done;
  }

  it("is wired up by the server, on its own port", async () => {
    const config = join(mkdtempSync(join(tmpdir(), "gitlab-")), "config.yaml");
    const listen = await freePort();
    writeFileSync(config, `slack: { port: ${await freePort()} }\ndatabase: { urlFromEnv: DATABASE_URL }\ngitlab: { baseUrl: "https://gitlab.invalid", projects: [group/project], port: ${listen} }`);
    const env = { PATH: process.env.PATH, MOOSE_CONFIG: config, SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", DATABASE_URL: url, GITLAB_TOKEN: "t", GITLAB_WEBHOOK_SECRET: SECRET };
    const server = spawn(process.execPath, ["--import", "tsx", "--import", "./test/fixtures/slack-stub.mjs", "src/index.ts"], { env, stdio: "ignore" });
    try {
      const post = (token: string) =>
        fetch(`http://127.0.0.1:${listen}${WEBHOOK_PATH}`, { method: "POST", headers: { "x-gitlab-token": token }, body: "{}" }).then(
          (r) => r.status,
          () => 0,
        );
      await expect.poll(() => post("x".repeat(32)), { timeout: 30_000, interval: 100 }).toBe(401);
      expect(await post(SECRET)).toBe(200);
    } finally {
      server.kill("SIGKILL");
    }
  }, 40_000);

  it("answers a member's command in its discussion, once however often the webhook comes", async () => {
    const note = gitlab.comment(DEV, "@moose review");
    for (let i = 0; i < 3; i++) expect(await send(hook(note, DEV))).toBe(200);
    await work();
    expect(await send(hook(note, DEV))).toBe(200);
    await work();
    expect(gitlab.posted).toHaveLength(1);
    expect(gitlab.posted[0]!.url).toBe(`/projects/group%2Fproject/merge_requests/7/discussions/d${note.id}/notes`);
    expect(gitlab.posted[0]!.body).toContain("Code review is not available yet");
    const session = await db.transaction((tx) => sessions.find(tx, "gitlab:gitlab.example.com:group/project:mr:7"));
    expect(await db.transaction((tx) => outbox.list(tx, session!))).toMatchObject([{ state: "sent", target: { iid: 7 } }]);
    // The webhook's body is not stored.
    expect((await events())[0]!.payload).toEqual({ project: "group/project", iid: 7, noteId: note.id });
  });

  it("refuses a wrong or missing secret with 401 and stores nothing", async () => {
    const note = gitlab.comment(DEV, "@moose review");
    expect(await send(hook(note, DEV), "x".repeat(32))).toBe(401);
    expect(await send(hook(note, DEV), "")).toBe(401);
    expect((await fetch(at, { method: "POST", body: "{}" })).status).toBe(401);
    expect(await events()).toEqual([]);
  });

  it("stores nothing for another project, its own comments, issues or comments without a mention", async () => {
    const note = gitlab.comment(DEV, "@moose review");
    expect(await send(hook(note, DEV, { project: "group/other" }))).toBe(200);
    expect(await send(hook(note, BOT))).toBe(200);
    expect(await send(hook(note, DEV, { type: "Issue" }))).toBe(200);
    expect(await send(hook({ id: 999, body: "looks good" }, DEV))).toBe(200);
    expect(await send({ object_kind: "merge_request" })).toBe(200);
    expect(await send(null)).toBe(200);
    expect(await events()).toEqual([]);
  });

  it("does not answer those without permission", async () => {
    for (const user of [GUEST, OUTSIDER]) expect(await send(hook(gitlab.comment(user, "@moose review"), user))).toBe(200);
    await work();
    expect(gitlab.posted).toEqual([]);
    expect(entry.render()).toContain("moose_gitlab_denied_total 2");
    const session = await db.transaction((tx) => sessions.find(tx, "gitlab:gitlab.example.com:group/project:mr:7"));
    const skip = { state: "skipped", skip: "the author has no permission in the project" };
    expect(await db.transaction((tx) => outbox.list(tx, session!))).toMatchObject([skip, skip]);
  });

  it("records a refusal once per user, and a given-up comment without taking its reply's place", async () => {
    for (let i = 0; i < 2; i++) await send(hook(gitlab.comment(GUEST, "@moose review"), GUEST));
    await work();
    const note = gitlab.comment(DEV, "@moose review");
    await send(hook(note, DEV));
    const [event] = (await events()).slice(-1);
    const session = (await db.transaction((tx) => sessions.find(tx, "gitlab:gitlab.example.com:group/project:mr:7")))!;
    const rows = () => db.transaction((tx) => outbox.list(tx, session));
    await db.transaction((tx) => entry.handler.dead!(tx, [{ ...event!, sessionId: session }] as never, "GitLab: HTTP 500"));
    expect((await rows()).map((r) => r.skip)).toEqual(["the author has no permission in the project", "gave up on the comment"]);
    // As a revived event runs.
    await work();
    expect((await rows()).map((r) => r.state)).toEqual(["skipped", "skipped", "sent"]);
    expect(gitlab.posted).toHaveLength(1);
  });

  it("acts on GitLab's author and text, not the webhook's", async () => {
    const theirs = gitlab.comment(OUTSIDER, "@moose review");
    const plain = gitlab.comment(DEV, "no mention here");
    await send(hook(theirs, DEV));
    await send(hook({ id: plain.id, body: "@moose review" }, DEV));
    await send(hook({ id: 4242, body: "@moose review" }, DEV));
    await work();
    expect(gitlab.posted).toEqual([]);
  });

  it("answers a question in Chinese when asked in Chinese", async () => {
    await send(hook(gitlab.comment(DEV, "@moose 这里为什么要重试？"), DEV));
    await work();
    expect(gitlab.posted[0]!.body).toContain("暂时还不能回答");
  });

  it("finds by reconciliation the comments whose webhook never came", async () => {
    const missed = gitlab.comment(DEV, "@moose review", { agoMs: 9 * 60_000 });
    gitlab.comment(DEV, "@moose review", { agoMs: 3 * 3_600_000 }); // before the first pass's window
    gitlab.comment(DEV, "@moose review"); // its webhook may still be on the way
    gitlab.comment(BOT, "@moose review", { agoMs: 5 * 60_000 });
    gitlab.comment(DEV, "@moose review", { agoMs: 5 * 60_000, system: true });
    await entry.reconcile();
    await entry.reconcile();
    expect((await events()).map((e) => e.payload.noteId)).toEqual([missed.id]);
    expect(entry.render()).toContain('moose_gitlab_events_total{via="reconcile"} 1');
    // The late webhook of a reconciled comment changes nothing.
    await send(hook(missed, DEV));
    await work();
    expect(gitlab.posted).toHaveLength(1);
  });

  it("reads back to the last good pass after an outage, but not past a day", async () => {
    await sql(url, "INSERT INTO gitlab_reconcile VALUES ('gitlab.example.com:group/project', now() - interval '3 days')");
    const within = gitlab.comment(DEV, "@moose review", { agoMs: 20 * 3_600_000 });
    gitlab.comment(DEV, "@moose review", { agoMs: 30 * 3_600_000 });
    gitlab.fail(502);
    await entry.reconcile();
    expect(entry.render()).toContain("moose_gitlab_reconcile_failures_total 1");
    gitlab.fail(200);
    await entry.reconcile();
    expect((await events()).map((e) => e.payload.noteId)).toEqual([within.id]);
  });

  it("answers 503 while GitLab cannot say who the bot is", async () => {
    gitlab.fail(500);
    expect(await send(hook({ id: 5, body: "@moose review" }, DEV))).toBe(503);
    gitlab.fail(200);
    expect(await send(hook(gitlab.comment(DEV, "@moose review"), DEV))).toBe(200);
  });

  it("finds its own earlier reply by the marker, not another's copy of it", async () => {
    const sender = gitlabReplySender(gitlab.api, BASE);
    const reply = { idempotencyKey: "k", target: { kind: "gitlab", project: "group/project", iid: 7 }, body: { text: "/merge" } } as never;
    gitlab.comment(DEV, `copied ${marker("k")}`);
    expect(await sender.find(reply)).toBeUndefined();
    const receipt = await sender.send(reply);
    expect(gitlab.posted[0]).toMatchObject({ url: "/projects/group%2Fproject/merge_requests/7/notes", body: `\\/merge\n\n${marker("k")}` });
    expect(await sender.find(reply)).toEqual(receipt);
    for (const [status, outcome] of [
      [429, "rate_limited"],
      [403, "rejected"],
      [401, "retry"],
      [502, "unsure"],
    ] as const) {
      gitlab.fail(status);
      await expect(sender.send(reply)).rejects.toSatisfy((e) => e instanceof SendError && e.outcome === outcome);
    }
  });
});
