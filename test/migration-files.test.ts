import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate, MIGRATIONS_DIR, pendingMigrations } from "../src/db/migrate.js";

// node-pg-migrate runs any other file it finds, and reads "-- up migration" comments as section markers.
it("holds only README.md and named SQL files without section markers", () => {
  for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f !== "README.md")) {
    expect(f).toMatch(/^\d{14}_[a-z0-9_]+\.sql$/);
    expect(readFileSync(join(MIGRATIONS_DIR, f), "utf8")).not.toMatch(/^\s*--[\s-]*(up|down)\s+migration/im);
  }
});

it("takes no migrations table name that would be more than a name in SQL", async () => {
  for (const table of ["", "a b", 'a"; DROP TABLE x', "public.a", "A", "a".repeat(64)]) {
    await expect(migrate({ url: "postgres://u:p@127.0.0.1:1/x", table, log: { info: () => {} } }), table).rejects.toThrow("is not a migrations table name");
    await expect(pendingMigrations({} as never, MIGRATIONS_DIR, table), table).rejects.toThrow("is not a migrations table name");
  }
});
