import type { Logger } from "pino";
import { cleanResult, issuesText, MAX_SLOTS, resultSchema } from "../cluster-reader/schema.js";
import type { ClusterStore } from "../cluster-reader/store.js";
import { HttpError, type Route } from "./http.js";
import { createQueryQueue } from "./query-queue.js";

// /clusters/v1/ on the relay port (docs/design/020-cluster-reader.md §4): what a cluster's reader dials out to.

/** A result is at most 64 KB of data; JSON escapes can take a log to several times its size. */
const MAX_RESULT_BODY_BYTES = 512 * 1024;

export interface ClusterQueueOptions {
  /** Each cluster's keys: the current one and, during a rotation, the next. */
  keys: Readonly<Record<string, readonly string[]>>;
  store: ClusterStore;
  pollWaitSec: number;
  isDraining: () => boolean;
  log: Pick<Logger, "warn" | "error">;
}

export function createClusterQueue(o: ClusterQueueOptions): { route: Route } {
  return createQueryQueue({
    ...o,
    prefix: "/clusters/v1",
    who: "cluster",
    maxSlots: MAX_SLOTS,
    maxResultBytes: MAX_RESULT_BODY_BYTES,
    parseResult(body) {
      const parsed = resultSchema.safeParse(body);
      if (!parsed.success) throw new HttpError(400, "bad_result", issuesText(parsed.error));
      // Redacted and capped again: the reader may be an older version than this one.
      return cleanResult(parsed.data);
    },
  });
}
