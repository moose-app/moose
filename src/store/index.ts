// The contracts the features on the database are built against (docs/design/019 §1). Each feature owns its tables and
// its PostgreSQL implementation; test/doubles/store.ts has in-memory ones, and test/contracts/ the suite every
// implementation passes.
//
// All of them:
// - every method runs in the caller's transaction (src/db/tx.ts), so writes of several contracts commit together: a
//   finished job and the inbox event that wakes its session are one transaction;
// - a refusal (an error below) leaves the transaction usable, so implementations check instead of letting a statement
//   fail;
// - a lease has an epoch that rises each time the thing is taken. Expiry lets another take it; until one does, the
//   holder keeps it and may renew. A write with an epoch that is no longer the latest, or after release, is LeaseLost.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export class LeaseLost extends Error {
  constructor(what: string) {
    super(`lease lost: ${what}`);
    this.name = "LeaseLost";
  }
}

export type { Transactor, Tx } from "../db/tx.js";
