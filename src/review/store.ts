import { redact } from "../integrations/redact.js";
import { randomUUID } from "node:crypto";
import { pgTx } from "../db/index.js";
import { PURGE_BATCH, RETENTION_DAYS } from "../sessions/pg.js";
import type { Tx } from "../store/index.js";

// Reviews in PostgreSQL (migrations/*_merge_reviews.sql).

export interface Refs {
  services: { name: string; team: string }[];
  incidents: { title: string; url: string }[];
  tickets: { key: string; summary: string; url: string }[];
}

export interface Review {
  project: string;
  mrIid: number;
  sessionId: string;
  headSha: string;
  jobId: string;
  post: boolean;
  /** Who is waiting for an answer. */
  askers: { discussionId: string; lang: "en" | "zh" }[];
  lang: "en" | "zh";
  refs: Refs;
}

export interface StoredFinding {
  id: string;
  path: string;
  line: number;
  header: string;
  content: string;
  code: string;
  /** The commit `line` and `code` are of. */
  sha: string;
  confidence: number;
  /** resolved: by a person; fixed: by Moose; undelivered: GitLab refused its comment. */
  state: "shadow" | "posted" | "resolved" | "fixed" | "undelivered";
  verdict: "useful" | "false_positive" | null;
}

const COLUMNS = `project, mr_iid AS "mrIid", session_id AS "sessionId", head_sha AS "headSha", job_id AS "jobId", post,
  askers, lang, refs`;

/** The merge request's review, locked until the transaction ends. */
export async function getReview(tx: Tx, project: string, iid: number): Promise<Review | undefined> {
  return (await pgTx(tx).query<Review>(`SELECT ${COLUMNS} FROM merge_reviews WHERE project = $1 AND mr_iid = $2 FOR UPDATE`, [project, iid])).rows[0];
}

export async function reviewOfJob(tx: Tx, jobId: string): Promise<Review | undefined> {
  return (await pgTx(tx).query<Review>(`SELECT ${COLUMNS} FROM merge_reviews WHERE job_id = $1`, [jobId])).rows[0];
}

export async function putReview(tx: Tx, r: Review): Promise<void> {
  await pgTx(tx).query(
    `INSERT INTO merge_reviews (project, mr_iid, session_id, head_sha, job_id, post, askers, lang, refs)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (project, mr_iid) DO UPDATE SET session_id = $3, head_sha = $4, job_id = $5, post = $6, askers = $7, lang = $8, refs = $9, updated_at = now()`,
    [r.project, r.mrIid, r.sessionId, r.headSha, r.jobId, r.post, JSON.stringify(r.askers), r.lang, JSON.stringify(r.refs)],
  );
}

export async function findings(tx: Tx, project: string, iid: number): Promise<StoredFinding[]> {
  const { rows } = await pgTx(tx).query<StoredFinding>(
    "SELECT id, path, line, header, content, code, head_sha AS sha, confidence, state, verdict FROM review_findings WHERE project = $1 AND mr_iid = $2 ORDER BY created_at, id",
    [project, iid],
  );
  // Redacted again: a file is read with today's patterns, and a row may carry an older version's.
  return rows.map((r) => ({ ...r, code: redact(r.code).text }));
}

export async function addFinding(tx: Tx, r: Pick<Review, "project" | "mrIid" | "headSha">, f: Omit<StoredFinding, "id" | "verdict" | "sha">): Promise<string> {
  const id = randomUUID();
  await pgTx(tx).query(
    `INSERT INTO review_findings (id, project, mr_iid, head_sha, path, line, header, content, code, confidence, state)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [id, r.project, r.mrIid, r.headSha, f.path, f.line, f.header, f.content.replaceAll("\0", ""), f.code.replaceAll("\0", ""), f.confidence, f.state],
  );
  return id;
}

export async function setFinding(tx: Tx, id: string, o: { state?: StoredFinding["state"]; path?: string; line?: number; code?: string; sha?: string }): Promise<void> {
  await pgTx(tx).query(
    "UPDATE review_findings SET state = coalesce($2, state), path = coalesce($3, path), line = coalesce($4, line), code = coalesce($5, code), head_sha = coalesce($6, head_sha) WHERE id = $1",
    [id, o.state ?? null, o.path ?? null, o.line ?? null, o.code ?? null, o.sha ?? null],
  );
}

export async function setVerdict(tx: Tx, id: string, verdict: NonNullable<StoredFinding["verdict"]>, by: number): Promise<void> {
  await pgTx(tx).query("UPDATE review_findings SET verdict = $2, verdict_by = $3 WHERE id = $1", [id, verdict, by]);
}

/** Published incident records that name one of the services. Their content is from public channels only. */
export async function incidentsNaming(tx: Tx, services: string[]): Promise<Refs["incidents"]> {
  if (!services.length) return [];
  const { rows } = await pgTx(tx).query<{ title: string; url: string }>(
    `SELECT doc->>'title' AS title, page->>'url' AS url FROM incident_records
     WHERE state = 'published' AND page->>'url' IS NOT NULL
       AND EXISTS (SELECT 1 FROM unnest($1::text[]) s WHERE lower((doc->>'title') || (doc->'sections')::text) ~ ('(^|[^a-z0-9_-])' || replace(s, '.', '\\.') || '($|[^a-z0-9_-])'))
     ORDER BY published_at DESC LIMIT 5`,
    [services],
  );
  return rows;
}

/** Deletes reviews and findings as old as session content may get. */
export const reviewRecords = {
  async purge(tx: Tx): Promise<number> {
    const db = pgTx(tx);
    const found = await db.query("DELETE FROM review_findings WHERE created_at < now() - make_interval(days => $1)", [RETENTION_DAYS]);
    await db.query("DELETE FROM merge_reviews WHERE updated_at < now() - make_interval(days => $1)", [RETENTION_DAYS]);
    // Under the batch size: one statement deletes all.
    return Math.min(found.rowCount ?? 0, PURGE_BATCH - 1);
  },
};
