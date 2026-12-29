// Times the task list and /schedules' timers on a large database. Not part of `npm test`; needs about 2 GB of disk and several minutes.
//   MOOSE_TEST_DATABASE_URL=postgres://... npx tsx test/bench-tasks.ts [sessions]
// Creates the database `moose_bench_tasks` and drops it at the end. BENCH_EXPLAIN=1 prints each plan, from the untimed run; BENCH_TIMERS_ONLY=1 skips the list combinations.
import pg from "pg";
import { PgTx } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { PgInbox } from "../src/inbox/pg.js";
import { PgWorkspaceJobs } from "../src/job-queue/pg-store.js";
import { PgTasks, type TaskFilter } from "../src/tasks/store.js";
import { PgTimers } from "../src/timers/store.js";

const admin = process.env.MOOSE_TEST_DATABASE_URL;
if (!admin) throw new Error("set MOOSE_TEST_DATABASE_URL");
const SESSIONS = Number(process.argv[2] ?? 1_000_000);
if (!Number.isInteger(SESSIONS) || SESSIONS < 1000) throw new Error("sessions: an integer of at least 1000");
/** One session in 20 has a task, and one merged into it. */
const TASKS = Math.floor(SESSIONS / 20);
const NAME = "moose_bench_tasks";

const sid = (i: string) => `md5('s' || (${i}))::uuid`;
/** The session of task k. */
const of = sid("k * 20 - 14");
/** Spread over about 170 days. */
const ago = (i: string) => `now() - (((${i}) * 7919::bigint) % 250000) * interval '1 minute'`;
const each = (step = 1, from = 1) => `generate_series(${from}, ${TASKS}, ${step}) k`;
const all = `generate_series(1, ${SESSIONS}) i`;

const SEED = [
  `INSERT INTO sessions (id) SELECT ${sid("i")} FROM ${all}`,
  `UPDATE sessions s SET merged_into = ${sid("i - 1")} FROM generate_series(7, ${SESSIONS}, 20) i WHERE s.id = ${sid("i")}`,
  `INSERT INTO tasks (session_id, title, source, owner, team, cancelled_at, created_at, updated_at)
   SELECT ${of}, 'task ' || k, CASE WHEN k % 10 = 0 THEN 'gitlab' ELSE 'slack' END, 'user' || (k % 500) || '@example.com', 'team' || (k % 20),
     CASE WHEN k % 25 = 3 THEN now() END, now() - interval '180 days', ${ago("k")} FROM ${each()}`,
  `INSERT INTO session_leases (session_id, epoch, held, changed_at, expires_at) SELECT ${sid("i")}::text, 2, false, ${ago("i")}, now() - interval '1 day' FROM ${all}`,
  `UPDATE session_leases SET held = true, expires_at = now() + interval '1 day' WHERE session_id IN (SELECT ${of}::text FROM ${each(2500)})`,
  `INSERT INTO inbox_events (source, dedupe_key, session_id, kind, payload, state, changed_at)
   SELECT 'slack', i || '-' || n, ${sid("i")}::text, 'mention', '{}', 'done', ${ago("i + n")} FROM ${all}, generate_series(1, 2) n`,
  `UPDATE inbox_events SET state = 'dead' WHERE seq % 400 = 0`,
  `INSERT INTO inbox_events (source, dedupe_key, session_id, kind, payload) SELECT 'slack', 'q' || k, ${of}::text, 'mention', '{}' FROM ${each(1000, 11)}`,
  `INSERT INTO reply_outbox (idempotency_key, session_id, target, body, state, changed_at) SELECT 'r' || i, ${sid("i")}::text, '{}', '{}', 'sent', ${ago("i")} FROM ${all}`,
  `INSERT INTO reply_outbox (idempotency_key, session_id, target, body, state) SELECT 'p' || k, ${of}::text, '{}', '{}', 'pending' FROM ${each(1000, 13)}`,
  `INSERT INTO workspace_jobs (idempotency_key, session_id, kind, spec, state, changed_at)
   SELECT 'j' || k || '-' || n, ${of}, 'code', '{}', CASE WHEN k % 11 = 0 THEN 'failed' ELSE 'succeeded' END, ${ago("k + n")}
   FROM ${each()}, generate_series(1, 2) n WHERE k % 5 < 3`,
  `INSERT INTO workspace_jobs (idempotency_key, session_id, kind, spec, state, lease_expires_at)
   SELECT 'a' || k, ${of}, 'code', '{}', CASE WHEN k % 2000 = 4 THEN 'running' ELSE 'queued' END, now() + interval '1 day' FROM ${each(1000, 4)}`,
  `INSERT INTO timers (key, session_id, due_at, purpose, data, state, changed_at)
   SELECT 't' || i, ${sid("i")}::text, now(), 'x', '{}', 'fired', ${ago("i")} FROM generate_series(1, ${SESSIONS}, 10) i`,
  // Pending timers on a task's session, on one merged into it, and on one with no task; each due at its own time.
  `INSERT INTO timers (key, session_id, due_at, purpose, data)
   SELECT 'w' || k || '-' || n, (md5('s' || (k * 20 - 14 + n))::uuid)::text, now() + interval '2 days' + (k * 3 + n) * interval '1 second', 'x', '{}'
   FROM ${each(50)}, generate_series(0, 2) n`,
  "VACUUM ANALYZE",
];

