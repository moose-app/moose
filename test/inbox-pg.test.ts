import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Database, pgTx } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { InboxWorker, PgInbox, type Handler, type Batch } from "../src/inbox/index.js";
import type { NewEvent } from "../src/store/inbox.js";
import { inboxContract } from "./contracts/store.js";

// Against a real PostgreSQL, as test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const event = (sessionId: string, dedupeKey: string = randomUUID()): NewEvent => ({ source: "slack", dedupeKey, sessionId, kind: "message", payload: { text: "a\u0000b" } });

describe.skipIf(!admin)("inbox on PostgreSQL", () => {
  const name = `t_inbox_${randomBytes(6).toString("hex")}`;
  const inbox = new PgInbox();
  let url: string;
  let db: Database;
  const workers: InboxWorker[] = [];
  const children: ChildProcess[] = [];

  async function sql(at: string, text: string) {
    const c = new pg.Client({ connectionString: at });
    await c.connect();
    try {
      return await c.query(text);
    } finally {
      await c.end();
    }
  }
  const rows = async (text: string) => (await sql(url, text)).rows;
  const truncate = () => sql(url, "TRUNCATE inbox_events, session_leases, effects");
  const add = (e: NewEvent) => db.transaction((tx) => inbox.add(tx, e));
  const states = async () => (await rows("SELECT state, attempts FROM inbox_events ORDER BY seq")).map((r) => [r.state, r.attempts]);

  function worker(handler: Handler, o: Partial<ConstructorParameters<typeof InboxWorker>[0]> = {}) {
    const w = new InboxWorker({ db, inbox, holder: "w", log: quiet, settleMs: 0, concurrency: 4, pollMs: 50, ...o });
    w.handle("message", handler);
    workers.push(w);
    w.start();
    return w;
  }

  /** A worker process; `line` resolves when it has printed that line. */
  function child(mode: "hang" | "pause", leaseMs: number) {
    const p = spawn(process.execPath, ["--import", "tsx", "test/fixtures/inbox-worker.ts", mode, String(leaseMs)], {
      env: { ...process.env, DATABASE_URL: url },
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(p);
    let out = "";
    p.stdout!.on("data", (d) => (out += d));
    const line = async (want: string) => {
      await expect.poll(() => out, { timeout: 10_000, interval: 20 }).toContain(`${want}\n`);
    };
    return { p, line };
  }

  beforeAll(async () => {
    await sql(admin!, `CREATE DATABASE ${name}`);
    const u = new URL(admin!);
    u.pathname = `/${name}`;
    url = u.href;
    await migrate({ url, log: quiet });
    await sql(url, "CREATE TABLE effects (who text)");
    db = new Database({ url, poolSize: 10, queryTimeoutMs: 2000, log: quiet });
  });
  beforeEach(truncate);
  afterEach(async () => {
    for (const p of children.splice(0)) p.kill("SIGKILL");
    await Promise.all(workers.splice(0).map((w) => w.drain(100)));
  });
  afterAll(async () => {
    await db.close();
    await sql(admin!, `DROP DATABASE ${name} WITH (FORCE)`);
  });

  inboxContract(async () => {
    await truncate();
    return { db, store: inbox };
  });

  it("handles an event delivered 10 times once", async () => {
    let runs = 0;
    worker({ run: async () => void runs++ });
    const e = event(randomUUID());
    await Promise.all(Array.from({ length: 10 }, () => add(e)));
    await expect.poll(states).toEqual([["done", 1]]);
    await add(e);
    await sleep(200);
    expect(runs).toBe(1);
    expect(await states()).toEqual([["done", 1]]);
  });

  it("hands a killed Pod's event to another once the lease runs out", async () => {
    await add(event(randomUUID()));
    const a = child("hang", 1000);
    await a.line("started");
    const seen: Batch[] = [];
    worker({ run: async (b) => void seen.push(b) }, { holder: "b", leaseMs: 1000 });
    // While A lives and renews, B leaves the session alone.
    await sleep(1500);
    expect(seen).toEqual([]);
    a.p.kill("SIGKILL");
    await expect.poll(states, { timeout: 5000 }).toEqual([["done", 2]]);
    expect(seen).toHaveLength(1);
  }, 30_000);

  it("refuses a paused worker's writes once another has taken its session", async () => {
    await add(event(randomUUID()));
    const a = child("pause", 1000);
    await a.line("started");
    a.p.kill("SIGSTOP");
    worker({ run: async () => async (tx) => void (await pgTx(tx).query("INSERT INTO effects VALUES ('b')")) }, { holder: "b", leaseMs: 1000 });
    await expect.poll(states, { timeout: 5000 }).toEqual([["done", 2]]);
    a.p.kill("SIGCONT");
    await a.line("refused LeaseLost");
    await sleep(300);
    expect(await rows("SELECT who FROM effects")).toEqual([{ who: "b" }]);
    expect(await states()).toEqual([["done", 2]]);
  }, 30_000);

  it("does not let one session block another", async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    await add(event(a));
    await add(event(b));
    let free!: () => void;
    const held = new Promise<void>((r) => (free = r));
    worker({ run: async (batch) => void (batch.sessionId === a && (await held)) });
    await expect.poll(states).toEqual([
      ["claimed", 1],
      ["done", 1],
    ]);
    free();
    await expect.poll(states).toEqual([
      ["done", 1],
      ["done", 1],
    ]);
  });

  it("commits a run's writes with its events or not at all", async () => {
    await add(event(randomUUID()));
    let fail = true;
    worker(
      {
        run: async () => async (tx) => {
          await pgTx(tx).query("INSERT INTO effects VALUES ('once')");
          if (fail) {
            fail = false;
            throw new Error("crash before commit");
          }
        },
      },
      { backoffMs: [50] },
    );
    await expect.poll(states).toEqual([["done", 2]]);
    expect(await rows("SELECT who FROM effects")).toEqual([{ who: "once" }]);
  });

  it("starts events within 2 s of their write at the default merge window", async () => {
    const waits: number[] = [];
    worker({ run: async (b) => void waits.push(...b.events.map((e) => Date.now() - e.createdAt.getTime())) }, { settleMs: 1500, pollMs: 200 });
    for (let i = 0; i < 40; i++) {
      await add(event(randomUUID()));
      await sleep(25);
    }
    await expect.poll(() => waits.length, { timeout: 5000 }).toBe(40);
    waits.sort((x, y) => x - y);
    expect(waits[Math.ceil(waits.length * 0.95) - 1]).toBeLessThan(2000);
  }, 20_000);

  it("counts a claim whose lease ran out as waiting", async () => {
    await add(event("s1"));
    await db.transaction((tx) => inbox.claim(tx, { holder: "dies", ttlMs: 200 }));
    const oldest = async () => (await db.transaction((tx) => inbox.stats(tx))).oldestQueuedSeconds;
    expect(await oldest()).toBe(0);
    await sleep(300);
    expect(await oldest()).toBeGreaterThan(0.2);
  });

  it("reports backlog and dead letters", async () => {
    await add(event("s1"));
    await add(event("s2"));
    const first = await db.transaction((tx) => inbox.claim(tx, { holder: "w", ttlMs: 60_000 }));
    await db.transaction((tx) => inbox.fail(tx, first!.lease, [first!.events[0]!.id], { error: "x\u0000" }));
    expect(await db.transaction((tx) => inbox.stats(tx))).toMatchObject({ queued: 1, claimed: 0, dead: 1 });
  });
});
