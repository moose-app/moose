import { z } from "zod";

// What happens in a session, written down (docs/design/033-session-log.md): messages, results of runs and jobs, steps
// of actions. Needs `database`; of Slack and alerts, only what goes through the inbox is written.
export const sessionLogSchema = z
  .object({
    enabled: z.boolean().default(false),
    // Of each agent run, every model message and tool result. `record`: written, and compared at its end with what was
    // sent. `resume`: a run whose Pod is lost also goes on from them in another.
    runs: z.enum(["off", "record", "resume"]).default("off"),
    // Alert triage's state in PostgreSQL (§10 step 4). Needs `runs` and `inbox.triage`. Not to be switched on yet.
    triage: z.boolean().default(false),
  })
  .refine((c) => c.enabled || c.runs === "off", { path: ["runs"], message: "needs sessionLog.enabled" })
  .refine((c) => !c.triage || (c.enabled && c.runs !== "off"), { path: ["triage"], message: "needs sessionLog.enabled and sessionLog.runs record or resume" })
  .prefault({});
