import { z } from "zod";
import type { RunSource } from "./index.js";

// The clusters whose read-only component may connect (docs/design/020-cluster-reader.md). Strict keys: a typo must
// fail at startup, not silently do nothing.

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CLUSTER_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
/** As for peer keys: a short, guessable key is refused at startup. */
const KEY_MIN_CHARS = 32;

export function clusterReadersSchema(sources: readonly RunSource[]) {
  return z
    .strictObject({
      // Run sources (as in agent.entries) whose runs get the k8s_read tool.
      entries: z.array(z.enum(sources)).default(["triage"]),
      clusters: z
        .record(
          z.string().regex(CLUSTER_NAME),
          z.strictObject({
            description: z.string().max(300).default(""), // what the model reads to pick a cluster
            keyFromEnv: z.string().regex(ENV_NAME),
            nextKeyFromEnv: z.string().regex(ENV_NAME).optional(),
          }),
        )
        .default({}),
    })
    .prefault({});
}

/**
 * Each cluster's keys (the current one, then the next one when its env var is set). A key names one cluster, so it
 * must differ from every other cluster's and from `others`, the keys of the bot's other callers.
 */
export function clusterKeys(
  env: NodeJS.ProcessEnv,
  clusters: Record<string, { keyFromEnv: string; nextKeyFromEnv?: string | undefined }>,
  others: (string | undefined)[],
  /** The config path, for errors. */
  at = "clusterReaders.clusters",
): Record<string, string[]> {
  const seen = new Set(others.filter((k) => !!k));
  const read = (cluster: string, name: string): string => {
    const key = env[name];
    if (!key) throw new Error(`${at}.${cluster}: missing required env var ${name}`);
    if (key.length < KEY_MIN_CHARS) throw new Error(`${at}.${cluster}: the key in ${name} must be at least ${KEY_MIN_CHARS} characters`);
    if (seen.has(key)) throw new Error(`${at}.${cluster}: the key in ${name} is also another cluster's or another caller's; give each its own`);
    seen.add(key);
    return key;
  };
  return Object.fromEntries(
    Object.entries(clusters).map(([name, c]) => [name, [read(name, c.keyFromEnv), ...(c.nextKeyFromEnv && env[c.nextKeyFromEnv] ? [read(name, c.nextKeyFromEnv)] : [])]]),
  );
}
