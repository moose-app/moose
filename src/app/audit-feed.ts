import { pgTx } from "../db/index.js";
import type { Transactor, Tx } from "../db/tx.js";
import type { AuditFeed, AuditFeedEntry } from "./extension.js";

// `action_audit` in the order of its `seq`, never skipping an entry.
//
// An entry gets its seq when it is inserted and becomes visible when its transaction commits, so 6 can be there while 5
// is still being written: a reader that went on to 6 would never see 5. A missing number is therefore either still to
// come or lost for good (its transaction rolled back), and the two look the same.
//
// The rows' xmin against pg_snapshot_xmin() does not tell them apart: transaction ids are not handed out in the order of
// seq. The transaction that wrote 6 may be the older one (it changed the action first), and then passes that check
// while 5 is open. What does tell: an INSERT locks the table (RowExclusiveLock) before it takes a seq and keeps the
// lock until its transaction has ended. So when a number is missing and, after that was seen, nobody holds that lock,
// its transaction has ended: a second read shows it, or it never comes.

const MAX_SEQ = 9_223_372_036_854_775_807n;

const COLUMNS = `seq, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, action_id AS "actionId", event, actor, requester,
  approver, self_approved AS "selfApproved", type, cluster, service, coalesce(namespace, '') AS namespace, coalesce(name, '') AS name, params_hash AS "paramsHash", evidence, detail`;

const entries = async (tx: Tx, after: string, upTo: string, limit: number): Promise<AuditFeedEntry[]> =>
  (await pgTx(tx).query<AuditFeedEntry>(`SELECT ${COLUMNS} FROM action_audit WHERE seq > $1 AND seq <= $2 ORDER BY seq LIMIT $3`, [after, upTo, limit])).rows;

/** How many entries follow `after` without a missing number. */
function unbroken(after: string, rows: readonly AuditFeedEntry[]): number {
  const first = BigInt(after) + 1n;
  const at = rows.findIndex((r, i) => BigInt(r.seq) !== first + BigInt(i));
  return at < 0 ? rows.length : at;
}

export function createAuditFeed(db: Transactor): AuditFeed {
  return {
    async read({ afterSeq, limit }) {
      if (!/^\d{1,19}$/.test(afterSeq) || BigInt(afterSeq) > MAX_SEQ) throw new Error("audit feed: afterSeq must be a seq as a decimal string");
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("audit feed: limit must be a positive integer");
      const { rows, settled } = await db.transaction(async (tx) => {
        const rows = await entries(tx, afterSeq, String(MAX_SEQ), limit);
        const whole = unbroken(afterSeq, rows);
        if (whole === rows.length) return { rows, settled: true };
        // Its own statement, after the read. pg_locks shows the present, whatever the transaction's snapshot.
        const writers = await pgTx(tx).query<{ found: boolean }>(
          `SELECT EXISTS (SELECT FROM pg_locks WHERE locktype = 'relation' AND relation = 'action_audit'::regclass
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
             AND mode = 'RowExclusiveLock' AND granted) AS found`,
        );
        return writers.rows[0]!.found ? { rows: rows.slice(0, whole), settled: true } : { rows, settled: false };
      });
      if (settled) return rows;
      // Another transaction, so another snapshot under any isolation level. Only up to what was seen before: a number
      // missing after that is not known to be lost.
      return db.transaction((tx) => entries(tx, afterSeq, rows.at(-1)!.seq, limit));
    },
  };
}
