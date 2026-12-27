import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Database, pgTx } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { replyDelivery } from "../src/replies/delivery.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import type { ReplySender } from "../src/replies/sender.js";
import type { NewEvent } from "../src/store/inbox.js";
import type { Tx } from "../src/store/index.js";
import type { Receipt } from "../src/store/replies.js";
import { fireDueTimers } from "../src/timers/index.js";
import { PgTimers } from "../src/timers/store.js";
import { replyOutboxContract, timersContract } from "./contracts/store.js";

// The reply outbox and timers on a real PostgreSQL (see database.test.ts for NEOTAGS_TEST_DATABASE_URL).
const admin = process.env.NEOTAGS_TEST_DATABASE_URL;
const log = { info: () => {}, warn: () => {}, error: () => {} };

describe.skipIf(!admin)("reply outbox and timers on PostgreSQL", { timeout: 30_000 }, () => {
  const name = `t_${randomBytes(6).toString("hex")}`;
  const dbs: Database[] = [];
  let db: Database;
  let other: Database;

  async function sql(url: string, text: string): Promise<void> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      await c.query(text);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    await sql(admin!, `CREATE DATABASE ${name}`);
    const url = Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
    await migrate({ url, log });
    // Two replicas' pools.
    [db, other] = [0, 1].map(() => new Database({ url, poolSize: 10, queryTimeoutMs: 5000, log })) as [Database, Database];
    dbs.push(db, other);
    // A stand-in for the inbox's table, which is another change's.
    await sql(url, "CREATE TABLE test_events (source text, dedupe_key text, session_id text, UNIQUE (source, dedupe_key))");
  }, 30_000);
  afterAll(async () => {
    await Promise.all(dbs.map((d) => d.close()));
    await sql(admin!, `DROP DATABASE ${name} WITH (FORCE)`);
  });

  const empty = async () => db.transaction(async (tx) => void (await pgTx(tx).query("TRUNCATE reply_outbox, timers, test_events")));
  replyOutboxContract(async () => (await empty(), { db, store: new PgReplyOutbox() }));
  timersContract(async () => (await empty(), { db, store: new PgTimers() }));

  const inbox = {
    async add(tx: Tx, e: NewEvent) {
      const r = await pgTx(tx).query("INSERT INTO test_events VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [e.source, e.dedupeKey, e.sessionId]);
      return { id: e.dedupeKey, duplicate: !r.rowCount };
    },
  };
  const events = () => db.transaction(async (tx) => (await pgTx(tx).query("SELECT * FROM test_events")).rows.length);
  const timers = new PgTimers();
  const late = (n: number) =>
    db.transaction(async (tx) => {
      for (let i = 0; i < n; i++) await timers.schedule(tx, { sessionId: randomUUID(), key: randomUUID(), dueAt: new Date(Date.now() - 3_600_000), purpose: "recheck", data: [1] });
    });

  it("keeps a thread to one live reply while another claim is still open", async () => {
    await empty();
    const outbox = new PgReplyOutbox();
    const session = randomUUID();
    const add = (key: string) => other.transaction((tx) => outbox.add(tx, { idempotencyKey: key, sessionId: session, target: { kind: "x", channel: "A" }, body: {} }));
    const claim = (tx: Tx) => outbox.claim(tx, { holder: "w", ttlMs: 60_000, limit: 10, perChannel: 1 });
    await add("retried");
    const [first] = await db.transaction(claim);
    await db.transaction((tx) => outbox.fail(tx, first!.lease, { error: "x", retryAt: new Date(0) }));
    let second: ReturnType<typeof claim> | undefined;
    await db.transaction(async (tx) => {
      expect(await claim(tx)).toHaveLength(1);
      // Untried, so it would be the thread's first for a claim that does not see the one above.
      await add("new");
      second = other.transaction(claim);
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(await second).toEqual([]);
  });

  it("fires each timer once with two replicas scanning at once, an hour late too", async () => {
    await empty();
    await late(250);
    await Promise.all([db, other].map((d) => fireDueTimers({ db: d, timers, inbox, log })));
    expect(await events()).toBe(250);
  });

  it("commits the fired mark and the event together", async () => {
    await empty();
    await late(1);
    const failing = {
      async add(tx: Tx, e: NewEvent): Promise<never> {
        await inbox.add(tx, e);
        throw new Error("crash");
      },
    };
    await expect(fireDueTimers({ db, timers, inbox: failing, log })).rejects.toThrow("crash");
    expect(await events()).toBe(0);
    await fireDueTimers({ db: other, timers, inbox, log });
    expect(await events()).toBe(1);
  });

  it("binds again after a failed statement, without posting again", async () => {
    await empty();
    const outbox = new PgReplyOutbox();
    const session = randomUUID();
    await db.transaction((tx) => outbox.add(tx, { idempotencyKey: "b", sessionId: session, target: { kind: "x" }, body: null }));
    let posts = 0;
    const sender: ReplySender = { lane: () => "c", find: async () => ({ ts: "1" }), send: async () => ({ ts: `${++posts}` }), sessionKeys: () => ["k"] };
    let binds = 0;
    const sessions = { bind: async (tx: Tx) => void (await pgTx(tx).query(binds++ ? "SELECT 1" : "SELECT nope")) };
    const delivery = replyDelivery({ db, outbox, sessions, senders: { x: sender }, holder: "w", log, leaseMs: 200 });
    await (await delivery.tick()).done;
    expect(await db.transaction((tx) => outbox.list(tx, session))).toMatchObject([{ state: "sending" }]);
    await new Promise((r) => setTimeout(r, 400));
    await (await delivery.tick()).done;
    expect([posts, binds]).toEqual([1, 2]);
    expect(await db.transaction((tx) => outbox.list(tx, session))).toMatchObject([{ state: "sent" }]);
  });

  it("does not post again after a crash between the post and the receipt", async () => {
    await empty();
    const outbox = new PgReplyOutbox();
    const posted = new Map<string, Receipt>();
    let posts = 0;
    const sender: ReplySender = {
      lane: () => "c",
      find: async (r) => posted.get(r.idempotencyKey),
      send: async (r) => {
        posted.set(r.idempotencyKey, { ts: `${++posts}` });
        return { ts: `${posts}` };
      },
      sessionKeys: () => [],
    };
    const session = randomUUID();
    await db.transaction((tx) => outbox.add(tx, { idempotencyKey: "k", sessionId: session, target: { kind: "x" }, body: null }));
    const worker = (d: Database, o: PgReplyOutbox) => replyDelivery({ db: d, outbox: o, senders: { x: sender }, holder: "w", log, leaseMs: 200 });
    const run = async (d: Database, o: PgReplyOutbox) => (await worker(d, o).tick()).done;
    const dies = new PgReplyOutbox();
    dies.sent = async () => {
      throw new Error("crash");
    };
    await run(db, dies);
    await new Promise((r) => setTimeout(r, 400));
    await run(other, outbox);
    expect(posts).toBe(1);
    expect(await db.transaction((tx) => outbox.list(tx, session))).toMatchObject([{ state: "sent", receipt: { ts: "1" } }]);
  });
});
