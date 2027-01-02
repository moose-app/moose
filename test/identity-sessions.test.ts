import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { IdentityCommands, type SlackIdentityReader } from "../src/identity/commands.js";
import { PgIdentities } from "../src/identity/store.js";
import { attach } from "../src/sessions/attach.js";
import { PgSessions, RETENTION_DAYS } from "../src/sessions/pg.js";
import { startRetention } from "../src/sessions/retention.js";
import type { Audience } from "../src/sessions/visibility.js";
import type { Tx } from "../src/store/index.js";
import { KeyTaken, sessionKey } from "../src/store/sessions.js";
import { sessionsContract } from "./contracts/store.js";
import { MemoryDatabase, MemorySessions } from "./doubles/store.js";

// MOOSE_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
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
  const say = (sessionId: string, text: string, visibility: Audience, key?: string) => tx((t) => sessions.append(t, { sessionId, kind: "message", body: text, visibility, ...(key && { key }) }));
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
    for (const [key, id] of [
      ["alert:o:a", a],
      ["alert:o:b", b],
      ["alert:o:c", c],
    ] as const)
      expect(await session(key)).toBe(id);
  });

  const age = (days: number) => tx((t) => pgTx(t).query("UPDATE session_entries SET created_at = now() - make_interval(days => $1)", [days]));

  it("keeps a session's content for 180 days after its last entry, merged ones counted as one", async () => {
    const [a, b] = [await session(threadA), await session(threadB)];
    await say(a, "old", org);
    await say(b, "old too", org);
    await age(RETENTION_DAYS + 1);
    await say(b, "new", org);
    const { mergeId } = await tx((t) => sessions.merge(t, { from: a, into: b, confirmedBy: "u" }));
    expect(await tx((t) => sessions.purge(t))).toEqual({ deleted: 0 });
    expect(await read(b, org)).toEqual(["old", "old too", "new"]);
    await tx((t) => sessions.unmerge(t, { mergeId, actor: "u" }));
    expect(await tx((t) => sessions.purge(t))).toEqual({ deleted: 1 });
    expect(await read(a, org)).toEqual([]);
    expect(await read(b, org)).toEqual(["old too", "new"]);
  });

  it("drops the content of a session and those merged into it on request", async () => {
    const [a, b] = [await session(threadA), await session(threadB)];
    await say(a, "one", org);
    await say(b, "other", org);
    await tx((t) => sessions.merge(t, { from: b, into: a, confirmedBy: "u" }));
    expect(await tx((t) => sessions.erase(t, b, "u"))).toEqual({ entries: 2 });
    expect(await read(a, org)).toEqual([]);
    expect(await session(threadA)).toBe(a);
  });

  it("refuses an entry whose key an undone merge took away, and follows a merged id", async () => {
    const [a, b] = [await session(threadA), await session(threadB)];
    const { mergeId } = await tx((t) => sessions.merge(t, { from: b, into: a, confirmedBy: "u" }));
    // Written under the held id of the merged session, with a key of the survivor: it stays with the survivor.
    await say(b, "a's", org, threadA);
    expect(await tx((t) => sessions.keys(t, b))).toEqual([threadB, threadA].sort());
    await tx((t) => sessions.bind(t, b, mr));
    await tx((t) => sessions.unbind(t, b, mr));
    expect(await tx((t) => sessions.find(t, mr))).toBeUndefined();
    await tx((t) => sessions.unmerge(t, { mergeId, actor: "u" }));
    await expect(say(a, "b's", org, threadB)).rejects.toThrow("not this session's");
    expect(await read(a, org)).toEqual(["a's"]);
    expect(await read(b, org)).toEqual([]);
  });

  /** A transaction left open after `first`, until `end(last)`. */
  async function held(first: (t: Tx) => Promise<unknown>) {
    let ready!: () => void;
    let end!: (last: (t: Tx) => Promise<unknown>) => void;
    const started = new Promise<void>((r) => (ready = r));
    const done = tx(async (t) => {
      await first(t);
      ready();
      await (
        await new Promise<(t: Tx) => Promise<unknown>>((r) => (end = r))
      )(t);
    });
    await started;
    return (last: (t: Tx) => Promise<unknown> = async () => {}) => {
      end(last);
      return done;
    };
  }

  it("takes back an entry written after a merge by a transaction older than it", async () => {
    const [a, b] = [await session(threadA), await session(threadB)];
    const end = await held((t) => pgTx(t).query("SELECT now()"));
    const { mergeId } = await tx((t) => sessions.merge(t, { from: b, into: a, confirmedBy: "u" }));
    await end((t) => sessions.append(t, { sessionId: a, key: threadB, kind: "message", body: "late", visibility: org }));
    await tx((t) => sessions.unmerge(t, { mergeId, actor: "u" }));
    expect(await read(b, org)).toEqual(["late"]);
    expect(await read(a, org)).toEqual([]);
  });

  it("erases what an append under way writes", async () => {
    const a = await session(threadA);
    const end = await held((t) => sessions.append(t, { sessionId: a, kind: "message", body: "pending", visibility: org }));
    let erased: unknown;
    const erase = tx((t) => sessions.erase(t, a, "u")).then((n) => (erased = n));
    await new Promise((r) => setTimeout(r, 200));
    expect(erased).toBeUndefined();
    await end();
    expect(await erase).toEqual({ entries: 1 });
    expect(await read(a, org)).toEqual([]);
  });

  it("erases a merged id without deadlocking with the undo", async () => {
    // unmerge locks in id order, so the survivor gets the smaller id.
    const [a, b] = [await session(threadA), await session(threadB)].sort() as [string, string];
    await tx((t) => sessions.merge(t, { from: b, into: a, confirmedBy: "u" }));
    const lock = (id: string) => (t: Tx) => pgTx(t).query("SELECT 1 FROM sessions WHERE id = $1 FOR UPDATE", [id]);
    const end = await held(lock(a));
    const erase = tx((t) => sessions.erase(t, b, "u"));
    await new Promise((r) => setTimeout(r, 200));
    await Promise.all([end(lock(b)), erase]);
  });

  it("purges in batches, past the old entries of sessions still in use", async () => {
    const [a, b, c] = [await session(threadA), await session(threadB), await session("alert:o:c")];
    for (const id of [a, a, b, c]) await say(id, "old", org);
    await age(RETENTION_DAYS + 1);
    await say(a, "new", org);
    // The first batch finds only entries of the session in use.
    const first = await tx((t) => sessions.purge(t, 2));
    expect(first).toEqual({ deleted: 0, next: expect.anything() });
    const second = await tx((t) => sessions.purge(t, 2, first.next));
    expect(second.deleted).toBe(2);
    expect(await tx((t) => sessions.purge(t, 2, second.next))).toEqual({ deleted: 0 });
    expect(await read(a, org)).toHaveLength(3);
    const pass = startRetention(db, quiet);
    await pass.stop();
    expect(await read(a, org)).toHaveLength(3);
  });

  describe("identity commands", () => {
    // Slack returns an email for UKNOWN and UOTHER only; `flags` change what it says of one user.
    const flags: Record<string, { guest?: boolean; down?: boolean }> = {};
    const emails: Record<string, string> = { UKNOWN: "Kim@Example.com", UOTHER: "lee@example.com" };
    const slack: SlackIdentityReader = {
      userIdentity: async (id) => {
        if (flags[id]?.down) throw new Error("slack is down");
        return { bot: false, deleted: false, guest: !!flags[id]?.guest, stranger: false, ...(emails[id] && { email: emails[id] }) };
      },
    };
    const commands = () => new IdentityCommands({ db, cfg: { admins: ["UADMIN"], emailDomains: ["example.com"] }, log: quiet });
    const send = (text: string, user: string, dm = true) => commands().run(text, user, slack, dm);
    beforeEach(() => Object.keys(flags).forEach((k) => delete flags[k]));
    const emailOf = (account: string, platform: "slack" | "gitlab" = "slack") => tx(async (t) => (await identities.find(t, { platform, account }))?.email);
    const codeIn = (reply: string) => /`([A-Z2-9]{10})`/.exec(reply)![1]!;

    it("recognizes by the platform's email, and tells an unrecognized user how to bind", async () => {
      expect(await send("identity whoami", "UKNOWN")).toContain("kim@example.com");
      const hint = await send("identity whoami", "UNOMAIL");
      expect(hint).toContain("identity link");
      expect(hint).toContain("identity link slack UNOMAIL");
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

    it("lets a binding made by a code authorize nothing", async () => {
      await send("identity link gitlab kim kim@example.com", "UADMIN");
      await send(`identity link ${codeIn(await send("identity link", "UNOMAIL"))}`, "UKNOWN");
      const whoami = await send("identity whoami", "UNOMAIL");
      expect(whoami).not.toContain("gitlab");
      // No code is on offer, so none is suggested.
      expect(await send("identity link ABCDEFGHJK", "UNOMAIL")).toBe(whoami);
      expect(await send("identity unlink gitlab kim", "UNOMAIL")).toContain("not linked to you");
      const code = codeIn(await send("identity link", "UNOMAIL2"));
      await send(`identity link ${code}`, "UNOMAIL");
      expect(await emailOf("UNOMAIL2")).toBeUndefined();
      expect(await emailOf("kim", "gitlab")).toBe("kim@example.com");
    });

    it("never falls back to a stored link when Slack refuses the account or cannot say", async () => {
      await send("identity whoami", "UKNOWN");
      await send("identity link gitlab kim kim@example.com", "UADMIN");
      await send("identity link <@UNOMAIL> kim@example.com", "UADMIN");
      expect(await send("identity whoami", "UNOMAIL")).toContain("gitlab");
      for (const [flag, answer] of [
        ["guest", "can't be bound"],
        ["down", "couldn't ask Slack"],
      ] as const) {
        for (const user of ["UKNOWN", "UNOMAIL"]) {
          flags[user] = { [flag]: true };
          for (const text of ["identity whoami", "identity link", "identity link ABCDEFGHJK"]) expect(await send(text, user), text).toContain(answer);
          // A refused account owns nothing; without Slack's answer the owner is unknown.
          expect(await send("identity unlink gitlab kim", user)).toContain(flag === "down" ? answer : "not linked to you");
        }
      }
      expect(await emailOf("kim", "gitlab")).toBe("kim@example.com");
    });

    it("cancels a code sent in a channel", async () => {
      const code = codeIn(await send("identity link", "UNOMAIL"));
      expect(await send(`identity link ${code}`, "UKNOWN", false)).toContain("direct message");
      expect(await send(`identity link ${code}`, "UKNOWN")).toContain("wrong, used or expired");
      for (const text of ["identity link CODE please", "identity link `CODE`,"]) {
        const next = codeIn(await send("identity link", "UNOMAIL"));
        expect(await send(text.replace("CODE", next), "UKNOWN", false), text).toContain("direct message");
        expect(await send(`identity link ${next}`, "UKNOWN"), text).toContain("wrong, used or expired");
      }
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
