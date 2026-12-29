import { z } from "zod";

// The private network connectors that may connect (docs/design/027). Strict keys: a typo must fail at startup.

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

export const connectorsSchema = z
  .record(z.string().regex(NAME), z.strictObject({ keyFromEnv: z.string().regex(ENV_NAME), nextKeyFromEnv: z.string().regex(ENV_NAME).optional() }))
  .default({});

export function connectorsIssues(cfg: {
  connectors: Record<string, unknown>;
  gitlab?: { via?: string | undefined } | undefined;
  codeChanges?: unknown;
}): { path: string[]; message: string }[] {
  const via = cfg.gitlab?.via;
  if (via === undefined) return [];
  const issues: { path: string[]; message: string }[] = [];
  if (!Object.hasOwn(cfg.connectors, via)) issues.push({ path: ["gitlab", "via"], message: `"${via}" is not in connectors` });
  // The connector has no call that publishes.
  if (cfg.codeChanges) issues.push({ path: ["codeChanges"], message: "is not available with gitlab.via yet (docs/design/027 phase 3)" });
  return issues;
}
