import { z } from "zod";

const seconds = (max: number) => z.number().int().positive().max(max);

/** Coding tasks: which harness runs them, and its limits (docs/design/021). Strict: a misspelt limit must not be dropped. */
export const codingSchema = z
  .object({
    harness: z.enum(["pi"]).default("pi"),
    // The deployer installs the harness; a name is looked up in the task's PATH.
    pi: z
      .object({
        command: z
          .string()
          .regex(/^(?:\/.+|[^/]+)$/, "a name or an absolute path")
          .default("pi"),
      })
      .strict()
      .prefault({}),
    limits: z
      .object({
        wallClockSec: seconds(86_400).default(1800),
        maxTurns: z.number().int().positive().default(100),
        // Input (cached or not) plus output, over all of a task's replies.
        maxTokens: z
          .number()
          .int()
          .positive()
          .max(2 ** 31 - 1)
          .default(10_000_000),
        // Needs the model's price.
        maxCostUsd: z.number().positive().optional(),
        // One tool call of the harness.
        commandTimeoutSec: seconds(86_400).default(300),
        maxPatchBytes: z
          .number()
          .int()
          .positive()
          .max(2 ** 31 - 1)
          .default(5_000_000),
        killGraceSec: seconds(60).default(5),
      })
      .strict()
      .prefault({})
      .refine((l) => l.commandTimeoutSec < l.wallClockSec, { path: ["commandTimeoutSec"], message: "must be below wallClockSec" }),
  })
  .strict();

export type CodingConfig = z.infer<typeof codingSchema>;
