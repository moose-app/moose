import { z } from "zod";

// Wire contract of POST /internal/v1/admissions (docs/design/013). Unknown fields are ignored, so adding one needs no `v` bump.

const micros = z.number().int();
const text256 = z.string().max(256);

export const Verdict = z.enum(["admit", "suppress", "annotate"]);
export type Verdict = z.infer<typeof Verdict>;

export const Reason = z.enum([
  "none",
  "flapping",
  "collection_down",
  "duplicate",
  "known_case",
  "deferred",
  "model",
  "busy",
  "degraded",
  "out_of_scope",
  "released",
  "disabled",
]);
export type Reason = z.infer<typeof Reason>;

export const Source = z.enum(["cache", "case", "check", "model", "policy", "default"]);
export type Source = z.infer<typeof Source>;

const group = z.object({
  group_key: z.string().min(1),
  labels: z
    .record(text256, text256)
    .refine((l) => Object.keys(l).length <= 100, "at most 100 labels"),
  value: z.number().nullable(),
  firing_started_at: micros.nullable(),
});

export const AdmissionRequest = z.object({
  v: z.literal(1),
  deadline_ms: z.number().int().positive(),
  mode: z.enum(["shadow", "enforce"]),
  org: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  alert: z.object({
    id: z.string().min(1),
    name: z.string(),
    folder_id: z.string(),
    priority: z.number().int().nullable(),
    updated_at: z.string().nullable(),
    frequency_sec: z.number().int(),
    query_type: z.string(),
    threshold: z.object({ operator: z.string(), value: z.number() }).optional(),
  }),
  evaluation: z.object({ end_time: micros, scheduler_trace_id: z.string() }),
  groups: z
    .array(group)
    .min(1)
    .max(500)
    .refine((g) => new Set(g.map((x) => x.group_key)).size === g.length, "group_key must be unique"),
  destinations: z.array(z.string()),
});
export type AdmissionRequest = z.infer<typeof AdmissionRequest>;

const result = z.object({
  group_key: z.string(),
  id: z.string().regex(/^adm_[0-9a-f]{32}$/),
  verdict: Verdict,
  reason: Reason,
  note: z.string().max(300).optional(),
  source: Source,
});

export const AdmissionResponse = z.object({
  v: z.literal(1),
  results: z.array(result),
});
export type AdmissionResponse = z.infer<typeof AdmissionResponse>;
