import { createHash, randomUUID } from "node:crypto";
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
import { FIRING_TTL_MS, isPosting, POSTING, POSTING_INBOX, type AlertThread, type BurstMember, type BurstState, type Snapshot, type ThreadState, type TriageState } from "./state.js";

// Triage state in PostgreSQL (docs/design/033-session-log.md, step 4; sessionLog.triage). Every write goes to `inner`
// too (Redis, or this Pod's memory), which the version before and the switch turned back read. Reads take both, so a
// write that one of them did not take is not lost. Where `inner` has a value, it counts: the rows' are redacted and
// hashed. A firing that `inner` has claimed and PostgreSQL has no row of began without the switch: it gets none. Rows
// know a firing by `storedKey`, `inner` by its key.

/** Between tries of a write that the database did not take, as the session log's. */
const RETRY_MS = [500, 2_000];
/** SQLSTATEs another try mends, besides an outage: serialization failure and deadlock. */
const PASSING = new Set(["40001", "40P01"]);

/** A row whose claim, or before one its creation, is younger than the TTL in $2 (milliseconds). */
const LIVE = "coalesce(claimed_at, created_at) > clock_timestamp() - $2 * interval '1 millisecond'";
const LIVE_ROW = `firing IN (SELECT firing FROM triage_firings WHERE firing = $1 AND ${LIVE})`;

