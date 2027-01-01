import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { pgTx, type PgTx } from "../db/index.js";
import { DatabaseUnavailable } from "../db/tx.js";
import { redact, redactJson } from "../integrations/redact.js";
import { countTriageFallback } from "../sessions/metrics.js";
import { PURGE_BATCH, RETENTION_DAYS } from "../sessions/pg.js";
import type { Expiring } from "../sessions/retention.js";
import type { Json, Transactor, Tx } from "../store/index.js";
import type { TriageMemory } from "./followup.js";
import {
  FIRING_TTL_MS,
  isPosting,
  POSTING,
  POSTING_INBOX,
  type AlertThread,
  type BurstMember,
  type BurstState,
  type Snapshot,
  type ThreadState,
  type TriageState,
} from "./state.js";

// Triage state in PostgreSQL (docs/design/033-session-log.md, step 4; sessionLog.triage). Every write goes to `inner`
// too (Redis, or this Pod's memory), which the version before and the switch turned back read. Reads take both, so a
// write that one of them did not take is not lost. A firing that `inner` has claimed and PostgreSQL has no row of
// began without the switch: it gets none.

/** Between tries of a write that the database did not take, as the session log's. */
const RETRY_MS = [500, 2_000];
/** SQLSTATEs another try mends, besides an outage: serialization failure and deadlock. */
const PASSING = new Set(["40001", "40P01"]);

/** A row whose claim, or before one its creation, is younger than the TTL in $2 (milliseconds). */
const LIVE = "coalesce(claimed_at, created_at) > clock_timestamp() - $2 * interval '1 millisecond'";
const LIVE_ROW = `firing IN (SELECT firing FROM triage_firings WHERE firing = $1 AND ${LIVE})`;

type Claimed = "won" | "taken" | "none";

export class PgTriageState implements TriageState {
  /** Made outside any transaction: triage asks for state inside one of its own (which may not be nested). */
  private outside = AsyncLocalStorage.snapshot();

  constructor(
    private db: Transactor,
    private inner: TriageState,
    private log: Pick<Logger, "warn">,
    private o: { ttlMs?: number; retryMs?: readonly number[] } = {},
  ) {}

  private get ttl(): number {
    return this.o.ttlMs ?? FIRING_TTL_MS;
  }

  private transaction<T>(fn: (db: PgTx) => Promise<T>): Promise<T> {
    return this.outside(() => this.db.transaction((tx) => fn(pgTx(tx))));
  }

  private failed(what: string, err: unknown): void {
    countTriageFallback();
    this.log.warn({ err: (err as Error)?.message ?? String(err), op: "triage" }, `database triage ${what} failed; going by Redis or this pod's own state`);
  }

  /** One try; undefined when the database does not answer, and `inner` does alone. */
  private async read<T>(what: string, fn: (db: PgTx) => Promise<T>): Promise<T | undefined> {
    try {
      return await this.transaction(fn);
    } catch (err) {
      this.failed(what, err);
      return undefined;
    }
  }

  /** `retried`: an earlier try may have committed, so what this one found may be its own. */
  private async write<T>(what: string, fn: (db: PgTx) => Promise<T>): Promise<{ value: T; retried: boolean } | undefined> {
    const waits = [...(this.o.retryMs ?? RETRY_MS)];
    for (let retried = false; ; retried = true) {
      try {
        return { value: await this.transaction(fn), retried };
      } catch (err) {
        const passes = err instanceof DatabaseUnavailable || PASSING.has((err as { code?: string }).code ?? "");
        const wait = passes ? waits.shift() : undefined;
        if (wait === undefined) {
          this.failed(what, err);
          return undefined;
        }
        await delay(wait);
      }
    }
  }

  /** Whether the firing has a row, after making one if `create`. One past its 24 hours starts afresh. */
  private async row(db: PgTx, firing: string, create: boolean): Promise<boolean> {
    if (create) await db.query("INSERT INTO triage_firings (firing) VALUES ($1) ON CONFLICT DO NOTHING", [firing]);
    // Its entries stay, for follow-ups.
    const old = await db.query(
      `UPDATE triage_firings SET claimed_by = NULL, claimed_at = NULL, created_at = clock_timestamp(), alert = NULL, snapshot = NULL,
         burst_key = NULL, burst_until = NULL, burst_leader = NULL, burst_joined = NULL, burst_link = NULL, burst_gathered = false
       WHERE firing = $1 AND NOT ${LIVE}`,
      [firing, this.ttl],
    );
    if (old.rowCount) await db.query("DELETE FROM triage_threads WHERE firing = $1", [firing]);
    return !!(await db.query("SELECT 1 FROM triage_firings WHERE firing = $1", [firing])).rowCount;
  }

