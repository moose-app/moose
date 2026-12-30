import { z } from "zod";

// Reason and Source may gain values within v1 (callers treat them as strings); Verdict is closed, a new value needs v 2.
// Wire contract of POST /internal/v1/admissions (docs/design/013). Unknown fields are ignored, so adding one needs no `v` bump.

const micros = z.number().int();
// The caller truncates to 256 Unicode chars; 512 UTF-16 code units (what .max counts) always admits those.
const text512 = z.string().max(512);

export const Verdict = z.enum(["admit", "suppress", "annotate"]);
export type Verdict = z.infer<typeof Verdict>;

export const Reason = z.enum([
  "none",
  "flapping",
  "collection_down",
  "duplicate",
  "recovered",
  "known_case",
  "deferred",
  "model",
  "busy",
  "degraded",
  "out_of_scope",
  "released",
  "disabled",
  "recently_sent",
]);
export type Reason = z.infer<typeof Reason>;

export const Source = z.enum(["cache", "case", "check", "model", "policy", "holdout", "default"]);
export type Source = z.infer<typeof Source>;

const unique = (xs: { group_key: string }[]) => new Set(xs.map((x) => x.group_key)).size === xs.length;

const threshold = z.object({ operator: z.string(), value: z.number() });

const group = z.object({
  group_key: z.string(),
  labels: z
    .record(text512, text512)
    .refine((l) => Object.keys(l).length <= 100, "at most 100 labels"),
  value: z.number().nullable(),
  firing_started_at: micros.nullable(),
  escalated: z.boolean().default(false),
  // Multi-group alerts only: the level this group fired on.
  threshold: threshold.optional(),
});

export const AdmissionRequest = z.object({
  v: z.literal(1),
  deadline_ms: z.number().int().positive(),
  mode: z.enum(["shadow", "enforce"]),
  org: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  alert: z.object({
    id: z.string().min(1),
    name: z.string(),
    description: z.string().max(2000).optional(),
    promql: z.string().max(4000).optional(),
    folder_id: z.string(),
    priority: z.number().int().nullable(),
    updated_at: z.string().nullable(),
    frequency_sec: z.number().int(),
    silence_sec: z.number().int().nonnegative().default(0),
    query_type: z.string(),
    threshold: threshold.optional(),
  }),
  evaluation: z.object({ end_time: micros, scheduler_trace_id: z.string() }),
  groups: z.array(group).min(1).max(500).refine(unique, "group_key must be unique"),
  destinations: z.array(z.string()),
});
export type AdmissionRequest = z.infer<typeof AdmissionRequest>;

// Who the service catalog says owns the group's alert (§11). `basis` may gain values: alert, runtime, not_found, conflict.
const route = z.object({ team: z.string(), channel: z.string(), basis: z.string() });
export type Route = z.infer<typeof route>;

const result = z.object({
  group_key: z.string(),
  id: z.string().regex(/^adm_[0-9a-f]{32}$/),
  verdict: Verdict,
  reason: Reason,
  note: z.string().max(300).optional(),
  source: Source,
  route: route.optional(),
});

export const AdmissionResponse = z.object({
  v: z.literal(1),
  results: z.array(result).max(500).refine(unique, "group_key must be unique"),
});
export type AdmissionResponse = z.infer<typeof AdmissionResponse>;
