import { createHash } from "node:crypto";
import { z } from "zod";

// What Moose and a cluster's action executor share (docs/actions.md). This directory is all the executor loads, so it
// imports nothing of the bot's.

/** The only action so far. */
export const RESTART = "restart_deployment";

export const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
export const DEPLOYMENT = /^(?=.{1,253}$)[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;

/** What an approval is of. */
export const paramsHash = (p: { type: string; cluster: string; namespace: string; name: string }): string =>
  createHash("sha256").update(JSON.stringify([p.type, p.cluster, p.namespace, p.name])).digest("hex").slice(0, 32);

/** A claimed action with no result by then is `unknown`: it is never handed out again. */
export const LEASE_MS = 10 * 60_000;
/** The longest an executor waits for a rollout: inside the lease, with time to report. */
export const MAX_ROLLOUT_SEC = 480;

/** How the detail of a result starts once the Deployment was patched: Moose checks what became of it. */
export const RESTARTED = "restarted";

/** `POST /executors/v1/claim`. */
export const claimReplySchema = z.object({
  action: z
    .object({
      id: z.uuid(),
      type: z.string(),
      cluster: z.string(),
      namespace: z.string(),
      name: z.string(),
      paramsHash: z.string(),
      approver: z.string().min(1),
      approvedAt: z.iso.datetime(),
      expiresAt: z.iso.datetime(),
    })
    .nullable(),
});
export type ClaimedAction = NonNullable<z.infer<typeof claimReplySchema>["action"]>;

/** `POST /executors/v1/results/{id}`. */
export const resultSchema = z.strictObject({
  outcome: z.enum(["succeeded", "failed", "unknown"]),
  detail: z.string().max(1000).optional(),
});
export type Result = z.infer<typeof resultSchema>;
