import pg from "pg";
import type { Logger } from "pino";
import { pendingMigrations } from "./migrate.js";
import { currentTenant, DEFAULT_TENANT } from "./tenant.js";
import { DatabaseUnavailable, inTransaction, Tx, type Transactor } from "./tx.js";

export { currentTenant, DEFAULT_TENANT, withTenant } from "./tenant.js";
export { DatabaseUnavailable, Tx, type Transactor } from "./tx.js";

// PostgreSQL (docs/design/019 §1): the pool, transactions and the schema check. Never a fallback: without the database
// the features that need it refuse, and what runs without it (admission, the O2 panel) does not come through here.

const SCHEMA_RETRY_MS = 30_000;
/** A client-side backstop for a server that stops answering, past the server's statement_timeout. */
const CLIENT_TIMEOUT_SLACK_MS = 500;

export class PgTx extends Tx {
  /** Set by a connection failure: the connection is thrown away. */
  broken = false;

  constructor(
    private client: pg.PoolClient,
    private onError: (err: unknown) => unknown,
    private tenant: string,
  ) {
    super();
  }

  /** `$1`-style parameters. A failed statement aborts the transaction: avoid errors with ON CONFLICT and the like. */
  async query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>> {
    if (this.done) throw new Error("this transaction has ended");
    // A tx handed to another tenant's code.
    if (currentTenant() !== this.tenant) throw new Error("this transaction is another tenant's");
    return this.send<R>(text, values);
  }

  /** `query` without the check, for the COMMIT or ROLLBACK that ends the transaction. */
  async send<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>> {
    try {
      return await this.client.query<R>(text, values);
    } catch (err) {
      // A value the driver cannot serialise: the caller's bug, and the connection is fine.
      if (err instanceof TypeError) throw err;
      // No SQLSTATE: the driver's own error (socket, client timeout), after which the connection cannot be trusted.
      // Nor can one to a server that no longer takes writes, as after a failover.
      if (!(err instanceof pg.DatabaseError) || err.code === READ_ONLY_SQLSTATE) this.broken = true;
      throw this.onError(err);
    }
  }
}

/** The Postgres side of a store: the Tx it was given must come from `Database.transaction`. */
export function pgTx(tx: Tx): PgTx {
  if (!(tx instanceof PgTx)) throw new Error("not a PostgreSQL transaction");
  return tx;
}

/** Whether a table's tenant policy does nothing for this account. */
async function exemptFromPolicies(tx: PgTx): Promise<boolean> {
  const { rows } = await tx.query<{ exempt: boolean }>(
    "SELECT EXISTS (SELECT FROM pg_class WHERE relrowsecurity AND pg_table_is_visible(oid) AND NOT row_security_active(oid)) AS exempt",
  );
  return rows[0]!.exempt;
}

const READ_ONLY_SQLSTATE = "25006";
/** SQLSTATE classes meaning the database cannot serve: connection, resources, operator intervention (timeouts too). */
const UNAVAILABLE_SQLSTATE = /^(08|53|57|58|25006|25P03|28|3D)/;

export interface DatabaseOptions {
  url: string;
  poolSize: number;
  queryTimeoutMs: number;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** Tests only. */
  migrationsDir?: string;
  /** Tests only: tenants other than the default one, which the tables' keys do not allow yet (docs/design/025 §5). */
  anyTenant?: boolean;
}

export class Database implements Transactor {
  private pool: pg.Pool;
  private ready = false;
  private checking: Promise<void> | undefined;
  private retry: NodeJS.Timeout | undefined;
  private errors = { unavailable: 0, query: 0 };

  constructor(private o: DatabaseOptions) {
    this.pool = new pg.Pool({
      connectionString: o.url,
      max: o.poolSize,
      // Also bounds the wait for a free connection.
      connectionTimeoutMillis: o.queryTimeoutMs,
      statement_timeout: o.queryTimeoutMs,
      query_timeout: o.queryTimeoutMs + CLIENT_TIMEOUT_SLACK_MS,
      // A Pod that stalls inside a transaction does not keep its locks.
      idle_in_transaction_session_timeout: o.queryTimeoutMs * 5,
    });
    // An idle connection the server drops; unhandled, it would end the process.
    this.pool.on("error", (err) => o.log.warn({ err: err.message }, "database connection lost"));
  }

