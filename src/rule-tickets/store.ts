import { pgTx } from "../db/index.js";
import { PURGE_BATCH, RETENTION_DAYS } from "../sessions/pg.js";
import type { Tx } from "../store/index.js";
import type { AlertEvent } from "../triage/event.js";
import type { TriageOutput } from "../triage/output.js";
import type { Check, RuleSettings } from "./replay.js";

// rule_firings, rule_tickets and rule_overturns (docs/design/032 §9). Every transaction locks in this order: the
// firing's advisory lock, its row, its overturn, its ticket.

export interface Concluded {
  /** rule_firings.id */
  id: string;
  firing: string;
  record: string;
  ruleKey: string;
  alertName: string;
  event: AlertEvent;
  /** The thread that shows the answer. */
  channel: string;
  ts: string;
  verdict: TriageOutput["verdict"];
  ruleFault: TriageOutput["rule_fault"];
  /** What a ticket would say, when the triage qualifies for one. */
  answer?: Record<string, unknown>;
  /** From a thread that joined after the triage: only a firing not recorded yet counts. */
  late?: boolean;
  /** When `triage again` asked for this triage, in seconds; 0 for the alert's own. */
  asked: number;
  /** When it concluded, in ms. */
  at: number;
}

/** A shadow row leased for its replay. */
export interface Due {
  id: string;
  lease: string;
  firingId: string;
  firing: string;
  ruleKey: string;
  baseUrl: string;
  org: string;
  alertId: string;
  onset: Date;
  labels: Record<string, string>;
  channel: string;
  record: string;
  tries: number;
  /** Since the triage qualified, or since the last check became possible if that was later. */
  ageMs: number;
}

export interface Result {
  outcome: "fires" | "does_not_fire" | "not_possible";
  reasons: string[];
  settings?: RuleSettings;
  checks?: Check[];
}

// PostgreSQL refuses NUL in text, and NUL or an unpaired surrogate in jsonb: both become U+FFFD, as pg writes a
// surrogate in text. A replay refuses labels that hold one (replay.ts).
const clean = (s: string) => s.replaceAll("\0", "\ufffd");
/** JSON.stringify writes both as escapes; a match of an escaped backslash keeps what follows it from passing for one. */
const json = (v: unknown) => JSON.stringify(v).replace(/\\\\|\\u(?:0000|d[89a-f][0-9a-f]{2})/g, (m) => (m === "\\\\" ? m : "\\ufffd"));

/** An alert another one's triage answers for: that one is the incident's primary. */
const MEMBER = "EXISTS (SELECT 1 FROM alert_incident_members WHERE firing = $1 AND NOT is_primary)";

// The order of a firing's conclusions, whenever each is saved. One that qualifies must be the newest and of the newest
// triage: an incident update of the first triage does not undo `triage again`. One that does not may be either.
const newest = (concluded: string, asked: string) => `(${concluded} >= f.concluded_at AND ${asked} >= f.asked_at)`;
/** `overturn` has just set the time of this `triage again`, but not what it said. */
const OVERTURNED = "(EXCLUDED.asked_at = f.asked_at AND EXCLUDED.record <> f.record)";
const overturns = (concluded: string, asked: string) => `(${concluded} >= f.concluded_at OR ${asked} > f.asked_at)`;

/** `$2` and `$3`: `asked` and `at` of a conclusion. */
const [ASKED, AT] = ["to_timestamp($2::float8)", "to_timestamp($3::float8 / 1000)"];

