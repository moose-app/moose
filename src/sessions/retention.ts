import type { Logger } from "pino";
import type { Transactor, Tx } from "../store/index.js";
import { PgSessions, PURGE_BATCH, type PurgeCursor } from "./pg.js";

const EVERY_MS = 3_600_000;

export interface Expiring {
  /** Deletes one batch: how much, and with `next`, where the following one starts. A number: a full batch has another. */
  purge(tx: Tx, limit?: number, from?: PurgeCursor): Promise<number | { deleted: number; next?: PurgeCursor }>;
}

/** Deletes expired session content now and hourly; every replica may run it. */
export function startRetention(db: Transactor, log: Pick<Logger, "info" | "warn">, records: Expiring = new PgSessions()) {
  const run = async () => {
    let entries = 0;
    try {
      // A transaction per batch: what is deleted stays deleted if a later one fails.
      for (let from: PurgeCursor | undefined, more = true; more; ) {
        const batch = await db.transaction((tx) => records.purge(tx, PURGE_BATCH, from));
        entries += typeof batch === "number" ? batch : batch.deleted;
        from = typeof batch === "number" ? undefined : batch.next;
        more = typeof batch === "number" ? batch >= PURGE_BATCH : from !== undefined;
      }
      if (entries) log.info({ entries }, "expired session content deleted");
    } catch (err) {
      log.warn({ err: (err as Error).message }, "could not delete expired session content");
    }
  };
  let running = run();
  const timer = setInterval(() => void (running = run()), EVERY_MS).unref();
  /** Resolves once the pass under way has ended. */
  const stop = (): Promise<void> => {
    clearInterval(timer);
    return running;
  };
  return { stop };
}
