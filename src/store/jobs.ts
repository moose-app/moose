import type { Json, Tx } from "./index.js";

// The job queue of coding, review and command runs (docs/design/019 §2). Runners reach it through Moose's routes, never the database.
// A finished job and the inbox event that wakes its session are one transaction.

export const MAX_JOB_ATTEMPTS = 2;

export type JobKind = "code" | "review" | "command";
/** The code host a job reads: its spec's `provider`, and GitLab when the spec names none. */
export const JOB_HOSTS = ["github", "gitlab"] as const;
export type JobHost = (typeof JOB_HOSTS)[number];
export type JobState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export class JobActive extends Error {
  constructor(public readonly jobId: string) {
    super(`the session already has an active job of this kind: ${jobId}`);
    this.name = "JobActive";
  }
}

export interface NewJob {
  /** Unique for good: enqueueing it again changes nothing. */
  idempotencyKey: string;
  sessionId: string;
  kind: JobKind;
  spec: Json;
}

export interface Job extends NewJob {
  id: string;
  state: JobState;
  attempts: number;
  createdAt: Date;
  runnerId?: string;
  result?: Json;
  /** The flow it was enqueued in, if any. */
  flowId?: string;
}

export interface JobLease {
  jobId: string;
  epoch: number;
}

export interface WorkspaceJobs {
  /** One queued or running job per session and kind: JobActive otherwise. Cancel it first, in this transaction, to replace it. */
  enqueue(tx: Tx, job: NewJob): Promise<{ id: string; duplicate: boolean }>;
  get(tx: Tx, id: string): Promise<Job | undefined>;
  list(tx: Tx, sessionId: string): Promise<Job[]>;
  /**
   * The oldest job of the kind that is queued, or running with an expired lease and attempts left; undefined when none.
   * Concurrent callers get different jobs. With `hosts`, only a job of one of them.
   */
  claim(tx: Tx, o: { kind: JobKind; runnerId: string; ttlMs: number; hosts?: readonly JobHost[] | undefined }): Promise<{ job: Job; lease: JobLease } | undefined>;
  /** Extends the lease; `cancelled` tells the runner to stop. LeaseLost for a taken or finished job. */
  heartbeat(tx: Tx, lease: JobLease, ttlMs: number): Promise<{ cancelled: boolean }>;
  /**
   * The lease holder's result; final, a `failed` one too. The same lease completing again gets the stored job, unchanged.
   * LeaseLost for a taken or cancelled job: its result is not used.
   */
  complete(tx: Tx, lease: JobLease, o: { state: "succeeded" | "failed"; result: Json }): Promise<Job>;
  /** A queued or running job is `cancelled` at once; a finished one is returned unchanged. Unknown id: an error. */
  cancel(tx: Tx, id: string): Promise<Job>;
  /**
   * Fails running jobs whose lease ran out on their last attempt and returns them, to wake their sessions in this
   * transaction. A claim never fails a job.
   */
  reap(tx: Tx, limit: number): Promise<Job[]>;
}
