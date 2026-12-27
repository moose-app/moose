import { z } from "zod";

// The event inbox's worker (docs/design/019 §1). Used only with `database`.
export const inboxSchema = z
  .object({
    // The merge window: a session's messages within it are one run. An event starts about settleMs + 200 ms after it
    // is stored, so keep it well under the 2 s target.
    settleMs: z.number().int().min(0).max(60_000).default(1500),
    // Sessions worked at once per Pod.
    concurrency: z.number().int().min(1).max(100).default(4),
  })
  .prefault({});

export type InboxConfig = z.infer<typeof inboxSchema>;
