import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Database, pgTx } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import type { Freeze } from "../src/store/write-controls.js";
import { checkWrite } from "../src/store/write-controls.js";
import { PgWriteControls } from "../src/write-controls/postgres.js";
import { writeControlsContract } from "./contracts/store.js";

// Against a real PostgreSQL, as test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

describe.skipIf(!admin)("write controls on PostgreSQL", () => {
  const name = `wc_${randomBytes(6).toString("hex")}`;
  const url = () => Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
  let db: Database;

  async function sql(at: string, text: string) {
    const c = new pg.Client({ connectionString: at });
    await c.connect();
    try {
      return await c.query(text);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    await sql(admin!, `CREATE DATABASE ${name}`);
    await migrate({ url: url(), log: quiet });
    db = new Database({ url: url(), poolSize: 8, queryTimeoutMs: 5000, log: quiet });
  });
  afterAll(async () => {
    await db?.close();
    await sql(admin!, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });

  writeControlsContract(async (freezes?: Freeze[]) => {
    await sql(url(), "TRUNCATE write_controls");
    return { db, store: new PgWriteControls(freezes) };
  });

  it("is seen by another process as soon as it returns", async () => {
    await sql(url(), "TRUNCATE write_controls");
    const other = new Database({ url: url(), poolSize: 1, queryTimeoutMs: 5000, log: quiet });
    try {
      const target = { kind: "action" as const, cluster: "c1", actionType: "restart" };
      expect((await checkWrite(other, new PgWriteControls(), target)).allowed).toBe(true);
      await db.transaction((tx) => new PgWriteControls().stop(tx, { level: "actions", scope: {}, actor: "u1", reason: "r" }));
      expect(await checkWrite(other, new PgWriteControls(), target)).toMatchObject({ allowed: false, by: "stop" });
    } finally {
      await other.close();
    }
  });

  // The roles belong to the server, so the test uses one of its own and runs the migration's revoke for it.
  it("lets the app account add rows and never change them", async () => {
    const role = `t_app_${randomBytes(6).toString("hex")}`;
    const revoke = readFileSync("migrations/20261227041225_write_controls.sql", "utf8")
      .match(/DO \$\$[\s\S]*\$\$;/)![0]
      .replaceAll("moose_app", role);
    await sql(url(), `CREATE ROLE ${role}; GRANT SELECT, INSERT, UPDATE, DELETE ON write_controls TO ${role}; ${revoke}`);
    try {
      await sql(url(), `SET ROLE ${role}; INSERT INTO write_controls (kind, level, actor, reason) VALUES ('stop', 'actions', 'u', 'r')`);
      for (const change of ["UPDATE write_controls SET reason = 'x'", "DELETE FROM write_controls"]) {
        await expect(sql(url(), `SET ROLE ${role}; ${change}`)).rejects.toThrow("permission denied");
      }
    } finally {
      await sql(url(), `DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
  });

  it("refuses a self-approved exemption in the table too", async () => {
    await expect(db.transaction((tx) => pgTx(tx).query("INSERT INTO write_controls (kind, action_id, requester, actor, reason) VALUES ('exemption', 'a', 'u', 'u', 'r')"))).rejects.toThrow(
      "check constraint",
    );
  });
});
