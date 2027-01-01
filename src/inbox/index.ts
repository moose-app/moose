import type { Logger } from "pino";
import type { InboxConfig } from "../config/inbox.js";
import type { Transactor } from "../store/index.js";
import { PgInbox } from "./pg.js";
import { InboxWorker } from "./worker.js";

export { PgInbox } from "./pg.js";
export { InboxWorker, PermanentError, type Batch, type Handler } from "./worker.js";

/**
 * The inbox and this Pod's worker. An entry verifies the request, `inbox.add`s the event in a transaction and only then
 * answers (503 on DatabaseUnavailable); what runs it is registered with `worker.handle` before `worker.start`.
 */
export function createInbox(o: { db: Transactor; cfg: InboxConfig; holder: string; known?: Set<string>; log: Pick<Logger, "info" | "warn" | "error"> }) {
  const inbox = new PgInbox();
  return { inbox, worker: new InboxWorker({ db: o.db, inbox, holder: o.holder, log: o.log, ...(o.known && { known: o.known }), ...o.cfg }) };
}