  /** Checks the schema now and, until it is current, every 30 s. Never throws: the bot starts without the database. */
  async start(): Promise<void> {
    try {
      await this.checkSchema();
      this.o.log.info("database ready");
    } catch (err) {
      this.o.log.error({ err: (err as Error).message }, "database not ready; the features that need it are off");
      this.retry = setTimeout(() => void this.start(), SCHEMA_RETRY_MS).unref();
    }
  }

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const tenant = currentTenant();
    if (tenant !== DEFAULT_TENANT && !this.o.anyTenant) throw new Error(`only the tenant "${DEFAULT_TENANT}" is supported`);
    return inTransaction(this, async () => {
      if (!this.ready) await this.checkSchema();
      return this.run(fn);
    });
  }

  async close(): Promise<void> {
    clearTimeout(this.retry);
    await this.pool.end();
  }

  /** Prometheus lines for GET /metrics. */
  render(): string[] {
    const { totalCount, idleCount, waitingCount } = this.pool;
    return [
      "# HELP neotags_db_pool_connections Database pool connections on this Pod, and requests waiting for one.",
      "# TYPE neotags_db_pool_connections gauge",
      `neotags_db_pool_connections{state="active"} ${totalCount - idleCount}`,
      `neotags_db_pool_connections{state="idle"} ${idleCount}`,
      `neotags_db_pool_connections{state="waiting"} ${waitingCount}`,
      "# HELP neotags_db_pool_max Database pool size.",
      "# TYPE neotags_db_pool_max gauge",
      `neotags_db_pool_max ${this.o.poolSize}`,
      "# HELP neotags_db_errors_total Database errors: unavailable (connect, timeout, lost connection) or a failed query.",
      "# TYPE neotags_db_errors_total counter",
      ...Object.entries(this.errors).map(([kind, n]) => `neotags_db_errors_total{kind="${kind}"} ${n}`),
      "# HELP neotags_db_schema_ready 1 once the database was reached and every migration of this version is applied.",
      "# TYPE neotags_db_schema_ready gauge",
      `neotags_db_schema_ready ${this.ready ? 1 : 0}`,
    ];
  }

  private checkSchema(): Promise<void> {
    this.checking ??= (async () => {
      // Whatever the check fails on (missing grants too), the database cannot be used yet.
      const { pending, exempt } = await this.run(async (tx) => {
        const pending = await pendingMigrations(pgTx(tx), this.o.migrationsDir);
        return { pending, exempt: !pending.length && (await exemptFromPolicies(pgTx(tx))) };
      }).catch((err: unknown) => {
        throw err instanceof DatabaseUnavailable ? err : new DatabaseUnavailable(`cannot check the database schema: ${(err as Error).message}`, { cause: err });
      });
      if (pending.length) {
        this.errors.unavailable++;
        throw new DatabaseUnavailable(`database schema is behind: run "migrate" (not applied: ${pending.join(", ")})`);
      }
      if (exempt) this.o.log.warn("the database account bypasses row level security: it owns the tables or is a member of their owner, is a superuser, or has BYPASSRLS; use moose_app (docs/database.md)");
      this.ready = true;
    })().finally(() => (this.checking = undefined));
    return this.checking;
  }

  private mapError = (err: unknown): unknown => {
    const code = err instanceof pg.DatabaseError ? err.code : undefined;
    if (code !== undefined && !UNAVAILABLE_SQLSTATE.test(code)) {
      this.errors.query++;
      return err;
    }
    this.errors.unavailable++;
    return new DatabaseUnavailable(`database unavailable: ${(err as Error).message}`, { cause: err });
  };

  private async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    let client: pg.PoolClient;
    try {
      client = await this.pool.connect();
    } catch (err) {
      throw this.mapError(err);
    }
    // The pool listens only while a connection is idle; a drop between two queries must not end the process.
    const dropped = () => (tx.broken = true);
    const tenant = currentTenant();
    const tx = new PgTx(client, this.mapError, tenant);
    client.on("error", dropped);
    try {
      await tx.query("BEGIN");
      // Always, and for this transaction only: nothing of it is left for the connection's next one.
      await tx.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
      // Ended as soon as `fn` settles: a branch of it still running must not queue a statement behind the ROLLBACK,
      // where it would commit on its own.
      // The async wrapper: a callback may throw before it returns a promise.
      const result = await (async () => fn(tx))().finally(() => (tx.done = true));
      // After a failed statement that `fn` swallowed, COMMIT "succeeds" by rolling back.
      const { command } = await tx.send("COMMIT");
      if (command !== "COMMIT") throw new Error("transaction rolled back: a statement in it failed");
      return result;
    } catch (err) {
      if (!tx.broken) await tx.send("ROLLBACK").catch(() => (tx.broken = true));
      throw err;
    } finally {
      client.off("error", dropped);
      client.release(tx.broken);
    }
  }
}
