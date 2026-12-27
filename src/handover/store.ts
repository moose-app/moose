import { pgTx } from "../db/index.js";
import type { Tx } from "../store/index.js";
import type { Note } from "./draft.js";

export type HandoverState = "draft" | "offered" | "accepted" | "rejected" | "withdrawn";

export interface NewHandover {
  taskId: string;
  team: string;
  fromUser: string;
  fromOwner: string;
  toUser: string;
  toOwner: string;
  toTeam: string | null;
  note: Note;
}

export interface Handover extends NewHandover {
  id: string;
  state: HandoverState;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Row {
  id: string;
  task_id: string;
  team: string;
  from_user: string;
  from_owner: string;
  to_user: string;
  to_owner: string;
  to_team: string | null;
  note: Note;
  state: HandoverState;
}

const of = (r: Row): Handover => ({
  id: r.id,
  taskId: r.task_id,
  team: r.team,
  fromUser: r.from_user,
  fromOwner: r.from_owner,
  toUser: r.to_user,
  toOwner: r.to_owner,
  toTeam: r.to_team,
  note: r.note,
  state: r.state,
});

export class PgHandovers {
  /** A draft, in place of the task's earlier one. The caller holds the task's row and has seen no offer is open. */
  async draft(tx: Tx, h: NewHandover): Promise<Handover> {
    await pgTx(tx).query("UPDATE task_handovers SET state = 'withdrawn', closed_at = now() WHERE task_id = $1 AND state = 'draft'", [h.taskId]);
    const { rows } = await pgTx(tx).query<Row>(
      `INSERT INTO task_handovers (task_id, team, from_user, from_owner, to_user, to_owner, to_team, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [h.taskId, h.team, h.fromUser, h.fromOwner, h.toUser, h.toOwner, h.toTeam, JSON.stringify(h.note)],
    );
    return of(rows[0]!);
  }

  /** `lock` holds it until the transaction ends. */
  async get(tx: Tx, id: string, lock = false): Promise<Handover | undefined> {
    if (!UUID.test(id)) return undefined;
    const { rows } = await pgTx(tx).query<Row>(`SELECT * FROM task_handovers WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`, [id]);
    return rows[0] && of(rows[0]);
  }

  async offeredFor(tx: Tx, taskId: string): Promise<boolean> {
    const { rowCount } = await pgTx(tx).query("SELECT 1 FROM task_handovers WHERE task_id = $1 AND state = 'offered'", [taskId]);
    return !!rowCount;
  }

  /** The user's drafts, and the offers from or to them. */
  async open(tx: Tx, user: string): Promise<Handover[]> {
    const { rows } = await pgTx(tx).query<Row>(
      `SELECT * FROM task_handovers WHERE (from_user = $1 AND state IN ('draft', 'offered')) OR (to_user = $1 AND state = 'offered')
       ORDER BY created_at, id`,
      [user],
    );
    return rows.map(of);
  }

  async setNote(tx: Tx, id: string, note: Note): Promise<void> {
    await pgTx(tx).query("UPDATE task_handovers SET note = $2 WHERE id = $1", [id, JSON.stringify(note)]);
  }

  async move(tx: Tx, id: string, to: HandoverState): Promise<void> {
    await pgTx(tx).query(
      "UPDATE task_handovers SET state = $2, offered_at = CASE WHEN $2 = 'offered' THEN now() ELSE offered_at END, closed_at = CASE WHEN $2 = 'offered' THEN NULL ELSE now() END WHERE id = $1",
      [id, to],
    );
  }

  /** Offers unanswered for `afterMs` whose owner is still responsible, each returned once across replicas. */
  async due(tx: Tx, afterMs: number): Promise<Handover[]> {
    const { rows } = await pgTx(tx).query<Row>(
      `UPDATE task_handovers h SET reminded_at = now() FROM tasks t
       WHERE t.id = h.task_id AND t.cancelled_at IS NULL AND t.owner = h.from_owner
         AND h.state = 'offered' AND h.reminded_at IS NULL AND h.offered_at <= now() - $1 * interval '1 millisecond'
       RETURNING h.*`,
      [afterMs],
    );
    return rows.map(of);
  }
}