export class PgRuleTickets {
  /**
   * Records the firing; the row for its replay is made, kept or dropped to match. `known`: what is recorded, or a newer
   * overturn, stands.
   */
  async conclude(tx: Tx, c: Concluded, waitMs: number): Promise<"waiting" | "dropped" | "recorded" | "known"> {
    const { event: e } = c;
    const [firing, key] = [clean(c.firing), clean(c.ruleKey)];
    await this.lock(tx, c.id);
    const newer = (c.answer ? newest : overturns)(AT, ASKED);
    const overturned = await pgTx(tx).query(`SELECT 1 FROM rule_overturns AS f WHERE id = $1 AND NOT ${newer}`, [c.id, c.asked, c.at]);
    if (overturned.rowCount) return "known";
    const { rows } = await pgTx(tx).query<{ rating: string | null }>(
      `INSERT INTO rule_firings AS f (id, firing, record, rule_key, base_url, org, alert_id, alert_name, onset, group_labels, verdict, rule_fault, asked_at, concluded_at, ratings)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, to_timestamp($9::float8 / 1000000), $10, $11, $12, to_timestamp($13::float8), to_timestamp($14::float8 / 1000), jsonb_build_object($3::text, null))
       ON CONFLICT (id) DO ${
         c.late
           ? "NOTHING"
           : `UPDATE SET record = EXCLUDED.record, rule_key = EXCLUDED.rule_key, verdict = EXCLUDED.verdict, rule_fault = EXCLUDED.rule_fault,
         rating = f.ratings->>EXCLUDED.record, ratings = EXCLUDED.ratings || f.ratings,
         asked_at = greatest(f.asked_at, EXCLUDED.asked_at), concluded_at = greatest(f.concluded_at, EXCLUDED.concluded_at)
         WHERE ${c.answer ? newest("EXCLUDED.concluded_at", "EXCLUDED.asked_at") : `${overturns("EXCLUDED.concluded_at", "EXCLUDED.asked_at")} OR ${OVERTURNED}`}`
       }
       RETURNING rating`,
      [c.id, firing, c.record, key, e.baseUrl, e.org, clean(e.alertId), clean(c.alertName), e.firingStartedAt, json(e.groupLabels), c.verdict, c.ruleFault ?? null, c.asked, c.at],
    );
    if (!rows[0]) return "known";
    const member = (await pgTx(tx).query<{ member: boolean }>(`SELECT ${MEMBER} AS member`, [firing])).rows[0]!.member;
    if (!c.answer || rows[0].rating || member) return (await this.drop(tx, c.id)) ? "dropped" : "recorded";
    const put = await pgTx(tx).query<{ added: boolean }>(
      `INSERT INTO rule_tickets AS t (state, rule_key, firing, channel, thread_ts, record, answer, due_at)
       VALUES ('shadow', $1, $2, $3, $4, $5, $6, clock_timestamp() + make_interval(secs => $7))
       ON CONFLICT (firing) WHERE state = 'shadow' DO UPDATE SET rule_key = EXCLUDED.rule_key, channel = EXCLUDED.channel, thread_ts = EXCLUDED.thread_ts, record = EXCLUDED.record, answer = EXCLUDED.answer WHERE t.outcome IS NULL
       RETURNING xmax = 0 AS added`,
      [key, c.id, c.channel, c.ts, c.record, json(c.answer), waitMs / 1000],
    );
    return put.rows[0]?.added ? "waiting" : "recorded";
  }

  /**
   * A conclusion that does not qualify ends the firing's wait; nothing of it is stored but its time, for `triage again`
   * also when the firing has no row yet. True when a replay was still to come.
   */
  async overturn(tx: Tx, c: Pick<Concluded, "id" | "asked" | "at">): Promise<boolean> {
    await this.lock(tx, c.id);
    const { rowCount } = await pgTx(tx).query(
      `UPDATE rule_firings AS f SET asked_at = greatest(f.asked_at, ${ASKED}), concluded_at = greatest(f.concluded_at, ${AT}) WHERE id = $1 AND ${overturns(AT, ASKED)}`,
      [c.id, c.asked, c.at],
    );
    if (rowCount) return this.drop(tx, c.id);
    if (c.asked > 0) {
      await pgTx(tx).query(
        `INSERT INTO rule_overturns AS o (id, asked_at, concluded_at) SELECT $1, ${ASKED}, ${AT} WHERE NOT EXISTS (SELECT 1 FROM rule_firings WHERE id = $1)
         ON CONFLICT (id) DO UPDATE SET asked_at = greatest(o.asked_at, EXCLUDED.asked_at), concluded_at = greatest(o.concluded_at, EXCLUDED.concluded_at)`,
        [c.id, c.asked, c.at],
      );
    }
    return false;
  }

  /** A person rated the triage of `record` as wrong. True when a replay of it was still to come. */
  async rated(tx: Tx, record: string, rating: string): Promise<boolean> {
    const { rows } = await pgTx(tx).query<{ id: string; current: boolean }>(
      `UPDATE rule_firings SET ratings = ratings || jsonb_build_object($1::text, $2::text), rating = CASE WHEN record = $1 THEN $2 ELSE rating END
       WHERE ratings ? $1 RETURNING id, record = $1 AS current`,
      [record, rating],
    );
    return !!rows[0]?.current && this.drop(tx, rows[0].id);
  }

