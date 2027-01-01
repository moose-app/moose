import { pgTx } from "../db/index.js";
import { jsonb } from "../db/json.js";
import { flow } from "../sessions/cause.js";
import { LeaseLost, type Json, type Tx } from "../store/index.js";
import type { ChannelRoom, NewReply, Receipt, Reply, ReplyLease, ReplyOutbox, ReplyState } from "../store/replies.js";

// The ReplyOutbox contract on PostgreSQL. Leases run on the database's clock; `retryAt` is compared with the Pod's,
// which set it.

interface Row {
  id: string;
  seq: string;
  idempotency_key: string;
  session_id: string;
  target: NewReply["target"];
  body: Json;
  skip: string | null;
  state: ReplyState;
  attempts: number;
  epoch: number;
  maybe_sent: boolean;
  receipt: Receipt | null;
  error: string | null;
  created_at: Date;
  held_at: Date | null;
  flow_id: string | null;
}

const replyOf = (r: Row): Reply => ({
  id: r.id,
  idempotencyKey: r.idempotency_key,
  sessionId: r.session_id,
  target: r.target,
  body: r.body,
  state: r.state,
  attempts: r.attempts,
  createdAt: r.created_at,
  ...(r.held_at !== null && { heldAt: r.held_at }),
  ...(r.skip !== null && { skip: r.skip }),
  ...(r.receipt !== null && { receipt: r.receipt }),
  ...(r.error !== null && { error: r.error }),
});

/** $4 is the Pod's time. */
const DUE = "((state = 'pending' AND (retry_at IS NULL OR retry_at <= $4)) OR (state = 'sending' AND expires_at <= clock_timestamp()))";

const LEASE_END = (ms: string) => `clock_timestamp() + ${ms} * interval '1 millisecond'`;

