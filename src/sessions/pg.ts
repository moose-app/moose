import { randomUUID } from "node:crypto";
import { pgTx } from "../db/index.js";
import { jsonb } from "../db/json.js";
import type { Json, Tx } from "../store/index.js";
import { KeyTaken, type Sessions } from "../store/sessions.js";
import { mayQuote, type Audience } from "./visibility.js";

// Sessions in PostgreSQL (docs/design/019 §2): the store contract, plus merging and the session body.

/** After a session's last entry. */
export const RETENTION_DAYS = 180;
/** Rows one purge looks at, so that a backlog stays within the statement timeout. */
export const PURGE_BATCH = 1000;

export interface NewEntry {
  sessionId: string;
  /** The session key it came through; an undone merge takes it back with that key. */
  key?: string;
  kind: string;
  body: Json;
  visibility: Audience;
  /** Made from the source's own id: writing it again changes nothing. */
  dedupeKey?: string;
  runId?: string;
  /** For the run's own code: no read here returns it. */
  data?: Json;
  /** `data` as it was before redaction, encrypted (seal.ts), until its run ends: only the run reads it. */
  replay?: Json;
  /** When what it belongs to was asked. */
  askedAt?: Date;
}

export interface Entry extends Pick<NewEntry, "sessionId" | "key" | "kind" | "body" | "visibility" | "runId"> {
  at: Date;
}

export interface Erase {
  /** Under the session's lock, before anything is deleted: the reason to refuse, if any. */
  first?: (root: string, keys: string[]) => Promise<string | undefined>;
  /** The command's event. Handled again, it deletes nothing more. */
  event?: string;
  /** When the command arrived: what was asked after it stays. Without it, everything goes. */
  askedAt?: Date;
}

