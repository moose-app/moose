import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Database, DatabaseUnavailable, pgTx, type Tx } from "../src/db/index.js";
import { migrate, pendingMigrations } from "../src/db/migrate.js";

// Against a real PostgreSQL: MOOSE_TEST_DATABASE_URL, a superuser (CI runs one as a service), e.g.
// docker run --rm -p 127.0.0.1:5432:5432 -e POSTGRES_PASSWORD=postgres postgres:17-alpine
// MOOSE_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const run = promisify(execFile);

/** A directory of migrations: name -> SQL. */
function migrations(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

describe("closing while the schema check runs", () => {
  afterEach(() => void vi.useRealTimers());

  it("sets no retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const db = new Database({ url: "postgres://u:p@127.0.0.1:1/none", poolSize: 1, queryTimeoutMs: 2000, log: quiet });
    const checking = db.start();
    await Promise.all([checking, db.close()]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe.skipIf(!admin)("PostgreSQL", () => {
  const dbs: Database[] = [];
  const created: string[] = [];
  const roles: string[] = [];

  async function sql(url: string, text: string): Promise<pg.QueryResult> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      return await c.query(text);
    } finally {
      await c.end();
    }
  }

  /** A fresh database; returns its URL, as `user` when given. */
  async function fresh(): Promise<string> {
    const name = `t_${randomBytes(6).toString("hex")}`;
    await sql(admin!, `CREATE DATABASE ${name}`);
    created.push(name);
    const url = new URL(admin!);
    url.pathname = `/${name}`;
    return url.href;
  }

  const as = (url: string, user: string, password: string) => Object.assign(new URL(url), { username: user, password }).href;

  const open = (url: string, o: Partial<ConstructorParameters<typeof Database>[0]> = {}) => {
    const db = new Database({ url, poolSize: 2, queryTimeoutMs: 2000, log: quiet, migrationsDir: migrations({}), ...o });
    dbs.push(db);
    return db;
  };

  const q = (tx: Tx, text: string) => pgTx(tx).query(text);
  const count = (db: Database) => db.transaction(async (tx) => Number((await q(tx, "SELECT count(*) FROM t")).rows[0]!.count));
  let url: string;

  beforeAll(async () => {
    url = await fresh();
    await sql(url, "CREATE TABLE t (id int PRIMARY KEY)");
  });
  afterAll(async () => {
    await Promise.all(dbs.map((d) => d.close()));
    for (const name of created) await sql(admin!, `DROP DATABASE ${name} WITH (FORCE)`);
    for (const role of roles) await sql(admin!, `DROP ROLE IF EXISTS ${role}`);
  });

  it("commits a transaction's writes together or not at all", async () => {
    const db = open(url);
    await expect(
      db.transaction(async (tx) => {
        await q(tx, "INSERT INTO t VALUES (1)");
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    expect(await count(db)).toBe(0);
    const ended = await db.transaction(async (tx) => {
      await q(tx, "INSERT INTO t VALUES (1)");
      await q(tx, "INSERT INTO t VALUES (2)");
      return tx;
    });
    expect(await count(db)).toBe(2);
    await expect(q(ended, "SELECT 1")).rejects.toThrow("ended");
    await expect(db.transaction(() => db.transaction(async () => {}))).rejects.toThrow("nested");
  });

  it("does not report a commit after a swallowed failure", async () => {
    const db = open(url);
    await expect(
      db.transaction(async (tx) => {
        await q(tx, "INSERT INTO t VALUES (3)");
        await q(tx, "INSERT INTO t VALUES (3)").catch(() => {});
      }),
    ).rejects.toThrow("rolled back");
    expect(await count(db)).toBe(2);
    expect(db.render()).toContain('moose_db_errors_total{kind="query"} 1');
  });

  it("runs nothing a branch queues after the transaction has failed", async () => {
    const db = open(url, { poolSize: 1 });
    let late!: Promise<unknown>;
    await expect(
      db.transaction((tx) => {
        late = (async () => {
          await q(tx, "SELECT pg_sleep(0.1)");
          await q(tx, "INSERT INTO t VALUES (9)");
        })().catch(() => {});
        return Promise.all([Promise.reject(new Error("no")), late]);
      }),
    ).rejects.toThrow("no");
    await late;
    expect(await count(db)).toBe(2);
  });

  const pid = (db: Database) => db.transaction(async (tx) => (await q(tx, "SELECT pg_backend_pid() AS pid")).rows[0]!.pid as number);

  it("ends the transaction of a callback that throws before returning a promise", async () => {
    const db = open(url);
    let kept: Tx | undefined;
    await expect(
      db.transaction((tx: Tx) => {
        kept = tx;
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    expect(kept!.done).toBe(true);
  });

  it("takes a read-only server as unavailable and drops the connection", async () => {
    const db = open(url, { poolSize: 1 });
    const before = await pid(db);
    await expect(
      db.transaction(async (tx) => {
        await q(tx, "SET TRANSACTION READ ONLY");
        await q(tx, "INSERT INTO t VALUES (8)");
      }),
    ).rejects.toBeInstanceOf(DatabaseUnavailable);
    expect(await pid(db)).not.toBe(before);
  });

  it("reports a value it cannot send as the bug it is, not as an outage", async () => {
    const db = open(url, { poolSize: 1 });
    const before = await pid(db);
    await expect(db.transaction((tx) => pgTx(tx).query("SELECT $1::jsonb", [{ n: 1n }]))).rejects.toThrow(TypeError);
    expect(await pid(db)).toBe(before);
    expect(db.render()).toContain('moose_db_errors_total{kind="unavailable"} 0');
  });

  it("ends a query past the timeout and keeps serving", async () => {
    const db = open(url, { queryTimeoutMs: 200, poolSize: 1 });
    await expect(db.transaction((tx) => q(tx, "SELECT pg_sleep(2)"))).rejects.toBeInstanceOf(DatabaseUnavailable);
    expect(await count(db)).toBe(2);
  });

  it("refuses when no connection is free in time", async () => {
    const db = open(url, { queryTimeoutMs: 200, poolSize: 1 });
    let free!: () => void;
    const held = db.transaction(() => new Promise<void>((r) => (free = r)));
    const other = open(url, { queryTimeoutMs: 200, poolSize: 1 });
    await count(other);
    await expect(count(db)).rejects.toBeInstanceOf(DatabaseUnavailable);
    free();
    await held;
  });

  it("survives a connection the server drops mid-transaction", async () => {
    const db = open(url, { poolSize: 1 });
    await expect(
      db.transaction(async (tx) => {
        const pid = (await q(tx, "SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        await sql(admin!, `SELECT pg_terminate_backend(${pid})`);
        await new Promise((r) => setTimeout(r, 100));
        await q(tx, "SELECT 1");
      }),
    ).rejects.toBeInstanceOf(DatabaseUnavailable);
    expect(await count(db)).toBe(2);
  });

  it("refuses while the database cannot be reached", async () => {
    const db = open("postgres://u:p@127.0.0.1:1/none", { queryTimeoutMs: 300 });
    await db.start();
    await expect(db.transaction(async () => {})).rejects.toBeInstanceOf(DatabaseUnavailable);
    expect(db.render()).toContain("moose_db_schema_ready 0");
    expect(db.render()).toContain('moose_db_errors_total{kind="unavailable"} 2');
  });

  it("refuses an old schema until it is migrated, and runs on a newer one", async () => {
    const u = await fresh();
    const files = { "20260101000000_a.sql": "CREATE TABLE a (id int)" };
    const db = open(u, { migrationsDir: migrations(files) });
    await expect(db.transaction(async () => {})).rejects.toThrow("20260101000000_a");
    // A later version's migration too: this Pod does not mind.
    await migrate({ url: u, dir: migrations({ ...files, "20260301000000_c.sql": "CREATE TABLE c (id int)" }), log: quiet });
    await db.transaction((tx) => q(tx, "SELECT * FROM a"));
    expect(db.render()).toContain("moose_db_schema_ready 1");
  });

  it("applies an earlier-named file merged later and undoes a failing one", async () => {
    const u = await fresh();
    const b = { "20260201000000_b.sql": "CREATE TABLE b (id int)" };
    const a = { "20260101000000_a.sql": "CREATE TABLE a (id int)" };
    await migrate({ url: u, dir: migrations(b), log: quiet });
    expect(await migrate({ url: u, dir: migrations({ ...a, ...b }), log: quiet })).toEqual(Object.keys(a).map((f) => f.slice(0, -4)));
    const bad = { "20260301000000_c.sql": "CREATE TABLE c (id int); SELECT nope" };
    await expect(migrate({ url: u, dir: migrations({ ...a, ...b, ...bad }), log: quiet })).rejects.toThrow("nope");
    expect((await sql(u, "SELECT to_regclass('c') AS c")).rows[0].c).toBeNull();
  });

  it("keeps an extension's migrations apart from the bot's", async () => {
    const u = await fresh();
    const ext = { dir: migrations({ "20260101000000_x.sql": "CREATE TABLE ext_x (id int)" }), table: "ext_x_migrations" };
    await migrate({ url: u, log: quiet });
    const core = (await sql(u, "SELECT * FROM schema_migrations ORDER BY id")).rows;
    const db = open(u);
    const pending = () => db.transaction((tx) => pendingMigrations(pgTx(tx), ext.dir, ext.table));
    expect(await pending()).toEqual(["20260101000000_x"]);
    expect(await migrate({ url: u, log: quiet, ...ext })).toEqual(["20260101000000_x"]);
    expect(await migrate({ url: u, log: quiet, ...ext })).toEqual([]);
    expect(await pending()).toEqual([]);
    expect((await sql(u, "SELECT * FROM schema_migrations ORDER BY id")).rows).toEqual(core);
    expect(await migrate({ url: u, log: quiet })).toEqual([]);
  });

  it("runs the shipped migrations directory, whose README is not a migration", async () => {
    await expect(migrate({ url: await fresh(), log: quiet })).resolves.toBeDefined();
  });

  it("gives up on a locked table instead of queueing everyone behind the migration", async () => {
    const u = await fresh();
    const a = { "20260101000000_a.sql": "CREATE TABLE a (id int)" };
    await migrate({ url: u, dir: migrations(a), log: quiet });
    const reader = new pg.Client({ connectionString: u });
    await reader.connect();
    await reader.query("BEGIN; SELECT * FROM a");
    try {
      const dir = migrations({ ...a, "20260201000000_b.sql": "ALTER TABLE a ADD COLUMN n int" });
      await expect(migrate({ url: u, dir, log: quiet, lockTimeoutMs: 200 })).rejects.toThrow("lock timeout");
    } finally {
      await reader.end();
    }
  });

  it("runs each migration once when two processes migrate at once", async () => {
    const u = await fresh();
    // Slow enough that the second process arrives while the first is inside.
    const dir = migrations({ "20260101000000_once.sql": "CREATE TABLE once (id int); INSERT INTO once VALUES (1); SELECT pg_sleep(3)" });
    const node = () => run(process.execPath, ["--import", "tsx", "src/index.ts", "migrate", dir], { env: { ...process.env, DATABASE_MIGRATION_URL: u } });
    const out = await Promise.allSettled([node(), node()]);
    // The one that finds the lock taken fails and leaves it to its Job's retry.
    const won = out.filter((o) => o.status === "fulfilled");
    expect(won).toHaveLength(1);
    expect(won[0]!.value.stdout).toContain('"migration applied"');
    expect((out.find((o) => o.status === "rejected")!.reason as { stdout: string }).stdout).toContain("Another migration is already running");
    expect((await node()).stdout).toContain("database schema is current");
    expect((await sql(u, "SELECT count(*) FROM once")).rows[0].count).toBe("1");
  }, 30_000);

  // As on a managed server: the administrator has CREATEROLE and owns the database, and is no superuser. Role names
  // of the test's own, since roles belong to the server and one here may be a real Moose's.
  it("sets up the two accounts as a non-superuser administrator: rows for one, the schema for the other", async () => {
    const tag = randomBytes(6).toString("hex");
    const [dba, owner, app] = [`t_dba_${tag}`, `t_owner_${tag}`, `t_app_${tag}`];
    const password = randomBytes(12).toString("hex");
    await sql(admin!, `CREATE ROLE ${dba} LOGIN CREATEROLE PASSWORD '${password}'`);
    roles.push(owner, app, dba);
    const u = await fresh();
    await sql(admin!, `ALTER DATABASE ${new URL(u).pathname.slice(1)} OWNER TO ${dba}`);
    const script = readFileSync("deploy/postgres/roles.sql", "utf8").replaceAll("moose_owner", owner).replaceAll("moose_app", app);
    await sql(as(u, dba, password), script);
    await sql(as(u, dba, password), script);
    for (const role of [owner, app]) await sql(as(u, dba, password), `ALTER ROLE ${role} PASSWORD '${password}'`);

    const dir = migrations({ "20260101000000_a.sql": "CREATE TABLE a (id serial PRIMARY KEY)" });
    await migrate({ url: as(u, owner, password), dir, log: quiet });
    const db = open(as(u, app, password), { migrationsDir: dir });
    await db.transaction(async (tx) => {
      await q(tx, "INSERT INTO a DEFAULT VALUES");
      await q(tx, "UPDATE a SET id = id");
      await q(tx, "DELETE FROM a");
    });
    await expect(db.transaction((tx) => q(tx, "CREATE TABLE b (id int)"))).rejects.toThrow("permission denied");
    await expect(db.transaction((tx) => q(tx, "DROP TABLE a"))).rejects.toThrow("must be owner");
    // What the administrator's backup needs.
    await sql(as(u, dba, password), "SELECT * FROM a");
  });
});
