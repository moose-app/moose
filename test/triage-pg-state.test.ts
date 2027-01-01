import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSessionLog } from "../src/app/session-log.js";
import { loadConfig } from "../src/config/index.js";
import { Database, DatabaseUnavailable, pgTx } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { renderSessionLogMetrics } from "../src/sessions/metrics.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Transactor, Tx } from "../src/store/index.js";
import { sessionKey } from "../src/store/sessions.js";
import { firingKey, type AlertEvent } from "../src/triage/event.js";
import { eraseTriageRows, PgTriageState, triageRecords } from "../src/triage/pg-state.js";
import { MemoryTriageState, POSTING_INBOX, type BurstMember } from "../src/triage/state.js";

// Triage state in PostgreSQL (docs/design/033-session-log.md, step 4). Needs MOOSE_TEST_DATABASE_URL (see
// database.test.ts). A new MemoryTriageState under the same database is a Redis that lost everything.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const DAY = 24 * 3600_000;

describe("sessionLog.triage", () => {
  const load = (yaml: string) => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f", DATABASE_URL: "postgres://x" }, () => yaml);
  const db = "database: { urlFromEnv: DATABASE_URL }\n";
  it("is off by default, and needs the log, its runs and triage through the inbox", () => {
    expect(load("bot: { name: moose }").sessionLog.triage).toBe(false);
    expect(load(`${db}inbox: { triage: true }\nsessionLog: { enabled: true, runs: record, triage: true }`).sessionLog.triage).toBe(true);
    expect(load(`${db}inbox: { triage: true }\nsessionLog: { enabled: true, runs: resume, triage: true }`).sessionLog.triage).toBe(true);
    expect(() => load(`${db}inbox: { triage: true }\nsessionLog: { triage: true }`)).toThrow(/needs sessionLog.enabled and sessionLog.runs/);
    expect(() => load(`${db}inbox: { triage: true }\nsessionLog: { enabled: true, triage: true }`)).toThrow(/needs sessionLog.enabled and sessionLog.runs/);
    expect(() => load(`${db}sessionLog: { enabled: true, runs: record, triage: true }`)).toThrow(/needs inbox.triage/);
  });
});

const alert: AlertEvent = {
  identity: "o2", channel: "C1", ts: "1.1", org: "default", alertId: "3N41mN98noPaX3Ie15ZkXSLujKB", alertName: "A", groupKey: "pod=p1", groupLabels: { pod: "p1" },
  firingStartedAt: 1, status: "firing", priority: null, refireCount: 0, baseUrl: "https://o2.example.com", edited: false,
};
const member = (firing: string, more: Partial<BurstMember> = {}): BurstMember => ({ firing, channel: "C1", groupKey: `pod=${firing}`, labels: { pod: firing }, ...more });
const F = firingKey(alert);
const t1 = { channel: "C1", ts: "1.1" };
const t2 = { channel: "C2", ts: "2.2" };
const snap = (seq: number) => ({ seq, rendered: { text: `s${seq}`, blocks: [] } });

