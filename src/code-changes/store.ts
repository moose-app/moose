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
  return (await pgTx(tx).query<CodeChange>(`SELECT ${COLUMNS} FROM code_changes WHERE state = 'open' AND mr_iid IS NOT NULL ORDER BY created_at`)).rows;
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
