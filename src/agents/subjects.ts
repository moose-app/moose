import { pgTx } from "../db/index.js";
import { jsonb } from "../db/json.js";
import { PURGE_BATCH, RETENTION_DAYS } from "../sessions/pg.js";
import type { Expiring } from "../sessions/retention.js";
import type { Json, Tx } from "../store/index.js";
import type { Kept, Subject } from "./conclusions.js";
import type { PostedEvent } from "./match.js";

// What an agent keeps of the conclusions about one subject, for conclusions.ts: the tables agent_subjects and
// wrong_answers. Locks: the inbox lease, sessions and runs, then the subject, then its timer. What fires a timer holds that
// one and takes no subject.

/** An event to act on, and the session keys it belongs to. */
export interface Given {
  event: PostedEvent;
  team: string;
  keys: [string, ...string[]];
  /** Who asked for what led to it (`Cause.by`). */
  by?: string | null | undefined;
  /** When it was stored: a deletion after that is one of it too. */
  at?: string;
}

export interface Stored extends Subject {
  /** The event of `askedLast`, if that matches. */
  given?: Given;
  /** The key of the delivery, until the agent is through with it; it may be given up or expired. */
  delivery?: string;
  /** Deliveries so far. */
  deliveries: number;
}

interface Row {
  asked_last: Kept | null;
  concluded_last: Kept | null;
  given: Given | null;
  delivery: string | null;
  deliveries: number;
  ended: boolean;
  open: boolean;
}

export class PgSubjects {
  /** As kept, and locked to the transaction's end, also before there is a row. */
  async load(tx: Tx, agent: string, subject: string): Promise<Stored> {
    const db = pgTx(tx);
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`moose.agent_subjects:${agent}:${subject}`]);
    const { rows } = await db.query<Row>(
      `SELECT s.*, (EXISTS (SELECT 1 FROM timers WHERE key = s.delivery AND state = 'pending')
         OR EXISTS (SELECT 1 FROM inbox_events WHERE source = 'agent' AND dedupe_key = s.delivery AND state IN ('queued', 'claimed'))) AS open
       FROM agent_subjects s WHERE agent = $1 AND subject = $2`,
      [agent, subject],
    );
    const r = rows[0];
    if (!r) return { waiting: false, ended: false, deliveries: 0 };
    return {
      ...(r.asked_last && { askedLast: r.asked_last }),
      ...(r.concluded_last && { concludedLast: r.concluded_last }),
      ...(r.given && { given: r.given }),
      ...(r.delivery !== null && { delivery: r.delivery }),
      deliveries: r.deliveries,
      // Read from the delivery itself: however it ended, nobody has to say so here.
      waiting: r.open,
      ended: r.ended,
    };
  }

  /** In the transaction that loaded it. */
  async save(tx: Tx, agent: string, subject: string, s: Stored): Promise<void> {
    const json = (v: unknown) => (v === undefined ? null : jsonb(v as Json));
    await pgTx(tx).query(
      `INSERT INTO agent_subjects (agent, subject, asked_last, concluded_last, given, delivery, deliveries, ended) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (agent, subject) DO UPDATE SET asked_last = EXCLUDED.asked_last, concluded_last = EXCLUDED.concluded_last, given = EXCLUDED.given,
         delivery = EXCLUDED.delivery, deliveries = EXCLUDED.deliveries, ended = EXCLUDED.ended, changed_at = clock_timestamp()`,
      [agent, subject, json(s.askedLast), json(s.concludedLast), json(s.given), s.delivery ?? null, s.deliveries, s.ended],
    );
  }

  /** For good: a person who changes the rating changes nothing. */
  async rateWrong(tx: Tx, answer: string): Promise<void> {
    await pgTx(tx).query("INSERT INTO wrong_answers (answer) VALUES ($1) ON CONFLICT DO NOTHING", [answer]);
  }

  async ratedWrong(tx: Tx, answer: string): Promise<boolean> {
    return !!(await pgTx(tx).query("SELECT 1 FROM wrong_answers WHERE answer = $1", [answer])).rowCount;
  }
}

/** For startRetention. */
export const subjectRecords: Expiring = {
  async purge(tx) {
    let most = 0;
    for (const [table, key, at] of [
      ["agent_subjects", "(agent, subject)", "changed_at"],
      ["wrong_answers", "answer", "created_at"],
    ] as const) {
      const old = `SELECT ${key.replace(/[()]/g, "")} FROM ${table} WHERE ${at} < now() - make_interval(days => $1) LIMIT $2`;
      most = Math.max(most, (await pgTx(tx).query(`DELETE FROM ${table} WHERE ${key} IN (${old})`, [RETENTION_DAYS, PURGE_BATCH])).rowCount ?? 0);
    }
    return most;
  },
};
