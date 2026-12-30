import { z } from "zod";

// What Moose reads of the engine's result (review_output.schema.json of the headless engine, major version 1). The text
// in it is a model's, over a diff anyone may have written.

const finding = z.object({
  relevant_file: z.string(),
  issue_header: z.string(),
  issue_content: z.string(),
  start_line: z.number().int(),
  end_line: z.number().int(),
  // Fields the model may leave out, or write wrongly.
  confidence: z.coerce.number().min(0).max(10).optional().catch(undefined),
  existing_code: z.string().nullish().catch(undefined),
  improved_code: z.string().nullish().catch(undefined),
});
export type EngineFinding = z.infer<typeof finding>;

export const engineOutputSchema = z.object({
  schema_version: z.string().regex(/^1\./),
  status: z.enum(["ok", "skipped", "error"]),
  reviewed_commit: z.string().nullish(),
  review: z.object({ key_issues_to_review: z.array(finding) }).nullish(),
  coverage: z
    .object({ failed_chunks: z.number(), files_not_reviewed: z.array(z.string()), files_partially_reviewed: z.array(z.string()) })
    .nullish(),
  error: z.object({ type: z.string() }).nullish(),
  warnings: z.array(z.string()).default([]),
});
export type EngineOutput = z.infer<typeof engineOutputSchema>;

/** Of `--command ask` (docs/design/030 §3): `review` is null, and cost and duration are logged. */
export const commandOutputSchema = engineOutputSchema.extend({
  command: z.string().nullish(),
  answer: z.string().nullish(),
  skip_reason: z.string().nullish(),
  cost: z.object({ usd: z.number().nullish() }).nullish().catch(undefined),
  duration_sec: z.number().nullish().catch(undefined),
  // Null where the engine does not explore; "ok" when what it found reached the answer's prompt.
  exploration: z.object({ outcome: z.string() }).nullish().catch(undefined),
});
export type CommandOutput = z.infer<typeof commandOutputSchema>;

/** A slice may cut a surrogate pair, and PostgreSQL refuses a lone half. */
export const wellFormed = (s: string): string => s.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");

/** The model wrote findings the engine could not read: an empty list is then no verdict, and silence no fix. */
export const findingsDropped = (o: EngineOutput): boolean => o.warnings.includes("invalid_findings_dropped");