describe.skipIf(!admin)("triage state on PostgreSQL", { timeout: 30_000 }, () => {
  const name = `t_triage_${randomBytes(6).toString("hex")}`;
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
    db = new Database({ url: url.href, poolSize: 5, queryTimeoutMs: 5000, log: quiet });
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  const sql = async (text: string, values: unknown[] = []) => (await tx((t) => pgTx(t).query(text, values))).rows as Record<string, any>[];
  beforeEach(() => sql("TRUNCATE triage_firings, triage_threads, sessions, session_keys, session_entries, session_erasures CASCADE"));

  /** A Pod; its `inner` is what it has of Redis. */
  const pod = (inner = new MemoryTriageState(), on: Transactor = db) => new PgTriageState(on, inner, quiet, { retryMs: [1, 1] });
  const fallbacks = () => Number(renderSessionLogMetrics().find((l) => l.startsWith("moose_session_log_triage_fallback_total "))!.split(" ")[1]);

  it("keeps claims, threads, replies, images and the snapshot when Redis loses them", async () => {
    const a = pod();
    await a.join(F, t1);
    await a.join(F, t2);
    expect([await a.claim(F, "Ev1"), await a.claim(F, "Ev2")]).toEqual([true, false]);
    expect(await a.claimReply(F, t1)).toBe(true);
    await a.setReply(F, t1, "1.5");
    expect(await a.claimPeerImages(F, t1)).toBe(true);
    await a.publish(F, snap(2));

    const inner = new MemoryTriageState();
    const b = pod(inner);
    expect(await b.claim(F, "Ev2")).toBe(false);
    // The row answers, and fills the claim again.
    expect(await inner.claimedBy(F)).toBe("Ev1");
    expect(await b.claim(F, "Ev1")).toBe(true);
    expect(await pod().claimedBy(F)).toBe("Ev1");
    expect((await pod().threads(F)).sort((x, y) => x.ts.localeCompare(y.ts))).toEqual([{ ...t1, reply: "1.5" }, t2]);
    expect(await pod().reported(F)).toBe(true);
    expect(await pod().reported("other")).toBe(false);
    expect([await b.claimReply(F, t1), await b.claimPeerImages(F, t1)]).toEqual([false, false]);
    expect(await pod().claimReply(F, t2)).toBe(true);
    expect(await pod().claimReply(F, t2)).toBe(false);
    expect(await pod().snapshot(F)).toEqual(snap(2));
    await pod().releaseReply(F, t2);
    expect([await pod().claimReply(F, t2, POSTING_INBOX), await pod().claimReply(F, t2, POSTING_INBOX), await pod().claimReply(F, t2)]).toEqual([true, true, false]);
  });

  it("keeps a burst, whose next firing joins it, until its leader closes it", async () => {
    const claimed = async (f: string, p = pod()) => {
      await p.join(f, { channel: "C1", ts: f });
      await p.claim(f);
      return p;
    };
    const join = async (f: string, p?: PgTriageState) => (await claimed(f, p)).joinBurst("default/A", member(f), 60_000);
    expect(await join("f1")).toBe("f1");
    expect(await join("f2")).toBe("f1");
    await pod().gathered("f1", "https://example.com/p1");
    expect(await pod().burst("f1")).toEqual({ members: [member("f1"), member("f2")], gathered: true, link: "https://example.com/p1" });
    // A Redis that lost the lead makes f3 one: it still joins, and leaves no lead of its own there.
    const inner = new MemoryTriageState();
    expect(await join("f3", pod(inner))).toBe("f1");
    expect((await pod(inner).burst("f3")).members).toEqual([]);
    expect(await inner.joinBurst("default/A", member("probe"), 60_000)).toBe("probe");
    expect((await pod().burst("f1")).members.map((m) => m.firing)).toEqual(["f1", "f2", "f3"]);
    await pod().closeBurst("default/A", "f2");
    expect(await join("f4")).toBe("f1");
    await pod().closeBurst("default/A", "f1");
    expect(await join("f5")).toBe("f5");
    // A Redis that did not hear of the close does not put a firing back into it.
    await pod().closeBurst("default/A", "f5");
    const behind = new MemoryTriageState();
    await behind.joinBurst("default/A", member("f5"), 60_000);
    expect(await join("f6", pod(behind))).toBe("f6");
  });

  it("does all of it inside a transaction of the caller's, as triage asks when it joins an incident", async () => {
    const a = pod();
    await a.join("f1", t1);
    await a.claim("f1");
    await a.joinBurst("default/A", member("f1"), 60_000);
    const before = fallbacks();
    await db.transaction(async () => {
      await a.publish("f1", snap(1));
      expect((await a.burst("f1")).members).toHaveLength(1);
      await a.closeBurst("default/A", "f1");
    });
    expect(fallbacks()).toBe(before);
    expect((await sql("SELECT burst_until <= clock_timestamp() AS closed FROM triage_firings WHERE firing = 'f1'"))[0]!.closed).toBe(true);
  });

  it("leaves a firing claimed without the switch on that path", async () => {
    const redis = new MemoryTriageState();
    await redis.join(F, t1);
    await redis.claim(F, "Ev1");
    const a = pod(redis);
    await a.join(F, t2);
    expect(await sql("SELECT 1 FROM triage_firings")).toEqual([]);
    expect([await a.claim(F, "Ev2"), await a.claim(F, "Ev1")]).toEqual([false, true]);
    expect((await a.threads(F)).map((t) => t.ts)).toEqual(["1.1", "2.2"]);
    expect(await sql("SELECT 1 FROM triage_firings")).toEqual([]);

    // Claimed without the switch between this Pod's join and its claim.
    const later = new MemoryTriageState();
    const b = pod(later);
    await b.join("g", t1);
    await later.claim("g", "old");
    expect(await b.claim("g", "Ev2")).toBe(false);
    expect(await sql("SELECT 1 FROM triage_firings UNION ALL SELECT 1 FROM triage_threads")).toEqual([]);
  });

  it("starts a firing afresh a day after its claim, and keeps its entries", async () => {
    const a = pod();
    await a.join(F, t1);
    await a.claim(F, "Ev1");
    await a.claimReply(F, t1);
    await a.publish(F, snap(3));
    await sql("UPDATE triage_firings SET claimed_at = claimed_at - interval '25 hours', entries = '{7}'");
    const b = pod();
    expect([await b.claimedBy(F), await b.snapshot(F), await b.threads(F)]).toEqual([undefined, undefined, []]);
    await b.join(F, t2);
    expect(await b.claim(F, "Ev2")).toBe(true);
    expect(await b.threads(F)).toEqual([t2]);
    expect((await sql("SELECT entries, snapshot FROM triage_firings"))[0]).toEqual({ entries: ["7"], snapshot: null });
  });

  it("knows a text alert's first post and a metadata post's mark without Redis", async () => {
    const key = "https://o2.example.com|default|disk | full";
    expect(await pod().firstSeen(key, 100, 60_000)).toBe(100);
    expect(await pod().firstSeen(key, 200, 60_000)).toBe(100);
    expect((await sql("SELECT firing FROM triage_firings"))[0]!.firing).toBe(firingKey({ org: "default", alertId: "", groupKey: "disk | full", firingStartedAt: 100 }));
    await sql("UPDATE triage_firings SET created_at = created_at - interval '2 minutes'");
    expect(await pod().firstSeen(key, 300, 60_000)).toBe(300);

    await pod().join(F, t1);
    await pod().join("default//disk/100", t2);
    // A text alert's own thread marks nothing: its event, handled again, would skip it.
    expect([await pod().isExact(t1), await pod().isExact(t2)]).toEqual([true, false]);
  });

  it("claims once when the database loses an outcome, and carries on by Redis when it is away", async () => {
    /** Fails the next `n` transactions, before they run or after they commit. */
    let fail = { n: 0, after: false };
    const flaky: Transactor = {
      async transaction(fn) {
        if (fail.n <= 0) return db.transaction(fn);
        fail.n--;
        if (fail.after) await db.transaction(fn);
        throw new DatabaseUnavailable("away");
      },
    };
    const redis = new MemoryTriageState();
    const a = pod(redis, flaky);
    await a.join(F, t1);
    fail = { n: 1, after: true };
    expect(await a.claim(F)).toBe(true);
    fail = { n: 1, after: true };
    expect(await a.claimReply(F, t1)).toBe(true);
    fail = { n: 1, after: true };
    expect(await a.claimPeerImages(F, t1)).toBe(true);

    const before = fallbacks();
    fail = { n: 99, after: false };
    await a.join("g", t1);
    expect([await a.claim("g"), await a.claim("g")]).toEqual([true, false]);
    expect(await a.claimReply("g", t1)).toBe(true);
    await a.setReply("g", t1, "1.7");
    await a.publish("g", snap(1));
    expect(await a.threads("g")).toEqual([{ ...t1, reply: "1.7" }]);
    expect(await a.snapshot("g")).toEqual(snap(1));
    expect(await a.joinBurst("default/A", member("g"), 60_000)).toBe("g");
    expect((await a.burst("g")).members).toEqual([member("g")]);
    expect(fallbacks()).toBeGreaterThan(before);
    fail = { n: 0, after: false };
    // The database never heard of it: Redis holds the claim.
    expect(await pod(redis).claim("g")).toBe(false);
  });

  it("takes the ts Redis has when the database missed it", async () => {
    let away = false;
    const redis = new MemoryTriageState();
    const a = pod(redis, { transaction: (fn) => (away ? Promise.reject(new DatabaseUnavailable("away")) : db.transaction(fn)) });
    await a.join(F, t1);
    await a.publish(F, snap(1));
    await a.claimReply(F, t1);
    away = true;
    await a.setReply(F, t1, "1.5");
    await a.publish(F, snap(2));
    away = false;
    expect(await a.threads(F)).toEqual([{ ...t1, reply: "1.5" }]);
    expect(await a.snapshot(F)).toEqual(snap(2));
  });

  it("stores a burst's labels redacted, and drops what a deletion of the session covers", async () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const a = pod();
    const other = { ...alert, groupKey: "pod=p2", channel: "C2", ts: "2.2" };
    for (const e of [alert, other]) {
      await a.join(firingKey(e), { channel: e.channel, ts: e.ts });
      await a.claim(firingKey(e));
      await a.joinBurst("default/A", member(firingKey(e), { labels: { note: secret }, alert: { ...e, groupLabels: { note: secret } } }), 60_000);
      await a.publish(firingKey(e), snap(1));
    }
    const stored = JSON.stringify(await sql("SELECT alert FROM triage_firings"));
    expect(stored).not.toContain(secret);
    // Ids stay, or the alert could not be triaged alone.
    expect((await pod().burst(F)).members.map((m) => m.alert?.alertId)).toEqual([alert.alertId, alert.alertId]);

    // By the alert's key, then by a thread's.
    const log = createSessionLog({ cfg: { sessionLog: { enabled: true, runs: "record", triage: true } } as never, db, log: quiet, slack: () => undefined as never, onErase: eraseTriageRows })!;
    const erase = (key: string, event: string) =>
      tx(async (t) => {
        const { sessionId } = await new PgSessions().resolve(t, key);
        await log.erase(t, { sessionId, actor: "slack:U1", may: () => true, mayStop: () => true, event });
      });
    await erase(sessionKey.alert("default", F), "e1");
    const left = () => sql("SELECT firing FROM triage_firings WHERE alert IS NOT NULL OR snapshot IS NOT NULL");
    expect((await left()).map((r) => r.firing)).toEqual([firingKey(other)]);
    expect((await pod().burst(F)).members.map((m) => m.firing)).toEqual([firingKey(other)]);
    await erase(sessionKey.slack("T1", "C2", "2.2"), "e2");
    expect(await left()).toEqual([]);
  });

  it("matches the alert's key for `triage again` too", async () => {
    const a = pod();
    await a.join(`${F}#again:3.3`, t2);
    await a.publish(`${F}#again:3.3`, snap(1));
    await tx((t) => eraseTriageRows(t, [sessionKey.alert("default", F)]));
    expect((await sql("SELECT snapshot FROM triage_firings"))[0]!.snapshot).toBeNull();
  });

  it("drops a day's data after it, and a row after retention once its entries are gone", async () => {
    const a = pod();
    for (const f of ["new", "day", "old", "kept"]) {
      await a.join(f, t1);
      await a.claim(f);
      await a.publish(f, snap(1));
    }
    await sql("UPDATE triage_firings SET claimed_at = now() - $1 * interval '1 millisecond' WHERE firing = 'day'", [DAY + 1000]);
    await sql("UPDATE triage_firings SET claimed_at = now() - interval '181 days', created_at = now() - interval '181 days' WHERE firing IN ('old', 'kept')");
    const [{ id }] = (await sql("INSERT INTO sessions (id) VALUES (gen_random_uuid()) RETURNING id")) as [{ id: string }];
    const [{ seq }] = (await sql("INSERT INTO session_entries (session_id, kind, body, visibility) VALUES ($1, 'triage', '{}', '{\"kind\":\"org\"}') RETURNING seq", [id])) as [{ seq: string }];
    await sql("UPDATE triage_firings SET entries = ARRAY[$1::bigint] WHERE firing = 'kept'", [seq]);
    await tx((t) => triageRecords.purge(t));
    expect(await sql("SELECT firing, snapshot IS NOT NULL AS has FROM triage_firings ORDER BY firing")).toEqual([
      { firing: "day", has: false },
      { firing: "kept", has: false },
      { firing: "new", has: true },
    ]);
    expect((await sql("SELECT firing FROM triage_threads ORDER BY firing")).map((r) => r.firing)).toEqual(["day", "kept", "new"]);
  });
});
