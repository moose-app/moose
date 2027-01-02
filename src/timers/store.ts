import { pgTx } from "../db/index.js";
import { jsonb } from "../db/json.js";
import { flow } from "../sessions/cause.js";
import type { Json, Tx } from "../store/index.js";
import { MAX_PENDING_TIMERS, TIMER_EXPIRY_MS, TimerLimit, type NewTimer, type Timer, type Timers } from "../store/timers.js";

// The Timers contract on PostgreSQL. Due times are compared with the Pod's clock, which set them.

interface Row {
  id: string;
  key: string;
  session_id: string;
  due_at: Date;
  purpose: string;
  data: Json;
  state: Timer["state"];
  flow_id: string | null;
}

const timerOf = (r: Row): Timer => ({
  id: r.id,
  key: r.key,
  sessionId: r.session_id,
  dueAt: r.due_at,
  purpose: r.purpose,
  data: r.data,
  state: r.state,
  ...(r.flow_id !== null && { flowId: r.flow_id }),
});

export class PgTimers implements Timers {
  async schedule(tx: Tx, t: NewTimer) {
    const db = pgTx(tx);
    // Held to the transaction's end, so that concurrent schedules count each other's timers.
    await db.query("SELECT pg_advisory_xact_lock(hashtext('timers'), hashtext($1))", [t.sessionId]);
    const existing = async () => (await db.query<{ id: string }>("SELECT id FROM timers WHERE key = $1", [t.key])).rows[0];
    const found = await existing();
    if (found) return { id: found.id, duplicate: true };
    const pending = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM timers WHERE session_id = $1 AND state = 'pending'", [t.sessionId]);
    if (pending.rows[0]!.n >= MAX_PENDING_TIMERS) throw new TimerLimit(t.sessionId);
    const added = await db.query<{ id: string }>("INSERT INTO timers (key, session_id, due_at, purpose, data, flow_id) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (key) DO NOTHING RETURNING id", [
      t.key,
      t.sessionId,
      t.dueAt,
      t.purpose,
      jsonb(t.data),
      flow.getStore() ?? null,
    ]);
    // The key went to another session's concurrent call.
    return added.rows[0] ? { id: added.rows[0].id, duplicate: false } : { id: (await existing())!.id, duplicate: true };
  }

  async find(tx: Tx, key: string) {
    return (await pgTx(tx).query<Row>("SELECT * FROM timers WHERE key = $1", [key])).rows.map(timerOf)[0];
  }

  async cancel(tx: Tx, id: string) {
    const r = await pgTx(tx).query("UPDATE timers SET state = 'cancelled' WHERE id = $1 AND state = 'pending'", [id]);
    return r.rowCount === 1;
  }

  async fire(tx: Tx, limit: number, only?: { purposes: string[]; except: string[] }) {
    const now = Date.now();
    const { rows } = await pgTx(tx).query<Row>(
      `WITH due AS (
         SELECT id FROM timers WHERE state = 'pending' AND due_at <= $1 AND ($4::text[] IS NULL OR purpose = ANY($4)) AND id <> ALL($5::text[])
         ORDER BY due_at LIMIT $3 FOR UPDATE SKIP LOCKED
       )
       UPDATE timers t SET state = CASE WHEN t.due_at < $2 THEN 'expired' ELSE 'fired' END
       FROM due WHERE t.id = due.id RETURNING t.*`,
      [new Date(now), new Date(now - TIMER_EXPIRY_MS), limit, only?.purposes ?? null, only?.except ?? []],
    );
    return rows.map(timerOf).sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());
  }

  async pending(tx: Tx, sessionId?: string) {
    const { rows } = await pgTx(tx).query<Row>("SELECT * FROM timers WHERE state = 'pending' AND ($1::text IS NULL OR session_id = $1) ORDER BY due_at", [sessionId ?? null]);
    return rows.map(timerOf);
  }
}
