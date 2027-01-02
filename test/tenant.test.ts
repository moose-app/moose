import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";

// The tenant column (docs/design/029-tenant-column.md). Needs MOOSE_TEST_DATABASE_URL (see database.test.ts).
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

describe.skipIf(!admin)("the tenant column", () => {
  const created: string[] = [];

  async function sql(url: string, ...texts: string[]): Promise<pg.QueryResult> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      let r!: pg.QueryResult;
      for (const t of texts) r = await c.query(t);
      return r;
    } finally {
      await c.end();
    }
  }

  async function fresh(): Promise<string> {
    const name = `t_${randomBytes(6).toString("hex")}`;
    await sql(admin!, `CREATE DATABASE ${name}`);
    created.push(name);
    return Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
  }

  afterAll(async () => {
    for (const name of created) await sql(admin!, `DROP DATABASE ${name} WITH (FORCE)`);
  });

  it("is on every table, as migrations/README.md says", async () => {
    const url = await fresh();
    await migrate({ url, log: quiet });
    const { rows } = await sql(
      url,
      `SELECT c.relname AS table, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required,
         pg_get_expr(d.adbin, d.adrelid) AS default,
         ARRAY(SELECT pg_get_constraintdef(k.oid) FROM pg_constraint k
           WHERE k.conrelid = c.oid AND k.contype = 'c' AND k.conkey = ARRAY[a.attnum] AND k.convalidated) AS checks
       FROM pg_class c
       LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
       LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname <> 'schema_migrations'`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(28);
    for (const row of rows) {
      expect(row).toEqual({
        table: row.table,
        type: "text",
        required: true,
        default: "COALESCE(NULLIF(current_setting('app.tenant_id'::text, true), ''::text), '0'::text)",
        checks: ["CHECK ((tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'::text))"],
      });
    }
  }, 60_000);

  it("is added to a database with rows without rewriting a table", async () => {
    const url = await fresh();
    // Stops at a day, so that later migrations are not held to this.
    const upTo = async (day: string) => {
      const dir = mkdtempSync(join(tmpdir(), "migrations-"));
      cpSync(MIGRATIONS_DIR, dir, { recursive: true, filter: (f) => !f.endsWith(".sql") || basename(f) < day });
      await migrate({ url, dir, log: quiet });
      rmSync(dir, { recursive: true });
    };
    await upTo("20270101");
    const insert = (name: string) => `INSERT INTO runner_seen (name, seen_at) VALUES ('${name}', now())`;
    await sql(url, insert("old"));
    const files = async () => (await sql(url, "SELECT relname, pg_relation_filenode(oid) AS file FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1")).rows;
    const were = await files();

    await upTo("20270102");
    expect(await files()).toEqual(were);

    // A Pod that sets no tenant, then a setting left '' by an ended transaction, then a tenant.
    const { rows } = await sql(
      url,
      insert("unset"),
      "BEGIN; SELECT set_config('app.tenant_id', 'a', true); COMMIT",
      insert("empty"),
      "SET app.tenant_id = 'a'",
      insert("set"),
      "SELECT name, tenant_id FROM runner_seen ORDER BY name",
    );
    expect(rows).toEqual(
      [
        ["empty", "0"],
        ["old", "0"],
        ["set", "a"],
        ["unset", "0"],
      ].map(([name, tenant_id]) => ({ name, tenant_id })),
    );
    await expect(sql(url, "SET app.tenant_id = 'No Such'", insert("bad"))).rejects.toThrow("runner_seen_tenant_id_check");
  }, 60_000);
});
