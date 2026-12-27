import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { IdentityCommands, parseIdentityCommand, type SlackIdentityReader } from "../src/identity/commands.js";
import { PgIdentities } from "../src/identity/store.js";
import { attach } from "../src/sessions/attach.js";
import { PgSessions, RETENTION_DAYS } from "../src/sessions/pg.js";
import type { Audience } from "../src/sessions/visibility.js";
import type { Tx } from "../src/store/index.js";
import { KeyTaken, sessionKey } from "../src/store/sessions.js";
import { sessionsContract } from "./contracts/store.js";
import { MemoryDatabase, MemorySessions } from "./doubles/store.js";

// NEOTAGS_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.NEOTAGS_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const alert = sessionKey.alert("acme", "a1/g/1");
const threadA = sessionKey.slack("T1", "CPUBLIC", "1.1");
const threadB = sessionKey.slack("T1", "CPRIVATE", "2.2");
const mr = sessionKey.gitlabMr("git.example.com", "g/p", 7);

it("attaches two channels' threads of one alert to one session (in memory)", async () => {
  const db = new MemoryDatabase();
  const sessions = new MemorySessions(db);
  const [a, b] = await Promise.all([threadA, threadB].map((t) => db.transaction((tx) => attach(tx, sessions, [alert, t]))));
  expect(a!.sessionId).toBe(b!.sessionId);
});

