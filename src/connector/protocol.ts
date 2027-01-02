import { z } from "zod";

// What Moose and its private network connector say to each other (docs/design/027 §4). Both import it.

export const CONNECTOR_PATH = "/connectors/v1";
/** Queries one connector works on at once. */
export const MAX_SLOTS = 4;
/** One call, end to end: under GitlabApi's 10 s, with room to forget the query before the store drops it. */
export const CALL_TTL_MS = 10_000;
export const CALL_WAIT_MS = 9_500;
export const MAX_REQUEST_BYTES = 512 * 1024;
/** Of a commit alone: whole files in base64, so about 6 MB of them. */
export const MAX_COMMIT_BYTES = 8 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** Of a job's log, its end. */
export const MAX_TRACE_BYTES = 2 * 1024 * 1024;
/** A result's JSON, escapes included. */
export const MAX_RESULT_BYTES = 16 * 1024 * 1024;
export const MAX_WEBHOOK_BYTES = 1024;

export const querySchema = z.strictObject({
  method: z.enum(["GET", "POST", "PUT"]),
  /** Under /api/v4. */
  path: z.string().max(4096),
  search: z.string().max(4096),
  body: z.unknown().optional(),
  /** The account to make the call with: absent, the one that comments. A connector before phase 3 refuses the field. */
  as: z.literal("publish").optional(),
});
export type ConnectorQuery = z.infer<typeof querySchema>;

export const maxRequestBytes = (q: Pick<ConnectorQuery, "as" | "method" | "path">) =>
  q.as === "publish" && q.method === "POST" && q.path.endsWith("/repository/commits") ? MAX_COMMIT_BYTES : MAX_REQUEST_BYTES;

export const pollReplySchema = z.object({
  queries: z.array(z.object({ id: z.uuid(), query: z.unknown(), timeoutMs: z.number().int().min(1).max(CALL_TTL_MS) })).max(MAX_SLOTS),
});

export const resultSchema = z.strictObject({
  status: z.number().int().min(200).max(599),
  nextPage: z
    .string()
    .regex(/^\d{0,9}$/)
    .optional(),
  retryAfterSec: z.number().int().min(0).max(86_400).optional(),
  /** Of an error, empty; or why the connector itself refused a call of the publishing account. */
  body: z.string(),
});
export type ConnectorResult = z.infer<typeof resultSchema>;

/** All that leaves the private network of a webhook. */
export const noteRefSchema = z.strictObject({
  project: z.string().min(1).max(512),
  iid: z.number().int().positive(),
  noteId: z.number().int().positive(),
});
export type NoteRef = z.infer<typeof noteRefSchema>;
