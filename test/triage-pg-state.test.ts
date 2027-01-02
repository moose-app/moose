import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Redis } from "ioredis";
import { createSessionLog } from "../src/app/session-log.js";
import { loadConfig } from "../src/config/index.js";
import { Database, DatabaseUnavailable, pgTx } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { renderSessionLogMetrics } from "../src/sessions/metrics.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Transactor, Tx } from "../src/store/index.js";
import { sessionKey } from "../src/store/sessions.js";
import { PgIncidents } from "../src/triage/incidents.js";
import { firingKey, type AlertEvent } from "../src/triage/event.js";
import { eraseTriageRows, PgTriageState, triageRecords } from "../src/triage/pg-state.js";
import { MemoryTriageState, POSTING_INBOX, RedisTriageState, type BurstMember, type TriageState } from "../src/triage/state.js";

// Triage state in PostgreSQL (docs/design/033-session-log.md, step 4). Needs MOOSE_TEST_DATABASE_URL (see
// database.test.ts). A new MemoryTriageState under the same database is a Redis that lost everything.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const DAY = 24 * 3600_000;

describe("sessionLog.triage", () => {
  const load = (yaml: string) => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f", DATABASE_URL: "postgres://x", SESSION_LOG_KEY: "k".repeat(32) }, () => yaml);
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
  identity: "o2",
  channel: "C1",
  ts: "1.1",
  org: "default",
  alertId: "3N41mN98noPaX3Ie15ZkXSLujKB",
  alertName: "A",
  groupKey: "pod=p1",
  groupLabels: { pod: "p1" },
  firingStartedAt: 1,
  status: "firing",
  priority: null,
  refireCount: 0,
  baseUrl: "https://o2.example.com",
  edited: false,
};
const member = (firing: string, more: Partial<BurstMember> = {}): BurstMember => ({ firing, channel: "C1", groupKey: `pod=${firing}`, labels: { pod: firing }, ...more });
const F = firingKey(alert);
const t1 = { channel: "C1", ts: "1.1" };
const t2 = { channel: "C2", ts: "2.2" };
const snap = (seq: number) => ({ seq, rendered: { text: `s${seq}`, blocks: [] } });

describe.skipIf(!admin)("triage state on PostgreSQL", { timeout: 30_000 }, () => {
  const name = `t_triage_${randomBytes(6).toString("hex")}`;
  let db: Database;
  let url: URL;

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
    url = new URL(admin!);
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
  const pod = (inner: TriageState = new MemoryTriageState(), on: Transactor = db) => new PgTriageState(on, inner, quiet, { retryMs: [1, 1] });
  const fallbacks = () =>
    Number(
      renderSessionLogMetrics()
        .find((l) => l.startsWith("moose_session_log_triage_fallback_total "))!
        .split(" ")[1],
    );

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

  // The other joins of a storm hold the rest of the pool, waiting for the lock this one holds.
  it("takes no second connection while an incident join asks it", async () => {
    const small = new Database({ url: url.href, poolSize: 1, queryTimeoutMs: 1000, log: quiet });
    try {
      const incidents = new PgIncidents(small, new PgSessions());
      const a = pod(new MemoryTriageState(), small);
      const first = { ...alert, alertId: "a1" };
      const second = { ...alert, alertId: "a2" };
      const [f1, f2] = [firingKey(first), firingKey(second)];
      for (const f of [f1, f2]) {
        await a.join(f, t1);
        await a.claim(f);
        await a.joinBurst(`default/${f}`, member(f), 60_000);
      }
      await a.publish(f1, snap(1));
      const made = await incidents.join({ firing: f1, alert: first }, () => true, 1);
      await incidents.conclude(made.member.incidentId, [f1]);
      const before = fallbacks();
      const b = pod(new MemoryTriageState(), small);
      const joined = await incidents.join(
        { firing: f2, alert: second },
        () => true,
        1,
        async (primary) => {
          expect(await b.snapshot(primary.firing)).toEqual(snap(1));
          expect((await b.burst(f2)).members).toHaveLength(1);
          await b.closeBurst(`default/${f2}`, f2);
          return true;
        },
      );
      expect(joined.member.incidentId).toBe(made.member.incidentId);
      expect(fallbacks()).toBe(before);
      expect((await sql("SELECT burst_until <= clock_timestamp() AS closed FROM triage_firings WHERE firing = $1", [f2]))[0]!.closed).toBe(true);
    } finally {
      await small.close();
    }
  });

  it("asks the database whether a firing was reported only when Redis fails", async () => {
    await pod().join(F, t1);
    let asked = 0;
    let down = false;
    const client = new Redis({ lazyConnect: true });
    client.hlen = (async () => {
      if (down) throw new Error("down");
      return 0;
    }) as typeof client.hlen;
    const a = pod(new RedisTriageState(client, quiet), { transaction: (fn) => (asked++, db.transaction(fn)) });
    expect([await a.reported(F), asked]).toEqual([false, 0]);
    down = true;
    expect([await a.reported(F), await a.reported("other"), asked]).toEqual([true, false, 2]);
    client.disconnect();
  });

  it("releases a reply later when the database misses the release", async () => {
    let away = false;
    const redis = new MemoryTriageState();
    const on: Transactor = { transaction: (fn) => (away ? Promise.reject(new DatabaseUnavailable("away")) : db.transaction(fn)) };
    const a = new PgTriageState(on, redis, quiet, { retryMs: [1], laterMs: 60_000 });
    const replies = async () => (await sql("SELECT ts, reply FROM triage_threads ORDER BY ts")).map((r) => r.reply);
    await a.join(F, t1);
    await a.claimReply(F, t1);
    away = true;
    await a.releaseReply(F, t1);
    away = false;
    // This Pod, before the database has heard of it.
    expect(await a.threads(F)).toEqual([t1]);
    expect(await a.claimReply(F, t1)).toBe(true);
    expect(await replies()).toEqual(["posting"]);

    // Any Pod, once the database is back.
    const b = new PgTriageState(on, redis, quiet, { retryMs: [1], laterMs: 5 });
    away = true;
    await b.releaseReply(F, t1);
    away = false;
    await expect.poll(replies).toEqual([null]);
    expect(await pod(redis).claimReply(F, t1)).toBe(true);
  });

  it("keeps no mark for a reply that a Pod without the switch has claimed in Redis", async () => {
    const redis = new MemoryTriageState();
    const a = pod(redis);
    await a.join(F, t1);
    await redis.claimReply(F, t1);
    expect(await a.claimReply(F, t1)).toBe(false);
    // It releases there only.
    await redis.releaseReply(F, t1);
    expect(await a.claimReply(F, t1)).toBe(true);
  });

  it("keeps no title, nor a group key with a secret, and still knows their firings", async () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    // A title is stored lowercased, which some patterns miss: none is kept.
    const title = `deploy failed, key AKIA${"ABCD".repeat(4)}`.toLowerCase();
    const key = `https://o2.example.com|default|${title}`;
    const text = firingKey({ org: "default", alertId: "", groupKey: title, firingStartedAt: 100 });
    expect(await pod().firstSeen(key, 100, 60_000)).toBe(100);
    expect(await pod().firstSeen(key, 200, 60_000)).toBe(100);
    const a = pod();
    await a.join(text, t1);
    await a.claim(text);
    expect([(await pod().claimedBy(text)) !== undefined, await pod().threads(text)]).toEqual([true, [t1]]);

    const groups = [`token=${secret}`, `token=${secret},pod=2`];
    const alerts = groups.map((groupKey) => ({ ...alert, groupKey }));
    const firings = alerts.map(firingKey);
    const redis = new MemoryTriageState();
    const b = pod(redis);
    for (const [i, f] of firings.entries()) {
      await b.join(f, t2);
      await b.claim(f);
      expect(await b.joinBurst("default/A", member(f, { groupKey: groups[i]!, alert: alerts[i]! }), 60_000)).toBe(firings[0]);
    }
    const dump = JSON.stringify([await sql("SELECT * FROM triage_firings"), await sql("SELECT * FROM triage_threads")]);
    expect(dump).not.toContain(secret);
    expect(dump).not.toContain("akia");
    // With Redis, members keep their keys; without, the hashed ones still find their rows.
    expect((await b.burst(firings[0]!)).members.map((m) => [m.firing, m.groupKey, m.alert!.groupKey])).toEqual(firings.map((f, i) => [f, groups[i], groups[i]]));
    const stored = (await pod().burst(firings[0]!)).members;
    expect(stored).toHaveLength(2);
    expect(await pod().claimedBy(stored[1]!.firing)).toBe(await b.claimedBy(firings[1]!));
    await tx((t) => eraseTriageRows(t, [sessionKey.alert("default", firings[0]!)]));
    expect((await pod().burst(firings[0]!)).members).toHaveLength(1);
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
    expect((await sql("SELECT firing FROM triage_firings"))[0]!.firing).toMatch(/^default\/\/~[0-9a-f]{32}\/100$/);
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
    const log = createSessionLog({
      cfg: { sessionLog: { enabled: true, runs: "record", triage: true } } as never,
      db,
      log: quiet,
      slack: () => undefined as never,
      onErase: eraseTriageRows,
      key: "k".repeat(32),
    })!;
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

  it("returns what Redis has, not the rows' redacted copy", async () => {
    const pods = ["payments-api-gateway-7d9f8b6c5-x2k4p", "payments-api-gateway-7d9f8b6c5-m8q1z"];
    const alerts = pods.map((p) => ({ ...alert, alertName: `High errors on ${p}`, groupKey: `pod=${p}`, groupLabels: { pod: p } }));
    const firings = alerts.map(firingKey);
    const redis = new MemoryTriageState();
    const a = pod(redis);
    for (const [i, f] of firings.entries()) {
      await a.join(f, t1);
      await a.claim(f, `Ev${i}`);
      await a.joinBurst("default/A", member(f, { groupKey: alerts[i]!.groupKey, labels: alerts[i]!.groupLabels, alert: alerts[i]! }), 60_000);
      await a.claimReply(f, t1);
      await a.setReply(f, t1, "1.5");
      await a.publish(f, snap(1));
    }
    await a.gathered(firings[0]!, "https://example.com/p1");
    // The rows have neither the labels nor the group keys.
    expect(JSON.stringify(await sql("SELECT firing, alert FROM triage_firings"))).not.toContain(pods[0]);
    for (const f of firings) {
      expect(await a.burst(f)).toEqual(await redis.burst(f));
      expect(await a.threads(f)).toEqual(await redis.threads(f));
      expect(await a.snapshot(f)).toEqual(await redis.snapshot(f));
      expect(await a.claimedBy(f)).toBe(await redis.claimedBy(f));
    }
    // A later gathering without a link, and a snapshot of the same seq that the database missed.
    await a.gathered(firings[0]!, undefined);
    await redis.publish(firings[0]!, { seq: 1, rendered: { text: "newer", blocks: [] } });
    expect(await a.burst(firings[0]!)).toEqual(await redis.burst(firings[0]!));
    expect(await a.snapshot(firings[0]!)).toEqual(await redis.snapshot(firings[0]!));
  });

  it("counts each group once when Redis has lost a burst with a hashed group key", async () => {
    const groupKey = "pod=payments-api-gateway-7d9f8b6c5-x2k4p";
    const again = { ...alert, groupKey };
    const [leader, refire] = [firingKey(again), firingKey({ ...again, firingStartedAt: 2 })];
    const a = pod();
    for (const f of [leader, refire]) {
      await a.join(f, t1);
      await a.claim(f);
      await a.joinBurst("default/A", member(f, { groupKey, alert: again }), 60_000);
    }
    const lost = (await pod().burst(leader)).members;
    expect(lost.map((m) => [m.groupKey, m.alert!.groupKey])).toEqual([
      [groupKey, groupKey],
      [groupKey, groupKey],
    ]);
    expect(lost[0]!.firing).toBe(leader);
    // Redis lost the leader and has taken a firing since.
    const third = firingKey({ ...again, firingStartedAt: 3 });
    const theirs: TriageState = Object.assign(new MemoryTriageState(), { burst: async () => ({ members: [member(third, { groupKey })], gathered: false }) });
    const members = (await pod(theirs).burst(leader)).members;
    expect(new Set(members.map((m) => m.groupKey))).toEqual(new Set([groupKey]));
    expect(members.map((m) => m.firing)).toEqual([leader, expect.stringContaining("/~"), third]);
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
