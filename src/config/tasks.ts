import { z } from "zod";
import { keyReader } from "./job-queue.js";

// The callers of the task API (/api/v1/, docs/api/tasks.openapi.yaml). Strict keys: a typo must fail at startup.

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CALLER_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

export const tasksApiSchema = z
  .strictObject({
    callers: z.record(z.string().regex(CALLER_NAME), z.strictObject({ keyFromEnv: z.string().regex(ENV_NAME), nextKeyFromEnv: z.string().regex(ENV_NAME).optional() })).default({}),
  })
  .prefault({});

/** Each caller's keys: the current one, then the next one when its env var is set. */
export function tasksApiKeys(env: NodeJS.ProcessEnv, callers: z.infer<typeof tasksApiSchema>["callers"], others: (string | undefined)[]): Record<string, string[]> {
  const read = keyReader(env, "tasksApi.callers", others);
  return Object.fromEntries(
    Object.entries(callers).map(([name, c]) => [name, [read(name, c.keyFromEnv), ...(c.nextKeyFromEnv && env[c.nextKeyFromEnv] ? [read(name, c.nextKeyFromEnv)] : [])]]),
  );
}