/** Where a purge goes on: the last old entry it looked at. */
export interface PurgeCursor {
  at: string;
  seq: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A session and those merged into it. */
export const TREE = `WITH RECURSIVE tree AS (
  SELECT id FROM sessions WHERE id = $1
  UNION SELECT s.id FROM sessions s JOIN tree t ON s.merged_into = t.id
)`;

function known(id: string | undefined, asked: string): string {
  if (!id) throw new Error(`unknown session ${asked}`);
  return id;
}

/** Another command merged or undid these sessions first. */
export class SessionsChanged extends Error {}

export class PgSessions implements Sessions {
  async resolve(tx: Tx, key: string) {
    for (;;) {
      const found = await this.find(tx, key);
      if (found) return { sessionId: found, created: false };
      const id = randomUUID();
      await pgTx(tx).query("INSERT INTO sessions (id) VALUES ($1)", [id]);
      // Waits for a concurrent insert of the key to commit or roll back.
      const { rowCount } = await pgTx(tx).query("INSERT INTO session_keys (key, session_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [key, id]);
      if (rowCount) return { sessionId: id, created: true };
      await pgTx(tx).query("DELETE FROM sessions WHERE id = $1", [id]);
    }
  }

  async find(tx: Tx, key: string) {
    const { rows } = await pgTx(tx).query<{ session_id: string }>("SELECT session_id FROM session_keys WHERE key = $1", [key]);
    return rows[0]?.session_id;
  }

  /** A merged session's new keys go to the session that absorbed it. */
  async bind(tx: Tx, sessionId: string, key: string) {
    const id = await this.lockCurrent(tx, sessionId);
    const added = await pgTx(tx).query("INSERT INTO session_keys (key, session_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [key, id]);
    if (!added.rowCount && (await this.find(tx, key)) !== id) throw new KeyTaken(key);
  }

  async unbind(tx: Tx, sessionId: string, key: string) {
    const id = (await this.lock(tx, "SHARE", async () => ({ ids: await this.wayUp(tx, sessionId) }))).ids.at(-1);
    if (id) await pgTx(tx).query("DELETE FROM session_keys WHERE key = $1 AND session_id = $2", [key, id]);
  }

  async keys(tx: Tx, sessionId: string) {
    const id = await this.follow(tx, sessionId);
    if (!id) return [];
    const { rows } = await pgTx(tx).query<{ key: string }>("SELECT key FROM session_keys WHERE session_id = $1 ORDER BY key", [id]);
    return rows.map((r) => r.key);
  }

  /** The session that now stands for this one: itself unless merged. Unknown session: an error. */
  async current(tx: Tx, sessionId: string): Promise<string> {
    return known(await this.follow(tx, sessionId), sessionId);
  }

  /** `current`, and no merge or undo of it until this transaction ends: for a record kept under the session's id. */
  async hold(tx: Tx, sessionId: string): Promise<string> {
    return this.lockCurrent(tx, sessionId);
  }

  /** Moves `from`'s keys, and with them its content, to `into`. A person must have confirmed it. */
  async merge(tx: Tx, o: { from: string; into: string; confirmedBy: string }): Promise<{ mergeId: string }> {
    if (!o.confirmedBy.trim()) throw new Error("a merge needs the person who confirmed it");
    if (o.from === o.into) throw new Error("a session cannot be merged into itself");
    const rows = await this.lockPair(tx, [o.from, o.into]);
    if (rows.some((r) => r.merged_into)) throw new SessionsChanged("a session in this merge is already merged: merge the one that absorbed it");
    const mergeId = randomUUID();
    const moved = await pgTx(tx).query<{ key: string }>("UPDATE session_keys SET session_id = $2 WHERE session_id = $1 RETURNING key", [o.from, o.into]);
    await pgTx(tx).query("UPDATE sessions SET merged_into = $2 WHERE id = $1", [o.from, o.into]);
    // Entries written after this merge get a higher seq: the locks keep these sessions' appends before or after it.
    await pgTx(tx).query("INSERT INTO session_merges (id, from_id, into_id, keys, confirmed_by, after_seq) SELECT $1, $2, $3, $4, $5, coalesce(max(seq), 0) FROM session_entries", [
      mergeId,
      o.from,
      o.into,
      moved.rows.map((r) => r.key),
      o.confirmedBy,
    ]);
    return { mergeId };
  }

  /**
   * Gives `from` back its keys that are still on `into`, and what `into` recorded through them since the merge. Later
   * merges of `into` are undone first.
   */
  async unmerge(tx: Tx, o: { mergeId: string; actor: string; event?: string }): Promise<void> {
    const found = UUID.test(o.mergeId)
      ? await pgTx(tx).query<{ from_id: string; into_id: string; keys: string[]; after_seq: string; undone_at: Date | null }>(
          "SELECT from_id, into_id, keys, after_seq, undone_at FROM session_merges WHERE id = $1 FOR UPDATE",
          [o.mergeId],
        )
      : undefined;
    const m = found?.rows[0];
    if (!m || m.undone_at) throw new SessionsChanged(`no merge to undo: ${o.mergeId}`);
    const rows = await this.lockPair(tx, [m.from_id, m.into_id]);
    if (rows.find((r) => r.id === m.into_id)!.merged_into) throw new SessionsChanged("undo the later merge first");
    const back = await pgTx(tx).query<{ key: string }>("UPDATE session_keys SET session_id = $1 WHERE session_id = $2 AND key = ANY($3) RETURNING key", [m.from_id, m.into_id, m.keys]);
    await pgTx(tx).query("UPDATE session_entries SET session_id = $1 WHERE session_id = $2 AND key = ANY($3) AND seq > $4", [m.from_id, m.into_id, back.rows.map((r) => r.key), m.after_seq]);
    await pgTx(tx).query("UPDATE sessions SET merged_into = NULL WHERE id = $1", [m.from_id]);
    await pgTx(tx).query("UPDATE session_merges SET undone_by = $2, undone_at = now(), undo_event = $3 WHERE id = $1", [o.mergeId, o.actor, o.event ?? null]);
  }

  /** A `key` must still be the session's: an undone merge may have taken it away since the caller looked it up. */
  async append(tx: Tx, e: NewEntry): Promise<void> {
    const current = await this.lockCurrent(tx, e.sessionId);
    if (e.key !== undefined && (await this.find(tx, e.key)) !== current) throw new Error(`session key is not this session's: ${e.key}`);
    // With its key, so that undoing a merge finds it.
    await this.insert(tx, { ...e, sessionId: e.key === undefined ? e.sessionId : current });
  }

  /** `append` for a caller that holds the session (`holdAll`). The entry's seq, also when it was written before. */
  async insert(tx: Tx, e: NewEntry): Promise<string> {
    const added = await pgTx(tx).query<{ seq: string }>(
      `INSERT INTO session_entries (session_id, key, kind, body, visibility, dedupe_key, run_id, data, asked_at, replay) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING RETURNING seq`,
      [
        e.sessionId,
        e.key ?? null,
        e.kind,
        jsonb(e.body),
        JSON.stringify(e.visibility),
        e.dedupeKey ?? null,
        e.runId ?? null,
        e.data === undefined ? null : JSON.stringify(e.data),
        e.askedAt ?? null,
        e.replay === undefined ? null : JSON.stringify(e.replay),
      ],
    );
    return (added.rows[0] ?? (await pgTx(tx).query<{ seq: string }>("SELECT seq FROM session_entries WHERE dedupe_key = $1", [e.dedupeKey])).rows[0]!).seq;
  }

  /**
   * The sessions of these keys, by key, and `ids` with those they were merged into, held against a merge, its undo and a
   * deletion until this transaction ends. A key without a session is left out.
   */
  async holdAll(tx: Tx, keys: readonly string[], ids: readonly string[] = []): Promise<Map<string, string>> {
    const at = await this.lock(tx, "SHARE", async () => {
      const { rows } = await pgTx(tx).query<{ key: string; session_id: string }>("SELECT key, session_id FROM session_keys WHERE key = ANY($1) ORDER BY key", [keys]);
      const own: string[] = [];
      for (const id of new Set(ids)) own.push(...(await this.wayUp(tx, id)));
      return { ids: [...rows.map((r) => r.session_id), ...own], byKey: new Map(rows.map((r) => [r.key, r.session_id])) };
    });
    return at.byKey;
  }

  /**
   * Holds the session that `key` had, as `holdAll` does, in fewer statements. False when it has another by now: then this
   * transaction holds the wrong one, and has to end.
   */
  async holdAgain(tx: Tx, key: string, sessionId: string): Promise<boolean> {
    await pgTx(tx).query("SELECT 1 FROM sessions WHERE id = $1 FOR SHARE", [sessionId]);
    return (await this.find(tx, key)) === sessionId;
  }

  /**
   * The session of `key`, held alone until this transaction ends, with all its keys: what starts for it waits, and then
   * sees what this wrote. Undefined when the key has none.
   */
  async holdAlone(tx: Tx, key: string): Promise<{ id: string; keys: string[] } | undefined> {
    const found = await this.find(tx, key);
    if (!found) return undefined;
    const id = await this.lockRoot(tx, found);
    if ((await this.find(tx, key)) !== id) throw new SessionsChanged(`the session of ${key} changed`);
    return { id, keys: await this.keys(tx, id) };
  }

  /** Records that a person stopped what these flows were asked until now. */
  async stop(tx: Tx, s: { sessionId: string; flows: readonly string[]; actor: string; event: string }): Promise<void> {
    await pgTx(tx).query("INSERT INTO run_stops (flow_id, event, session_id, stopped_by) SELECT f, $2, $3, $4 FROM unnest($1::uuid[]) f ON CONFLICT DO NOTHING", [
      s.flows,
      s.event,
      s.sessionId,
      s.actor,
    ]);
  }

  /** Whether a person stopped this flow after `askedAt`. Ask while holding the sessions it was asked under. */
  async stopped(tx: Tx, flowId: string, askedAt: Date): Promise<boolean> {
    return !!(await pgTx(tx).query("SELECT 1 FROM run_stops WHERE flow_id = $1 AND asked_at > $2 LIMIT 1", [flowId, askedAt])).rowCount;
  }

  /** What ended this run, if it is cancelled: a person who stopped it, or a deletion. */
  async cancelled(tx: Tx, runId: string): Promise<"erased" | "cancelled" | undefined> {
    const { rows } = await pgTx(tx).query<{ stopped: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM run_stops s WHERE s.flow_id = r.flow_id AND s.asked_at > r.asked_at) AS stopped FROM runs r WHERE id = $1 AND state = 'cancelled'",
      [runId],
    );
    return rows[0] && (rows[0].stopped ? "cancelled" : "erased");
  }

  /** Whether a deletion under one of these keys came after `askedAt`. Ask while holding their sessions. */
  async erased(tx: Tx, keys: readonly string[], askedAt: Date): Promise<boolean> {
    return !!(await pgTx(tx).query("SELECT 1 FROM session_erasures WHERE key = ANY($1) AND asked_at > $2 LIMIT 1", [keys, askedAt])).rowCount;
  }

  /**
   * The entries that may be quoted at `destination`, oldest first; with `limit`, of the newest so many. Without a run's
   * own messages, which are for the run. This and `outline` are the only reads of the body, so a caller cannot see what
   * its audience may not.
   */
  async history(tx: Tx, sessionId: string, destination: Audience, limit?: number): Promise<Entry[]> {
    const root = await this.current(tx, sessionId);
    const { rows } = await pgTx(tx).query<{ session_id: string; key: string | null; kind: string; body: Json; visibility: Audience; run_id: string | null; created_at: Date }>(
      `${TREE} SELECT session_id, key, kind, body, visibility, run_id, created_at FROM session_entries
       WHERE session_id IN (SELECT id FROM tree) AND kind <> 'model' ORDER BY seq DESC LIMIT $2`,
      [root, limit ?? null],
    );
    return rows
      .reverse()
      .filter((r) => mayQuote(r.visibility, destination))
      .map((r) => ({
        sessionId: r.session_id,
        ...(r.key !== null && { key: r.key }),
        kind: r.kind,
        body: r.body,
        visibility: r.visibility,
        ...(r.run_id !== null && { runId: r.run_id }),
        at: r.created_at,
      }));
  }

  /**
   * The newest entries, oldest first, without the body of those that may not be quoted at `destination`: for a reader
   * who is told that something is hidden.
   */
  async outline(tx: Tx, sessionId: string, destination: Audience, limit: number): Promise<{ kind: string; at: Date; body?: Json }[]> {
    const root = await this.current(tx, sessionId);
    const { rows } = await pgTx(tx).query<{ kind: string; body: Json; visibility: Audience; created_at: Date }>(
      `${TREE} SELECT kind, body, visibility, created_at FROM session_entries
       WHERE session_id IN (SELECT id FROM tree) AND kind <> 'model' ORDER BY seq DESC LIMIT $2`,
      [root, limit],
    );
    return rows.reverse().map((r) => ({ kind: r.kind, at: r.created_at, ...(mayQuote(r.visibility, destination) && { body: r.body }) }));
  }

  /** The audience of each stored entry of this session and all merged with it: no body. */
  async audiences(tx: Tx, sessionId: string): Promise<Audience[]> {
    const root = await this.current(tx, sessionId);
    const { rows } = await pgTx(tx).query<{ visibility: Audience }>(`${TREE} SELECT visibility FROM session_entries WHERE session_id IN (SELECT id FROM tree)`, [root]);
    return rows.map((r) => r.visibility);
  }

  /** The latest merge into the session standing for `sessionId` that isn't undone. */
  async lastMerge(tx: Tx, sessionId: string): Promise<{ mergeId: string; from: string; into: string; keys: string[]; at: Date; confirmedBy: string } | undefined> {
    const root = await this.current(tx, sessionId);
    const { rows } = await pgTx(tx).query<{ id: string; from_id: string; keys: string[]; merged_at: Date; confirmed_by: string }>(
      "SELECT id, from_id, keys, merged_at, confirmed_by FROM session_merges WHERE into_id = $1 AND undone_at IS NULL ORDER BY merged_at DESC LIMIT 1",
      [root],
    );
    const m = rows[0];
    return m && { mergeId: m.id, from: m.from_id, into: root, keys: m.keys, at: m.merged_at, confirmedBy: m.confirmed_by };
  }

  /** Whether that event already undid a merge: an event run again must not undo an earlier one. */
  async undoneBy(tx: Tx, event: string): Promise<boolean> {
    return !!(await pgTx(tx).query("SELECT 1 FROM session_merges WHERE undo_event = $1", [event])).rowCount;
  }

  /**
   * A user's request to delete the body: of this session and of all merged with it, recorded under `actor` for each of
   * its keys. Returns how many entries; or why not, with nothing deleted: `audience` when `may` refuses that of one,
   * else what `first` says.
   */
  async erase(tx: Tx, sessionId: string, actor: string, may: (source: Audience) => boolean = () => true, o: Erase = {}): Promise<{ entries: number } | { refused: string }> {
    const db = pgTx(tx);
    const root = await this.lockRoot(tx, sessionId);
    const keys = await this.keys(tx, root);
    if (o.event !== undefined && (await db.query("SELECT 1 FROM session_erasures WHERE event = $1 AND key = ANY($2) LIMIT 1", [o.event, keys])).rowCount) return { entries: 0 };
    // Under the lock: no append slips in between the check and the delete.
    if (!(await this.audiences(tx, root)).every(may)) return { refused: "audience" };
    const refused = await o.first?.(root, keys);
    if (refused !== undefined) return { refused };
    const { rowCount } = await db.query(
      // A later run's messages may quote what is deleted.
      `${TREE} DELETE FROM session_entries WHERE session_id IN (SELECT id FROM tree) AND ($2::timestamptz IS NULL OR coalesce(asked_at, created_at) <= $2 OR kind = 'model')`,
      [root, o.askedAt ?? null],
    );
    const entries = rowCount ?? 0;
    await db.query(
      `INSERT INTO session_erasures (session_id, erased_by, entries, key, event, asked_at)
       SELECT $1, $2, $3, k, $5, coalesce($6, clock_timestamp()) FROM unnest($4::text[]) k`,
      [root, actor, entries, keys.length ? keys : [null], o.event ?? null, o.askedAt ?? null],
    );
    return { entries };
  }

  /**
   * Deletes all entries of the sessions, merged ones counted as one, whose newest is past RETENTION_DAYS. Looks at the
   * `limit` oldest entries after `from`; `next` is where to go on, undefined when there are no more. Old entries of a
   * session still in use are passed over, so a pass ends whatever they are.
   */
  async purge(tx: Tx, limit = PURGE_BATCH, from: PurgeCursor = { at: "-infinity", seq: "0" }): Promise<{ deleted: number; next?: PurgeCursor }> {
    const db = pgTx(tx);
    // Compiling the recursive query takes longer than running it.
    await db.query("SET LOCAL jit = off");
    const { rows } = await db.query<{ deleted: number; looked: number; at: string | null; seq: string | null }>(
      `WITH RECURSIVE old AS MATERIALIZED (
         SELECT session_id, created_at, seq FROM session_entries
         WHERE created_at <= now() - make_interval(days => $1) AND (created_at, seq) > ($3::timestamptz, $4::bigint)
         ORDER BY created_at, seq LIMIT $2
       ), up AS (
         SELECT id, merged_into FROM sessions WHERE id IN (SELECT session_id FROM old)
         UNION SELECT s.id, s.merged_into FROM up JOIN sessions s ON s.id = up.merged_into
       ), tree AS (
         SELECT id AS root, id FROM up WHERE merged_into IS NULL
         UNION ALL SELECT tree.root, s.id FROM tree JOIN sessions s ON s.merged_into = tree.id
       ), quiet AS (
         SELECT root FROM tree GROUP BY root
         HAVING NOT bool_or(EXISTS (SELECT 1 FROM session_entries e WHERE e.session_id = tree.id AND e.created_at > now() - make_interval(days => $1)))
       ), gone AS (
         DELETE FROM session_entries WHERE session_id IN (SELECT id FROM tree WHERE root IN (SELECT root FROM quiet)) RETURNING 1
       )
       SELECT (SELECT count(*) FROM gone)::int AS deleted, (SELECT count(*) FROM old)::int AS looked, l.created_at::text AS at, l.seq
       FROM (SELECT 1) one LEFT JOIN (SELECT created_at, seq FROM old ORDER BY created_at DESC, seq DESC LIMIT 1) l ON true`,
      [RETENTION_DAYS, limit, from.at, from.seq],
    );
    const r = rows[0]!;
    return { deleted: r.deleted, ...(r.looked === limit && { next: { at: r.at!, seq: r.seq! } }) };
  }

  /** The session standing for `sessionId`, locked alone: appends and merges of its tree wait. */
  private async lockRoot(tx: Tx, sessionId: string): Promise<string> {
    return (await this.lock(tx, "UPDATE", async () => ({ ids: [await this.current(tx, sessionId)] }))).ids[0]!;
  }

  /** `current`, holding off a merge of the sessions on the way until this transaction ends. */
  private async lockCurrent(tx: Tx, sessionId: string): Promise<string> {
    return known((await this.lock(tx, "SHARE", async () => ({ ids: await this.wayUp(tx, sessionId) }))).ids.at(-1), sessionId);
  }

  /**
   * Locks the sessions `read` names until this transaction ends, all at once in the order of their ids, as `lockPair` does,
   * and returns what it read. A merge or its undo may have changed that while this waited: then the locks are given back
   * first, since taking others while holding these would be out of order, and deadlock.
   */
  private async lock<T extends { ids: string[] }>(tx: Tx, mode: "SHARE" | "UPDATE", read: () => Promise<T>): Promise<T> {
    const db = pgTx(tx);
    for (let at = await read(); ;) {
      if (!at.ids.length) return at;
      await db.query("SAVEPOINT sessions_lock");
      await db.query(`SELECT 1 FROM sessions WHERE id = ANY($1::uuid[]) ORDER BY id FOR ${mode}`, [at.ids]);
      const now = await read();
      const same = now.ids.join() === at.ids.join();
      if (!same) await db.query("ROLLBACK TO SAVEPOINT sessions_lock");
      await db.query("RELEASE SAVEPOINT sessions_lock");
      if (same) return now;
      at = now;
    }
  }

  /** The session standing for `sessionId`; undefined for an unknown one. */
  private async follow(tx: Tx, sessionId: string): Promise<string | undefined> {
    return (await this.wayUp(tx, sessionId)).at(-1);
  }

  /** The session, then each it was merged into; empty for an unknown one. */
  private async wayUp(tx: Tx, sessionId: string): Promise<string[]> {
    const way: string[] = [];
    for (let id: string | null = sessionId; id !== null;) {
      // Checked here: a malformed id would fail the statement and abort the transaction.
      const row: { merged_into: string | null } | undefined = UUID.test(id)
        ? (await pgTx(tx).query<{ merged_into: string | null }>("SELECT merged_into FROM sessions WHERE id = $1", [id])).rows[0]
        : undefined;
      if (!row) return [];
      way.push(id);
      id = row.merged_into;
    }
    return way;
  }

  /** Both sessions, locked in id order so that two merges cannot deadlock. */
  async lockPair(tx: Tx, ids: [string, string]) {
    const { rows } = ids.every((id) => UUID.test(id))
      ? await pgTx(tx).query<{ id: string; merged_into: string | null }>("SELECT id, merged_into FROM sessions WHERE id = ANY($1) ORDER BY id FOR UPDATE", [ids])
      : { rows: [] };
    if (rows.length !== 2) throw new Error(`unknown session in ${ids.join(", ")}`);
    return rows;
  }
}
