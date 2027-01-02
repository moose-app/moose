import type { IncomingMessage } from "node:http";
import type { Logger } from "pino";
import { QueryStoreUnavailable, type QueryStore } from "../query-store.js";
import { DatabaseUnavailable } from "../db/tx.js";
import { header, HttpError, keyMatches, readBody, sendJson, type Route } from "./http.js";

// What a component dials out to on the relay port (docs/design/020-cluster-reader.md §4, docs/design/027 §4). The
// Bearer key names the component; no request can name another one.
//   POST {prefix}/poll {slots}     long poll: {queries: [{id, query, timeoutMs}]}, empty when none came
//   POST {prefix}/results/{id}     a result, once; 404 when nobody waits for it

const MAX_POLL_BYTES = 1024;
/** Polls at once per component and Pod: it holds one, two during its own rollout. */
const MAX_POLLS = 4;
const TICK_MS = 250;
/** Kept of a query's time for the way back; with less than that left after it, the query is not worth running. */
const DELIVERY_MS = 1_000;
const RESULT_PATH = /^\/results\/([0-9a-f-]{36})$/;

export interface QueryQueueOptions<Q, R> {
  /** e.g. /clusters/v1 */
  prefix: string;
  /** What the keys name, in messages and logs. */
  who: "cluster" | "connector" | "executor";
  /** Each component's keys: the current one and, during a rotation, the next. */
  keys: Readonly<Record<string, readonly string[]>>;
  store: QueryStore<Q, R>;
  /** Queries one poll may ask for. */
  maxSlots: number;
  maxResultBytes: number;
  /** Results being received at once per component and Pod; without it, any number. */
  maxUploads?: number;
  /** Stored for a query left too little time to run: its caller learns that it was not sent. */
  tooLate?: R;
  /** The result to store; throws HttpError for one that is not. */
  parseResult: (body: unknown) => R;
  /** Refuses a poll body that this Moose cannot serve (409 incompatible), before the component is counted as seen or a query is taken. */
  checkPoll?: (body: unknown) => string | undefined;
  /** Other POSTs under the prefix, by path: what each answers. */
  posts?: Readonly<Record<string, (name: string, req: IncomingMessage) => Promise<unknown>>>;
  /** The component polled this Pod. */
  onPoll?: (name: string) => void;
  pollWaitSec: number;
  isDraining: () => boolean;
  log: Pick<Logger, "warn" | "error">;
}

export function createQueryQueue<Q, R>(o: QueryQueueOptions<Q, R>): { route: Route } {
  const polls = new Map<string, number>();
  const uploads = new Map<string, number>();

  function authenticate(authorization: string | undefined): string | undefined {
    const given = /^bearer\s+(\S+)\s*$/i.exec(authorization ?? "")?.[1];
    let found: string | undefined;
    // Every key is compared, whichever matches.
    for (const [name, keys] of Object.entries(o.keys)) for (const key of keys) if (keyMatches(given, key)) found ??= name;
    return found;
  }

  const poll = async (cluster: string, body: unknown, closed: () => boolean): Promise<unknown> => {
    const why = o.checkPoll?.(body);
    if (why !== undefined) throw new HttpError(409, "incompatible", why);
    const slots = (body as { slots?: unknown } | null)?.slots;
    if (typeof slots !== "number" || !Number.isInteger(slots) || slots < 1 || slots > o.maxSlots) throw new HttpError(400, "bad_request", `slots must be an integer from 1 to ${o.maxSlots}`);
    const active = polls.get(cluster) ?? 0;
    if (active >= MAX_POLLS) throw new HttpError(429, "too_many_polls", `at most ${MAX_POLLS} polls at once per ${o.who}`);
    polls.set(cluster, active + 1);
    try {
      const until = Date.now() + o.pollWaitSec * 1000;
      await o.store.seen(cluster);
      o.onPoll?.(cluster);
      for (;;) {
        // Checked before each take: a query handed to a closed connection would be lost.
        if (closed()) return undefined;
        if (o.isDraining()) throw new HttpError(503, "shutting_down", "shutting down; ask again", 1);
        const queries: { id: string; query: unknown; timeoutMs: number }[] = [];
        while (queries.length < slots) {
          const t = await o.store.take(cluster);
          if (!t) break;
          if (t.leftMs > 2 * DELIVERY_MS) queries.push({ id: t.id, query: t.query, timeoutMs: t.leftMs - DELIVERY_MS });
          else if (o.tooLate !== undefined) await o.store.complete(cluster, t.id, o.tooLate);
        }
        if (queries.length || Date.now() >= until) return { queries };
        await new Promise((r) => setTimeout(r, TICK_MS));
      }
    } finally {
      polls.set(cluster, polls.get(cluster)! - 1);
    }
  };

  async function complete(name: string, id: string, req: IncomingMessage): Promise<void> {
    const active = uploads.get(name) ?? 0;
    if (active >= (o.maxUploads ?? Infinity)) {
      // Read and dropped, so that the sender gets the answer and not a closed connection.
      for await (const _ of req);
      throw new HttpError(429, "too_many_uploads", `at most ${o.maxUploads} results at once per ${o.who}`, 1);
    }
    uploads.set(name, active + 1);
    try {
      const result = o.parseResult(await readBody(req, o.maxResultBytes, 413));
      if (!(await o.store.complete(name, id, result))) throw new HttpError(404, "unknown_query", "nobody waits for this query");
    } finally {
      uploads.set(name, uploads.get(name)! - 1);
    }
  }

  const route: Route = async (req, res) => {
    let name: string | undefined;
    try {
      name = authenticate(header(req, "authorization"));
      if (!name) {
        // The body stays unread, so the connection cannot be used again.
        res.setHeader("connection", "close");
        throw new HttpError(401, "unauthorized", "missing or wrong Authorization: Bearer key");
      }
      const path = (req.url ?? "/").split("?")[0]!;
      const rest = path.startsWith(`${o.prefix}/`) ? path.slice(o.prefix.length) : "";
      const id = RESULT_PATH.exec(rest)?.[1];
      const post = o.posts?.[rest];
      if (rest !== "/poll" && !id && !post) throw new HttpError(404, "not_found", "not found");
      if (req.method !== "POST") throw new HttpError(405, "method_not_allowed", "use POST");
      if (post) return sendJson(res, await post(name, req));
      if (!id) {
        const reply = await poll(name, await readBody(req, MAX_POLL_BYTES, 413), () => res.destroyed);
        if (reply !== undefined) sendJson(res, reply);
        return;
      }
      await complete(name, id, req);
      sendJson(res, {});
    } catch (err) {
      if (res.destroyed) return;
      const e =
        err instanceof HttpError
          ? err
          : err instanceof QueryStoreUnavailable
            ? new HttpError(503, "store_unavailable", err.message, 5)
            : err instanceof DatabaseUnavailable
              ? new HttpError(503, "unavailable", "the database is unavailable; send again", 5)
              : new HttpError(500, "internal_error", "internal error");
      if (e.status === 500) o.log.error({ err, [o.who]: name }, `${o.who} queue request failed`);
      else if (name && e.status < 500 && e.status !== 404) o.log.warn({ [o.who]: name, code: e.code, error: e.message }, `${o.who} queue request refused`);
      if (e.retryAfterSec !== undefined) res.setHeader("retry-after", String(e.retryAfterSec));
      sendJson(res, { detail: { code: e.code, message: e.message } }, e.status);
    }
  };

  return { route };
}
