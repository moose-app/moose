import { z } from "zod";

// Production actions (docs/actions.md): where one may be proposed. No cluster listed: the feature is off.

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const namespace = z
  .string()
  .max(63)
  .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "a namespace name");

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
    // Checks a restart's rollout, Pods and alert rule, and says so in the thread.
    verify: z
      .strictObject({
        enabled: z.boolean().default(false),
        // The first check's delay after the executor's result (a failed rollout is checked at once), and the second's.
        settleMinutes: z.number().int().min(1).max(25).default(10),
        recheckMinutes: z.number().int().min(10).max(240).default(30),
      })
      .refine((v) => v.recheckMinutes > v.settleMinutes, "recheckMinutes must be more than settleMinutes")
      .prefault({}),
  })
  .prefault({});

export type ActionsConfig = z.infer<typeof actionsSchema>;

export function actionsIssues(cfg: {
  actions: ActionsConfig;
  database?: unknown;
  catalog: { path?: string | undefined };
  routes: Record<string, { actions?: Record<string, unknown> | undefined }>;
}): { path: string[]; message: string }[] {
  if (!Object.keys(cfg.actions.clusters).length) {
    // Without a cluster there is nothing to restart, and the entry would be ignored.
    return Object.entries(cfg.routes)
      .filter(([, r]) => r.actions && Object.hasOwn(r.actions, "restart_deployment"))
      .map(([name]) => ({ path: ["routes", name, "actions", "restart_deployment"], message: "needs actions.clusters" }));
  }
  return [
    ...(cfg.database ? [] : [{ path: ["actions"], message: "needs database: proposals and approvals are kept there" }]),
    ...(cfg.catalog.path ? [] : [{ path: ["actions"], message: "needs catalog.path: approvers are a service's owners and on-call" }]),
  ];
}

/** The clusters with an executor, for `clusterKeys`. */
export const executorClusters = (cfg: ActionsConfig): Record<string, { keyFromEnv: string; nextKeyFromEnv?: string | undefined }> =>
  Object.fromEntries(Object.entries(cfg.clusters).flatMap(([name, c]) => (c.executor ? [[name, c.executor]] : [])));
