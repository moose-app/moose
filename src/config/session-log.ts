import { z } from "zod";

// What happens in a session, written down (docs/design/033-session-log.md): messages, results of runs and jobs, steps
// of actions. Needs `database`; of Slack and alerts, only what goes through the inbox is written.
export const sessionLogSchema = z.object({ enabled: z.boolean().default(false) }).prefault({});
