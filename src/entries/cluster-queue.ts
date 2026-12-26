import type { Logger } from "pino";
import { cleanResult, issuesText, MAX_SLOTS, resultSchema } from "../cluster-reader/schema.js";
import { ClusterStoreUnavailable, type ClusterStore } from "../cluster-reader/store.js";
import { header, HttpError, keyMatches, readBody, sendJson, type Route } from "./http.js";

// /clusters/v1/ on the relay port (docs/design/020-cluster-reader.md §4): what a cluster's reader dials out to. The
// Bearer key names the cluster; no request can name another one.
//   POST /clusters/v1/poll {slots}     long poll: {queries: [{id, query, timeoutMs}]}, empty when none came
//   POST /clusters/v1/results/{id}     a result, once; 404 when nobody waits for it

const MAX_POLL_BYTES = 1024;
/** A result is at most 64 KB of data; JSON escapes can take a log to several times its size. */
const MAX_RESULT_BODY_BYTES = 512 * 1024;
/** Polls at once per cluster and Pod: a reader holds one, two during its own rollout. */
const MAX_POLLS = 4;
const TICK_MS = 250;
/** Kept of a query's time for the way back; with less than that left after it, the query is not worth running. */
const DELIVERY_MS = 1_000;
const RESULT_PATH = /^\/clusters\/v1\/results\/([0-9a-f-]{36})$/;

export interface ClusterQueueOptions {
  /** Each cluster's keys: the current one and, during a rotation, the next. */
  keys: Readonly<Record<string, readonly string[]>>;
  store: ClusterStore;
  pollWaitSec: number;
  isDraining: () => boolean;
  log: Pick<Logger, "warn" | "error">;
}

export function createClusterQueue(o: ClusterQueueOptions): { route: Route } {
  const polls = new Map<string, number>();

  function authenticate(authorization: string | undefined): string | undefined {
    const given = /^bearer\s+(\S+)\s*$/i.exec(authorization ?? "")?.[1];
    let found: string | undefined;
    // Every key is compared, whichever matches.
    for (const [cluster, keys] of Object.entries(o.keys)) for (const key of keys) if (keyMatches(given, key)) found ??= cluster;
    return found;
  }

  const poll = async (cluster: string, body: unknown, closed: () => boolean): Promise<unknown> => {
    const slots = (body as { slots?: unknown } | null)?.slots;
    if (typeof slots !== "number" || !Number.isInteger(slots) || slots < 1 || slots > MAX_SLOTS) throw new HttpError(400, "bad_request", `slots must be an integer from 1 to ${MAX_SLOTS}`);
    const active = polls.get(cluster) ?? 0;
    if (active >= MAX_POLLS) throw new HttpError(429, "too_many_polls", `at most ${MAX_POLLS} polls at once per cluster`);
    polls.set(cluster, active + 1);
    try {
      const until = Date.now() + o.pollWaitSec * 1000;
      await o.store.seen(cluster);
      for (;;) {
        // Checked before each take: a query handed to a closed connection would be lost.
        if (closed()) return undefined;
        if (o.isDraining()) throw new HttpError(503, "shutting_down", "shutting down; ask again", 1);
        const queries: { id: string; query: unknown; timeoutMs: number }[] = [];
        while (queries.length < slots) {
          const t = await o.store.take(cluster);
          if (!t) break;
          if (t.leftMs > 2 * DELIVERY_MS) queries.push({ id: t.id, query: t.query, timeoutMs: t.leftMs - DELIVERY_MS });
        }
        if (queries.length || Date.now() >= until) return { queries };
        await new Promise((r) => setTimeout(r, TICK_MS));
      }
    } finally {
      polls.set(cluster, polls.get(cluster)! - 1);
    }
  };

  const route: Route = async (req, res) => {
    let cluster: string | undefined;
    try {
      cluster = authenticate(header(req, "authorization"));
      if (!cluster) {
        // The body stays unread, so the connection cannot be used again.
        res.setHeader("connection", "close");
        throw new HttpError(401, "unauthorized", "missing or wrong Authorization: Bearer key");
      }
      const path = (req.url ?? "/").split("?")[0]!;
      const id = RESULT_PATH.exec(path)?.[1];
      if (path !== "/clusters/v1/poll" && !id) throw new HttpError(404, "not_found", "not found");
      if (req.method !== "POST") throw new HttpError(405, "method_not_allowed", "use POST");
      if (!id) {
        const reply = await poll(cluster, await readBody(req, MAX_POLL_BYTES, 413), () => res.destroyed);
        if (reply !== undefined) sendJson(res, reply);
        return;
      }
      const parsed = resultSchema.safeParse(await readBody(req, MAX_RESULT_BODY_BYTES, 413));
      if (!parsed.success) throw new HttpError(400, "bad_result", issuesText(parsed.error));
      // Redacted and capped again: the reader may be an older version than this one.
      if (!(await o.store.complete(cluster, id, cleanResult(parsed.data)))) throw new HttpError(404, "unknown_query", "nobody waits for this query");
      sendJson(res, {});
    } catch (err) {
      if (res.destroyed) return;
      const e =
        err instanceof HttpError ? err
        : err instanceof ClusterStoreUnavailable ? new HttpError(503, "store_unavailable", err.message, 5)
        : new HttpError(500, "internal_error", "internal error");
      if (e.status === 500) o.log.error({ err, cluster }, "cluster queue request failed");
      else if (cluster && e.status < 500 && e.status !== 404) o.log.warn({ cluster, code: e.code, error: e.message }, "cluster queue request refused");
      if (e.retryAfterSec !== undefined) res.setHeader("retry-after", String(e.retryAfterSec));
      sendJson(res, { detail: { code: e.code, message: e.message } }, e.status);
    }
  };

  return { route };
}
