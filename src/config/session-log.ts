import { z } from "zod";

// What happens in a session, written down (docs/design/033-session-log.md): messages, results of runs and jobs, steps
// of actions. Needs `database`; of Slack and alerts, only what goes through the inbox is written.
export const sessionLogSchema = z
  .object({
    enabled: z.boolean().default(false),
    // Of each agent run, every model message and tool result. `record`: written, and compared at its end with what was
    // sent. `resume`: a run whose Pod is lost also goes on from them in another.
    runs: z.enum(["off", "record", "resume"]).default("off"),
    // Env var with the key that encrypts the messages as they were sent, which may hold secrets. Needed unless `runs` is
    // off. With a new key, runs under way start again.
    keyFromEnv: z.string().min(1).default("SESSION_LOG_KEY"),
    // Alert triage's state in PostgreSQL (§10 step 4). Needs `runs` and `inbox.triage`. Not to be switched on yet.
    triage: z.boolean().default(false),
  })
  .refine((c) => c.enabled || c.runs === "off", { path: ["runs"], message: "needs sessionLog.enabled" })
  .refine((c) => !c.triage || (c.enabled && c.runs !== "off"), { path: ["triage"], message: "needs sessionLog.enabled and sessionLog.runs record or resume" })
  .prefault({});

const KEY_MIN_CHARS = 32;

export function sessionLogKey(env: NodeJS.ProcessEnv, c: z.output<typeof sessionLogSchema>): string | undefined {
  if (c.runs === "off") return undefined;
  const key = env[c.keyFromEnv];
  if (!key) throw new Error(`sessionLog.runs: missing required env var ${c.keyFromEnv}`);
  if (key.length < KEY_MIN_CHARS) throw new Error(`sessionLog.runs: the key in ${c.keyFromEnv} must be at least ${KEY_MIN_CHARS} characters`);
  return key;
}