describe.skipIf(!admin)("identity and sessions on PostgreSQL", () => {
  const name = `t_${randomBytes(6).toString("hex")}`;
  const sessions = new PgSessions();
  const identities = new PgIdentities();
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
    db = new Database({ url: url.href, poolSize: 8, queryTimeoutMs: 5000, log: quiet, migrationsDir: MIGRATIONS_DIR });
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  const empty = () => tx((t) => pgTx(t).query("TRUNCATE identities, identity_accounts, identity_link_codes, sessions, session_keys, session_merges, session_entries"));
  beforeEach(async () => void (await empty()));

  sessionsContract(async () => {
    await empty();
    return { db, store: sessions };
  });

  const session = (key: string) => tx(async (t) => (await sessions.resolve(t, key)).sessionId);
  const say = (sessionId: string, text: string, visibility: Audience, key?: string) =>
    tx((t) => sessions.append(t, { sessionId, kind: "message", body: text, visibility, ...(key && { key }) }));
  const read = async (sessionId: string, to: Audience) => (await tx((t) => sessions.history(t, sessionId, to))).map((e) => e.body);
  const org: Audience = { kind: "org" };
  const secret: Audience = { kind: "place", place: "slack:T1:CPRIVATE" };

  it("gives one alert posted in two channels one session", async () => {
    const all = await Promise.all([threadA, threadB, threadA].map((k) => tx((t) => attach(t, sessions, [alert, k]))));
    expect(new Set(all.map((r) => r.sessionId)).size).toBe(1);
    expect(all.flatMap((r) => r.conflicts)).toEqual([]);
  });

  it("joins an alert to the session its thread already has, and reports a key of another", async () => {
    const thread = await session(threadA);
    const other = await session(mr);
    expect(await tx((t) => attach(t, sessions, [alert, threadA, mr]))).toEqual({ sessionId: thread, conflicts: [mr] });
    expect(await tx((t) => sessions.find(t, mr))).toBe(other);
  });

  it("finds the original session from a comment on the merge request bound to it", async () => {
    const id = await session(alert);
    await tx((t) => sessions.bind(t, id, mr));
    expect(await session(mr)).toBe(id);
  });

  it("never shows a private channel's content to a wider audience", async () => {
    const id = await session(alert);
    await say(id, "public", org);
    await say(id, "private", secret);
    expect(await read(id, org)).toEqual(["public"]);
    expect(await read(id, { kind: "place", place: "slack:T1:COTHER" })).toEqual(["public"]);
    expect(await read(id, secret)).toEqual(["public", "private"]);
    expect(await read(id, { kind: "public" })).toEqual([]);
  });

  it("merges on a person's confirmation and undoes it", async () => {
    const [a, b] = [await session(threadA), await session(threadB)];
    await say(a, "a", org, threadA);
    await say(b, "b", org, threadB);
    await expect(tx((t) => sessions.merge(t, { from: b, into: a, confirmedBy: " " }))).rejects.toThrow("confirmed");
    const { mergeId } = await tx((t) => sessions.merge(t, { from: b, into: a, confirmedBy: "sre@example.com" }));
    expect(await session(threadB)).toBe(a);
    expect(await read(a, org)).toEqual(["a", "b"]);
    // A holder of the old id still reaches the merged session.
    expect(await read(b, org)).toEqual(["a", "b"]);
    await tx((t) => sessions.bind(t, b, mr));
    expect(await session(mr)).toBe(a);
    await say(a, "b again", org, threadB);
    await tx((t) => sessions.unmerge(t, { mergeId, actor: "sre@example.com" }));
    expect(await session(threadB)).toBe(b);
    expect(await read(a, org)).toEqual(["a"]);
    expect(await read(b, org)).toEqual(["b", "b again"]);
    expect(await session(mr)).toBe(a);
    await expect(tx((t) => sessions.unmerge(t, { mergeId, actor: "x" }))).rejects.toThrow("no merge");
  });

  it("undoes merges latest first, and refuses to merge a merged session", async () => {
    const [a, b, c] = [await session("alert:o:a"), await session("alert:o:b"), await session("alert:o:c")];
    const merge = (from: string, into: string) => tx((t) => sessions.merge(t, { from, into, confirmedBy: "u" }));
    const first = await merge(c, b);
    const second = await merge(b, a);
    await expect(merge(b, a)).rejects.toThrow("already merged");
    await expect(merge(a, a)).rejects.toThrow("itself");
    await expect(merge(a, randomUUID())).rejects.toThrow("unknown session");
    await expect(tx((t) => sessions.unmerge(t, { mergeId: first.mergeId, actor: "u" }))).rejects.toThrow("later merge");
    await tx((t) => sessions.unmerge(t, { mergeId: second.mergeId, actor: "u" }));
    await tx((t) => sessions.unmerge(t, { mergeId: first.mergeId, actor: "u" }));
    for (const [key, id] of [["alert:o:a", a], ["alert:o:b", b], ["alert:o:c", c]] as const) expect(await session(key)).toBe(id);
  });

  it("drops content after 180 days, and on request", async () => {
    const [a, b] = [await session(threadA), await session(threadB)];
    await say(a, "old", org);
    await tx((t) => pgTx(t).query("UPDATE session_entries SET created_at = now() - make_interval(days => $1)", [RETENTION_DAYS + 1]));
    await say(a, "new", org);
    await say(b, "other", org);
    expect(await read(a, org)).toEqual(["new"]);
    expect(await tx((t) => sessions.purge(t))).toBe(1);
    await tx((t) => sessions.merge(t, { from: b, into: a, confirmedBy: "u" }));
    expect(await tx((t) => sessions.erase(t, b))).toBe(2);
    expect(await read(a, org)).toEqual([]);
    expect(await session(threadA)).toBe(a);
  });

  describe("identity commands", () => {
    // Slack returns an email for UKNOWN and UOTHER only.
    const emails: Record<string, string> = { UKNOWN: "Kim@Example.com", UOTHER: "lee@example.com" };
    const slack: SlackIdentityReader = {
      userIdentity: async (id) => ({ bot: false, deleted: false, guest: false, stranger: false, ...(emails[id] && { email: emails[id] }) }),
    };
    const commands = () => new IdentityCommands({ db, cfg: { admins: ["UADMIN"], emailDomains: ["example.com"] }, log: quiet });
    const send = (text: string, user: string) => commands().run(parseIdentityCommand(text), user, slack);
    const emailOf = (account: string, platform: "slack" | "gitlab" = "slack") => tx(async (t) => (await identities.find(t, { platform, account }))?.email);
    const codeIn = (reply: string) => /`([A-Z2-9]{10})`/.exec(reply)![1]!;

    it("recognizes by the platform's email, and tells an unrecognized user how to bind", async () => {
      expect(await send("identity whoami", "UKNOWN")).toContain("kim@example.com");
      const hint = await send("identity whoami", "UNOMAIL");
      expect(hint).toContain("identity link");
      expect(hint).toContain("<@UNOMAIL>");
      expect(await emailOf("UNOMAIL")).toBeUndefined();
    });

    it("binds another account by its code, once", async () => {
      const code = codeIn(await send("identity link", "UNOMAIL"));
      expect(await send(`identity link ${code}`, "UNOMAIL2")).toContain("couldn't get your company email");
      expect(await send(`identity link ${code.toLowerCase()}`, "UKNOWN")).toContain("Linked slack <@UNOMAIL>");
      expect(await emailOf("UNOMAIL")).toBe("kim@example.com");
      expect(await send(`identity link ${code}`, "UOTHER")).toContain("wrong, used or expired");
      expect(await send("identity whoami", "UNOMAIL")).toContain("kim@example.com");
    });

    it("refuses an expired or replaced code", async () => {
      const first = codeIn(await send("identity link", "UNOMAIL"));
      const second = codeIn(await send("identity link", "UNOMAIL"));
      expect(await send(`identity link ${first}`, "UKNOWN")).toContain("wrong, used or expired");
      await tx((t) => pgTx(t).query("UPDATE identity_link_codes SET expires_at = now()"));
      expect(await send(`identity link ${second}`, "UKNOWN")).toContain("wrong, used or expired");
      expect(await emailOf("UNOMAIL")).toBeUndefined();
    });

    it("lets only an admin bind to a given email, of the company", async () => {
      const text = "identity link gitlab git.example.com/kim <mailto:kim@example.com|kim@example.com>";
      expect(await send(text, "UKNOWN")).toContain("Only an identity admin");
      expect(await send("identity link <@UNOMAIL> kim@elsewhere.org", "UADMIN")).toContain("not a company");
      expect(await send(text, "UADMIN")).toContain("Linked gitlab");
      expect(await emailOf("git.example.com/kim", "gitlab")).toBe("kim@example.com");
    });

    it("keeps an admin's binding over the platform's email", async () => {
      await send("identity link <@UKNOWN> lee@example.com", "UADMIN");
      expect(await send("identity whoami", "UKNOWN")).toContain("lee@example.com");
    });

    it("unlinks for an admin or the person whose email it is", async () => {
      await send("identity link gitlab kim kim@example.com", "UADMIN");
      expect(await send("identity unlink gitlab kim", "UOTHER")).toContain("not linked to you");
      expect(await send("identity unlink gitlab kim", "UNOMAIL")).toContain("not linked to you");
      expect(await send("identity unlink gitlab kim", "UKNOWN")).toContain("Unlinked");
      expect(await emailOf("kim", "gitlab")).toBeUndefined();
    });
  });
});
