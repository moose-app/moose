import { randomBytes } from "node:crypto";
import pg from "pg";
import type { Logger } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { PgIncidentRecords } from "../src/incident-record/store.js";
import type { SlackReader } from "../src/integrations/slack.js";
import { Router } from "../src/router/index.js";
import { buildRoutes } from "../src/router/registry.js";
import { DEFAULT_TRIGGERS, sessionRoute, trigger } from "../src/router/routes.js";
import { SessionCommands, threadOf } from "../src/sessions/commands.js";
import { SessionLog } from "../src/sessions/log.js";
import { PgSessions } from "../src/sessions/pg.js";
import { membersOf, Places } from "../src/sessions/places.js";
import type { Audience } from "../src/sessions/visibility.js";
import type { Tx } from "../src/store/index.js";
import { sessionKey } from "../src/store/sessions.js";
import { PgTasks } from "../src/tasks/store.js";
import type { Task } from "../src/task.js";

// MOOSE_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const cfg = { identity: { admins: ["UADMIN"], emailDomains: [] }, writeControls: { sre: ["USRE"] } };

const link = (channel: string, ts: string) => `<https://acme.slack.com/archives/${channel}/p${ts.replace(".", "")}>`;
const A = { channel: "CPUBLIC", ts: "1700000000.000001" };
const B = { channel: "COTHER", ts: "1700000000.000002" };
const SECRET = { channel: "CPRIVATE", ts: "1700000000.000003" };

it("reads the thread of a message link", () => {
  expect(threadOf("https://acme.slack.com/archives/C1/p1700000000123456")).toEqual({ channel: "C1", ts: "1700000000.123456" });
  expect(threadOf("https://acme.slack.com/archives/C1/p1700000009000000?thread_ts=1700000000.123456&amp;cid=C1")).toEqual({ channel: "C1", ts: "1700000000.123456" });
  expect(threadOf("https://example.com/archives/C1/p1700000000123456")).toBeUndefined();
});

it("is registered among the routes", async () => {
  const seen: string[] = [];
  const notifier = { reply: async (_t: unknown, text: string) => void seen.push(text), react: async () => {} };
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;
  const routes = buildRoutes({ cfg: { routes: {} }, skills: [], context: () => undefined, notifier, log, session: () => ({ run: async (t) => `ran ${t.text}` }) });
  await new Router({ botName: "bot", notifier, log, routes }).handle({ id: "e", source: "slack", actor: { id: "U1" }, text: "session undo", dm: true, reply: { kind: "slack", channel: "D1" } });
  expect(seen).toEqual(["ran session undo"]);
});

it("routes its commands only, never by the model's choice", () => {
  const matches = (text: string) => DEFAULT_TRIGGERS.session!.some((t) => trigger(t).test(text));
  for (const text of ["session merge", `session merge ${link(A.channel, A.ts)} confirm`, "session undo", "session delete.", "session delete confirm"]) expect(matches(text), text).toBe(true);
  for (const text of ["session merge is broken, why?", "session delete fails in prod", "why did my session time out?"]) expect(matches(text), text).toBe(false);
  const context = { channel: "C1", dm: false, user: "U1", messages: [], files: 0, triageChannel: false, boundTriage: false, alertRoot: false };
  const notifier = { reply: async () => {}, react: async () => {} };
  expect(sessionRoute(() => undefined, notifier).available(context)).toBe(false);
  expect(sessionRoute(() => ({ run: async () => "" }), notifier).offered!(context)).toBe(false);
});