  /** Claimed without the switch, unless it has a row. */
  private async claimedBefore(firing: string): Promise<boolean> {
    return (await this.inner.claimedBy(firing)) !== undefined;
  }

  async join(firing: string, thread: AlertThread): Promise<void> {
    const old = await this.claimedBefore(firing);
    await this.write("join", async (db) => {
      if (await this.row(db, firing, !old)) await db.query("INSERT INTO triage_threads (firing, channel, ts) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [firing, thread.channel, thread.ts]);
    });
    await this.inner.join(firing, thread);
  }

  async claim(firing: string, owner?: string): Promise<boolean> {
    const by = owner ?? `~${randomUUID()}`;
    const old = await this.claimedBefore(firing);
    const got = await this.write("claim", async (db): Promise<{ won: boolean; holder: string } | undefined> => {
      if (!(await this.row(db, firing, !old))) return undefined;
      const { rowCount } = await db.query("UPDATE triage_firings SET claimed_by = $2, claimed_at = clock_timestamp() WHERE firing = $1 AND claimed_by IS NULL", [firing, by]);
      if (rowCount) return { won: true, holder: by };
      const { rows } = await db.query<{ claimed_by: string }>("SELECT claimed_by FROM triage_firings WHERE firing = $1", [firing]);
      return { won: false, holder: rows[0]!.claimed_by };
    });
    const found = got?.value;
    if (!found) return this.inner.claim(firing, by);
    // Also fills the claim again where Redis lost it.
    const held = await this.inner.claim(firing, found.holder);
    // Not this caller's; or the same event's, run again after its Pod was lost.
    if (!found.won && found.holder !== by) return false;
    if (held || !found.won) return true;
    // A Pod without the switch claimed it just now: it stays on that path.
    await this.write("unclaim", async (db) => {
      const { rowCount } = await db.query("DELETE FROM triage_firings WHERE firing = $1 AND claimed_by = $2 AND entries = '{}'", [firing, by]);
      if (rowCount) await db.query("DELETE FROM triage_threads WHERE firing = $1", [firing]);
    });
    return false;
  }

  async claimedBy(firing: string): Promise<string | undefined> {
    const by = await this.read("claimed by", async (db) => (await db.query<{ claimed_by: string | null }>(`SELECT claimed_by FROM triage_firings WHERE firing = $1 AND ${LIVE}`, [firing, this.ttl])).rows[0]?.claimed_by);
    return by ?? this.inner.claimedBy(firing);
  }

  private async stored(firing: string): Promise<ThreadState[] | undefined> {
    return this.read("threads", async (db) => {
      const { rows } = await db.query<{ channel: string; ts: string; reply: string | null }>(`SELECT channel, ts, reply FROM triage_threads WHERE ${LIVE_ROW}`, [firing, this.ttl]);
      return rows.map((t) => ({ channel: t.channel, ts: t.ts, ...(t.reply !== null && { reply: t.reply }) }));
    });
  }

  async threads(firing: string): Promise<ThreadState[]> {
    const [stored = [], also] = await Promise.all([this.stored(firing), this.inner.threads(firing)]);
    const all = new Map(stored.map((t) => [`${t.channel}/${t.ts}`, t]));
    for (const t of also) {
      const id = `${t.channel}/${t.ts}`;
      const had = all.get(id);
      // A posted reply's ts counts, whichever took it.
      if (!had || !had.reply || (isPosting(had.reply) && t.reply && !isPosting(t.reply))) all.set(id, { ...had, ...t });
    }
    return [...all.values()];
  }

  async reported(firing: string): Promise<boolean> {
    // `inner` first: admission asks, and does not wait for the database while Redis knows.
    if (await this.inner.reported(firing)) return true;
    return !!(await this.stored(firing))?.length;
  }

  /** Claims in PostgreSQL, then in `inner`, which also has the claims made without the database. */
  private async claimBoth(what: string, firing: string, thread: AlertThread, set: string, free: string, values: unknown[], inner: () => Promise<boolean>): Promise<boolean> {
    const got = await this.write(what, async (db): Promise<Claimed> => {
      const at = [firing, this.ttl, thread.channel, thread.ts];
      const where = `${LIVE_ROW} AND channel = $3 AND ts = $4`;
      const { rowCount } = await db.query(`UPDATE triage_threads SET ${set} WHERE ${where} AND ${free}`, [...at, ...values]);
      if (rowCount) return "won";
      return (await db.query(`SELECT 1 FROM triage_threads WHERE ${where}`, at)).rowCount ? "taken" : "none";
    });
    if (got?.value === "taken" && !got.retried) return false;
    // `inner` may have lost the thread.
    if (got?.value !== "none") await this.inner.join(firing, thread);
    return inner();
  }

  claimReply(firing: string, thread: AlertThread, mark = POSTING): Promise<boolean> {
    // POSTING_INBOX goes to every caller that asks for it.
    return this.claimBoth("claim reply", firing, thread, "reply = $5", "(reply IS NULL OR ($5 = $6 AND reply = $6))", [mark, POSTING_INBOX], () => this.inner.claimReply(firing, thread, mark));
  }

  claimPeerImages(firing: string, thread: AlertThread): Promise<boolean> {
    return this.claimBoth("claim peer images", firing, thread, "images = true", "NOT images", [], () => this.inner.claimPeerImages(firing, thread));
  }

  async setReply(firing: string, thread: AlertThread, replyTs: string): Promise<void> {
    await this.write("set reply", (db) => db.query("UPDATE triage_threads SET reply = $4 WHERE firing = $1 AND channel = $2 AND ts = $3", [firing, thread.channel, thread.ts, replyTs]));
    await this.inner.setReply(firing, thread, replyTs);
  }

  async releaseReply(firing: string, thread: AlertThread): Promise<void> {
    await this.write("release reply", (db) =>
      db.query("UPDATE triage_threads SET reply = NULL WHERE firing = $1 AND channel = $2 AND ts = $3 AND reply = ANY($4)", [firing, thread.channel, thread.ts, [POSTING, POSTING_INBOX]]),
    );
    await this.inner.releaseReply(firing, thread);
  }

  async publish(firing: string, s: Snapshot): Promise<void> {
    await this.write("publish", (db) => db.query(`UPDATE triage_firings SET snapshot = $3 WHERE firing = $1 AND ${LIVE}`, [firing, this.ttl, JSON.stringify(s)]));
    await this.inner.publish(firing, s);
  }

  async snapshot(firing: string): Promise<Snapshot | undefined> {
    const [stored, also] = await Promise.all([
      this.read("snapshot", async (db) => (await db.query<{ snapshot: Snapshot | null }>(`SELECT snapshot FROM triage_firings WHERE firing = $1 AND ${LIVE}`, [firing, this.ttl])).rows[0]?.snapshot),
      this.inner.snapshot(firing),
    ]);
    return stored && !(also && also.seq > stored.seq) ? stored : also;
  }

  // Follow-ups still read these from Redis, then run.json.
  remember(firing: string, m: TriageMemory): Promise<void> {
    return this.inner.remember(firing, m);
  }

  memory(firing: string): Promise<TriageMemory | undefined> {
    return this.inner.memory(firing);
  }

  markExact(thread: AlertThread): Promise<void> {
    return this.inner.markExact(thread);
  }

  async isExact(thread: AlertThread): Promise<boolean> {
    if (await this.inner.isExact(thread)) return true;
    // Only a firing with an alert id came from metadata. A text alert's own thread must not mark its post, or the
    // event handled again would skip it.
    const found = await this.read("is exact", async (db) =>
      db.query(
        `SELECT 1 FROM triage_threads t JOIN triage_firings f USING (firing)
         WHERE t.channel = $1 AND split_part(f.firing, '/', 2) <> '' AND ${LIVE} AND t.ts = $3 LIMIT 1`,
        [thread.channel, this.ttl, thread.ts],
      ),
    );
    return !!found?.rowCount;
  }

  async firstSeen(key: string, atUs: number, windowMs: number): Promise<number> {
    const first = await this.inner.firstSeen(key, atUs, windowMs);
    // `platform|org|title` (TriageService); the firing it makes is `org//title/first` (firingKey).
    const org = key.indexOf("|") + 1;
    const title = key.indexOf("|", org) + 1;
    if (!org || !title) return first;
    const firing = `${key.slice(org, title - 1)}//${key.slice(title)}/${first}`;
    const old = await this.claimedBefore(firing);
    const got = await this.write("first seen", async (db) => {
      const { rows } = await db.query<{ firing: string }>(
        "SELECT firing FROM triage_firings WHERE seen_key = $1 AND created_at > clock_timestamp() - $2 * interval '1 millisecond' ORDER BY created_at DESC LIMIT 1",
        [key, windowMs],
      );
      if (rows[0]) return Number(rows[0].firing.slice(rows[0].firing.lastIndexOf("/") + 1));
      if (await this.row(db, firing, !old)) await db.query("UPDATE triage_firings SET seen_key = $2 WHERE firing = $1", [firing, key]);
      return first;
    });
    return got?.value ?? first;
  }

  /** One at a time per burst, so that a firing joins before the leader closes it, or leads the next. */
  private async holdBurst(db: PgTx, key: string): Promise<void> {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('triage-burst:' || $1, 0))", [key]);
  }

