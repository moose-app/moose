import { randomUUID } from "node:crypto";
import { pgTx } from "../db/index.js";
import type { Json, Tx } from "../store/index.js";
import { KeyTaken, type Sessions } from "../store/sessions.js";
import { mayQuote, type Audience } from "./visibility.js";

// Sessions in PostgreSQL (docs/design/019 §2): the store contract, plus merging and the session body.

export const RETENTION_DAYS = 180;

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
    await pgTx(tx).query("DELETE FROM session_keys WHERE key = $1 AND session_id = $2", [key, sessionId]);
  }

  async keys(tx: Tx, sessionId: string) {
    const { rows } = await pgTx(tx).query<{ key: string }>("SELECT key FROM session_keys WHERE session_id = $1 ORDER BY key", [sessionId]);
    return rows.map((r) => r.key);
  }

  /** The session that now stands for this one: itself unless merged. Unknown session: an error. */
  async current(tx: Tx, sessionId: string): Promise<string> {
    return this.follow(tx, sessionId, "");
  }

  /** Moves `from`'s keys, and with them its content, to `into`. A person must have confirmed it. */
  async merge(tx: Tx, o: { from: string; into: string; confirmedBy: string }): Promise<{ mergeId: string }> {
    if (!o.confirmedBy.trim()) throw new Error("a merge needs the person who confirmed it");
    if (o.from === o.into) throw new Error("a session cannot be merged into itself");
    const rows = await this.lock(tx, [o.from, o.into]);
    if (rows.some((r) => r.merged_into)) throw new Error("a session in this merge is already merged: merge the one that absorbed it");
    const mergeId = randomUUID();
    const moved = await pgTx(tx).query<{ key: string }>("UPDATE session_keys SET session_id = $2 WHERE session_id = $1 RETURNING key", [o.from, o.into]);
    await pgTx(tx).query("UPDATE sessions SET merged_into = $2 WHERE id = $1", [o.from, o.into]);
    await pgTx(tx).query("INSERT INTO session_merges (id, from_id, into_id, keys, confirmed_by) VALUES ($1, $2, $3, $4, $5)", [
      mergeId, o.from, o.into, moved.rows.map((r) => r.key), o.confirmedBy,
    ]);
    return { mergeId };
  }

  /**
   * Gives `from` back its keys that are still on `into`, and what `into` recorded through them since the merge. Later
   * merges of `into` are undone first.
   */
  async unmerge(tx: Tx, o: { mergeId: string; actor: string }): Promise<void> {
    const found = UUID.test(o.mergeId)
      ? await pgTx(tx).query<{ from_id: string; into_id: string; keys: string[]; merged_at: Date; undone_at: Date | null }>(
          "SELECT from_id, into_id, keys, merged_at, undone_at FROM session_merges WHERE id = $1 FOR UPDATE",
          [o.mergeId],
        )
      : undefined;
    const m = found?.rows[0];
    if (!m || m.undone_at) throw new Error(`no merge to undo: ${o.mergeId}`);
    const rows = await this.lock(tx, [m.from_id, m.into_id]);
    if (rows.find((r) => r.id === m.into_id)!.merged_into) throw new Error("undo the later merge first");
    const back = await pgTx(tx).query<{ key: string }>(
      "UPDATE session_keys SET session_id = $1 WHERE session_id = $2 AND key = ANY($3) RETURNING key",
      [m.from_id, m.into_id, m.keys],
    );
    await pgTx(tx).query("UPDATE session_entries SET session_id = $1 WHERE session_id = $2 AND key = ANY($3) AND created_at >= $4", [
      m.from_id, m.into_id, back.rows.map((r) => r.key), m.merged_at,
    ]);
    await pgTx(tx).query("UPDATE sessions SET merged_into = NULL WHERE id = $1", [m.from_id]);
    await pgTx(tx).query("UPDATE session_merges SET undone_by = $2, undone_at = now() WHERE id = $1", [o.mergeId, o.actor]);
  }

  async append(tx: Tx, e: NewEntry): Promise<void> {
    await this.lockCurrent(tx, e.sessionId);
    await pgTx(tx).query("INSERT INTO session_entries (session_id, key, kind, body, visibility) VALUES ($1, $2, $3, $4, $5)", [
      e.sessionId, e.key ?? null, e.kind, JSON.stringify(e.body), JSON.stringify(e.visibility),
    ]);
  }

  /**
   * The unexpired entries that may be quoted at `destination`, oldest first: the only read of the body, so a caller
   * cannot see what its audience may not.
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

  /** A user's request to delete the body: of this session and of all merged with it. Returns how many entries. */
  async erase(tx: Tx, sessionId: string): Promise<number> {
    const root = await this.current(tx, sessionId);
    const { rowCount } = await pgTx(tx).query(`${TREE} DELETE FROM session_entries WHERE session_id IN (SELECT id FROM tree)`, [root]);
    return rowCount ?? 0;
  }

  /** Deletes the entries past RETENTION_DAYS. */
  async purge(tx: Tx): Promise<number> {
    const { rowCount } = await pgTx(tx).query("DELETE FROM session_entries WHERE created_at <= now() - make_interval(days => $1)", [RETENTION_DAYS]);
    return rowCount ?? 0;
  }

  /** `current`, holding off a merge of the sessions on the way until this transaction ends. */
  private lockCurrent(tx: Tx, sessionId: string): Promise<string> {
    return this.follow(tx, sessionId, "FOR SHARE");
  }

  private async follow(tx: Tx, sessionId: string, lock: "" | "FOR SHARE"): Promise<string> {
    for (let id = sessionId; ; ) {
      // Checked here: a malformed id would fail the statement and abort the transaction.
      const row = UUID.test(id)
        ? (await pgTx(tx).query<{ merged_into: string | null }>(`SELECT merged_into FROM sessions WHERE id = $1 ${lock}`, [id])).rows[0]
        : undefined;
      if (!row) throw new Error(`unknown session ${id}`);
      if (!row.merged_into) return id;
      id = row.merged_into;
    }
  }

  /** Both sessions, locked in id order so that two merges cannot deadlock. */
  private async lock(tx: Tx, ids: [string, string]) {
    const { rows } = ids.every((id) => UUID.test(id))
      ? await pgTx(tx).query<{ id: string; merged_into: string | null }>("SELECT id, merged_into FROM sessions WHERE id = ANY($1) ORDER BY id FOR UPDATE", [ids])
      : { rows: [] };
    if (rows.length !== 2) throw new Error(`unknown session in ${ids.join(", ")}`);
    return rows;
  }
}
