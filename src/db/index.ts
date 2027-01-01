import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import type { Logger } from "pino";
import { pendingMigrations } from "./migrate.js";
import { DatabaseUnavailable, inTransaction, Tx, type Transactor } from "./tx.js";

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
  ) {
    super();
  }

  /** `$1`-style parameters. A failed statement aborts the transaction: avoid errors with ON CONFLICT and the like. */
  async query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>> {
    if (this.done) throw new Error("this transaction has ended");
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
}

export class Database implements Transactor {
  private pool: pg.Pool;
  private ready = false;
  private checking: Promise<void> | undefined;
  private retry: NodeJS.Timeout | undefined;
  private closed = false;
  private errors = { unavailable: 0, query: 0 };
  private open = new AsyncLocalStorage<PgTx>();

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
      // `close` came while this check ran: a retry would fail on the ended pool, again and again.
      if (this.closed) return;
      this.o.log.error({ err: (err as Error).message }, "database not ready; the features that need it are off");
      this.retry = setTimeout(() => void this.start(), SCHEMA_RETRY_MS).unref();
    }
  }

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return inTransaction(this, async () => {
      if (!this.ready) await this.checkSchema();
      return this.run((tx) => this.open.run(tx as PgTx, () => fn(tx)));
    });
  }

  /** The transaction the caller is inside, for one who must not take a second connection. */
  joined(): Tx | undefined {
    const tx = this.open.getStore();
    return tx && !tx.done ? tx : undefined;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.retry);
    await this.pool.end();
  }

  /** Prometheus lines for GET /metrics. */
  render(): string[] {
    const { totalCount, idleCount, waitingCount } = this.pool;
    return [
      "# HELP moose_db_pool_connections Database pool connections on this Pod, and requests waiting for one.",
      "# TYPE moose_db_pool_connections gauge",
      `moose_db_pool_connections{state="active"} ${totalCount - idleCount}`,
      `moose_db_pool_connections{state="idle"} ${idleCount}`,
      `moose_db_pool_connections{state="waiting"} ${waitingCount}`,
      "# HELP moose_db_pool_max Database pool size.",
      "# TYPE moose_db_pool_max gauge",
      `moose_db_pool_max ${this.o.poolSize}`,
      "# HELP moose_db_errors_total Database errors: unavailable (connect, timeout, lost connection) or a failed query.",
      "# TYPE moose_db_errors_total counter",
      ...Object.entries(this.errors).map(([kind, n]) => `moose_db_errors_total{kind="${kind}"} ${n}`),
      "# HELP moose_db_schema_ready 1 once the database was reached and every migration of this version is applied.",
      "# TYPE moose_db_schema_ready gauge",
      `moose_db_schema_ready ${this.ready ? 1 : 0}`,
    ];
  }

  private checkSchema(): Promise<void> {
    this.checking ??= (async () => {
      // Whatever the check fails on (missing grants too), the database cannot be used yet.
      const pending = await this.run((tx) => pendingMigrations(pgTx(tx), this.o.migrationsDir)).catch((err: unknown) => {
        throw err instanceof DatabaseUnavailable ? err : new DatabaseUnavailable(`cannot check the database schema: ${(err as Error).message}`, { cause: err });
      });
      if (pending.length) {
        this.errors.unavailable++;
        throw new DatabaseUnavailable(`database schema is behind: run "migrate" (not applied: ${pending.join(", ")})`);
      }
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
    const tx = new PgTx(client, this.mapError);
    client.on("error", dropped);
    try {
      await tx.query("BEGIN");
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