  async joinBurst(key: string, m: BurstMember, windowMs: number): Promise<string> {
    // Redis's answer, which also has the bursts of Pods without the switch.
    const other = await this.inner.joinBurst(key, m, windowMs);
    const got = await this.write("join burst", async (db) => {
      await this.holdBurst(db, key);
      const own = await db.query<{ burst_key: string | null; burst_leader: string | null }>(`SELECT burst_key, burst_leader FROM triage_firings WHERE firing = $1 AND ${LIVE} FOR UPDATE`, [m.firing, this.ttl]);
      if (!own.rows[0]) return undefined;
      if (own.rows[0].burst_key === key && own.rows[0].burst_leader) return { leader: own.rows[0].burst_leader, drop: false };
      const open = await db.query<{ firing: string }>(
        "SELECT firing FROM triage_firings WHERE burst_key = $1 AND burst_leader = firing AND firing <> $2 AND burst_until > clock_timestamp() ORDER BY burst_until DESC LIMIT 1",
        [key, m.firing],
      );
      // Redis is behind when the row of its leader says that its burst is over, or that it never led.
      const { rowCount: stale } = await db.query("SELECT 1 FROM triage_firings WHERE firing = $1 AND burst_leader IS NOT NULL AND (burst_leader <> firing OR burst_until <= clock_timestamp())", [other]);
      const leader = open.rows[0]?.firing ?? (stale ? m.firing : other);
      await db.query(
        `UPDATE triage_firings SET burst_key = $2, burst_leader = $3::text, alert = $4, burst_joined = clock_timestamp(),
           burst_until = CASE WHEN firing = $3::text THEN clock_timestamp() + $5 * interval '1 millisecond' END
         WHERE firing = $1`,
        [m.firing, key, leader, JSON.stringify(redacted(m)), windowMs],
      );
      return { leader, drop: leader !== other && (!!stale || other === m.firing) };
    });
    // Redis had lost the burst, or not heard that it closed: that lead goes, or the next firing would join it there.
    if (got?.value?.drop) await this.inner.closeBurst(key, other);
    return got?.value?.leader ?? other;
  }

