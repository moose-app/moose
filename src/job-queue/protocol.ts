import { z } from "zod";

// What runners and Moose say to each other under /runners/v1/ on the relay port (docs/design/019 §2). Shared by both
// halves, so it loads nothing of either. Every request is a POST with the runner's Bearer key:
//   claim {kind}                                  long poll: {job, lease, heartbeatSec}, or {job: null}
//   jobs/{id}/heartbeat {epoch}                   {cancelled}
//   jobs/{id}/complete {epoch, state, result}     {state, result}; the same again for the same lease
// 409 lease_lost: the job is no longer this runner's, or is cancelled, and its result is not used.

export const RUNNER_PATH = "/runners/v1";
export const LEASE_MS = 5 * 60_000;
export const HEARTBEAT_SEC = 30;
export const POLL_WAIT_MS = 20_000;
/** After an outage: how long a runner has to reach Moose before its expired lease can be taken. */
export const GRACE_MS = 2 * 60_000;
/** Holds a patch of the default coding.limits.maxPatchBytes (5 MB), which JSON escapes can double. A proxy in between must take as much. */
export const MAX_RESULT_BYTES = 16 * 1024 * 1024;

export const jobKindSchema = z.enum(["code", "review", "command"]);
const epoch = z.number().int().positive();

export const claimRequestSchema = z.object({ kind: jobKindSchema });
export const heartbeatRequestSchema = z.object({ epoch });
export const completeRequestSchema = z.object({ epoch, state: z.enum(["succeeded", "failed"]), result: z.json() });

export const claimReplySchema = z.union([
  z.object({ job: z.null() }),
  z.object({
    job: z.object({ id: z.uuid(), kind: jobKindSchema, spec: z.json(), attempt: z.number().int().positive() }),
    lease: z.object({ epoch }),
    heartbeatSec: z.number().positive(),
  }),
]);
export const heartbeatReplySchema = z.object({ cancelled: z.boolean() });

/** The `spec` of a `code` job. `repo` is a name in the coding runner's own configuration, never a URL. */
export const codeJobSpecSchema = z.strictObject({
  repo: z.string().min(1),
  baseCommit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  /** The goal and its evidence. */
  prompt: z.string().min(1),
  sessionId: z.string().optional(),
  traceparent: z.string().optional(),
});
export type CodeJobSpec = z.infer<typeof codeJobSpecSchema>;

/**
 * The `spec` of a `review` job. `project` must be one the review runner is configured for; the runner builds the URL.
 * `context` is what Moose gathered for the engine, untrusted text included.
 */
export const reviewJobSpecSchema = z.strictObject({
  /** Absent: GitLab. With `github`, `project` is an `owner/repo` and `iid` the pull request's number. */
  provider: z.literal("github").optional(),
  project: z.string().regex(/^[\w.-]+(\/[\w.-]+)+$/),
  iid: z.number().int().positive(),
  headSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  context: z.string().max(50_000),
  minConfidence: z.number().int().min(1).max(10),
});
export type ReviewJobSpec = z.infer<typeof reviewJobSpecSchema>;

/**
 * The `spec` of a `command` job (docs/design/030). `question` and `lines` reach the engine in a file; the runner ignores
 * `reply`, which is where Moose answers and whom it counts.
 */
export const commandJobSpecSchema = z.strictObject({
  ...reviewJobSpecSchema.pick({ provider: true, project: true, iid: true, headSha: true }).shape,
  command: z.literal("ask"),
  question: z.string().min(1).max(8_000),
  lines: z.strictObject({ path: z.string().min(1), start: z.number().int().positive(), end: z.number().int().positive(), side: z.enum(["LEFT", "RIGHT"]) }).optional(),
  lang: z.enum(["en", "zh"]),
  reply: z.strictObject({ discussionId: z.string().min(1), user: z.number().int() }),
});
export type CommandJobSpec = z.infer<typeof commandJobSpecSchema>;

export type ClaimedJob = NonNullable<z.infer<typeof claimReplySchema>["job"]>;
