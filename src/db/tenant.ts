import { AsyncLocalStorage } from "node:async_hooks";
import { inOpenTransaction } from "./tx.js";

// Whose rows a transaction sees (docs/design/025-tenancy.md). `Database` gives the scope's tenant to PostgreSQL at the
// start of each transaction; the tables' row level security does the rest.

export const DEFAULT_TENANT = "default";
/** The tables' CHECK too (migrations/20270101000000_tenant_id.sql). */
const TENANT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

const scope = new AsyncLocalStorage<string>();

export function currentTenant(): string {
  return scope.getStore() ?? DEFAULT_TENANT;
}

/**
 * Runs `fn`, and what it starts, as tenant `id`. Only from what code knows for certain, such as the configuration or a
 * verified credential: never from a model, a message or a request parameter. Throws inside another tenant's open
 * transaction.
 */
export function withTenant<T>(id: string, fn: () => T): T {
  // Not quoted in the error: a bad id may be anything.
  if (typeof id !== "string" || !TENANT_ID.test(id)) throw new Error("invalid tenant id");
  if (id !== currentTenant() && inOpenTransaction()) throw new Error("cannot change the tenant inside a transaction");
  return scope.run(id, fn);
}
