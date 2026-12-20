/** Secret ids/ARNs to read, comma-separated; unset or empty: no AWS Secrets Manager call. */
export const AWS_SECRET_IDS_ENV = "AWS_SECRETS_MANAGER_SECRET_IDS";
/** Region of the secrets only; AWS_REGION stays the SDK default for every other client (S3). */
export const AWS_SECRETS_REGION_ENV = "AWS_SECRETS_MANAGER_REGION";

/** The part of SecretsManagerClient this module uses; tests pass a fake. */
export interface SecretsManagerLike {
  send(command: unknown): Promise<unknown>;
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** What a load did, by env var name: keys taken from Secrets Manager and keys the process env already set. */
export interface LoadedSecrets {
  secretIds: string[];
  used: string[];
  shadowedByEnv: string[];
}

function secretIds(env: NodeJS.ProcessEnv): string[] {
  return (env[AWS_SECRET_IDS_ENV] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** A secret's SecretString is a JSON object of env var names to string values. */
export function parseSecretEnv(secretId: string, text: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`AWS Secrets Manager secret ${secretId}: SecretString is not valid JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`AWS Secrets Manager secret ${secretId}: SecretString must be a JSON object`);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!ENV_KEY.test(key)) throw new Error(`AWS Secrets Manager secret ${secretId}: "${key}" is not a valid env var name`);
    if (typeof value !== "string") throw new Error(`AWS Secrets Manager secret ${secretId}: "${key}" must be a string`);
    out[key] = value;
  }
  return out;
}

async function fetchSecret(client: SecretsManagerLike, id: string, command: (id: string) => unknown): Promise<Record<string, string>> {
  let out: { SecretString?: string };
  try {
    out = (await client.send(command(id))) as typeof out;
  } catch (err) {
    throw new Error(`AWS Secrets Manager secret ${id}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (out.SecretString === undefined) throw new Error(`AWS Secrets Manager secret ${id}: has no SecretString`);
  return parseSecretEnv(id, out.SecretString);
}

/**
 * Merge secret layers into env: later secrets override earlier ones; existing env vars (defined as non-undefined)
 * win over every secret.
 */
export function mergeSecretEnv(env: NodeJS.ProcessEnv, layers: Record<string, string>[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer)) {
      if (env[key] === undefined) out[key] = value;
    }
  }
  return out;
}

/**
 * Env with AWS Secrets Manager values merged in. No call when AWS_SECRETS_MANAGER_SECRET_IDS is unset; a failure to
 * read or parse a secret fails startup rather than silently running without credentials.
 */
export async function loadAwsSecretsEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: { client?: SecretsManagerLike; onLoaded?: (r: LoadedSecrets) => void } = {},
): Promise<NodeJS.ProcessEnv> {
  const ids = secretIds(env);
  if (!ids.length) return { ...env };
  // Loaded here, not at the top: the SDK is skipped (and its load time saved) whenever no secret is configured.
  const sdk = await import("@aws-sdk/client-secrets-manager");
  // Bounded: a blocked egress must fail startup in under a minute (3 attempts), not hang it.
  const client =
    opts.client ??
    (new sdk.SecretsManagerClient({
      ...(env[AWS_SECRETS_REGION_ENV] && { region: env[AWS_SECRETS_REGION_ENV] }),
      requestHandler: { connectionTimeout: 5_000, requestTimeout: 10_000 },
    }) as unknown as SecretsManagerLike);
  const layers = await Promise.all(ids.map((id) => fetchSecret(client, id, (SecretId) => new sdk.GetSecretValueCommand({ SecretId }))));
  const merged = mergeSecretEnv(env, layers);
  const keys = new Set(layers.flatMap((l) => Object.keys(l)));
  // Names only, never values.
  opts.onLoaded?.({ secretIds: ids, used: [...keys].filter((k) => env[k] === undefined).sort(), shadowedByEnv: [...keys].filter((k) => env[k] !== undefined).sort() });
  return merged;
}
