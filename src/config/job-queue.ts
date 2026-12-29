import { z } from "zod";
import { jobKindSchema } from "../job-queue/protocol.js";
import { JOB_HOSTS } from "../store/jobs.js";

// The runners of the job queue (docs/design/019 §2). Strict keys: a typo must fail at startup.

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RUNNER_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
/** As for peer keys: a short, guessable key is refused at startup. */
const KEY_MIN_CHARS = 32;

export const jobQueueSchema = z
  .strictObject({
    runners: z
      .record(
        z.string().regex(RUNNER_NAME),
        z.strictObject({
          keyFromEnv: z.string().regex(ENV_NAME),
          nextKeyFromEnv: z.string().regex(ENV_NAME).optional(),
          // The kinds of job this key may claim.
          kinds: z.array(jobKindSchema).min(1),
          // The code hosts whose jobs it may claim; absent: all. Not a schema default: gitlab.via asks for it.
          hosts: z.array(z.enum(JOB_HOSTS)).min(1).optional(),
        }),
      )
      .default({}),
  })
  .prefault({});

type Runners = z.infer<typeof jobQueueSchema>["runners"];

/** Reads one caller's key from `env`; a key is long, and no other caller's or one of `others`. */
export function keyReader(env: NodeJS.ProcessEnv, section: string, others: (string | undefined)[]) {
  const seen = new Set(others.filter((k) => !!k));
  return (caller: string, name: string): string => {
    const key = env[name];
    if (!key) throw new Error(`${section}.${caller}: missing required env var ${name}`);
    if (key.length < KEY_MIN_CHARS) throw new Error(`${section}.${caller}: the key in ${name} must be at least ${KEY_MIN_CHARS} characters`);
    if (seen.has(key)) throw new Error(`${section}.${caller}: the key in ${name} is also another runner's or another caller's; give each its own`);
    seen.add(key);
    return key;
  };
}

/**
 * Each runner's keys (the current one, then the next one when its env var is set), kinds and hosts. A key names one runner,
 * so it must differ from every other runner's and from `others`, the keys of the relay port's and the bot's callers.
 */
export function runnerAccess(env: NodeJS.ProcessEnv, runners: Runners, others: (string | undefined)[]) {
  const read = keyReader(env, "jobQueue.runners", others);
  return Object.fromEntries(
    Object.entries(runners).map(([name, r]) => [
      name,
      { keys: [read(name, r.keyFromEnv), ...(r.nextKeyFromEnv && env[r.nextKeyFromEnv] ? [read(name, r.nextKeyFromEnv)] : [])], kinds: r.kinds, hosts: r.hosts ?? [...JOB_HOSTS] },
    ]),
  );
}
