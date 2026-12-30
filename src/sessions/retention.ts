import type { Logger } from "pino";
import type { Transactor, Tx } from "../store/index.js";
import { PgSessions, PURGE_BATCH } from "./pg.js";

const EVERY_MS = 3_600_000;

/** Deletes expired session content now and hourly; every replica may run it. */
export function startRetention(db: Transactor, log: Pick<Logger, "info" | "warn">, records: { purge(tx: Tx): Promise<number> } = new PgSessions()) {
  const run = async () => {
    let entries = 0;
    try {
      // A transaction per batch: what is deleted stays deleted if a later one fails.
      for (let n = PURGE_BATCH; n >= PURGE_BATCH; entries += n) n = await db.transaction((tx) => records.purge(tx));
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
