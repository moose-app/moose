import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Logger } from "pino";
import type { PgTx } from "./index.js";

// Migrations are `migrations/<yyyymmddhhmmss>_<name>.sql` at the repo root (migrations/README.md), applied in name
// order by `node dist/index.js migrate`, as the migration account. The bot never applies one.

export const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));
const NAME = /^\d{14}_[a-z0-9_]+\.sql$/;
/** pg_advisory_lock key, one per database: whoever holds it migrates, the others wait and then find nothing to do. */
const LOCK_KEY = 7_019_001;
/** How long a migration waits for a table lock. While it waits, the bot's queries on that table queue behind it. */
const LOCK_TIMEOUT_MS = 5000;

interface Migration {
  name: string;
  sql: string;
  checksum: string;
}

export function readMigrations(dir = MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  return files.map((name) => {
    if (!NAME.test(name)) throw new Error(`migrations/${name}: name it <yyyymmddhhmmss>_<name>.sql`);
    const sql = readFileSync(join(dir, name), "utf8");
    return { name, sql, checksum: createHash("sha256").update(sql).digest("hex") };
  });
}

/**
 * This version's migrations the database has not applied. Ones it has and this version does not know are fine: an old
 * Pod runs on a newer schema during a rollout.
 */
export async function pendingMigrations(tx: PgTx, dir = MIGRATIONS_DIR): Promise<string[]> {
  const wanted = readMigrations(dir).map((m) => m.name);
  if (!wanted.length) {
    await tx.query("SELECT 1");
    return [];
  }
  // to_regclass: a missing table must not abort the transaction.
  const table = await tx.query<{ found: boolean }>("SELECT to_regclass('schema_migrations') IS NOT NULL AS found");
  if (!table.rows[0]!.found) return wanted;
  const applied = new Set((await tx.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
  return wanted.filter((n) => !applied.has(n));
}

/** Applies what is pending, each file in its own transaction; returns the names applied by this call. */
export async function migrate(o: { url: string; dir?: string; log: Pick<Logger, "info">; lockTimeoutMs?: number }): Promise<string[]> {
  const migrations = readMigrations(o.dir);
  const client = new pg.Client({ connectionString: o.url, connectionTimeoutMillis: 10_000 });
  // A lost connection also fails the query in flight, which reports it.
  client.on("error", () => {});
  await client.connect();
  try {
    // Session-level: released when the connection closes, however this process ends.
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const { rows } = await client.query<{ name: string; checksum: string }>("SELECT name, checksum FROM schema_migrations");
    const applied = new Map(rows.map((r) => [r.name, r.checksum]));
    const done: string[] = [];
    for (const m of migrations) {
      const checksum = applied.get(m.name);
      if (checksum !== undefined) {
        if (checksum !== m.checksum) throw new Error(`migrations/${m.name} changed after it was applied: add a new file instead`);
        continue;
      }
      await client.query("BEGIN");
      await client.query("SELECT set_config('lock_timeout', $1, true)", [String(o.lockTimeoutMs ?? LOCK_TIMEOUT_MS)]);
      await client.query(m.sql);
      await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [m.name, m.checksum]);
      await client.query("COMMIT");
      o.log.info({ migration: m.name }, "migration applied");
      done.push(m.name);
    }
    return done;
  } finally {
    await client.end();
  }
}

/** `node dist/index.js migrate [dir]`: exit code 0 when the schema is current. */
export async function migrateMain(args: string[], env: NodeJS.ProcessEnv, log: Pick<Logger, "info" | "error">): Promise<number> {
  const url = env.DATABASE_MIGRATION_URL;
  if (!url) {
    log.error("DATABASE_MIGRATION_URL is not set");
    return 2;
  }
  try {
    const applied = await migrate({ url, log, ...(args[0] && { dir: args[0] }) });
    log.info({ applied: applied.length }, "database schema is current");
    return 0;
  } catch (err) {
    log.error({ err }, "migration failed");
    return 1;
  }
}
