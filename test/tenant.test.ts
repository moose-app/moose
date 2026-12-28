import { AsyncResource } from "node:async_hooks";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { currentTenant, Database, DatabaseUnavailable, pgTx, withTenant, type Tx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { PgInbox } from "../src/inbox/pg.js";
import { MemoryDatabase } from "./doubles/store.js";

// Tenants (docs/design/025-tenancy.md): the scope, the setting each transaction gets, the rule every table follows,
// and against a PostgreSQL (NEOTAGS_TEST_DATABASE_URL, see database.test.ts) the isolation itself.

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const TENANT_MIGRATION = "20270101000000_tenant_id.sql";

describe("the tenant scope", () => {
  it("is the default one unless set, follows async work and ends with it", async () => {
    expect(currentTenant()).toBe("default");
    const seen = await Promise.all(
      ["a", "b"].map((id) =>
        withTenant(id, async () => {
          await new Promise((r) => setTimeout(r, 5));
          return [currentTenant(), withTenant("c", currentTenant), currentTenant()];
        }),
      ),
    );
    expect(seen).toEqual([["a", "c", "a"], ["b", "c", "b"]]);
    expect(currentTenant()).toBe("default");
  });

  it("refuses what is no tenant id, without running anything", () => {
    for (const id of ["", "A", "-a", "a b", "a_b", "a\n", "a'", "é", "a".repeat(64), undefined, null, 1, ["a"]]) {
      expect(() => withTenant(id as string, () => expect.unreachable())).toThrow("invalid tenant id");
    }
    expect(withTenant("a".repeat(63), currentTenant)).toHaveLength(63);
    expect(withTenant("0-a", currentTenant)).toBe("0-a");
  });

  it("cannot change inside an open transaction", async () => {
    const db = new MemoryDatabase();
    let left!: () => string;
    await db.transaction(async () => {
      expect(() => withTenant("a", () => {})).toThrow("inside a transaction");
      expect(withTenant("default", currentTenant)).toBe("default");
      left = AsyncResource.bind(() => withTenant("a", currentTenant));
    });
    // Work the transaction started and left behind.
    expect(left()).toBe("a");
  });
});

/** A pool of one connection that records what it is sent. */
function recorded(o: { anyTenant?: boolean; exempt?: boolean; fail?: RegExp; log?: typeof quiet } = {}) {
  const db = new Database({
    url: "postgres://u:p@127.0.0.1:1/none", poolSize: 1, queryTimeoutMs: 100, log: o.log ?? quiet,
    migrationsDir: mkdtempSync(join(tmpdir(), "migrations-")), ...(o.anyTenant && { anyTenant: true }),
  });
  const sent: string[] = [];
  const client = {
    query: async (text: string, values?: unknown[]) => {
      sent.push(values ? `${text} ${JSON.stringify(values)}` : text);
      if (o.fail?.test(text)) throw Object.assign(new pg.DatabaseError("no", 1, "error"), { code: "42501" });
      return { command: text, rows: text.includes("row_security_active") ? [{ exempt: !!o.exempt }] : [] };
    },
    on: () => {}, off: () => {}, release: () => {},
  };
  (db as unknown as { pool: unknown }).pool = { connect: async () => client };
  return { db, sent };
}
const SET = "SELECT set_config('app.tenant_id', $1, true)";

describe("a transaction's tenant", () => {
  const q = (text: string) => (tx: Tx) => pgTx(tx).query(text);

  it("is set first in each transaction, the default one too", async () => {
    const { db, sent } = recorded({ anyTenant: true });
    await db.transaction(q("SELECT 0"));
    sent.length = 0;
    await withTenant("a", () => db.transaction(q("SELECT 1")));
    await db.transaction(q("SELECT 2"));
    expect(sent).toEqual(["BEGIN", `${SET} ["a"]`, "SELECT 1", "COMMIT", "BEGIN", `${SET} ["default"]`, "SELECT 2", "COMMIT"]);
  });

  it("runs nothing when it cannot be set", async () => {
    const { db, sent } = recorded({ fail: /set_config/ });
    await expect(db.transaction(() => expect.unreachable())).rejects.toBeInstanceOf(DatabaseUnavailable);
    expect(sent).toEqual(["BEGIN", `${SET} ["default"]`, "ROLLBACK"]);
  });

  it("refuses any other than the default one, before it connects", async () => {
    const { db, sent } = recorded();
    await expect(withTenant("a", () => db.transaction(() => expect.unreachable()))).rejects.toThrow('only the tenant "default"');
    expect(sent).toEqual([]);
    await db.transaction(q("SELECT 1"));
  });

  it("is refused to another tenant's code", async () => {
    const { db, sent } = recorded({ anyTenant: true });
    let give!: (tx: Tx) => void;
    const given = new Promise<Tx>((r) => (give = r));
    // Started outside the transaction, so its scope does not know of it.
    const other = withTenant("b", async () => pgTx(await given).query("SELECT 'b'"));
    await withTenant("a", () =>
      db.transaction(async (tx) => {
        expect(() => withTenant("b", () => {})).toThrow("inside a transaction");
        give(tx);
        await expect(other).rejects.toThrow("another tenant's");
      }),
    );
    expect(sent).not.toContain("SELECT 'b'");
  });

  it("warns once when the account bypasses the policies", async () => {
    for (const exempt of [true, false]) {
      const warned: string[] = [];
      const { db } = recorded({ exempt, log: { ...quiet, warn: (m?: unknown) => void warned.push(String(m)) } });
      await db.start();
      await db.transaction(q("SELECT 1"));
      expect(warned.map((w) => w.includes("bypasses row level security"))).toEqual(exempt ? [true] : []);
    }
  });

  it("is chosen in src/db/ only, and only tests lift the refusal", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.startsWith("db/"));
    expect(files.length).toBeGreaterThan(100);
    // A first caller of withTenant comes with the release that allows a second tenant.
    expect(files.filter((f) => /anyTenant|withTenant|app\.tenant_id/.test(readFileSync(join("src", f), "utf8")))).toEqual([]);
  });
});

