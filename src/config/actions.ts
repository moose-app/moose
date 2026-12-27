import { z } from "zod";

// Production actions (docs/actions.md): where one may be proposed. No cluster listed: the feature is off.

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const namespace = z.string().max(63).regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "a namespace name");

export const actionsSchema = z
  .strictObject({
    clusters: z
      .record(
        z.string().regex(/^[\w.-]{1,100}$/, "a cluster name"),
        z.strictObject({
          // Shown on the approval card.
          environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "a name such as production or staging"),
          namespaces: z.array(namespace).min(1),
          // The key of the cluster's action executor. Without one, an approved action waits and expires.
          executor: z.strictObject({ keyFromEnv: envName, nextKeyFromEnv: envName.optional() }).optional(),
        }),
      )
      .default({}),
    // How long a proposal and its approval last.
    ttlMinutes: z.number().int().min(1).max(1440).default(240),
  })
  .prefault({});

export type ActionsConfig = z.infer<typeof actionsSchema>;

export function actionsIssues(cfg: { actions: ActionsConfig; database?: unknown; catalog: { path?: string | undefined } }): { path: string[]; message: string }[] {
  if (!Object.keys(cfg.actions.clusters).length) return [];
  return [
    ...(cfg.database ? [] : [{ path: ["actions"], message: "needs database: proposals and approvals are kept there" }]),
    ...(cfg.catalog.path ? [] : [{ path: ["actions"], message: "needs catalog.path: approvers are a service's owners and on-call" }]),
  ];
}

/** The clusters with an executor, for `clusterKeys`. */
export const executorClusters = (cfg: ActionsConfig): Record<string, { keyFromEnv: string; nextKeyFromEnv?: string | undefined }> =>
  Object.fromEntries(Object.entries(cfg.clusters).flatMap(([name, c]) => (c.executor ? [[name, c.executor]] : [])));
