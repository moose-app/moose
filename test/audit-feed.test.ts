import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuditFeed } from "../src/app/audit-feed.js";
import { Database, PgTx, pgTx } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import type { Transactor } from "../src/db/tx.js";

const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

describe("audit feed", () => {
  /** A table whose content changes between transactions: each read takes the next of `reads`. */
  function fake(reads: number[][], writers: boolean) {
    const seen: string[] = [];
    let transactions = 0;
    const query = async (text: string, values: unknown[] = []) => {
      if (text.includes("pg_locks")) {
        seen.push("locks");
        return { rows: [{ found: writers }] };
      }
      seen.push(`read ${transactions}`);
      const [after, upTo, limit] = values as [string, string, number];
      const rows = reads
        .shift()!
        .filter((s) => BigInt(s) > BigInt(after) && BigInt(s) <= BigInt(upTo))
        .slice(0, limit);
      return { rows: rows.map((s) => ({ seq: String(s) })) };
    };
    const db: Transactor = {
      transaction: (fn) => {
        transactions++;
        return fn(new PgTx({ query } as never, (e) => e));
      },
    };
    const read = async (afterSeq: string, limit = 10) => (await createAuditFeed(db).read({ afterSeq, limit })).map((e) => Number(e.seq));
    return { read, seen };
  }

  it("returns an unbroken run at once", async () => {
    const f = fake([[3, 4, 5]], true);
    expect(await f.read("2")).toEqual([3, 4, 5]);
    expect(f.seen).toEqual(["read 1"]);
    expect(await fake([[]], true).read("5")).toEqual([]);
  });

  it("holds back what follows a missing number while someone writes", async () => {
    expect(await fake([[1, 2, 4, 5]], true).read("0")).toEqual([1, 2]);
    // Missing right after the last entry read.
    expect(await fake([[4, 5]], true).read("2")).toEqual([]);
  });

  it("reads again in another transaction once nobody writes: the number arrived, or never will", async () => {
    const f = fake(
      [
        [1, 2, 4],
        [1, 2, 3, 4, 5, 7],
      ],
      false,
    );
    // Not 5 and 7: nobody checked whether 6 is still being written.
    expect(await f.read("0")).toEqual([1, 2, 3, 4]);
    expect(f.seen).toEqual(["read 1", "locks", "read 2"]);
    expect(
      await fake(
        [
          [1, 2, 4],
          [1, 2, 4],
        ],
        false,
      ).read("0"),
    ).toEqual([1, 2, 4]);
    expect(
      await fake(
        [
          [1, 3],
          [1, 2, 3],
        ],
        false,
      ).read("0", 2),
    ).toEqual([1, 2]);
  });

  it("refuses a cursor or limit that is none", async () => {
    for (const afterSeq of ["", "-1", "1.5", "x", "99999999999999999999", "9223372036854775808"]) await expect(fake([], false).read(afterSeq), afterSeq).rejects.toThrow("afterSeq");
    for (const limit of [0, -1, 1.5, NaN]) await expect(fake([], false).read("0", limit), String(limit)).rejects.toThrow("limit");
  });
});

