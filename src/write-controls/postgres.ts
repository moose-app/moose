import { pgTx } from "../db/index.js";
import type { Tx } from "../db/tx.js";
import { decide, NoActiveStop, type ActiveStop, type Freeze, type Scope, type StopLevel, type WriteControls, type WriteDecision, type WriteTarget } from "../store/write-controls.js";

// Checks share this advisory lock and a stop takes it alone, so no transaction that missed a stop commits after it.
const LOCK = "hashtextextended('moose.write_controls', 0)";
// Resumes take turns, so a second one sees the first and says so.
const RESUME_LOCK = "hashtextextended('moose.write_controls.resume', 0)";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Row {
  id: string;
  level: StopLevel;
  cluster: string | null;
  service: string | null;
  action_type: string | null;
  actor: string;
  reason: string;
  created_at: Date;
}

const scopeOf = (r: Row): Scope => ({
  ...(r.cluster !== null && { cluster: r.cluster }),
  ...(r.service !== null && { service: r.service }),
  ...(r.action_type !== null && { actionType: r.action_type }),
});

export class PgWriteControls implements WriteControls {
  constructor(private freezes: readonly Freeze[] = []) {}

  async check(tx: Tx, target: WriteTarget, since?: Date): Promise<WriteDecision> {
    const db = pgTx(tx);
    await db.query(`SELECT pg_advisory_xact_lock_shared(${LOCK})`);
    // A statement of its own: its snapshot is taken after the lock.
    const stops = await db.query<Row>(
      `SELECT s.* FROM write_controls s
       WHERE s.kind = 'stop' AND (s.created_at >= $1::timestamptz
         OR NOT EXISTS (SELECT 1 FROM write_controls r WHERE r.kind = 'resume' AND r.stop_id = s.id))
       ORDER BY s.created_at`,
      [since ?? null],
    );
    let exempted = false;
    if (target.kind === "action" && target.actionId !== undefined) {
      exempted = (await db.query("SELECT 1 FROM write_controls WHERE kind = 'exemption' AND action_id = $1 LIMIT 1", [target.actionId])).rowCount! > 0;
    }
    return decide(
      stops.rows.map((r) => ({ id: r.id, level: r.level, scope: scopeOf(r) })),
      this.freezes,
      target,
      exempted,
    );
  }

  async stop(tx: Tx, o: { level: StopLevel; scope: Scope; actor: string; reason: string }): Promise<string> {
    const db = pgTx(tx);
    await db.query(`SELECT pg_advisory_xact_lock(${LOCK})`);
    const r = await db.query<{ id: string }>("INSERT INTO write_controls (kind, level, cluster, service, action_type, actor, reason) VALUES ('stop', $1, $2, $3, $4, $5, $6) RETURNING id", [
      o.level,
      o.scope.cluster ?? null,
      o.scope.service ?? null,
      o.scope.actionType ?? null,
      o.actor,
      o.reason,
    ]);
    return r.rows[0]!.id;
  }

  async resume(tx: Tx, o: { stopId: string; actor: string; reason: string }): Promise<void> {
    await this.end(tx, "resume", o);
  }

  async requestResume(tx: Tx, o: { stopId: string; actor: string; reason: string }): Promise<void> {
    await this.end(tx, "resume_request", o);
  }

  async active(tx: Tx): Promise<ActiveStop[]> {
    const r = await pgTx(tx).query<Row & { by_actor: string | null; by_reason: string | null; by_at: Date | null }>(
      `SELECT s.*, q.actor AS by_actor, q.reason AS by_reason, q.created_at AS by_at FROM write_controls s
       LEFT JOIN LATERAL (SELECT actor, reason, created_at FROM write_controls WHERE kind = 'resume_request' AND stop_id = s.id ORDER BY created_at DESC LIMIT 1) q ON true
       WHERE s.kind = 'stop' AND NOT EXISTS (SELECT 1 FROM write_controls r WHERE r.kind = 'resume' AND r.stop_id = s.id)
       ORDER BY s.created_at`,
    );
    return r.rows.map((s) => ({
      id: s.id,
      level: s.level,
      scope: scopeOf(s),
      actor: s.actor,
      reason: s.reason,
      at: s.created_at,
      ...(s.by_actor !== null && { resumeRequest: { actor: s.by_actor, reason: s.by_reason!, at: s.by_at! } }),
    }));
  }

  async exempt(tx: Tx, o: { actionId: string; requester: string; approver: string; reason: string }): Promise<void> {
    if (o.approver === o.requester) throw new Error("the requester cannot approve their own exemption");
    await pgTx(tx).query("INSERT INTO write_controls (kind, action_id, requester, actor, reason) VALUES ('exemption', $1, $2, $3, $4)", [o.actionId, o.requester, o.approver, o.reason]);
  }

  private async end(tx: Tx, kind: "resume" | "resume_request", o: { stopId: string; actor: string; reason: string }): Promise<void> {
    const db = pgTx(tx);
    // Checked here: a failed cast would abort the caller's transaction.
    if (!UUID.test(o.stopId)) throw new NoActiveStop(o.stopId);
    await db.query(`SELECT pg_advisory_xact_lock(${RESUME_LOCK})`);
    const r = await db.query(
      `INSERT INTO write_controls (kind, stop_id, actor, reason)
       SELECT $1, s.id, $3, $4 FROM write_controls s
       WHERE s.id = $2 AND s.kind = 'stop' AND NOT EXISTS (SELECT 1 FROM write_controls r WHERE r.kind = 'resume' AND r.stop_id = s.id)
       ON CONFLICT (stop_id) WHERE kind = 'resume' DO NOTHING`,
      [kind, o.stopId, o.actor, o.reason],
    );
    if (!r.rowCount) throw new NoActiveStop(o.stopId);
  }
}