  async burst(leader: string): Promise<BurstState> {
    const also = await this.inner.burst(leader);
    const stored = await this.read("burst", async (db) => {
      const { rows } = await db.query<{ burst_leader: string | null; burst_gathered: boolean; burst_link: string | null }>(
        `SELECT burst_leader, burst_gathered, burst_link FROM triage_firings WHERE firing = $1 AND ${LIVE}`,
        [leader, this.ttl],
      );
      const own = rows[0];
      const members = await db.query<{ firing: string; alert: BurstMember | null }>(`SELECT firing, alert FROM triage_firings WHERE burst_leader = $1 AND ${LIVE} ORDER BY burst_joined`, [leader, this.ttl]);
      // Redis may list under this leader a firing that is in another burst.
      const elsewhere = await db.query<{ firing: string }>("SELECT firing FROM triage_firings WHERE firing = ANY($1) AND burst_leader <> $2", [also.members.map((x) => x.firing), leader]);
      return { own, members: members.rows, elsewhere: elsewhere.rows.map((r) => r.firing) };
    });
    if (!stored) return also;
    const { own, members, elsewhere } = stored;
    if (own?.burst_leader && own.burst_leader !== leader) return { members: [], gathered: false };
    const known = new Set([...members.map((r) => r.firing), ...elsewhere]);
    const link = own?.burst_link ?? also.link;
    return {
      // A row without its alert had it deleted.
      members: [...members.flatMap((r) => (r.alert ? [r.alert] : [])), ...also.members.filter((x) => !known.has(x.firing))],
      gathered: !!own?.burst_gathered || also.gathered,
      ...(link && { link }),
    };
  }

