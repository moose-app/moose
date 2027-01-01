import { randomUUID } from "node:crypto";
import { pgTx } from "../db/index.js";
import { flow } from "../sessions/cause.js";
import { LeaseLost, type Json, type Tx } from "../store/index.js";
import type { Inbox, InboxEvent, NewEvent, SessionLease } from "../store/inbox.js";

// The inbox in PostgreSQL (migrations/*_event_inbox.sql). Whoever takes a session, or checks its lease, locks the
// session's session_leases row; takers skip a locked row instead of waiting. Times are the database's clock, so Pods
// with different clocks agree.

export interface InboxStats {
  queued: number;
  claimed: number;
  dead: number;
  oldestQueuedSeconds: number;
}

interface EventRow {
  id: string;
  seq: string;
  source: string;
  dedupe_key: string;
  session_id: string;
  kind: string;
  payload: Json;
  attempts: number;
  created_at: Date;
  waited_ms: number;
  last_error: string | null;
  flow_id: string | null;
}

const eventOf = (r: EventRow): InboxEvent => ({
  id: r.id,
  source: r.source,
  dedupeKey: r.dedupe_key,
  sessionId: r.session_id,
  kind: r.kind,
  payload: r.payload,
  attempts: r.attempts,
  createdAt: r.created_at,
  waitedMs: r.waited_ms,
  ...(r.last_error !== null && { lastError: r.last_error }),
  ...(r.flow_id !== null && { flowId: r.flow_id }),
});

const IN_MS = (param: string) => `${param}::float8 * interval '1 millisecond'`;
const OPEN = "state IN ('queued', 'claimed')";
const FREE = "(NOT held OR expires_at <= clock_timestamp())";
/** Of the kinds in $3, if it is given. */
const KNOWN = "($3::text[] IS NULL OR kind = ANY($3::text[]))";
/** Over a session's open and known events: the oldest has settled ($1 ms) and is of a kind in $2, and none waits for a retry. */
const DUE = `min(created_at) <= clock_timestamp() - ${IN_MS("$1")} AND bool_and(not_before IS NULL OR not_before <= clock_timestamp())
  AND ($2::text[] IS NULL OR (array_agg(kind ORDER BY seq))[1] = ANY($2::text[]))`;

export class PgInbox implements Inbox {
  /**
   * A person's retry: the newest dead event of these sessions is queued again, its attempts anew, unless an event was
   * done since it died, or it died before `after`.
   */
  async revive(tx: Tx, sessionIds: string[], after?: Date): Promise<string | undefined> {
    const { rows } = await pgTx(tx).query<{ id: string }>(
      `UPDATE inbox_events SET state = 'queued', attempts = 0, not_before = NULL, epoch = NULL
       WHERE id = (
         SELECT id FROM inbox_events WHERE session_id = ANY($1) AND state = 'dead' AND changed_at > greatest($2::timestamptz,
           (SELECT max(changed_at) FROM inbox_events WHERE session_id = ANY($1) AND state = 'done' AND kind <> 'job_done'), '-infinity')
         ORDER BY changed_at DESC LIMIT 1)
       RETURNING id`,
      [sessionIds, after ?? null],
    );
    return rows[0]?.id;
  }

  /** The open events of these kinds are done without being handled, for `why`; not those of a session being worked. */
  async drop(tx: Tx, kinds: string[], why: string): Promise<InboxEvent[]> {
    const { rows } = await pgTx(tx).query<EventRow>(
      `WITH free AS (
         SELECT session_id FROM session_leases l WHERE ${FREE}
           AND EXISTS (SELECT 1 FROM inbox_events e WHERE e.session_id = l.session_id AND ${OPEN} AND kind = ANY($1)) FOR UPDATE SKIP LOCKED)
       UPDATE inbox_events SET state = 'done', epoch = NULL, not_before = NULL, last_error = $2
       WHERE session_id IN (SELECT session_id FROM free) AND ${OPEN} AND kind = ANY($1)
       RETURNING *, 0 AS waited_ms`,
      [kinds, why],
    );
    return rows.map(eventOf);
  }

