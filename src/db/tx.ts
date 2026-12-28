import { AsyncLocalStorage } from "node:async_hooks";

// The unit of work the store contracts (src/store/) compose: everything written through one Tx commits together or
// not at all (docs/design/019-state-store-and-coding-runners.md §1).

/** An open transaction. Valid only inside the callback that got it; each implementation has its own subclass. */
export abstract class Tx {
  /** Set when the transaction has ended; a later use is a bug. */
  done = false;
}

export interface Transactor {
  /**
   * Runs `fn` in a transaction: commits when it resolves, rolls back when it throws. A transaction inside a
   * transaction throws. Do no I/O but the store's inside: the database ends a transaction left idle.
   * Throws DatabaseUnavailable when the database cannot be reached, is too slow or has not been migrated; from a
   * commit, the outcome is unknown, so a retry must be safe (the contracts' idempotency keys).
   */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

/** Callers fail closed: an asynchronous entry answers 503, a write does not happen. */
export class DatabaseUnavailable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DatabaseUnavailable";
  }
}

const open = new AsyncLocalStorage<{ owner: object; done: boolean }>();

/** Whether this code runs inside a transaction that has not ended. */
export function inOpenTransaction(): boolean {
  const scope = open.getStore();
  return !!scope && !scope.done;
}

/** For Transactor implementations: runs `fn` as `owner`'s transaction, refusing a nested one. */
export function inTransaction<T>(owner: object, fn: () => Promise<T>): Promise<T> {
  const outer = open.getStore();
  // `done`: work a transaction started and left behind still sees its store.
  if (outer?.owner === owner && !outer.done) return Promise.reject(new Error("nested transaction: pass the tx you have"));
  const scope = { owner, done: false };
  return open.run(scope, () => fn().finally(() => (scope.done = true)));
}
