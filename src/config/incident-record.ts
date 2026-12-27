import { z } from "zod";

/** Incident write-ups in Slack (needs `database`, `outbox.confluence` and `onyx`). */
export const incidentRecordSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    // Where a confirmed record's page goes; the space must be in outbox.confluence.allowedSpaces.
    confluence: z.strictObject({ space: z.string().min(1), parent: z.string().min(1) }).optional(),
  })
  .prefault({});