  async add(tx: Tx, e: NewEvent) {
    const q = pgTx(tx);
    await q.query("INSERT INTO session_leases (session_id) VALUES ($1) ON CONFLICT DO NOTHING", [e.sessionId]);
    const id = randomUUID();
    const current = flow.getStore();
    // A concurrent add of the same key waits here for the first to commit, then finds its row.
    const added = await q.query(
      `INSERT INTO inbox_events (source, dedupe_key, session_id, kind, payload, id, flow_id) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (source, dedupe_key) DO NOTHING RETURNING 1`,
      [e.source, e.dedupeKey, e.sessionId, e.kind, JSON.stringify(e.payload), id, current === undefined ? id : current],
    );
    if (added.rows[0]) return { id, duplicate: false };
    const found = await q.query<{ id: string }>("SELECT id FROM inbox_events WHERE source = $1 AND dedupe_key = $2", [e.source, e.dedupeKey]);
    return { id: found.rows[0]!.id, duplicate: true };
  }

  async claim(tx: Tx, o: { holder: string; ttlMs: number; settleMs?: number; kinds?: string[]; known?: string[]; limit?: number }) {
    const q = pgTx(tx);
    const due = [o.settleMs ?? 0, o.kinds ?? null, o.known ?? null];
    const skipped: string[] = [];
    for (;;) {
      const found = await q.query<{ session_id: string }>(
        `SELECT l.session_id FROM session_leases l
         JOIN (SELECT session_id, min(seq) AS first FROM inbox_events WHERE ${OPEN} AND ${KNOWN} GROUP BY session_id HAVING ${DUE}) e
           ON e.session_id = l.session_id
         WHERE ${FREE} AND l.session_id <> ALL($4::text[])
         ORDER BY e.first LIMIT 1 FOR UPDATE OF l SKIP LOCKED`,
        [...due, skipped],
      );
      const sessionId = found.rows[0]?.session_id;
      if (sessionId === undefined) return undefined;
      // Again, now that the session is locked: another may have worked it between that query's snapshot and the lock.
      const still = await q.query<{ due: boolean }>(`SELECT ${DUE} AS due FROM inbox_events WHERE session_id = $4 AND ${OPEN} AND ${KNOWN}`, [...due, sessionId]);
      if (!still.rows[0]?.due) {
        skipped.push(sessionId);
        continue;
      }
      const lease = await this.take(tx, sessionId, o.holder, o.ttlMs);
      const claimed = await q.query<EventRow>(
        `WITH waiting AS (SELECT id, seq, kind FROM inbox_events WHERE session_id = $1 AND state = 'queued' AND ${KNOWN}),
              head AS (SELECT kind FROM waiting ORDER BY seq LIMIT 1)
         UPDATE inbox_events SET state = 'claimed', epoch = $2, attempts = attempts + 1, not_before = NULL
         WHERE id IN (SELECT id FROM waiting
                      WHERE seq < coalesce((SELECT min(seq) FROM waiting WHERE kind <> (SELECT kind FROM head)), 9223372036854775807)
                      ORDER BY seq LIMIT $4)
         RETURNING *, (extract(epoch FROM clock_timestamp() - created_at) * 1000)::float8 AS waited_ms`,
        [sessionId, lease.epoch, o.known ?? null, o.limit ?? null],
      );
      return { lease, events: claimed.rows.sort((a, b) => Number(a.seq) - Number(b.seq)).map(eventOf) };
    }
  }

  async acquire(tx: Tx, sessionId: string, holder: string, ttlMs: number) {
    const q = pgTx(tx);
    await q.query("INSERT INTO session_leases (session_id) VALUES ($1) ON CONFLICT DO NOTHING", [sessionId]);
    const free = await q.query(`SELECT 1 FROM session_leases WHERE session_id = $1 AND ${FREE} FOR UPDATE SKIP LOCKED`, [sessionId]);
    if (!free.rowCount) return undefined;
    return this.take(tx, sessionId, holder, ttlMs);
  }

  async check(tx: Tx, lease: SessionLease) {
    const held = await pgTx(tx).query("SELECT 1 FROM session_leases WHERE session_id = $1 AND epoch = $2 AND held FOR UPDATE", [lease.sessionId, lease.epoch]);
    if (!held.rowCount) throw new LeaseLost(`session ${lease.sessionId}`);
  }

