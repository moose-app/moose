import { pgTx } from "../db/index.js";
import type { Json, Tx } from "../store/index.js";

// Code changes in PostgreSQL (migrations/*_code_changes.sql): one branch and merge request each.

export interface CodeChange {
  id: string;
  sessionId: string;
  repo: string;
  project: string;
  branch: string;
  targetBranch: string;
  requester: string;
  instruction: string;
  state: "working" | "open" | "failed" | "closed";
  jobId: string | null;
  /** Reply targets (src/store/replies.ts): for the job going on, and where the request came from. */
  replyTo: { kind: string; [key: string]: Json };
  origin: { kind: string; [key: string]: Json };
  mrIid: number | null;
  mrUrl: string | null;
  headSha: string | null;
  ciFixes: number;
  ciPipeline: number | null;
}

const COLUMNS = `id, session_id AS "sessionId", repo, project, branch, target_branch AS "targetBranch", requester, instruction, state,
  job_id AS "jobId", reply_to AS "replyTo", origin, mr_iid AS "mrIid", mr_url AS "mrUrl", head_sha AS "headSha", ci_fixes AS "ciFixes",
  ci_pipeline::float8 AS "ciPipeline"`;

const FIELDS = {
  state: "state",
  jobId: "job_id",
  replyTo: "reply_to",
  mrIid: "mr_iid",
  mrUrl: "mr_url",
  headSha: "head_sha",
  ciFixes: "ci_fixes",
  ciPipeline: "ci_pipeline",
} as const;

/** The first change `where` names, locked until the transaction ends. */
export async function findChange(tx: Tx, where: string, values: unknown[]): Promise<CodeChange | undefined> {
  return (await pgTx(tx).query<CodeChange>(`SELECT ${COLUMNS} FROM code_changes WHERE ${where} LIMIT 1 FOR UPDATE`, values)).rows[0];
}

export async function watched(tx: Tx): Promise<CodeChange[]> {
  return (
    await pgTx(tx).query<CodeChange>(
      `SELECT ${COLUMNS} FROM code_changes WHERE state = 'open' AND mr_iid IS NOT NULL
         OR state = 'working' AND EXISTS (SELECT 1 FROM workspace_jobs j WHERE j.id = code_changes.job_id AND j.state = 'cancelled')
       ORDER BY created_at`,
    )
  ).rows;
}

/** The flow of a merge request that Moose opened: its job's. */
export async function mergeRequestFlow(tx: Tx, project: string, iid: number): Promise<string | undefined> {
  const { rows } = await pgTx(tx).query<{ flow: string | null }>("SELECT j.flow_id AS flow FROM code_changes c JOIN workspace_jobs j ON j.id = c.job_id WHERE c.project = $1 AND c.mr_iid = $2", [
    project,
    iid,
  ]);
  return rows[0]?.flow ?? undefined;
}

/** The merge requests that Moose opened, each with its latest job: of these jobs, or the one named. */
export async function openedRequests(tx: Tx, of: { jobs: string[] } | { project: string; iid: number }): Promise<{ jobId: string; project: string; iid: number }[]> {
  const [where, values] = "jobs" in of ? ["job_id = ANY($1)", [of.jobs]] : ["project = $1 AND mr_iid = $2 AND job_id IS NOT NULL", [of.project, of.iid]];
  return (await pgTx(tx).query<{ jobId: string; project: string; iid: number }>(`SELECT job_id AS "jobId", project, mr_iid AS iid FROM code_changes WHERE mr_iid IS NOT NULL AND ${where}`, values))
    .rows;
}

/** Where the session's running or open changes were asked for. */
export async function liveOrigins(tx: Tx, sessionId: string): Promise<CodeChange["origin"][]> {
  const { rows } = await pgTx(tx).query<{ origin: CodeChange["origin"] }>("SELECT origin FROM code_changes WHERE session_id = $1 AND state IN ('working', 'open')", [sessionId]);
  return rows.map((r) => r.origin);
}

/** Whether a person cancelled the task of the session, or of one merged with it; after `since` if given. */
export async function cancelled(tx: Tx, sessionId: string, since?: Date): Promise<boolean> {
  const { rows } = await pgTx(tx).query(
    `WITH RECURSIVE up AS (
       SELECT id, merged_into FROM sessions WHERE id = $1
       UNION SELECT s.id, s.merged_into FROM sessions s JOIN up ON s.id = up.merged_into
     ), tree AS (
       SELECT id FROM up WHERE merged_into IS NULL
       UNION SELECT s.id FROM sessions s JOIN tree t ON s.merged_into = t.id
     )
     SELECT 1 FROM tasks WHERE session_id IN (SELECT id FROM tree) AND cancelled_at IS NOT NULL
       AND ($2::timestamptz IS NULL OR cancelled_at > $2)`,
    [sessionId, since ?? null],
  );
  return rows.length > 0;
}

export async function addChange(tx: Tx, c: Pick<CodeChange, "id" | "sessionId" | "repo" | "project" | "branch" | "targetBranch" | "requester" | "instruction" | "jobId" | "origin">): Promise<void> {
  await pgTx(tx).query(
    `INSERT INTO code_changes (id, session_id, repo, project, branch, target_branch, requester, instruction, job_id, reply_to, origin)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
    [c.id, c.sessionId, c.repo, c.project, c.branch, c.targetBranch, c.requester, c.instruction, c.jobId, JSON.stringify(c.origin)],
  );
}

export async function setChange(tx: Tx, id: string, set: Partial<Pick<CodeChange, keyof typeof FIELDS>>): Promise<void> {
  const keys = Object.keys(set) as (keyof typeof FIELDS)[];
  await pgTx(tx).query(`UPDATE code_changes SET ${keys.map((k, i) => `${FIELDS[k]} = $${i + 2}`).join(", ")} WHERE id = $1`, [
    id,
    ...keys.map((k) => (k === "replyTo" ? JSON.stringify(set[k]) : set[k])),
  ]);
}
