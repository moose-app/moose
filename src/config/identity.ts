import { z } from "zod";

/** Identity binding (needs `database`). */
export const identitySchema = z
  .object({
    // Slack user ids that may bind any account to an email, and unlink any.
    admins: z.array(z.string().regex(/^[UW][A-Z0-9]{2,}$/, "a Slack user id (U…)")).default([]),
    // Company email domains: an email of another domain links nothing. Empty: any.
    emailDomains: z.array(z.string().min(1)).default([]),
  })
  .strict()
  .prefault({});
