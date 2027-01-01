import { createHash } from "node:crypto";
import { pgTx } from "../db/index.js";
import type { JiraPart } from "../integrations/jira.js";
import { flow } from "../sessions/cause.js";
import type { Tx } from "../store/index.js";

// The table `tickets` (docs/design/032 §4, "Creating once").

export type TicketState = "pending" | "creating" | "unknown" | "created" | "failed";

export interface Issue {
  id: string;
  key: string;
}

export interface NewTicket {
  /** The caller's name: its keys and its daily limit are its own. */
  source: string;
  /** What the ticket is about: at most one issue is created for it. A later ticket about the same thing needs another key. */
  key: string;
  project: string;
  /** Issue type name exactly as Jira spells it. */
  type: string;
  summary: string;
  description: JiraPart[];
  labels: string[];
}

export interface Leased extends Omit<NewTicket, "key"> {
  id: string;
  lease: string;
  /** `pending`: search once, then create. `creating`: create. `unknown`: only search. */
  state: "pending" | "creating" | "unknown";
  tries: number;
  sinceMs: number;
  lostMs: number;
  flowId: string | null;
}

const hash = (key: string) => createHash("sha256").update(key).digest("hex");

const secs = (ms: number) => ms / 1000;

export class PgTickets {
  /** Requests of a source take turns until they commit, so that none misses another's row in the daily count. */
  async lock(tx: Tx, source: string): Promise<void> {
    await pgTx(tx).query("SELECT pg_advisory_xact_lock(hashtextextended('moose.tickets:' || $1, 0))", [source]);
  }

  async find(tx: Tx, source: string, key: string, askAgainMs: number) {
    const { rows } = await pgTx(tx).query<{ id: string; state: TicketState; issueId: string | null; issueKey: string | null; settled: boolean; again: boolean }>(
      `SELECT id, state, issue_id AS "issueId", issue_key AS "issueKey", settled_at IS NOT NULL AS settled,
         state = 'failed' OR (state = 'unknown' AND settled_at IS NOT NULL AND settled_at < clock_timestamp() - make_interval(secs => $3)) AS again
       FROM tickets WHERE source = $1 AND key_hash = $2 FOR UPDATE`,
      [source, hash(key), secs(askAgainMs)],
    );
    return rows[0];
  }

  /** Issues that may still be created, and those that were, or may have been, in the last 24 hours. */
  async today(tx: Tx, source: string): Promise<number> {
    const { rows } = await pgTx(tx).query<{ n: number }>(
      `SELECT count(*)::int AS n FROM tickets WHERE source = $1
         AND (state IN ('pending', 'creating') OR (state IN ('unknown', 'created') AND called_at > clock_timestamp() - interval '1 day'))`,
      [source],
    );
    return rows[0]!.n;
  }

  /** A new row, or the text and another try for the one `find` returned, which keeps its flow. `shown`: the key, redacted. */
  async put(tx: Tx, t: NewTicket, shown: string): Promise<string> {
    const { rows } = await pgTx(tx).query<{ id: string }>(
      `INSERT INTO tickets AS t (source, key, state, project, issue_type, labels, summary, description, due_at, key_hash, flow_id)
       VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, clock_timestamp(), $8, $9)
       ON CONFLICT (source, key_hash) DO UPDATE SET state = 'pending', project = EXCLUDED.project, issue_type = EXCLUDED.issue_type, labels = EXCLUDED.labels,
         summary = EXCLUDED.summary, description = EXCLUDED.description, due_at = EXCLUDED.due_at, tries = 0, since = clock_timestamp(), settled_at = NULL, error = NULL
       RETURNING id`,
      [t.source, shown, t.project, t.type, t.labels, t.summary, JSON.stringify(t.description), hash(t.key), flow.getStore() ?? null],
    );
    return rows[0]!.id;
  }

  /**
   * Leases rows of these sources that are due. A `creating` one was left by a replica that died or lost the database: Jira may have been
   * asked.
   */
  async claim(tx: Tx, sources: string[], limit: number, leaseMs: number): Promise<Leased[]> {
    const { rows } = await pgTx(tx).query<Leased>(
      `WITH due AS (SELECT id FROM tickets WHERE due_at <= clock_timestamp() AND source = ANY($3) ORDER BY due_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       UPDATE tickets t SET lease = gen_random_uuid(), due_at = clock_timestamp() + make_interval(secs => $2), tries = t.tries + 1,
         state = CASE WHEN t.state = 'creating' THEN 'unknown' WHEN t.state = 'pending' AND t.lost_at IS NULL THEN 'creating' ELSE t.state END,
         lost_at = CASE WHEN t.state = 'creating' THEN clock_timestamp() ELSE t.lost_at END,
         called_at = CASE WHEN t.state = 'pending' AND t.lost_at IS NULL THEN clock_timestamp() ELSE t.called_at END
       FROM due WHERE t.id = due.id
       RETURNING t.id, t.lease, t.state, t.source, t.project, t.issue_type AS type, t.labels, t.summary, t.description, t.tries, t.flow_id AS "flowId",
         (extract(epoch FROM clock_timestamp() - t.since) * 1000)::float8 AS "sinceMs",
         (extract(epoch FROM clock_timestamp() - coalesce(t.lost_at, clock_timestamp())) * 1000)::float8 AS "lostMs"`,
      [limit, secs(leaseMs), sources],
    );
    return rows;
  }

  // Each of these is for the lease's holder: false when it no longer has the row.

  /** Before Jira is asked to create a row that was searched for first. */
  creating(tx: Tx, t: Leased, leaseMs: number): Promise<boolean> {
    return this.held(tx, t, "state = 'creating', lost_at = NULL, called_at = clock_timestamp(), due_at = clock_timestamp() + make_interval(secs => $3)", [secs(leaseMs)]);
  }

  /** Not created: tried again in `ms`. `held`: by a stop, which counts for nothing. */
  later(tx: Tx, t: Leased, ms: number, error: string, held: boolean): Promise<boolean> {
    return this.held(
      tx,
      t,
      `state = 'pending', lease = NULL, due_at = clock_timestamp() + make_interval(secs => $3), error = $4${held ? ", tries = tries - 1, since = clock_timestamp()" : ""}`,
      [secs(ms), error],
    );
  }

  /** It may exist: searched for in `ms`. */
  search(tx: Tx, t: Leased, ms: number, error: string): Promise<boolean> {
    const state = t.state === "creating" ? "state = 'unknown', lost_at = clock_timestamp(), " : "";
    return this.held(tx, t, `${state}lease = NULL, due_at = clock_timestamp() + make_interval(secs => $3), error = $4`, [secs(ms), error]);
  }

  settle(tx: Tx, t: Leased, o: { state: "created" | "failed" | "unknown"; issue?: Issue; error?: string }): Promise<boolean> {
    return this.held(
      tx,
      t,
      `state = $3, issue_id = $4, issue_key = $5, error = $6, lease = NULL, due_at = NULL, settled_at = clock_timestamp(), summary = '', description = '[]',
       lost_at = CASE WHEN $3 = 'unknown' THEN lost_at END`,
      [o.state, o.issue?.id ?? null, o.issue?.key ?? null, o.error ?? null],
    );
  }

  /** `set` uses $3 onwards. */
  private async held(tx: Tx, t: Leased, set: string, values: unknown[]): Promise<boolean> {
    return !!(await pgTx(tx).query(`UPDATE tickets SET ${set} WHERE id = $1 AND lease = $2`, [t.id, t.lease, ...values])).rowCount;
  }
}
