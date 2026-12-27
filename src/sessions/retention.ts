import type { Logger } from "pino";
import type { Transactor, Tx } from "../store/index.js";
import { PgSessions } from "./pg.js";

const EVERY_MS = 3_600_000;

/** Deletes expired session content now and hourly; every replica may run it. */
export function startRetention(db: Transactor, log: Pick<Logger, "info" | "warn">, records: { purge(tx: Tx): Promise<number> } = new PgSessions()) {
  const run = async () => {
    try {
      const entries = await db.transaction((tx) => records.purge(tx));
      if (entries) log.info({ entries }, "expired session content deleted");
    } catch (err) {
      log.warn({ err: (err as Error).message }, "could not delete expired session content");
    }
  };
  void run();
  const timer = setInterval(() => void run(), EVERY_MS).unref();
  return { stop: () => clearInterval(timer) };
}