  async gathered(leader: string, link: string | undefined): Promise<void> {
    await this.write("gathered", (db) =>
      db.query(`UPDATE triage_firings SET burst_gathered = true, burst_link = coalesce($3, burst_link) WHERE firing = $1 AND ${LIVE}`, [leader, this.ttl, link ?? null]),
    );
    await this.inner.gathered(leader, link);
  }

  async closeBurst(key: string, leader: string): Promise<void> {
    await this.write("close burst", async (db) => {
      await this.holdBurst(db, key);
      await db.query("UPDATE triage_firings SET burst_until = clock_timestamp() WHERE firing = $1 AND burst_key = $2 AND burst_until > clock_timestamp()", [leader, key]);
    });
    await this.inner.closeBurst(key, leader);
  }
}

/** Names and labels are the sender's text. The ids stay: the alert is triaged alone by them. */
function redacted(m: BurstMember): BurstMember {
  const labels = (l: Record<string, string>) => redactJson(l) as Record<string, string>;
  return {
    ...m,
    labels: labels(m.labels),
    ...(m.alert && { alert: { ...m.alert, alertName: redact(m.alert.alertName).text, groupLabels: labels(m.alert.groupLabels) } }),
  };
}

const NOTHING_ELSE = "UPDATE triage_firings SET alert = NULL, snapshot = NULL";

/** A `session delete`: what the rows hold of the content of these session keys goes (SessionLog's `onErase`). */
export async function eraseTriageRows(tx: Tx, keys: readonly string[]): Promise<void> {
  const firings: string[] = [];
  const channels: string[] = [];
  const threads: string[] = [];
  for (const key of keys) {
    const [kind, , third, fourth] = key.split(":");
    // `alert:<org>:<firing>`, `slack:<team>:<channel>:<ts>` (sessionKey).
    if (kind === "alert") firings.push(key.slice(key.indexOf(":", "alert:".length) + 1));
    else if (kind === "slack" && third && fourth) {
      channels.push(third);
      threads.push(fourth);
    }
  }
  await pgTx(tx).query(
    `${NOTHING_ELSE} WHERE split_part(firing, '#again:', 1) = ANY($1)
       OR firing IN (SELECT firing FROM triage_threads WHERE (channel, ts) IN (SELECT * FROM unnest($2::text[], $3::text[])))`,
    [firings, channels, threads],
  );
}

/**
 * For `startRetention`, also with the switch off: what is only for the day goes after it, a row after RETENTION_DAYS
 * once the session log has none of its entries.
 */
export const triageRecords: Expiring = {
  async purge(tx) {
    const db = pgTx(tx);
    const cleared = await db.query(
      `${NOTHING_ELSE} WHERE firing IN (SELECT firing FROM triage_firings
         WHERE (alert IS NOT NULL OR snapshot IS NOT NULL) AND coalesce(claimed_at, created_at) <= now() - $1 * interval '1 millisecond' LIMIT $2)`,
      [FIRING_TTL_MS, PURGE_BATCH],
    );
    const gone = await db.query<{ n: number }>(
      `WITH gone AS (
         DELETE FROM triage_firings WHERE firing IN (SELECT firing FROM triage_firings f
           WHERE created_at <= now() - make_interval(days => $1) AND coalesce(claimed_at, created_at) <= now() - make_interval(days => $1)
             AND NOT EXISTS (SELECT 1 FROM session_entries e WHERE e.seq = ANY(f.entries)) LIMIT $2)
         RETURNING firing
       ), threads AS (DELETE FROM triage_threads WHERE firing IN (SELECT firing FROM gone))
       SELECT count(*)::int AS n FROM gone`,
      [RETENTION_DAYS, PURGE_BATCH],
    );
    return Math.max(cleared.rowCount ?? 0, gone.rows[0]!.n);
  },
};