describe.skipIf(!admin)("session commands on PostgreSQL", () => {
  const name = `t_${randomBytes(6).toString("hex")}`;
  const sessions = new PgSessions();
  const tasks = new PgTasks({} as ConstructorParameters<typeof PgTasks>[0]);
  let db: Database;
  let commands: SessionCommands;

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
    db = new Database({ url: url.href, poolSize: 4, queryTimeoutMs: 5000, log: quiet, migrationsDir: MIGRATIONS_DIR });
    commands = new SessionCommands({ db, tasks, cfg, log: quiet });
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  beforeEach(async () => void (await tx((t) => pgTx(t).query("TRUNCATE sessions, session_keys, session_entries, session_merges, session_erasures, tasks, incident_records, code_changes CASCADE"))));

  let events = 0;
  const slack = {
    userIdentity: async (id: string) => ({ bot: false, deleted: false, guest: id === "UGUEST", stranger: false }),
    botWorkspace: async () => ({ teamId: "T1" }),
    channel: async (id: string) => ({ id, name: id, kind: id === "CPRIVATE" ? "private" : "public" }),
    permalink: async () => "https://acme.slack.com/x",
  } as unknown as SlackReader;
  const send = (text: string, at = A, user = "U1", more: Partial<Task> = {}) =>
    commands.run({ id: `e${++events}`, source: "slack", actor: { id: user }, text, reply: { kind: "slack", channel: at.channel, threadTs: at.ts }, thread: { ts: at.ts }, ...more }, slack);
  const key = (at: typeof A) => sessionKey.slack("T1", at.channel, at.ts);
  const sessionOf = (at: typeof A) => tx((t) => sessions.find(t, key(at)));
  const session = (at: typeof A) => tx(async (t) => (await sessions.resolve(t, key(at))).sessionId);
  const say = (sessionId: string, visibility: Audience) => tx((t) => sessions.append(t, { sessionId, kind: "message", body: "TOPSECRET", visibility }));
  const merge = `session merge ${link(B.channel, B.ts)}`;

  it("merges only on confirmation, and undoes for its confirmer or an admin", async () => {
    expect(await send(merge)).toContain("To go ahead");
    expect(await sessionOf(A)).toBeUndefined();
    expect(await send(`${merge} confirm`)).toContain("Merged");
    expect(await sessionOf(A)).toBe(await sessionOf(B));
    expect(await send(merge)).toContain("already");
    expect(await send("session undo", B, "U2")).toContain("Only whoever confirmed");
    // From either thread.
    expect(await send("session undo", B)).toContain("Undone");
    expect(await sessionOf(A)).not.toBe(await sessionOf(B));
    expect(await send("session undo")).toContain("no merge");
    await send(`${merge} confirm`);
    expect(await send("session undo", A, "UADMIN")).toContain("Undone");
    const { rows } = await tx((t) => pgTx(t).query("SELECT confirmed_by, undone_by FROM session_merges ORDER BY merged_at"));
    expect(rows).toEqual([
      { confirmed_by: "slack:U1", undone_by: "slack:U1" },
      { confirmed_by: "slack:U1", undone_by: "slack:UADMIN" },
    ]);
  });

  it("refuses guests, apps, and another private channel's thread", async () => {
    expect(await send(`${merge} confirm`, A, "UGUEST")).toContain("Only company members");
    expect(await send(`${merge} confirm`, A, "U1", { viaApp: true })).toContain("not posted by an app");
    expect(await send(`session merge ${link(SECRET.channel, SECRET.ts)} confirm`)).toContain("public one");
    expect(await sessionOf(A)).toBeUndefined();
    // Its own members may join it.
    expect(await send(`session merge ${link(A.channel, A.ts)} confirm`, SECRET)).toContain("Merged");
  });

  it("refuses a merge that would give a session two tasks, or hide an incident record", async () => {
    const [a, b] = [await session(A), await session(B)];
    await tx((t) => new PgIncidentRecords().create(t, { sessionId: b, team: "T1", channel: B.channel, threadTs: B.ts, requester: "U1", doc: {} as never }));
    expect(await send(`${merge} confirm`)).toContain("incident record");
    await tx((t) => pgTx(t).query("TRUNCATE incident_records"));
    for (const id of [a, b]) await tx((t) => pgTx(t).query("INSERT INTO tasks (session_id, title, source) VALUES ($1, 't', 'slack')", [id]));
    expect(await send(`${merge} confirm`)).toContain("at most one");
    expect(await sessionOf(A)).toBe(a);
  });

  const change = (sessionId: string, at: typeof A, state = "open") =>
    tx((t) =>
      pgTx(t).query(
        `INSERT INTO code_changes (session_id, repo, project, branch, target_branch, requester, instruction, state, reply_to, origin)
         VALUES ($1, 'r', 'g/p', $2, 'main', 'u', 'i', $3, '{}', $4)`,
        [sessionId, randomBytes(4).toString("hex"), state, JSON.stringify({ kind: "slack", team: "T1", channel: at.channel, threadTs: at.ts })],
      ),
    );

  it("refuses a merge that would hide an open code change, and says when the other way can't work either", async () => {
    const [a, b] = [await session(A), await session(B)];
    await change(b, B);
    expect(await send(`${merge} confirm`)).toContain("run the merge from that thread");
    await change(a, A);
    expect(await send(`${merge} confirm`)).toContain("this one has an open code change");
    // A private thread cannot be linked from the public one.
    await tx((t) => pgTx(t).query("DELETE FROM code_changes WHERE session_id = $1", [a]));
    expect(await send(`${merge} confirm`, SECRET)).toContain("can't be linked from there");
    expect(await sessionOf(A)).toBe(a);
    await tx((t) => pgTx(t).query("UPDATE code_changes SET state = 'closed'"));
    expect(await send(`${merge} confirm`)).toContain("Merged");
  });

  it("keeps a leaving thread's open code change from being left behind, and says what stays", async () => {
    await session(A);
    await send(`${merge} confirm`);
    const root = (await sessionOf(A))!;
    await change(root, B);
    expect(await send("session undo")).toContain("open code change");
    await tx((t) => pgTx(t).query("UPDATE code_changes SET state = 'closed'"));
    await tx((t) => tasks.create(t, { sessionId: root, title: "t", source: "slack", actor: "u" }));
    expect(await send("session undo")).toContain("including a task");
  });

  it("undoes one merge per event, however often it runs", async () => {
    const C = { channel: "CPUBLIC", ts: "1700000000.000009" };
    await send(`${merge} confirm`);
    await send(`session merge ${link(C.channel, C.ts)} confirm`);
    for (let i = 0; i < 2; i++) expect(await send("session undo", A, "U1", { id: "same" })).toContain("Undone");
    expect(await sessionOf(C)).not.toBe(await sessionOf(A));
    expect(await sessionOf(B)).toBe(await sessionOf(A));
  });

  /** A merge of `from` into `into`, locked but not committed until the returned function is called. */
  async function merging(from: string, into: string) {
    let ready!: () => void;
    let end!: () => void;
    const started = new Promise<void>((r) => (ready = r));
    const done = tx(async (t) => {
      await sessions.merge(t, { from, into, confirmedBy: "u" });
      ready();
      await new Promise<void>((r) => (end = r));
    });
    await started;
    return async () => {
      end();
      await done;
    };
  }
  const pause = () => new Promise((r) => setTimeout(r, 200));

  it("waits for a merge under way before it makes a task, or merges the same session", async () => {
    const [a, b, c] = [await session(A), await session(B), await session({ channel: "CPUBLIC", ts: "1700000000.000009" })];
    const end = await merging(b, c);
    const made = tx((t) => tasks.create(t, { sessionId: b, title: "t", source: "slack", actor: "u" }));
    const answer = send(`${merge} confirm`);
    await pause();
    await end();
    await made;
    const { rows } = await tx((t) => pgTx(t).query("SELECT session_id FROM tasks"));
    expect(rows).toEqual([{ session_id: c }]);
    expect(await answer).toContain("changed while I worked");
    expect(await sessionOf(A)).toBe(a);
  });

  it("undoes nothing when a merge commits while it waits for the lock", async () => {
    const c = await session({ channel: "CPUBLIC", ts: "1700000000.000009" });
    await send(`${merge} confirm`);
    const a = (await sessionOf(A))!;
    const end = await merging(c, a);
    const answer = send("session undo");
    await pause();
    await end();
    expect(await answer).toContain("changed while I worked");
    expect(await sessionOf(B)).toBe(a);
  });

  it("names a record drafted again after the merge", async () => {
    const a = await session(A);
    await tx((t) => new PgIncidentRecords().create(t, { sessionId: a, team: "T1", channel: A.channel, threadTs: A.ts, requester: "U1", doc: {} as never }));
    await tx((t) => pgTx(t).query("UPDATE incident_records SET state = 'discarded', created_at = now() - interval '1 day', updated_at = now() - interval '1 day'"));
    await send(`${merge} confirm`);
    await tx((t) => pgTx(t).query("UPDATE incident_records SET state = 'draft', updated_at = now()"));
    expect(await send("session undo")).toContain("including an incident record");
  });

  it("joins the root of a linked reply, and tells a missing message from a failed read", async () => {
    const reply = link(B.channel, "1700000009.000000");
    const read = slack.permalink;
    const fail = (error?: string) => async () => {
      throw Object.assign(new Error("boom"), error && { data: { error } });
    };
    try {
      slack.permalink = fail("message_not_found");
      expect(await send(`session merge ${reply} confirm`)).toContain("can't find");
      slack.permalink = fail("ratelimited");
      expect(await send(`session merge ${reply} confirm`)).toContain("couldn't ask Slack");
      slack.permalink = async () => `https://acme.slack.com/archives/${B.channel}/p1700000009000000?thread_ts=${B.ts}&cid=${B.channel}`;
      expect(await send(`session merge ${reply} confirm`)).toContain("Merged");
      expect(await sessionOf(B)).toBe(await sessionOf(A));
    } finally {
      slack.permalink = read;
    }
  });

  it("takes identity admins and SREs as admins", async () => {
    for (const user of ["UADMIN", "USRE"]) {
      await send(`${merge} confirm`);
      expect(await send("session undo", A, user)).toContain("Undone");
    }
  });

  it("deletes content on a confirmed request, and records who", async () => {
    const a = await session(A);
    await say(a, { kind: "org" });
    const preview = await send("session delete");
    expect(preview).toContain("1 entries");
    expect(preview).not.toContain("TOPSECRET");
    expect(await tx((t) => sessions.audiences(t, a))).toHaveLength(1);
    expect(await send("session delete confirm")).toContain("Deleted 1");
    expect(await tx((t) => sessions.audiences(t, a))).toEqual([]);
    const { rows } = await tx((t) => pgTx(t).query("SELECT session_id, erased_by, entries FROM session_erasures"));
    expect(rows).toEqual([{ session_id: a, erased_by: "slack:U1", entries: 1 }]);
  });

  it("leaves a narrower audience's content to its own channel or an admin", async () => {
    const a = await session(A);
    await say(a, { kind: "place", place: `slack:T1:${SECRET.channel}` });
    for (const text of ["session delete", "session delete confirm"]) expect(await send(text)).toContain("only an admin");
    expect(await tx((t) => sessions.audiences(t, a))).toHaveLength(1);
    expect(await send("session delete confirm", A, "UADMIN")).toContain("Deleted 1");
  });

  it("with the log, goes by who reads an entry's place now: it may not have been known when the entry was stored", async () => {
    const places = new Places({ slack: () => slack, gitlab: { project: async (p) => ({ visibility: p === "g/open" ? "internal" : "private", merge_requests_access_level: "enabled" }) }, log: quiet });
    const logged = new SessionCommands({ db, tasks, cfg, sessionLog: new SessionLog({ db, places, log: quiet }), log: quiet });
    const ask = (at = A) =>
      logged.run(
        { id: `e${++events}`, source: "slack", actor: { id: "U1" }, text: "session delete confirm", reply: { kind: "slack", channel: at.channel, threadTs: at.ts }, thread: { ts: at.ts } },
        slack,
      );
    const a = await session(A);
    for (const place of [`slack:T1:${A.channel}`, "gitlab:git.example.com:g/open"]) await say(a, { kind: "place", place });
    expect(await ask()).toContain("Deleted 2");
    // A private project's comment, and an internal note in one that everyone sees.
    for (const place of ["gitlab:git.example.com:g/closed", membersOf("gitlab:git.example.com:g/open")]) {
      await say(a, { kind: "place", place });
      expect(await ask()).toContain("only an admin");
      await tx((t) => pgTx(t).query("DELETE FROM session_entries"));
    }
    await say(await session(SECRET), { kind: "place", place: `slack:T1:${SECRET.channel}` });
    expect(await ask(SECRET)).toContain("Deleted 1");
  });
});