/** `org/alertId/groupKey/startedAt`, and `#again:<ts>` of `triage again`. */
const FIRING = /^([^/]*)\/([^/]*)\/(.*)\/(\d+(?:#again:[^/]*)?)$/s;
const HASHED = /^~[0-9a-f]{32}$/;
const hashed = (s: string) => (HASHED.test(s) ? s : `~${createHash("sha256").update(s).digest("hex").slice(0, 32)}`);
/** The group key as it may be kept for months. */
const safeGroup = (group: string) => (redact(group).count ? hashed(group) : group);

/**
 * A firing key as the rows have it: its group key hashed if it holds a secret, and always without an alert id, when it
 * is the sender's title. The same for a key already so.
 */
function storedKey(firing: string): string {
  const [, org, alertId, group, at] = FIRING.exec(firing) ?? [];
  if (group === undefined) return firing;
  return `${org}/${alertId}/${alertId ? safeGroup(group) : hashed(group)}/${at}`;
}

type Claimed = "won" | "taken" | "none";

export class PgTriageState implements TriageState {
  /** Releases the database has not taken, by row: its mark would hold the thread for a day. */
  private unreleased = new Map<string, () => Promise<void>>();

  constructor(
    private db: Transactor & { joined?(): Tx | undefined },
    private inner: TriageState,
    private log: Pick<Logger, "warn">,
    private o: { ttlMs?: number; retryMs?: readonly number[]; laterMs?: number } = {},
  ) {}

  private get ttl(): number {
    return this.o.ttlMs ?? FIRING_TTL_MS;
  }

  /**
   * In the caller's transaction when there is one (an incident join): it holds a connection and a lock, and those
   * waiting for the lock hold the rest of the pool. A savepoint keeps it usable; calls in one must not overlap.
   */
  private async transaction<T>(fn: (db: PgTx) => Promise<T>): Promise<T> {
    const joined = this.db.joined?.();
    if (!joined) return this.db.transaction((tx) => fn(pgTx(tx)));
    const db = pgTx(joined);
    await db.query("SAVEPOINT triage_state");
    try {
      const value = await fn(db);
      await db.query("RELEASE SAVEPOINT triage_state");
      return value;
    } catch (err) {
      // If this fails too, so does the caller's transaction.
      await db.query("ROLLBACK TO SAVEPOINT triage_state").catch(() => {});
      throw err;
    }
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
    // No waiting while the caller's lock is held.
    const waits = this.db.joined?.() ? [] : [...(this.o.retryMs ?? RETRY_MS)];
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
    const id = storedKey(firing);
    await this.write("join", async (db) => {
      if (await this.row(db, id, !old)) await db.query("INSERT INTO triage_threads (firing, channel, ts) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [id, thread.channel, thread.ts]);
    });
    await this.inner.join(firing, thread);
  }

  async claim(firing: string, owner?: string): Promise<boolean> {
    const by = owner ?? `~${randomUUID()}`;
    const old = await this.claimedBefore(firing);
    const id = storedKey(firing);
    const got = await this.write("claim", async (db): Promise<{ won: boolean; holder: string } | undefined> => {
      if (!(await this.row(db, id, !old))) return undefined;
      const { rowCount } = await db.query("UPDATE triage_firings SET claimed_by = $2, claimed_at = clock_timestamp() WHERE firing = $1 AND claimed_by IS NULL", [id, by]);
      if (rowCount) return { won: true, holder: by };
      const { rows } = await db.query<{ claimed_by: string }>("SELECT claimed_by FROM triage_firings WHERE firing = $1", [id]);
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
      const { rowCount } = await db.query("DELETE FROM triage_firings WHERE firing = $1 AND claimed_by = $2 AND entries = '{}'", [id, by]);
      if (rowCount) await db.query("DELETE FROM triage_threads WHERE firing = $1", [id]);
    });
    return false;
  }

  async claimedBy(firing: string): Promise<string | undefined> {
    const by = await this.read(
      "claimed by",
      async (db) => (await db.query<{ claimed_by: string | null }>(`SELECT claimed_by FROM triage_firings WHERE firing = $1 AND ${LIVE}`, [storedKey(firing), this.ttl])).rows[0]?.claimed_by,
    );
    return by ?? this.inner.claimedBy(firing);
  }

  private async stored(firing: string): Promise<ThreadState[] | undefined> {
    return this.read("threads", async (db) => {
      const { rows } = await db.query<{ channel: string; ts: string; reply: string | null }>(`SELECT channel, ts, reply FROM triage_threads WHERE ${LIVE_ROW}`, [storedKey(firing), this.ttl]);
      return rows.map((t) => ({ channel: t.channel, ts: t.ts, ...(t.reply !== null && { reply: t.reply }) }));
    });
  }

  async threads(firing: string): Promise<ThreadState[]> {
    const [stored = [], also] = await Promise.all([this.stored(firing), this.inner.threads(firing)]);
    // A mark whose release the database has yet to take is none.
    const live = stored.map((t) => (isPosting(t.reply) && this.unreleased.has(rowOf(firing, t)) ? { channel: t.channel, ts: t.ts } : t));
    const all = new Map<string, ThreadState>(live.map((t) => [`${t.channel}/${t.ts}`, t]));
    for (const t of also) {
      const id = `${t.channel}/${t.ts}`;
      const had = all.get(id);
      // A posted reply's ts counts, whichever took it.
      if (!had || !had.reply || (isPosting(had.reply) && t.reply && !isPosting(t.reply))) all.set(id, { ...had, ...t });
    }
    return [...all.values()];
  }

  reported(firing: string): Promise<boolean> {
    // Admission asks, for each new firing too, and has no time to wait for the database.
    return this.inner.reported(firing, async () => !!(await this.stored(firing))?.length);
  }

  /** Claims in PostgreSQL, then in `inner`, which also has the claims made without the database. */
  private async claimBoth(
    what: string,
    firing: string,
    thread: AlertThread,
    set: string,
    free: string,
    values: unknown[],
    inner: () => Promise<boolean>,
    undo?: () => Promise<void>,
  ): Promise<boolean> {
    const got = await this.write(what, async (db): Promise<Claimed> => {
      const at = [storedKey(firing), this.ttl, thread.channel, thread.ts];
      const where = `${LIVE_ROW} AND channel = $3 AND ts = $4`;
      const { rowCount } = await db.query(`UPDATE triage_threads SET ${set} WHERE ${where} AND ${free}`, [...at, ...values]);
      if (rowCount) return "won";
      return (await db.query(`SELECT 1 FROM triage_threads WHERE ${where}`, at)).rowCount ? "taken" : "none";
    });
    if (got?.value === "taken" && !got.retried) return false;
    // `inner` may have lost the thread.
    if (got?.value !== "none") await this.inner.join(firing, thread);
    const held = await inner();
    // `inner` has another's claim, a Pod's without the switch, which releases only there.
    if (!held && got && got.value !== "none") await undo?.();
    return held;
  }

  async claimReply(firing: string, thread: AlertThread, mark = POSTING): Promise<boolean> {
    await this.unreleased.get(rowOf(firing, thread))?.();
    // POSTING_INBOX goes to every caller that asks for it.
    return this.claimBoth(
      "claim reply",
      firing,
      thread,
      "reply = $5",
      "(reply IS NULL OR ($5 = $6 AND reply = $6))",
      [mark, POSTING_INBOX],
      () => this.inner.claimReply(firing, thread, mark),
      () => this.releaseRow(firing, thread),
    );
  }

  claimPeerImages(firing: string, thread: AlertThread): Promise<boolean> {
    return this.claimBoth("claim peer images", firing, thread, "images = true", "NOT images", [], () => this.inner.claimPeerImages(firing, thread));
  }

  async setReply(firing: string, thread: AlertThread, replyTs: string): Promise<void> {
    await this.write("set reply", (db) => db.query("UPDATE triage_threads SET reply = $4 WHERE firing = $1 AND channel = $2 AND ts = $3", [storedKey(firing), thread.channel, thread.ts, replyTs]));
    await this.inner.setReply(firing, thread, replyTs);
  }

  /** Tried again later, and before this Pod's next claim of the thread, until the database takes it. */
  private async releaseRow(firing: string, thread: AlertThread, until = Date.now() + this.ttl): Promise<void> {
    const row = rowOf(firing, thread);
    const done = await this.write("release reply", (db) =>
      db.query("UPDATE triage_threads SET reply = NULL WHERE firing = $1 AND channel = $2 AND ts = $3 AND reply = ANY($4)", [storedKey(firing), thread.channel, thread.ts, [POSTING, POSTING_INBOX]]),
    );
    if (done || Date.now() >= until) return void this.unreleased.delete(row);
    const again = () => this.releaseRow(firing, thread, until);
    this.unreleased.set(row, again);
    // Not if another try has taken its place.
    setTimeout(() => void (this.unreleased.get(row) === again && again()), this.o.laterMs ?? 30_000).unref();
  }

  async releaseReply(firing: string, thread: AlertThread): Promise<void> {
    await this.releaseRow(firing, thread);
    await this.inner.releaseReply(firing, thread);
  }

  async publish(firing: string, s: Snapshot): Promise<void> {
    await this.write("publish", (db) => db.query(`UPDATE triage_firings SET snapshot = $3 WHERE firing = $1 AND ${LIVE}`, [storedKey(firing), this.ttl, JSON.stringify(s)]));
    await this.inner.publish(firing, s);
  }

  async snapshot(firing: string): Promise<Snapshot | undefined> {
    const [stored, also] = await Promise.all([
      this.read(
        "snapshot",
        async (db) => (await db.query<{ snapshot: Snapshot | null }>(`SELECT snapshot FROM triage_firings WHERE firing = $1 AND ${LIVE}`, [storedKey(firing), this.ttl])).rows[0]?.snapshot,
      ),
      this.inner.snapshot(firing),
    ]);
    return stored && !(also && also.seq >= stored.seq) ? stored : also;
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
    const id = storedKey(firing);
    // A title is the sender's text.
    const seen = `${key.slice(0, title)}${hashed(key.slice(title))}`;
    const got = await this.write("first seen", async (db) => {
      const { rows } = await db.query<{ firing: string }>(
        "SELECT firing FROM triage_firings WHERE seen_key = $1 AND created_at > clock_timestamp() - $2 * interval '1 millisecond' ORDER BY created_at DESC LIMIT 1",
        [seen, windowMs],
      );
      if (rows[0]) return Number(rows[0].firing.slice(rows[0].firing.lastIndexOf("/") + 1));
      if (await this.row(db, id, !old)) await db.query("UPDATE triage_firings SET seen_key = $2 WHERE firing = $1", [id, seen]);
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
    const id = storedKey(m.firing);
    const theirs = storedKey(other);
    const got = await this.write("join burst", async (db) => {
      await this.holdBurst(db, key);
      const own = await db.query<{ burst_key: string | null; burst_leader: string | null }>(`SELECT burst_key, burst_leader FROM triage_firings WHERE firing = $1 AND ${LIVE} FOR UPDATE`, [
        id,
        this.ttl,
      ]);
      if (!own.rows[0]) return undefined;
      if (own.rows[0].burst_key === key && own.rows[0].burst_leader) return { leader: own.rows[0].burst_leader, drop: false };
      const open = await db.query<{ firing: string }>(
        "SELECT firing FROM triage_firings WHERE burst_key = $1 AND burst_leader = firing AND firing <> $2 AND burst_until > clock_timestamp() ORDER BY burst_until DESC LIMIT 1",
        [key, id],
      );
      // Redis is behind when the row of its leader says that its burst is over, or that it never led.
      const { rowCount: stale } = await db.query("SELECT 1 FROM triage_firings WHERE firing = $1 AND burst_leader IS NOT NULL AND (burst_leader <> firing OR burst_until <= clock_timestamp())", [
        theirs,
      ]);
      const leader = open.rows[0]?.firing ?? (stale ? id : theirs);
      await db.query(
        `UPDATE triage_firings SET burst_key = $2, burst_leader = $3::text, alert = $4, burst_joined = clock_timestamp(),
           burst_until = CASE WHEN firing = $3::text THEN clock_timestamp() + $5 * interval '1 millisecond' END
         WHERE firing = $1`,
        [id, key, leader, JSON.stringify(redacted(m)), windowMs],
      );
      return { leader, drop: leader !== theirs && (!!stale || theirs === id) };
    });
    // Redis had lost the burst, or not heard that it closed: that lead goes, or the next firing would join it there.
    if (got?.value?.drop) await this.inner.closeBurst(key, other);
    const leader = got?.value?.leader;
    // The key as the caller and `inner` have it, where one of them is it.
    return leader === undefined || leader === theirs ? other : leader === id ? m.firing : leader;
  }

  async burst(leader: string): Promise<BurstState> {
    const also = await this.inner.burst(leader);
    const id = storedKey(leader);
    const theirs = new Map(also.members.map((x) => [storedKey(x.firing), x]));
    const stored = await this.read("burst", async (db) => {
      const { rows } = await db.query<{ burst_leader: string | null; burst_gathered: boolean; burst_link: string | null }>(
        `SELECT burst_leader, burst_gathered, burst_link FROM triage_firings WHERE firing = $1 AND ${LIVE}`,
        [id, this.ttl],
      );
      const own = rows[0];
      const members = await db.query<{ firing: string; alert: BurstMember | null }>(`SELECT firing, alert FROM triage_firings WHERE burst_leader = $1 AND ${LIVE} ORDER BY burst_joined`, [
        id,
        this.ttl,
      ]);
      // Redis may list under this leader a firing that is in another burst.
      const elsewhere = await db.query<{ firing: string }>("SELECT firing FROM triage_firings WHERE firing = ANY($1) AND burst_leader <> $2", [[...theirs.keys()], id]);
      return { own, members: members.rows, elsewhere: elsewhere.rows.map((r) => r.firing) };
    });
    if (!stored) return also;
    const { own, members, elsewhere } = stored;
    if (own?.burst_leader && own.burst_leader !== id) return { members: [], gathered: false };
    const gone = new Set([...elsewhere, ...members.flatMap((r) => (r.alert ? [] : [r.firing]))]); // no alert: deleted
    const lost = members.flatMap((r) => (r.alert && !theirs.has(r.firing) ? [{ firing: r.firing, m: r.alert }] : []));
    // A member only a row has: its labels stay redacted, but its keys are the real ones where `leader` or `inner` has
    // them, or its group would count twice.
    const group = FIRING.exec(leader)?.[3];
    const real = new Map(lost.length ? [...(group === undefined ? [] : [group]), ...also.members.map((x) => x.groupKey)].map((g) => [safeGroup(g), g]) : []);
    const fromRow = ({ firing, m }: (typeof lost)[number]): BurstMember => {
      const groupKey = real.get(m.groupKey) ?? m.groupKey;
      return { ...m, firing: firing === id ? leader : firing, groupKey, ...(m.alert && { alert: { ...m.alert, groupKey } }) };
    };
    const link = also.gathered ? also.link : own?.burst_link;
    return {
      // Lost ones joined first.
      members: [...lost.map(fromRow), ...also.members.filter((x) => !gone.has(storedKey(x.firing)))],
      gathered: !!own?.burst_gathered || also.gathered,
      ...(link && { link }),
    };
  }

  async gathered(leader: string, link: string | undefined): Promise<void> {
    await this.write("gathered", (db) =>
      db.query(`UPDATE triage_firings SET burst_gathered = true, burst_link = coalesce($3, burst_link) WHERE firing = $1 AND ${LIVE}`, [storedKey(leader), this.ttl, link ?? null]),
    );
    await this.inner.gathered(leader, link);
  }

  async closeBurst(key: string, leader: string): Promise<void> {
    await this.write("close burst", async (db) => {
      await this.holdBurst(db, key);
      await db.query("UPDATE triage_firings SET burst_until = clock_timestamp() WHERE firing = $1 AND burst_key = $2 AND burst_until > clock_timestamp()", [storedKey(leader), key]);
    });
    await this.inner.closeBurst(key, leader);
  }
}

/** A thread's row, as `unreleased` names it. */
const rowOf = (firing: string, t: AlertThread) => `${storedKey(firing)} ${t.channel}/${t.ts}`;

/** Names, labels and group keys are the sender's text. The ids stay: the alert is triaged alone by them. */
function redacted(m: BurstMember): BurstMember {
  const labels = (l: Record<string, string>) => redactJson(l) as Record<string, string>;
  return {
    ...m,
    firing: storedKey(m.firing),
    groupKey: safeGroup(m.groupKey),
    labels: labels(m.labels),
    ...(m.alert && { alert: { ...m.alert, alertName: redact(m.alert.alertName).text, groupKey: safeGroup(m.alert.groupKey), groupLabels: labels(m.alert.groupLabels) } }),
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
    if (kind === "alert") firings.push(storedKey(key.slice(key.indexOf(":", "alert:".length) + 1)));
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
