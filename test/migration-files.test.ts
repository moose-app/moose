import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MIGRATIONS_DIR } from "../src/db/migrate.js";

// node-pg-migrate runs any other file it finds, and reads "-- up migration" comments as section markers.
it("holds only README.md and named SQL files without section markers", () => {
  for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f !== "README.md")) {
    expect(f).toMatch(/^\d{14}_[a-z0-9_]+\.sql$/);
    expect(readFileSync(join(MIGRATIONS_DIR, f), "utf8")).not.toMatch(/^\s*--[\s-]*(up|down)\s+migration/im);
  }
});