  async renew(tx: Tx, lease: SessionLease, ttlMs: number) {
    await this.check(tx, lease);
    await pgTx(tx).query(`UPDATE session_leases SET expires_at = clock_timestamp() + ${IN_MS("$2")} WHERE session_id = $1`, [lease.sessionId, ttlMs]);
  }

  async complete(tx: Tx, lease: SessionLease, eventIds: string[]) {
    await this.claimed(tx, lease, eventIds);
    await pgTx(tx).query("UPDATE inbox_events SET state = 'done' WHERE id = ANY($1::uuid[])", [eventIds]);
  }

  async fail(tx: Tx, lease: SessionLease, eventIds: string[], o: { error: string; retryAt?: Date }) {
    await this.claimed(tx, lease, eventIds);
    // The wait is measured on this Pod's clock and added to the database's.
    await pgTx(tx).query(
      `UPDATE inbox_events SET state = $2, last_error = $3, epoch = NULL, not_before = clock_timestamp() + ${IN_MS("$4")}
       WHERE id = ANY($1::uuid[])`,
      [eventIds, o.retryAt ? "queued" : "dead", o.error.replaceAll("\0", ""), o.retryAt ? o.retryAt.getTime() - Date.now() : null],
    );
  }

  async release(tx: Tx, lease: SessionLease) {
    const q = pgTx(tx);
    const released = await q.query("UPDATE session_leases SET held = false WHERE session_id = $1 AND epoch = $2 AND held", [lease.sessionId, lease.epoch]);
    if (!released.rowCount) return;
    await q.query("UPDATE inbox_events SET state = 'queued', epoch = NULL, attempts = attempts - 1 WHERE session_id = $1 AND state = 'claimed'", [lease.sessionId]);
  }

  /** For /metrics; not part of the contract. */
  async stats(tx: Tx): Promise<InboxStats> {
    const r = await pgTx(tx).query<{ queued: number; claimed: number; dead: number; oldest: number }>(
      `SELECT count(*) FILTER (WHERE state = 'queued')::int AS queued,
              count(*) FILTER (WHERE state = 'claimed')::int AS claimed,
              (SELECT count(*) FROM inbox_events WHERE state = 'dead')::int AS dead,
              -- A claim whose lease ran out waits too: no Pod may know its kind.
              coalesce(extract(epoch FROM clock_timestamp() - min(created_at) FILTER (WHERE state = 'queued' OR ${FREE})), 0)::float8 AS oldest
       FROM inbox_events JOIN session_leases USING (session_id) WHERE ${OPEN}`,
    );
    const { queued, claimed, dead, oldest } = r.rows[0]!;
    return { queued, claimed, dead, oldestQueuedSeconds: oldest };
  }

  /** Takes the session and requeues what an earlier holder left claimed. The caller holds the row's lock. */
  private async take(tx: Tx, sessionId: string, holder: string, ttlMs: number): Promise<SessionLease> {
    const r = await pgTx(tx).query<{ epoch: string }>(
      `UPDATE session_leases SET epoch = epoch + 1, held = true, holder = $2, expires_at = clock_timestamp() + ${IN_MS("$3")}
       WHERE session_id = $1 RETURNING epoch`,
      [sessionId, holder, ttlMs],
    );
    await pgTx(tx).query("UPDATE inbox_events SET state = 'queued', epoch = NULL WHERE session_id = $1 AND state = 'claimed'", [sessionId]);
    return { sessionId, epoch: Number(r.rows[0]!.epoch) };
  }

  private async claimed(tx: Tx, lease: SessionLease, ids: string[]): Promise<void> {
    await this.check(tx, lease);
    const r = await pgTx(tx).query<{ id: string }>("SELECT id FROM inbox_events WHERE session_id = $1 AND epoch = $2 AND state = 'claimed'", [lease.sessionId, lease.epoch]);
    const mine = new Set(r.rows.map((row) => row.id));
    const other = ids.find((id) => !mine.has(id));
    if (other !== undefined) throw new Error(`event ${other} is not claimed by this lease`);
  }
}
