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
  fromChannel: string;
  toChannel: string;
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
  from_channel: string;
  to_channel: string;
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
  fromChannel: r.from_channel,
  toChannel: r.to_channel,
  note: r.note,
  state: r.state,
});

export class PgHandovers {
  /** A draft, in place of the task's earlier one. The caller holds the task's row and has seen no offer is open. */
  async draft(tx: Tx, h: NewHandover): Promise<Handover> {
    await pgTx(tx).query("UPDATE task_handovers SET state = 'withdrawn', closed_at = now() WHERE task_id = $1 AND state = 'draft'", [h.taskId]);
    const { rows } = await pgTx(tx).query<Row>(
      `INSERT INTO task_handovers (task_id, team, from_user, from_owner, to_user, to_owner, to_team, from_channel, to_channel, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [h.taskId, h.team, h.fromUser, h.fromOwner, h.toUser, h.toOwner, h.toTeam, h.fromChannel, h.toChannel, JSON.stringify(h.note)],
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

  /** The user's drafts of these tasks for another receiver or team. */
  async draftsForOthers(tx: Tx, taskIds: string[], user: string, to: string, toTeam: string | null): Promise<{ id: string; taskId: string }[]> {
    const { rows } = await pgTx(tx).query<{ id: string; task_id: string }>(
      `SELECT id, task_id FROM task_handovers WHERE task_id = ANY($1::uuid[]) AND from_user = $2 AND state = 'draft'
       AND (to_user <> $3 OR to_team IS DISTINCT FROM $4) ORDER BY task_id`,
      [taskIds, user, to, toTeam],
    );
    return rows.map((r) => ({ id: r.id, taskId: r.task_id }));
  }

  /** Which of these tasks the user has a draft of, or anyone an offer. */
  async taken(tx: Tx, taskIds: string[], user: string): Promise<Set<string>> {
    const { rows } = await pgTx(tx).query<{ task_id: string }>(
      "SELECT task_id FROM task_handovers WHERE task_id = ANY($1::uuid[]) AND (state = 'offered' OR (state = 'draft' AND from_user = $2))",
      [taskIds, user],
    );
    return new Set(rows.map((r) => r.task_id));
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

  /** Offers unanswered for `afterMs`, not yet reminded of. Locks nothing: `remind` takes the task first. */
  async unanswered(tx: Tx, afterMs: number): Promise<{ id: string; taskId: string }[]> {
    const { rows } = await pgTx(tx).query<{ id: string; task_id: string }>(
      "SELECT id, task_id FROM task_handovers WHERE state = 'offered' AND reminded_at IS NULL AND offered_at <= now() - $1 * interval '1 millisecond' ORDER BY offered_at",
      [afterMs],
    );
    return rows.map((r) => ({ id: r.id, taskId: r.task_id }));
  }

  /** The offer, once across replicas, while `owner` (the task's) is still the one who sent it. */
  async markReminded(tx: Tx, id: string, owner: string): Promise<Handover | undefined> {
    const { rows } = await pgTx(tx).query<Row>(
      "UPDATE task_handovers SET reminded_at = now() WHERE id = $1 AND state = 'offered' AND reminded_at IS NULL AND from_owner = $2 RETURNING *",
      [id, owner],
    );
    return rows[0] && of(rows[0]);
  }

  /** The flow an offer was sent in: that of its message. */
  async offerFlow(tx: Tx, id: string): Promise<string | null> {
    const { rows } = await pgTx(tx).query<{ flow_id: string | null }>("SELECT flow_id FROM reply_outbox WHERE idempotency_key = $1", [`handover:${id}:offer`]);
    return rows[0]?.flow_id ?? null;
  }
}