// Against a real PostgreSQL (test/database.test.ts says how), with writers on connections of their own.
describe.skipIf(!admin)("audit feed on PostgreSQL", () => {
  const name = `af_${randomBytes(6).toString("hex")}`;
  const url = Object.assign(new URL(admin ?? "postgres://x"), { pathname: `/${name}` }).href;
  const writers: pg.Client[] = [];
  let db: Database;
  let action: string;

  async function connect(at = url) {
    const c = new pg.Client({ connectionString: at });
    await c.connect();
    writers.push(c);
    return c;
  }
  const insert = async (c: pg.Client, detail: string) =>
    (
      await c.query(
        `INSERT INTO action_audit (action_id, event, actor, requester, type, cluster, service, namespace, name, params_hash, evidence, detail)
         VALUES ($1, 'proposed', 'U1', 'U1', 'restart_deployment', 'c', 's', 'n', 'd', 'h', '{"a": [1]}', $2) RETURNING seq`,
        [action, detail],
      )
    ).rows[0].seq as string;
  const read = async (afterSeq = "0", limit = 100) => (await createAuditFeed(db).read({ afterSeq, limit })).map((e) => e.detail);

  beforeAll(async () => {
    const c = await connect(admin!);
    await c.query(`CREATE DATABASE ${name}`);
    await migrate({ url, log: quiet });
    db = new Database({ url, poolSize: 2, queryTimeoutMs: 5000, log: quiet });
    action = (
      await (
        await connect()
      ).query(
        `INSERT INTO actions (type, cluster, namespace, name, params_hash, service, environment, requester, reason, evidence, channel, expires_at)
         VALUES ('restart_deployment', 'c', 'n', 'd', 'h', 's', 'test', 'U1', 'r', '[]', 'C1', now()) RETURNING id`,
      )
    ).rows[0].id;
  });
  afterAll(async () => {
    await db?.close();
    await Promise.all(writers.map((c) => c.end()));
    const c = new pg.Client({ connectionString: admin! });
    await c.connect();
    await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await c.end();
  });
  beforeEach(async () => {
    await (await connect()).query("TRUNCATE action_audit RESTART IDENTITY");
  });

  it("does not pass an entry still being written, even by a transaction younger than the one after it", async () => {
    const [a, b] = [await connect(), await connect()];
    // b's transaction id is the lower one, and its entry the later one: comparing xmin would let b's entry through.
    await b.query("BEGIN");
    await b.query("SELECT pg_current_xact_id()");
    await a.query("BEGIN");
    expect(await insert(a, "first")).toBe("1");
    expect(await insert(b, "second")).toBe("2");
    await b.query("COMMIT");
    expect(await read()).toEqual([]);
    await a.query("COMMIT");
    expect(await read()).toEqual(["first", "second"]);
  });

  it("goes past a number whose transaction rolled back, once nobody writes", async () => {
    const [a, b] = [await connect(), await connect()];
    await insert(a, "one");
    await a.query("BEGIN");
    await insert(a, "gone");
    await insert(b, "three");
    expect(await read()).toEqual(["one"]);
    await a.query("ROLLBACK");
    expect(await read()).toEqual(["one", "three"]);
    expect(await read("1")).toEqual(["three"]);
    expect(await read("3")).toEqual([]);
  });

  it("returns pages in order, with every column", async () => {
    const c = await connect();
    for (const d of ["a", "b", "c"]) await insert(c, d);
    expect(await read("0", 2)).toEqual(["a", "b"]);
    expect(await read("2", 2)).toEqual(["c"]);
    const [entry] = await createAuditFeed(db).read({ afterSeq: "0", limit: 1 });
    expect(entry).toEqual({
      seq: "1",
      at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/),
      actionId: action,
      event: "proposed",
      actor: "U1",
      requester: "U1",
      approver: null,
      selfApproved: null,
      type: "restart_deployment",
      cluster: "c",
      service: "s",
      namespace: "n",
      name: "d",
      paramsHash: "h",
      evidence: { a: [1] },
      detail: "a",
    });
    expect(Math.abs(Date.parse(entry!.at) - Date.now())).toBeLessThan(60_000);
  });

  it("misses nothing while many write and some roll back", async () => {
    const clients = await Promise.all(Array.from({ length: 4 }, () => connect()));
    const committed: string[] = [];
    let writing = true;
    const work = Promise.all(
      clients.map(async (c, n) => {
        for (let i = 0; i < 40; i++) {
          await c.query("BEGIN");
          const seq = await insert(c, `${n}-${i}`);
          if (i % 7 === 3) await c.query("ROLLBACK");
          else {
            await c.query("COMMIT");
            committed.push(seq);
          }
        }
      }),
    ).finally(() => (writing = false));
    const got: string[] = [];
    for (let last = false; ;) {
      const page = await createAuditFeed(db).read({ afterSeq: got.at(-1) ?? "0", limit: 7 });
      got.push(...page.map((e) => e.seq));
      if (last && !page.length) break;
      last = !writing;
    }
    await work;
    expect(got).toEqual(committed.sort((x, y) => Number(x) - Number(y)));
  }, 30_000);

  it("reads as the bot's account, which has no more than its grants", async () => {
    const role = `af_app_${randomBytes(6).toString("hex")}`;
    const c = await connect();
    await c.query(`CREATE ROLE ${role}; GRANT SELECT, INSERT ON action_audit TO ${role}`);
    try {
      const w = await connect();
      await w.query("BEGIN");
      await insert(w, "open");
      await insert(c, "done");
      const as: Transactor = {
        transaction: (fn) =>
          db.transaction(async (tx) => {
            await pgTx(tx).query(`SET LOCAL ROLE ${role}`);
            return fn(tx);
          }),
      };
      expect(await createAuditFeed(as).read({ afterSeq: "0", limit: 9 })).toEqual([]);
      await w.query("COMMIT");
      expect(await createAuditFeed(as).read({ afterSeq: "0", limit: 9 })).toHaveLength(2);
    } finally {
      await c.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
  });
});