const TENANT = "coalesce(nullif(current_setting('app.tenant_id', true), ''), 'default')";
const COLUMN = `tenant_id text not null default ${TENANT}`;
const CHECK = "check (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$')";
const POLICY = `using (tenant_id = ${TENANT}) with check (tenant_id = ${TENANT})`;

/** What the migrations, in order, leave undone of the rule in migrations/README.md. */
function violations(files: string[]): string[] {
  const sql = files.join("\n").replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").replaceAll('"', "").replace(/\s+/g, " ").toLowerCase().replaceAll("public.", "");
  const out: string[] = [];
  const created = [...sql.matchAll(/create (?:(?:unlogged|temp|temporary|global|local|foreign) )*table (?:if not exists )?(\w+)([^;]*)/g)];
  const dropped = new Set([...sql.matchAll(/drop table (?:if exists )?([^;]*)/g)].flatMap((m) => m[1]!.replace(/ cascade| restrict/g, "").split(",").map((t) => t.trim())));
  for (const [, table, body] of created) {
    if (dropped.has(table!)) continue;
    const alters = [...sql.matchAll(new RegExp(`alter table (?:if exists )?(?:only )?${table} ([^;]*)`, "g"))].map((m) => m[1]!).join(" ; ");
    const policies = [...sql.matchAll(new RegExp(`create policy \\w+ on ${table} ([^;]*)`, "g"))].map((m) => m[1]!.trim());
    const definition = `${body} ; ${alters}`;
    if (!definition.includes(COLUMN)) out.push(`${table}: tenant_id`);
    if (!definition.includes(CHECK)) out.push(`${table}: check`);
    if (!alters.includes("enable row level security")) out.push(`${table}: row level security`);
    if (policies.length !== 1 || policies[0] !== POLICY) out.push(`${table}: policy`);
  }
  // Each needs a look at what it does to the tenants, and then a change here.
  for (const undo of [/disable row level security/, /(?:drop|alter) policy/, /(?:drop|alter|rename)(?: column)? (?:if exists )?tenant_id\b/, /\bsecurity definer\b/, /create (?:or replace )?(?:materialized )?view/]) {
    if (undo.test(sql)) out.push(String(undo));
  }
  return out;
}

