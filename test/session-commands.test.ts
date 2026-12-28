import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { PgIncidentRecords } from "../src/incident-record/store.js";
import type { SlackReader } from "../src/integrations/slack.js";
import { DEFAULT_TRIGGERS, sessionRoute, trigger } from "../src/router/routes.js";
import { SessionCommands, threadOf } from "../src/sessions/commands.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Audience } from "../src/sessions/visibility.js";
import type { Tx } from "../src/store/index.js";
import { sessionKey } from "../src/store/sessions.js";
import { PgTasks } from "../src/tasks/store.js";
import type { Task } from "../src/task.js";

// NEOTAGS_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.NEOTAGS_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const link = (channel: string, ts: string) => `<https://acme.slack.com/archives/${channel}/p${ts.replace(".", "")}>`;
const A = { channel: "CPUBLIC", ts: "1700000000.000001" };
const B = { channel: "COTHER", ts: "1700000000.000002" };
const SECRET = { channel: "CPRIVATE", ts: "1700000000.000003" };

it("reads the thread of a message link", () => {
  expect(threadOf("https://acme.slack.com/archives/C1/p1700000000123456")).toEqual({ channel: "C1", ts: "1700000000.123456" });
  expect(threadOf("https://acme.slack.com/archives/C1/p1700000009000000?thread_ts=1700000000.123456&amp;cid=C1")).toEqual({ channel: "C1", ts: "1700000000.123456" });
  expect(threadOf("https://example.com/archives/C1/p1700000000123456")).toBeUndefined();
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
    commands = new SessionCommands({ db, tasks, admins: ["UADMIN"], emailDomains: [], log: quiet });
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  beforeEach(
    async () => void (await tx((t) => pgTx(t).query("TRUNCATE sessions, session_keys, session_entries, session_merges, session_erasures, tasks, incident_records CASCADE"))),
  );

  const slack = {
    userIdentity: async (id: string) => ({ bot: false, deleted: false, guest: id === "UGUEST", stranger: false }),
    botWorkspace: async () => ({ teamId: "T1" }),
    channel: async (id: string) => ({ id, name: id, kind: id === "CPRIVATE" ? "private" : "public" }),
    permalink: async () => "https://acme.slack.com/x",
  } as unknown as SlackReader;
  const send = (text: string, at = A, user = "U1", more: Partial<Task> = {}) =>
    commands.run({ id: "e", source: "slack", actor: { id: user }, text, reply: { kind: "slack", channel: at.channel, threadTs: at.ts }, thread: { ts: at.ts }, ...more }, slack);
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
    expect(rows).toEqual([{ confirmed_by: "slack:U1", undone_by: "slack:U1" }, { confirmed_by: "slack:U1", undone_by: "slack:UADMIN" }]);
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
});
