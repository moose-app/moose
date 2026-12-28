import { pgTx } from "../db/index.js";
import { RETENTION_DAYS } from "../sessions/pg.js";
import type { Tx } from "../store/index.js";
import type { Doc } from "./draft.js";

/** How long a publication holds the record: well over its calls' timeouts. */
const PUBLISH_MS = 10 * 60_000;

export interface Page {
  /** Recorded before the page is created, so that a lost answer leaves it findable. */
  title: string;
  id?: string;
  url?: string;
  /** The revision last sent to the page, which may show it. */
  revision?: number;
}

export interface IncidentRecord {
  id: string;
  sessionId: string;
  team: string;
  channel: string;
  threadTs: string;
  revision: number;
  state: "draft" | "published" | "discarded";
  requester: string;
  doc: Doc;
  page: Page | null;
  publishing: boolean;
  createdAt: Date;
  updatedAt: Date;
  publishedAt: Date | null;
  publishedRevision: number | null;
}

const COLUMNS = `id, session_id AS "sessionId", team, channel, thread_ts AS "threadTs", revision, state, requester, doc, page,
  coalesce(publishing_until > now(), false) AS publishing, created_at AS "createdAt", updated_at AS "updatedAt", published_at AS "publishedAt",
  published_revision AS "publishedRevision"`;

export class PgIncidentRecords {
  async get(tx: Tx, sessionId: string): Promise<IncidentRecord | undefined> {
    const { rows } = await pgTx(tx).query<IncidentRecord>(`SELECT ${COLUMNS} FROM incident_records WHERE session_id = $1`, [sessionId]);
    return rows[0];
  }

  /** Undefined when the session got a record meanwhile. */
  async create(tx: Tx, r: Pick<IncidentRecord, "sessionId" | "team" | "channel" | "threadTs" | "requester" | "doc">): Promise<IncidentRecord | undefined> {
    const { rows } = await pgTx(tx).query<IncidentRecord>(
      `INSERT INTO incident_records (session_id, team, channel, thread_ts, requester, doc) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (session_id) DO NOTHING RETURNING ${COLUMNS}`,
      [r.sessionId, r.team, r.channel, r.threadTs, r.requester, JSON.stringify(r.doc)],
    );
    return rows[0];
  }

  /** A new revision; undefined when `r` is no longer the latest or is being published. */
  async change(tx: Tx, r: IncidentRecord, o: Partial<Pick<IncidentRecord, "doc" | "state" | "requester">> & { dropPage?: boolean }): Promise<IncidentRecord | undefined> {
    const { rows } = await pgTx(tx).query<IncidentRecord>(
      `UPDATE incident_records SET doc = $3, state = $4, requester = $5, page = CASE WHEN $6 THEN NULL ELSE page END,
         revision = revision + 1, updated_at = now()
       WHERE id = $1 AND revision = $2 AND (publishing_until IS NULL OR publishing_until <= now()) RETURNING ${COLUMNS}`,
      [r.id, r.revision, JSON.stringify(o.doc ?? r.doc), o.state ?? r.state, o.requester ?? r.requester, !!o.dropPage],
    );
    return rows[0];
  }

  /**
   * Holds `r` for publishing or removal and returns it as it is now, its page included; undefined when someone else has
   * it or its revision or state changed.
   */
  async claim(tx: Tx, r: IncidentRecord): Promise<IncidentRecord | undefined> {
    const { rows } = await pgTx(tx).query<IncidentRecord>(
      `UPDATE incident_records SET publishing_until = now() + make_interval(secs => $3)
       WHERE id = $1 AND revision = $2 AND state = $4 AND (publishing_until IS NULL OR publishing_until <= now()) RETURNING ${COLUMNS}`,
      [r.id, r.revision, PUBLISH_MS / 1000, r.state],
    );
    return rows[0];
  }

  async release(tx: Tx, id: string): Promise<void> {
    await pgTx(tx).query("UPDATE incident_records SET publishing_until = NULL WHERE id = $1", [id]);
  }

  async setPage(tx: Tx, id: string, page: Page | null): Promise<void> {
    await pgTx(tx).query("UPDATE incident_records SET page = $2, updated_at = now() WHERE id = $1", [id, page && JSON.stringify(page)]);
  }

  async published(tx: Tx, r: IncidentRecord): Promise<void> {
    await pgTx(tx).query(
      "UPDATE incident_records SET state = 'published', published_at = now(), published_revision = revision, publishing_until = NULL, updated_at = now() WHERE id = $1",
      [r.id],
    );
  }

  /** Drops records unchanged for as long as session content is kept. */
  async purge(tx: Tx): Promise<number> {
    const { rowCount } = await pgTx(tx).query("DELETE FROM incident_records WHERE updated_at < now() - make_interval(days => $1)", [RETENTION_DAYS]);
    return rowCount ?? 0;
  }
}