describe("the migrations", () => {
  const names = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
  const files = names.map((f) => readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
  const good = (t: string) => `CREATE TABLE ${t} (id int, ${COLUMN} ${CHECK});
    ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY; CREATE POLICY tenant ON ${t} ${POLICY};`;

  it("give every table a tenant, row level security and the policy", () => {
    expect(violations(files)).toEqual([]);
    // Nothing would be found wrong with tables that are not found.
    const before = files.slice(0, names.indexOf(TENANT_MIGRATION));
    expect(violations(before).filter((v) => v.endsWith(": policy"))).toHaveLength(28);
  });

  it("are caught when a new table lacks a part of it", () => {
    expect(violations([good("x")])).toEqual([]);
    expect(violations([...files, "CREATE TABLE x (id int);"])).toEqual(["x: tenant_id", "x: check", "x: row level security", "x: policy"]);
    expect(violations([...files, "CREATE TABLE IF NOT EXISTS public.x AS SELECT 1;"])).toHaveLength(4);
    expect(violations([good("x").replace("ENABLE", "DISABLE")])).toContain("x: row level security");
    expect(violations([good("x").replace("not null", "")])).toEqual(["x: tenant_id"]);
    expect(violations([good("x").replace("with check (tenant_id =", "with check (true or tenant_id =")])).toEqual(["x: policy"]);
    // Policies add up: a second one lets more through.
    expect(violations([good("x"), "CREATE POLICY more ON x USING (true);"])).toEqual(["x: policy"]);
    expect(violations([good("x"), "CREATE TABLE xy (id int);"])).toHaveLength(4);
    expect(violations([good("x"), "-- CREATE TABLE y (id int);", "CREATE TABLE z (id int); DROP TABLE z;"])).toEqual([]);
    expect(violations([good("x"), "ALTER TABLE x DROP COLUMN tenant_id;"])).toHaveLength(1);
  });

  it("keep an action's tenant fixed, in the trigger's latest version", () => {
    const latest = files.join("\n").split(/FUNCTION actions_fixed\(\)/).at(-1)!.split("END $$")[0]!;
    expect(latest).toContain("NEW.tenant_id");
    expect(latest).toContain("OLD.tenant_id");
  });
});

const admin = process.env.NEOTAGS_TEST_DATABASE_URL;

describe.skipIf(!admin)("tenants on PostgreSQL", () => {
  const tag = randomBytes(6).toString("hex");
  const [owner, app] = [`t_owner_${tag}`, `t_app_${tag}`];
  const password = randomBytes(12).toString("hex");
  const created: string[] = [];
  const dbs: Database[] = [];
  const inbox = new PgInbox();
  // The shipped files, with this test's account in place of moose_app: roles belong to the server.
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));
  let url: { admin: string; owner: string; app: string };
  let db: Database;

  async function sql(at: string, ...texts: string[]): Promise<pg.QueryResult> {
    const c = new pg.Client({ connectionString: at });
    await c.connect();
    try {
      let r!: pg.QueryResult;
      for (const t of texts) r = await c.query(t);
      return r;
    } finally {
      await c.end();
    }
  }

  async function fresh() {
    const name = `t_tenant_${randomBytes(6).toString("hex")}`;
    await sql(admin!, `CREATE DATABASE ${name}`);
    created.push(name);
    const at = Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
    const as = (username: string) => Object.assign(new URL(at), { username, password }).href;
    await sql(at, readFileSync("deploy/postgres/roles.sql", "utf8").replaceAll("moose_owner", owner).replaceAll("moose_app", app));
    for (const role of [owner, app]) await sql(at, `ALTER ROLE ${role} PASSWORD '${password}'`);
    return { admin: at, owner: as(owner), app: as(app) };
  }

  function open(at: string, o: Partial<ConstructorParameters<typeof Database>[0]> = {}): Database {
    const d = new Database({ url: at, poolSize: 2, queryTimeoutMs: 5000, log: quiet, migrationsDir: dir, anyTenant: true, ...o });
    dbs.push(d);
    return d;
  }
  /** One statement as the bot's account, in a transaction of `tenant`. */
  const as = (tenant: string, text: string, on = db) => withTenant(tenant, () => on.transaction((tx) => pgTx(tx).query(text)));

  beforeAll(async () => {
    for (const f of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith(".sql"))) {
      writeFileSync(join(dir, f), readFileSync(join(MIGRATIONS_DIR, f), "utf8").replaceAll("moose_app", app));
    }
    url = await fresh();
    await migrate({ url: url.owner, dir, log: quiet });
    db = open(url.app);
  }, 60_000);
  afterAll(async () => {
    await Promise.all(dbs.map((d) => d.close()));
    for (const name of created) await sql(admin!, `DROP DATABASE ${name} WITH (FORCE)`);
    for (const role of [owner, app]) await sql(admin!, `DROP ROLE IF EXISTS ${role}`);
    rmSync(dir, { recursive: true });
  });

  it("has the column, row level security and one policy on every table", async () => {
    const { rows } = await sql(
      url.admin,
      `SELECT c.relname AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced, a.attnotnull AS required,
         pg_get_expr(d.adbin, d.adrelid) AS value,
         (SELECT count(*)::int FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'c' AND k.conkey = ARRAY[a.attnum]) AS checks,
         (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
         (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polcmd = '*' AND p.polpermissive AND p.polroles = '{0}'::oid[]
            AND pg_get_expr(p.polqual, p.polrelid) = format('(tenant_id = %s)', pg_get_expr(d.adbin, d.adrelid))
            AND pg_get_expr(p.polwithcheck, p.polrelid) = format('(tenant_id = %s)', pg_get_expr(d.adbin, d.adrelid))) AS right_policies
       FROM pg_class c
       LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
       LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname <> 'schema_migrations'
       ORDER BY 1`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(28);
    const value = rows[0]!.value as string;
    expect(value).toContain("app.tenant_id");
    for (const r of rows) expect(r).toEqual({ table: r.table, enabled: true, forced: false, required: true, value, checks: 1, policies: 1, right_policies: 1 });
  });

  it("keeps tenants' rows apart, for reads and every kind of write", async () => {
    await as("a", "INSERT INTO gitlab_reconcile VALUES ('p/a', now())");
    await as("b", "INSERT INTO gitlab_reconcile VALUES ('p/b', now())");
    const list = async (t: string) => (await as(t, "SELECT project, tenant_id FROM gitlab_reconcile")).rows;
    expect(await list("a")).toEqual([{ project: "p/a", tenant_id: "a" }]);
    expect(await list("b")).toEqual([{ project: "p/b", tenant_id: "b" }]);
    expect(await list("default")).toEqual([]);

    expect((await as("b", "UPDATE gitlab_reconcile SET reconciled_at = now() WHERE project = 'p/a'")).rowCount).toBe(0);
    expect((await as("b", "DELETE FROM gitlab_reconcile WHERE project = 'p/a'")).rowCount).toBe(0);
    expect((await as("b", "DELETE FROM gitlab_reconcile WHERE tenant_id = 'a'")).rowCount).toBe(0);
    await expect(as("b", "INSERT INTO gitlab_reconcile (project, reconciled_at, tenant_id) VALUES ('p/c', now(), 'a')")).rejects.toThrow("row-level security");
    await expect(as("b", "UPDATE gitlab_reconcile SET tenant_id = 'a'")).rejects.toThrow("row-level security");
    // The old keys are still one for all tenants (025 §5): why there is no second one yet.
    await expect(as("b", "INSERT INTO gitlab_reconcile VALUES ('p/a', now()) ON CONFLICT (project) DO UPDATE SET reconciled_at = now()")).rejects.toThrow("row-level security");
    expect(await list("a")).toHaveLength(1);
    expect(await list("b")).toHaveLength(1);
    // The migration account sees everything.
    expect((await sql(url.owner, "SELECT count(*)::int AS n FROM gitlab_reconcile")).rows).toEqual([{ n: 2 }]);
  });

  it("claims only its own tenant's events", async () => {
    const sessionId = randomUUID();
    const claim = (t: string) => withTenant(t, () => db.transaction((tx) => inbox.claim(tx, { holder: "h", ttlMs: 1000 })));
    await withTenant("a", () => db.transaction((tx) => inbox.add(tx, { source: "slack", dedupeKey: "1", sessionId, kind: "message", payload: {} })));
    expect(await claim("b")).toBeUndefined();
    expect(await claim("default")).toBeUndefined();
    expect((await claim("a"))!.lease.sessionId).toBe(sessionId);
  });

  it("gives the default tenant to a client that sets none, as the version before does", async () => {
    // Unset, and '' as after a transaction that set it.
    const { rows } = await sql(
      url.app,
      "INSERT INTO runner_seen (name, seen_at) VALUES ('unset', now())",
      "BEGIN; SELECT set_config('app.tenant_id', 'a', true); COMMIT",
      "INSERT INTO runner_seen (name, seen_at) VALUES ('empty', now())",
      "SELECT name, tenant_id, current_setting('app.tenant_id') AS setting FROM runner_seen ORDER BY name",
    );
    expect(rows).toEqual(["empty", "unset"].map((name) => ({ name, tenant_id: "default", setting: "" })));
  });

  it("refuses a malformed tenant", async () => {
    await expect(sql(url.app, "SET app.tenant_id = 'No Such'", "INSERT INTO runner_seen (name, seen_at) VALUES ('bad', now())")).rejects.toThrow("runner_seen_tenant_id_check");
  });

  it("leaves no tenant on a pooled connection", async () => {
    const one = open(url.app, { poolSize: 1 });
    const look = "SELECT pg_backend_pid() AS pid, current_setting('app.tenant_id', true) AS tenant";
    const a = (await as("a", look, one)).rows[0]!;
    expect(a.tenant).toBe("a");
    expect((await as("default", look, one)).rows[0]).toEqual({ pid: a.pid, tenant: "default" });
    await expect(as("a", "SELECT 1/0", one)).rejects.toThrow("division by zero");
    // Below Database, where a transaction would hide it.
    const { rows } = await (one as unknown as { pool: pg.Pool }).pool.query(look);
    expect(rows).toEqual([{ pid: a.pid, tenant: "" }]);
  });

  it("does not let an action change its tenant, even for the tables' owner", async () => {
    await as("default", `INSERT INTO actions (type, cluster, namespace, name, params_hash, service, environment, requester, reason, evidence, channel, expires_at)
      VALUES ('restart_deployment', 'c', 'n', 'd', 'h', 's', 'test', 'U1', 'r', '[]', 'C1', now())`);
    await expect(sql(url.owner, "UPDATE actions SET tenant_id = 'a'")).rejects.toThrow("cannot change");
    expect((await sql(url.owner, "UPDATE actions SET state = 'expired'")).rowCount).toBe(1);
  });

  it("says when the bot's account bypasses the policies", async () => {
    for (const [at, warnings] of [[url.app, 0], [url.owner, 1], [url.admin, 1]] as const) {
      const warned: unknown[] = [];
      await open(at, { log: { ...quiet, warn: (m: unknown) => void warned.push(m) } }).start();
      expect(warned).toHaveLength(warnings);
    }
  });

  it("upgrades a database with rows in it, without rewriting a table", async () => {
    const at = await fresh();
    const before = mkdtempSync(join(tmpdir(), "migrations-"));
    cpSync(dir, before, { recursive: true, filter: (f) => !f.endsWith(".sql") || basename(f) < TENANT_MIGRATION });
    await migrate({ url: at.owner, dir: before, log: quiet });
    const old = open(at.app, { migrationsDir: before });
    const [sessionId, parent] = [randomUUID(), randomUUID()];
    const add = (d: Database, dedupeKey: string) => d.transaction((tx) => inbox.add(tx, { source: "slack", dedupeKey, sessionId, kind: "message", payload: {} }));
    await add(old, "1");
    await sql(at.app, `INSERT INTO sessions (id) VALUES ('${parent}')`, `INSERT INTO session_keys (key, session_id) VALUES ('k', '${parent}')`);
    const files = async () => (await sql(at.admin, "SELECT relname, pg_relation_filenode(oid) AS file FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname <> 'schema_migrations' ORDER BY 1")).rows;
    const were = await files();

    const applied = await migrate({ url: at.owner, dir, log: quiet });
    expect(applied).toContain(TENANT_MIGRATION.slice(0, -4));
    expect(await files()).toEqual(were);
    for (const table of ["inbox_events", "session_leases", "sessions", "session_keys"]) {
      expect((await sql(at.app, `SELECT tenant_id FROM ${table}`)).rows).toEqual([{ tenant_id: "default" }]);
    }
    // The old Pods' connections and statements, then the new version's.
    expect(await add(old, "1")).toMatchObject({ duplicate: true });
    expect(await add(old, "2")).toMatchObject({ duplicate: false });
    const claimed = await open(at.app).transaction((tx) => inbox.claim(tx, { holder: "h", ttlMs: 1000 }));
    expect(claimed!.events.map((e) => e.dedupeKey)).toEqual(["1", "2"]);
    rmSync(before, { recursive: true });
  }, 60_000);
});
