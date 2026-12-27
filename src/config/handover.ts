import { z } from "zod";

/** Task handover in Slack (needs `database`). */
export const handoverSchema = z.strictObject({ enabled: z.boolean().default(false) }).prefault({});