  /** Leases rows that are due; one whose replica died is due again when its lease runs out. */
  async claim(tx: Tx, limit: number, leaseMs: number): Promise<Due[]> {
    const { rows } = await pgTx(tx).query<Due>(
      `WITH due AS (
         SELECT id FROM rule_tickets WHERE state = 'shadow' AND outcome IS NULL AND due_at <= clock_timestamp()
         ORDER BY due_at LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE rule_tickets t SET lease = gen_random_uuid(), tries = t.tries + 1, due_at = clock_timestamp() + make_interval(secs => $2)
       FROM due, rule_firings f WHERE t.id = due.id AND f.id = t.firing
       RETURNING t.id, t.lease, f.id AS "firingId", f.firing, t.rule_key AS "ruleKey", f.base_url AS "baseUrl", f.org, f.alert_id AS "alertId", f.onset,
         f.group_labels AS labels, t.channel, t.record, t.tries, (extract(epoch FROM clock_timestamp() - greatest(t.created_at, t.ready_at)) * 1000)::float8 AS "ageMs"`,
      [limit, leaseMs / 1000],
    );
    return rows;
  }

  /** `ready`: the last check becomes possible then. */
  async retry(tx: Tx, d: Due, inMs: number, ready?: Date): Promise<void> {
    await pgTx(tx).query("UPDATE rule_tickets SET lease = NULL, due_at = clock_timestamp() + make_interval(secs => $3), ready_at = coalesce($4, ready_at) WHERE id = $1 AND lease = $2", [
      d.id,
      d.lease,
      inMs / 1000,
      ready ?? null,
    ]);
  }

  /** Saves the replay. `lost`: the row was dropped or is another replica's by now; the result is not saved. */
  async finish(tx: Tx, d: Due, r: Result): Promise<"saved" | "dropped" | "lost"> {
    const q = pgTx(tx);
    const { rows } = await q.query<{ member: boolean }>(`SELECT ${MEMBER} AS member FROM rule_firings WHERE id = $2 FOR UPDATE`, [d.firing, d.firingId]);
    // Merged into another alert's incident meanwhile.
    if (rows[0]?.member) return (await this.drop(tx, d.firingId)) ? "dropped" : "lost";
    const checks = r.checks ? json(r.checks) : null;
    const reasons = r.reasons.map(clean);
    const saved = await q.query(
      `UPDATE rule_tickets SET outcome = $3, reasons = $4, settings = $5, replay = $6, replayed_at = now(), lease = NULL
       WHERE id = $1 AND lease = $2 AND outcome IS NULL`,
      [d.id, d.lease, r.outcome, reasons, r.settings ? json(r.settings) : null, checks],
    );
    if (!saved.rowCount) return "lost";
    await q.query("UPDATE rule_firings SET replay = $2 WHERE id = $1", [d.firingId, json({ outcome: r.outcome, reasons, ...(r.checks && { checks: r.checks }) })]);
    return "saved";
  }

  /** With no row to lock yet, an overturn and an older conclusion would not see each other. */
  private async lock(tx: Tx, firingId: string): Promise<void> {
    await pgTx(tx).query("SELECT pg_advisory_xact_lock(hashtextextended('moose.rule_firings:' || $1, 0))", [firingId]);
  }

  private async drop(tx: Tx, firingId: string): Promise<boolean> {
    return !!(await pgTx(tx).query("DELETE FROM rule_tickets WHERE firing = $1 AND state = 'shadow' AND outcome IS NULL", [firingId])).rowCount;
  }
}

/** For startRetention. */
export const ruleTicketRecords = {
  async purge(tx: Tx): Promise<number> {
    let most = 0;
    // In the order of the locks above.
    for (const [table, only] of [
      ["rule_firings", ""],
      ["rule_overturns", ""],
      ["rule_tickets", "AND state = 'shadow'"],
    ] as const) {
      const r = await pgTx(tx).query(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE created_at < now() - make_interval(days => $1) ${only} LIMIT $2)`, [RETENTION_DAYS, PURGE_BATCH]);
      most = Math.max(most, r.rowCount ?? 0);
    }
    return most;
  },
};