export class PgReplyOutbox implements ReplyOutbox {
  async add(tx: Tx, r: NewReply) {
    const db = pgTx(tx);
    const added = await db.query<{ id: string }>(
      `INSERT INTO reply_outbox (idempotency_key, session_id, target, body, skip, state, flow_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [r.idempotencyKey, r.sessionId, JSON.stringify(r.target), jsonb(r.body), r.skip ?? null, r.skip === undefined ? "pending" : "skipped", flow.getStore() ?? null],
    );
    if (added.rows[0]) return { id: added.rows[0].id, duplicate: false };
    const found = await db.query<{ id: string }>("SELECT id FROM reply_outbox WHERE idempotency_key = $1", [r.idempotencyKey]);
    return { id: found.rows[0]!.id, duplicate: true };
  }

  async claim(tx: Tx, o: { holder: string; ttlMs: number; limit: number; perChannel?: number; room?: ChannelRoom[] }) {
    // The limits count live leases, so one such claim at a time, until it commits. A statement of its own: the claim's
    // snapshot must be taken after the lock.
    if (o.perChannel !== undefined) await pgTx(tx).query("SELECT pg_advisory_xact_lock(hashtext('reply_outbox.claim'))");
    const { rows } = await pgTx(tx).query<Row>(
      `WITH live AS (
         SELECT target->>'kind' AS kind, target->>'channel' AS channel, target->>'threadTs' AS thread FROM reply_outbox
         WHERE state = 'sending' AND expires_at > clock_timestamp()
       ), head AS (
         SELECT DISTINCT ON (target->>'kind', target->>'channel', target->>'threadTs')
           id, seq, attempts, target->>'kind' AS kind, target->>'channel' AS channel
         FROM reply_outbox r
         WHERE $5::int IS NOT NULL AND ${DUE}
           AND NOT EXISTS (SELECT FROM live WHERE live.kind = r.target->>'kind' AND live.channel IS NOT DISTINCT FROM r.target->>'channel'
             AND live.thread IS NOT DISTINCT FROM r.target->>'threadTs')
         ORDER BY target->>'kind', target->>'channel', target->>'threadTs', attempts, seq
       ), room AS (
         SELECT id FROM (SELECT id, kind, channel, row_number() OVER (PARTITION BY kind, channel ORDER BY attempts, seq) AS n FROM head) h
         WHERE n <= $5::int - (SELECT count(*) FROM live WHERE live.kind = h.kind AND live.channel IS NOT DISTINCT FROM h.channel)
           AND n <= coalesce((SELECT f.max FROM jsonb_to_recordset($6::jsonb) AS f(kind text, channel text, max int)
             WHERE f.kind = h.kind AND f.channel = h.channel), n)
       ), due AS (
         SELECT id FROM reply_outbox
         WHERE ${DUE} AND ($5::int IS NULL OR id IN (SELECT id FROM room))
         ORDER BY seq LIMIT $3 FOR UPDATE SKIP LOCKED
       )
       UPDATE reply_outbox r SET maybe_sent = r.maybe_sent OR r.state = 'sending', state = 'sending', epoch = r.epoch + 1,
         attempts = r.attempts + 1, holder = $1, expires_at = ${LEASE_END("$2")}
       FROM due WHERE r.id = due.id RETURNING r.*`,
      [o.holder, o.ttlMs, o.limit, new Date(), o.perChannel ?? null, JSON.stringify(o.room ?? [])],
    );
    return rows
      .sort((a, b) => Number(a.seq) - Number(b.seq))
      .map((r) => ({ reply: replyOf(r), lease: { replyId: r.id, epoch: r.epoch }, maybeSent: r.maybe_sent, ...(r.flow_id !== null && { flowId: r.flow_id }) }));
  }

  async renew(tx: Tx, lease: ReplyLease, ttlMs: number) {
    await this.held(tx, lease, `expires_at = ${LEASE_END("$3")}`, [ttlMs]);
  }

  async release(tx: Tx, lease: ReplyLease, o: { retryAt: Date; error?: string; held?: boolean }) {
    await this.held(tx, lease, "state = 'pending', attempts = attempts - 1, retry_at = $3, error = coalesce($4, error)", [o.retryAt, o.error ?? null]);
    // A row that is locked is being claimed, and gets its own.
    if (o.held)
      await pgTx(tx).query(
        `UPDATE reply_outbox SET held_at = now() WHERE id IN (
           SELECT r.id FROM reply_outbox r JOIN reply_outbox h ON h.id = $1
           WHERE r.state = 'pending' AND r.target->>'kind' = h.target->>'kind' AND r.target->>'channel' IS NOT DISTINCT FROM h.target->>'channel'
           FOR UPDATE OF r SKIP LOCKED)`,
        [lease.replyId],
      );
  }

  async sent(tx: Tx, lease: ReplyLease, receipt: Receipt) {
    await this.held(tx, lease, "state = 'sent', receipt = $3", [JSON.stringify(receipt)]);
  }

  async fail(tx: Tx, lease: ReplyLease, o: { error: string; retryAt?: Date }) {
    await this.held(tx, lease, "state = $3, error = $4, retry_at = $5", [o.retryAt ? "pending" : "failed", o.error, o.retryAt ?? null]);
  }

  async unknown(tx: Tx, lease: ReplyLease, error: string) {
    await this.held(tx, lease, "state = 'unknown', error = $3", [error]);
  }

  async list(tx: Tx, sessionId: string) {
    const { rows } = await pgTx(tx).query<Row>("SELECT * FROM reply_outbox WHERE session_id = $1 ORDER BY seq", [sessionId]);
    return rows.map(replyOf);
  }

  /** A write by the lease's holder: `set` uses $3 onwards. */
  private async held(tx: Tx, lease: ReplyLease, set: string, values: unknown[]): Promise<void> {
    const r = await pgTx(tx).query(`UPDATE reply_outbox SET ${set} WHERE id = $1 AND epoch = $2 AND state = 'sending'`, [lease.replyId, lease.epoch, ...values]);
    if (!r.rowCount) throw new LeaseLost(`reply ${lease.replyId}`);
  }
}
