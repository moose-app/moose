import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runner } from "node-pg-migrate";
import pg from "pg";
import type { Logger } from "pino";
import type { PgTx } from "./index.js";

// Migrations are `migrations/<yyyymmddhhmmss>_<name>.sql` at the repo root (migrations/README.md), applied by
// node-pg-migrate through `node dist/index.js migrate`, as the migration account. The bot never applies one.
// An extension (docs/design/026-extensions.md) has a directory and a migrations table of its own for the same functions;
// neither set touches the other's tables.

export const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));
/** Which of this version's files are applied. */
export const MIGRATIONS_TABLE = "schema_migrations";
const TABLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
/** How long a migration waits for a table lock. While it waits, the bot's queries on that table queue behind it. */
const LOCK_TIMEOUT_MS = 5000;

/** The name goes into SQL as it is. */
function checkedTable(table: string): string {
  if (!TABLE_NAME.test(table)) throw new Error(`${JSON.stringify(table)} is not a migrations table name`);
  return table;
}

/**
 * This version's migrations the database has not applied. Ones it has and this version does not know are fine: an old
 * Pod runs on a newer schema during a rollout.
 */
export async function pendingMigrations(tx: PgTx, dir = MIGRATIONS_DIR, table = MIGRATIONS_TABLE): Promise<string[]> {
  checkedTable(table);
  // The library records a file under its name without the extension.
  const wanted = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => f.slice(0, -4));
  if (!wanted.length) {
    await tx.query("SELECT 1");
    return [];
  }
  // to_regclass: a missing table must not abort the transaction.
  const recorded = await tx.query<{ found: boolean }>("SELECT to_regclass($1) IS NOT NULL AS found", [table]);
  if (!recorded.rows[0]!.found) return wanted;
  const applied = new Set((await tx.query<{ name: string }>(`SELECT name FROM ${table}`)).rows.map((r) => r.name));
  return wanted.filter((n) => !applied.has(n));
}

/** Applies what is pending, each file in its own transaction; returns the names applied by this call. */
export async function migrate(o: { url: string; dir?: string; table?: string; log: Pick<Logger, "info">; lockTimeoutMs?: number }): Promise<string[]> {
  const table = checkedTable(o.table ?? MIGRATIONS_TABLE);
  const client = new pg.Client({ connectionString: o.url, connectionTimeoutMillis: 10_000 });
  // A lost connection also fails the query in flight, which reports it.
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("SELECT set_config('lock_timeout', $1, false)", [String(o.lockTimeoutMs ?? LOCK_TIMEOUT_MS)]);
    const say = (msg: string) => o.log.info(msg);
    // The library's advisory lock stays in its default mode: a second run fails at once and its Job retries. Waiting
    // for that lock would run into lock_timeout.
    const applied = await runner({
      dbClient: client,
      dir: o.dir ?? MIGRATIONS_DIR,
      ignorePattern: "\\..*|.*\\.md",
      migrationsTable: table,
      direction: "up",
      singleTransaction: false,
      // A branch merged later may carry an earlier timestamp.
      checkOrder: false,
      logger: { debug: () => {}, info: say, warn: say, error: say },
    });
    for (const m of applied) o.log.info({ migration: m.name }, "migration applied");
    return applied.map((m) => m.name);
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
