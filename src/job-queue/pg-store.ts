import { pgTx } from "../db/index.js";
import { jsonb } from "../db/json.js";
import { cause, flow, Withdrawn } from "../sessions/cause.js";
import type { SessionLog } from "../sessions/log.js";
import { LeaseLost, type Json, type Tx } from "../store/index.js";
import { JobActive, MAX_JOB_ATTEMPTS, type Job, type JobHost, type JobKind, type JobLease, type JobState, type NewJob, type WorkspaceJobs } from "../store/jobs.js";

// WorkspaceJobs on PostgreSQL (migrations/*_workspace_jobs.sql). Leases run on the database's clock.

/** The contract, and what the queue's routes need after an outage. */
export interface JobStore extends WorkspaceJobs {
  /** Gives every running job's lease at least `ms` more, so that its runner can reach Moose again before losing it. */
  deferExpired(tx: Tx, ms: number): Promise<void>;
  /** Records that a runner reached the queue, for the task center. */
  seen(tx: Tx, runnerId: string): Promise<void>;
}

const COLUMNS = "id, idempotency_key, session_id, kind, spec, state, attempts, runner_id, result, result IS NOT NULL AS has_result, created_at, flow_id";
/** An id that is no UUID would fail the statement and abort the caller's transaction. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Row {
  id: string;
  idempotency_key: string;
  session_id: string;
  kind: JobKind;
  spec: Json;
  state: JobState;
  attempts: number;
  runner_id: string | null;
  result: Json;
  has_result: boolean;
  created_at: Date;
  flow_id: string | null;
}

const jobOf = (r: Row): Job => ({
  id: r.id,
  idempotencyKey: r.idempotency_key,
  sessionId: r.session_id,
  kind: r.kind,
  spec: r.spec,
  state: r.state,
  attempts: r.attempts,
  createdAt: r.created_at,
  ...(r.runner_id !== null && { runnerId: r.runner_id }),
  // A JSON null result and no result both read as null.
  ...(r.has_result && { result: r.result }),
  ...(r.flow_id !== null && { flowId: r.flow_id }),
});

export class PgWorkspaceJobs implements JobStore {
  /** `log`: with sessionLog.enabled, the end of a job is written there. */
  constructor(private log?: SessionLog) {}

  async enqueue(tx: Tx, job: NewJob) {
    const db = pgTx(tx);
    const why = await this.log?.withdrawn(tx);
    if (why) throw new Withdrawn(why);
    // Twice: the job that was in the way may have finished between the two statements.
    for (let attempt = 0; attempt < 2; attempt++) {
      // ON CONFLICT covers the key and the active job alike, also against a transaction not yet committed.
      const added = await db.query<{ id: string }>(
        "INSERT INTO workspace_jobs (idempotency_key, session_id, kind, spec, flow_id, asked_by) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING id",
        [job.idempotencyKey, job.sessionId, job.kind, jsonb(job.spec), flow.getStore() ?? null, cause.getStore()?.by ?? null],
      );
      if (added.rows[0]) return { id: added.rows[0].id, duplicate: false };
      const same = await db.query<{ id: string }>("SELECT id FROM workspace_jobs WHERE idempotency_key = $1", [job.idempotencyKey]);
      if (same.rows[0]) return { id: same.rows[0].id, duplicate: true };
      const busy = await db.query<{ id: string }>("SELECT id FROM workspace_jobs WHERE session_id = $1 AND kind = $2 AND state IN ('queued', 'running')", [job.sessionId, job.kind]);
      if (busy.rows[0]) throw new JobActive(busy.rows[0].id);
    }
    throw new Error("could not enqueue the job: the session's active job keeps changing");
  }

  async get(tx: Tx, id: string) {
    if (!UUID.test(id)) return undefined;
    const { rows } = await pgTx(tx).query<Row>(`SELECT ${COLUMNS} FROM workspace_jobs WHERE id = $1`, [id]);
    return rows[0] && jobOf(rows[0]);
  }

  async list(tx: Tx, sessionId: string) {
    const { rows } = await pgTx(tx).query<Row>(`SELECT ${COLUMNS} FROM workspace_jobs WHERE session_id = $1 ORDER BY seq`, [sessionId]);
    return rows.map(jobOf);
  }

  async claim(tx: Tx, o: { kind: JobKind; runnerId: string; ttlMs: number; hosts?: readonly JobHost[] | undefined }) {
    const { rows } = await pgTx(tx).query<Row & { epoch: number }>(
      `UPDATE workspace_jobs SET state = 'running', runner_id = $2, attempts = attempts + 1, epoch = epoch + 1,
         lease_expires_at = now() + $3 * interval '1 millisecond'
       WHERE id = (
         SELECT id FROM workspace_jobs
         WHERE kind = $1 AND (state = 'queued' OR (state = 'running' AND lease_expires_at <= now() AND attempts < $4))
           AND ($5::text[] IS NULL OR coalesce(spec->>'provider', 'gitlab') = ANY($5))
         ORDER BY seq LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING ${COLUMNS}, epoch`,
      [o.kind, o.runnerId, o.ttlMs, MAX_JOB_ATTEMPTS, o.hosts ?? null],
    );
    return rows[0] && { job: jobOf(rows[0]), lease: { jobId: rows[0].id, epoch: rows[0].epoch } };
  }

  async heartbeat(tx: Tx, lease: JobLease, ttlMs: number) {
    const { rows } = UUID.test(lease.jobId)
      ? await pgTx(tx).query<{ state: JobState }>(
          `UPDATE workspace_jobs SET lease_expires_at = now() + $3 * interval '1 millisecond'
           WHERE id = $1 AND epoch = $2 AND state IN ('running', 'cancelled') RETURNING state`,
          [lease.jobId, lease.epoch, ttlMs],
        )
      : { rows: [] };
    if (!rows[0]) throw new LeaseLost(`job ${lease.jobId}`);
    return { cancelled: rows[0].state === "cancelled" };
  }

  async complete(tx: Tx, lease: JobLease, o: { state: "succeeded" | "failed"; result: Json }) {
    const db = pgTx(tx);
    await this.hold(tx, [lease.jobId]);
    const { rows } = UUID.test(lease.jobId)
      ? await db.query<Row>(`SELECT ${COLUMNS} FROM workspace_jobs WHERE id = $1 AND epoch = $2 AND state IN ('running', 'succeeded', 'failed') FOR UPDATE`, [lease.jobId, lease.epoch])
      : { rows: [] };
    if (!rows[0]) throw new LeaseLost(`job ${lease.jobId}`);
    if (rows[0].state !== "running") return jobOf(rows[0]);
    const done = await db.query<Row>(`UPDATE workspace_jobs SET state = $2, result = $3 WHERE id = $1 RETURNING ${COLUMNS}`, [lease.jobId, o.state, jsonb(o.result)]);
    const job = jobOf(done.rows[0]!);
    await this.log?.job(tx, job);
    return job;
  }

  async cancel(tx: Tx, id: string) {
    await this.hold(tx, [id]);
    const { rowCount } = UUID.test(id) ? await pgTx(tx).query("UPDATE workspace_jobs SET state = 'cancelled' WHERE id = $1 AND state IN ('queued', 'running')", [id]) : { rowCount: 0 };
    const job = await this.get(tx, id);
    if (!job) throw new Error(`unknown job ${id}`);
    if (rowCount) await this.log?.job(tx, job);
    return job;
  }

  async reap(tx: Tx, limit: number) {
    const lost = "state = 'running' AND lease_expires_at <= now() AND attempts >= $1";
    let ids: string[] | null = null;
    if (this.log) {
      ids = (await pgTx(tx).query<{ id: string }>(`SELECT id FROM workspace_jobs WHERE ${lost} ORDER BY seq LIMIT $2`, [MAX_JOB_ATTEMPTS, limit])).rows.map((r) => r.id);
      if (!ids.length) return [];
      await this.hold(tx, ids);
    }
    // The epoch moves on, so the lost runner's late result is refused.
    const { rows } = await pgTx(tx).query<Row>(
      `UPDATE workspace_jobs SET state = 'failed', epoch = epoch + 1
       WHERE id IN (
         SELECT id FROM workspace_jobs WHERE ${lost} AND ($3::uuid[] IS NULL OR id = ANY($3))
         ORDER BY seq LIMIT $2 FOR UPDATE SKIP LOCKED)
       RETURNING ${COLUMNS}`,
      [MAX_JOB_ATTEMPTS, limit, ids],
    );
    const jobs = rows.map(jobOf);
    for (const job of jobs) await this.log?.job(tx, job);
    return jobs;
  }

  /** With the log, the sessions of these jobs: before their rows, as a deletion takes them. */
  private async hold(tx: Tx, ids: readonly string[]): Promise<void> {
    if (!this.log) return;
    const { rows } = await pgTx(tx).query<Row>(`SELECT ${COLUMNS} FROM workspace_jobs WHERE id = ANY($1)`, [ids.filter((id) => UUID.test(id))]);
    await this.log.holdJobs(tx, rows.map(jobOf));
  }

  async seen(tx: Tx, runnerId: string) {
    // At most one write in 10 s: a claim asks every second.
    await pgTx(tx).query(
      `INSERT INTO runner_seen (name, seen_at) VALUES ($1, now())
       ON CONFLICT (name) DO UPDATE SET seen_at = EXCLUDED.seen_at WHERE runner_seen.seen_at < EXCLUDED.seen_at - interval '10 seconds'`,
      [runnerId],
    );
  }

  async deferExpired(tx: Tx, ms: number) {
    await pgTx(tx).query(
      `UPDATE workspace_jobs SET lease_expires_at = now() + $1 * interval '1 millisecond'
       WHERE id IN (SELECT id FROM workspace_jobs WHERE state = 'running' AND lease_expires_at < now() + $1 * interval '1 millisecond' ORDER BY id FOR UPDATE)`,
      [ms],
    );
  }
}
