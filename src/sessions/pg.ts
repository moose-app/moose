import { randomUUID } from "node:crypto";
import { pgTx } from "../db/index.js";
import type { Json, Tx } from "../store/index.js";
import { KeyTaken, type Sessions } from "../store/sessions.js";
import { mayQuote, type Audience } from "./visibility.js";

// Sessions in PostgreSQL (docs/design/019 §2): the store contract, plus merging and the session body.

export const RETENTION_DAYS = 180;
/** Entries one purge deletes, so that a backlog stays within the statement timeout. */
export const PURGE_BATCH = 1000;

export interface NewEntry {
  sessionId: string;
  /** The session key it came through; an undone merge takes it back with that key. */
  key?: string;
  kind: string;
  body: Json;
  visibility: Audience;
}

export interface Entry extends NewEntry {
  at: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A session and those merged into it. */
const TREE = `WITH RECURSIVE tree AS (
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
    const id = await this.follow(tx, sessionId, "FOR SHARE");
    if (id) await pgTx(tx).query("DELETE FROM session_keys WHERE key = $1 AND session_id = $2", [key, id]);
  }

  async keys(tx: Tx, sessionId: string) {
    const id = await this.follow(tx, sessionId, "");
    if (!id) return [];
    const { rows } = await pgTx(tx).query<{ key: string }>("SELECT key FROM session_keys WHERE session_id = $1 ORDER BY key", [id]);
    return rows.map((r) => r.key);
  }

  /** The session that now stands for this one: itself unless merged. Unknown session: an error. */
  async current(tx: Tx, sessionId: string): Promise<string> {
    return known(await this.follow(tx, sessionId, ""), sessionId);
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
      mergeId, o.from, o.into, moved.rows.map((r) => r.key), o.confirmedBy,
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
    const back = await pgTx(tx).query<{ key: string }>(
      "UPDATE session_keys SET session_id = $1 WHERE session_id = $2 AND key = ANY($3) RETURNING key",
      [m.from_id, m.into_id, m.keys],
    );
    await pgTx(tx).query("UPDATE session_entries SET session_id = $1 WHERE session_id = $2 AND key = ANY($3) AND seq > $4", [
      m.from_id, m.into_id, back.rows.map((r) => r.key), m.after_seq,
    ]);
    await pgTx(tx).query("UPDATE sessions SET merged_into = NULL WHERE id = $1", [m.from_id]);
    await pgTx(tx).query("UPDATE session_merges SET undone_by = $2, undone_at = now(), undo_event = $3 WHERE id = $1", [o.mergeId, o.actor, o.event ?? null]);
  }

  /** A `key` must still be the session's: an undone merge may have taken it away since the caller looked it up. */
  async append(tx: Tx, e: NewEntry): Promise<void> {
    const current = await this.lockCurrent(tx, e.sessionId);
    if (e.key !== undefined && (await this.find(tx, e.key)) !== current) throw new Error(`session key is not this session's: ${e.key}`);
    await pgTx(tx).query("INSERT INTO session_entries (session_id, key, kind, body, visibility) VALUES ($1, $2, $3, $4, $5)", [
      // With its key, so that undoing a merge finds it.
      e.key === undefined ? e.sessionId : current, e.key ?? null, e.kind, JSON.stringify(e.body), JSON.stringify(e.visibility),
    ]);
  }

  /**
   * The unexpired entries that may be quoted at `destination`, oldest first. This and `outline` are the only reads of
   * the body, so a caller cannot see what its audience may not.
   */
  async history(tx: Tx, sessionId: string, destination: Audience): Promise<Entry[]> {
    const root = await this.current(tx, sessionId);
    const { rows } = await pgTx(tx).query<{ session_id: string; key: string | null; kind: string; body: Json; visibility: Audience; created_at: Date }>(
      `${TREE} SELECT session_id, key, kind, body, visibility, created_at FROM session_entries
       WHERE session_id IN (SELECT id FROM tree) AND created_at > now() - make_interval(days => $2) ORDER BY seq`,
      [root, RETENTION_DAYS],
    );
    return rows
      .filter((r) => mayQuote(r.visibility, destination))
      .map((r) => ({ sessionId: r.session_id, ...(r.key !== null && { key: r.key }), kind: r.kind, body: r.body, visibility: r.visibility, at: r.created_at }));
  }

  /**
   * The newest unexpired entries, oldest first, without the body of those that may not be quoted at `destination`:
   * for a reader who is told that something is hidden.
   */
  async outline(tx: Tx, sessionId: string, destination: Audience, limit: number): Promise<{ kind: string; at: Date; body?: Json }[]> {
    const root = await this.current(tx, sessionId);
    const { rows } = await pgTx(tx).query<{ kind: string; body: Json; visibility: Audience; created_at: Date }>(
      `${TREE} SELECT kind, body, visibility, created_at FROM session_entries
       WHERE session_id IN (SELECT id FROM tree) AND created_at > now() - make_interval(days => $2) ORDER BY seq DESC LIMIT $3`,
      [root, RETENTION_DAYS, limit],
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
   * A user's request to delete the body: of this session and of all merged with it, recorded under `actor`. Returns how
   * many entries; undefined, with nothing deleted, when `may` refuses the audience of one.
   */
  async erase(tx: Tx, sessionId: string, actor: string, may: (source: Audience) => boolean = () => true): Promise<number | undefined> {
    const root = await this.lockRoot(tx, sessionId);
    // Under the lock: no append slips in between the check and the delete.
    if (!(await this.audiences(tx, root)).every(may)) return undefined;
    const { rowCount } = await pgTx(tx).query(`${TREE} DELETE FROM session_entries WHERE session_id IN (SELECT id FROM tree)`, [root]);
    await pgTx(tx).query("INSERT INTO session_erasures (session_id, erased_by, entries) VALUES ($1, $2, $3)", [root, actor, rowCount ?? 0]);
    return rowCount ?? 0;
  }

  /** Deletes up to `limit` entries past RETENTION_DAYS. */
  async purge(tx: Tx, limit = PURGE_BATCH): Promise<number> {
    const { rowCount } = await pgTx(tx).query(
      "DELETE FROM session_entries WHERE seq IN (SELECT seq FROM session_entries WHERE created_at <= now() - make_interval(days => $1) LIMIT $2)",
      [RETENTION_DAYS, limit],
    );
    return rowCount ?? 0;
  }

  /**
   * The session standing for `sessionId`, locked alone: appends and merges of its tree wait. Locking the way up to it
   * would take rows in the opposite order to an unmerge, and deadlock.
   */
  private async lockRoot(tx: Tx, sessionId: string): Promise<string> {
    let root = await this.current(tx, sessionId);
    for (;;) {
      await pgTx(tx).query("SELECT 1 FROM sessions WHERE id = $1 FOR UPDATE", [root]);
      // A merge or its undo may have committed while this waited.
      const now = await this.current(tx, sessionId);
      if (now === root) return root;
      root = now;
    }
  }

  /** `current`, holding off a merge of the sessions on the way until this transaction ends. */
  private async lockCurrent(tx: Tx, sessionId: string): Promise<string> {
    return known(await this.follow(tx, sessionId, "FOR SHARE"), sessionId);
  }

  /** The session standing for `sessionId`, each row on the way locked; undefined for an unknown one. */
  private async follow(tx: Tx, sessionId: string, lock: "" | "FOR SHARE"): Promise<string | undefined> {
    for (let id = sessionId; ; ) {
      // Checked here: a malformed id would fail the statement and abort the transaction.
      const row = UUID.test(id)
        ? (await pgTx(tx).query<{ merged_into: string | null }>(`SELECT merged_into FROM sessions WHERE id = $1 ${lock}`, [id])).rows[0]
        : undefined;
      if (!row) return undefined;
      if (!row.merged_into) return id;
      id = row.merged_into;
    }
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