const open = ["waiting_human", "waiting_external", "running", "queued", "failed"] as const;
const COMBOS: [string, TaskFilter][] = [
  ["no filter", {}],
  ["offset 1000", { offset: 1000 }],
  [`offset ${Math.floor(TASKS / 2)}`, { offset: Math.floor(TASKS / 2) }],
  ["Slack `tasks` (open states)", { state: open, limit: 21 }],
  ["state=waiting_human", { state: ["waiting_human"] }],
  ["state=done", { state: ["done"] }],
  ["state=failed", { state: ["failed"] }],
  ["state=running", { state: ["running"] }],
  ["owner", { owner: "user7@example.com" }],
  ["owner, open states", { owner: "user7@example.com", state: open }],
  ["team", { team: "team3" }],
  ["source=slack", { source: "slack" }],
  ["source=gitlab, offset 1000", { source: "gitlab", offset: 1000 }],
];

async function connect(url: string) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  return c;
}

const server = await connect(admin);
await server.query(`CREATE DATABASE ${NAME}`);
try {
  const url = new URL(admin);
  url.pathname = `/${NAME}`;
  await migrate({ url: url.href, log: { info: () => {} } });
  const db = await connect(url.href);
  try {
    for (const statement of SEED) await db.query(statement);

    // As Database.transaction, without its statement timeout: slow runs are timed, not cut off.
    let explain = false;
    const query = async (text: string, values?: unknown[]) => {
      if (explain && text.startsWith("WITH")) {
        const plan = await db.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, BUFFERS) ${text}`, values);
        console.log(plan.rows.map((r) => r["QUERY PLAN"]).join("\n"));
      }
      return db.query(text, values);
    };
    const tx = new PgTx({ query } as unknown as pg.PoolClient, (e) => e);
    const tasks = new PgTasks({ jobs: new PgWorkspaceJobs(), timers: new PgTimers(), inbox: new PgInbox() });
    const time = async (name: string, read: () => Promise<unknown[]>, setup?: string) => {
      const ms: number[] = [];
      let rows = 0;
      // The first run warms the cache.
      for (let run = 0; run < 4; run++) {
        await db.query("BEGIN");
        if (setup) await db.query(setup);
        explain = run === 0 && !!process.env.BENCH_EXPLAIN;
        const started = performance.now();
        rows = (await read()).length;
        ms.push(performance.now() - started);
        await db.query("ROLLBACK");
      }
      const median = ms.slice(1).sort((a, b) => a - b)[1]!;
      console.log(`${name.padEnd(32)} ${String(rows).padStart(4)} rows ${median.toFixed(0).padStart(7)} ms`);
    };

    console.log(`${SESSIONS} sessions, ${TASKS} tasks; median of 3 warm runs`);
    if (!process.env.BENCH_TIMERS_ONLY) for (const [name, filter] of COMBOS) await time(name, () => tasks.list(tx, { limit: 50, ...filter }));
    await time("stream read, nothing changed", () => tasks.changed(tx));
    await time("stream read, 500 tasks changed", () => tasks.changed(tx), "UPDATE tasks SET updated_at = now() WHERE id IN (SELECT id FROM tasks ORDER BY id LIMIT 500)");
    await time("pending timers (/schedules)", () => tasks.timers(tx));
  } finally {
    await db.end();
  }
} finally {
  await server.query(`DROP DATABASE ${NAME} WITH (FORCE)`);
  await server.end();
}
