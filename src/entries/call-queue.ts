import type { Logger } from "pino";
import { redact } from "../integrations/redact.js";
import { CALLS_PATH, type CodeQuery, type CodeResult, incompatible, issuesText, MAX_RESULT_BYTES, MAX_SLOTS, resultSchema } from "../investigate/protocol.js";
import type { QueryStore } from "../query-store.js";
import { HttpError, type Route } from "./http.js";
import { createQueryQueue } from "./query-queue.js";

// /runners/v1/calls/ on the relay port (docs/design/036 §4): what the investigation workspace's executor dials out to.

/** Fields that hold what somebody wrote. All others are ids, times, paths and versions, and a long path reads as random. */
const PROSE = new Set(["lines", "title", "message", "why", "uncertain"]);

/** Redacted again on this side: the executor may be an older version than this one. */
function redactStrings(v: unknown, prose = false): unknown {
  if (typeof v === "string") return redact(v, prose ? {} : { knownOnly: true }).text;
  if (Array.isArray(v)) return v.map((x) => redactStrings(x, prose));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactStrings(x, PROSE.has(k))]));
  return v;
}

export interface CallQueueOptions {
  /** Each executor's keys: the current one and, during a rotation, the next. */
  keys: Readonly<Record<string, readonly string[]>>;
  store: QueryStore<CodeQuery, CodeResult>;
  pollWaitSec: number;
  isDraining: () => boolean;
  log: Pick<Logger, "warn" | "error">;
  onPoll?: (name: string) => void;
}

export function createCallQueue(o: CallQueueOptions): { route: Route } {
  return createQueryQueue<CodeQuery, CodeResult>({
    ...o,
    prefix: CALLS_PATH,
    who: "executor",
    maxSlots: MAX_SLOTS,
    maxResultBytes: MAX_RESULT_BYTES,
    maxUploads: MAX_SLOTS,
    checkPoll: incompatible,
    parseResult(body) {
      const parsed = resultSchema.safeParse(body);
      if (!parsed.success) throw new HttpError(400, "bad_result", issuesText(parsed.error));
      return redactStrings(parsed.data) as CodeResult;
    },
  });
}
