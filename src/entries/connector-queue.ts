import type { Redis } from "ioredis";
import type { Logger } from "pino";
import {
  CALL_TTL_MS,
  CALL_WAIT_MS,
  CONNECTOR_PATH,
  type ConnectorQuery,
  type ConnectorResult,
  maxRequestBytes,
  MAX_RESULT_BYTES,
  MAX_SLOTS,
  MAX_WEBHOOK_BYTES,
  type NoteRef,
  noteRefSchema,
  resultSchema,
} from "../connector/protocol.js";
import { REFUSAL_HEADER } from "../integrations/gitlab.js";
import { MemoryQueryStore, type QueryStore, RedisQueryStore } from "../query-store.js";
import { HttpError, readBody } from "./http.js";
import { createQueryQueue } from "./query-queue.js";

// Moose's side of the private network connectors (docs/design/027): /connectors/v1/ on the relay port, and the
// `fetch` that GitlabApi calls a GitLab behind a connector with.

/** `notRun` is Moose's own mark: the connector's results cannot carry it. */
type Stored = ConnectorResult & { notRun?: true };
export type ConnectorStore = QueryStore<ConnectorQuery, Stored>;

const RESULT_TICK_MS = 100;
/** How often the connectors' gauge is read: a connector may poll another Pod. */
const UP_EVERY_MS = 15_000;
/**
 * A result is up to 16 MB, more than the shared client's 500 ms allows: four at once took up to 505 ms to read from a
 * local Redis. Its own connection also keeps them from delaying dedupe and locks.
 */
const REDIS_TIMEOUT_MS = 3_000;
/** When a call that was not sent may be tried again. */
const RETRY_AFTER_SEC = 30;
const OUTCOMES = ["ok", "rejected", "not_sent", "unsure"] as const;

export interface ConnectorsOptions {
  /** Each connector's keys: the current one and, during a rotation, the next. */
  keys: Readonly<Record<string, readonly string[]>>;
  redis?: Redis | undefined;
  store?: ConnectorStore;
  /** A webhook the connector relayed; false when its project is not one of `gitlab.projects`. */
  webhook?: { connector: string; store: (ref: NoteRef) => Promise<boolean> };
  pollWaitSec: number;
  isDraining: () => boolean;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** Tests only. */
  waitMs?: number;
}

export function createConnectors(o: ConnectorsOptions) {
  const redis = o.store ? undefined : o.redis?.duplicate({ commandTimeout: REDIS_TIMEOUT_MS });
  // The store logs what fails; without a listener ioredis prints every reconnect.
  redis?.on("error", () => {});
  const store =
    o.store ?? (redis ? new RedisQueryStore<ConnectorQuery, Stored>(redis, o.log, { prefix: "connector", op: "connector", what: "connector" }) : new MemoryQueryStore<ConnectorQuery, Stored>());
  const names = Object.keys(o.keys);
  const up = new Map(names.map((n) => [n, false]));
  const counts = new Map(names.map((n) => [n, Object.fromEntries(OUTCOMES.map((k) => [k, 0])) as Record<(typeof OUTCOMES)[number], number>]));
  const refresh = async () => {
    for (const name of names) up.set(name, await store.up(name).catch(() => false));
  };
  const timer = setInterval(() => void refresh(), UP_EVERY_MS).unref();

  const queue = createQueryQueue<ConnectorQuery, Stored>({
    prefix: CONNECTOR_PATH,
    who: "connector",
    keys: o.keys,
    store,
    maxSlots: MAX_SLOTS,
    maxResultBytes: MAX_RESULT_BYTES,
    // One connector's slots, so a lone one is never refused; each result is held in several copies.
    maxUploads: MAX_SLOTS,
    tooLate: { status: 429, retryAfterSec: RETRY_AFTER_SEC, body: "", notRun: true },
    pollWaitSec: o.pollWaitSec,
    isDraining: o.isDraining,
    log: o.log,
    onPoll: (name) => up.set(name, true),
    parseResult(body) {
      const parsed = resultSchema.safeParse(body);
      if (!parsed.success) throw new HttpError(400, "bad_result", "not a result");
      return parsed.data;
    },
    posts: {
      "/webhook": async (name, req) => {
        const parsed = noteRefSchema.safeParse(await readBody(req, MAX_WEBHOOK_BYTES, 413));
        if (!parsed.success) throw new HttpError(400, "bad_request", "expected {project, iid, noteId}");
        // Only the connector `gitlab.via` names speaks for that GitLab.
        if (name !== o.webhook?.connector) throw new HttpError(403, "not_this_connector", "gitlab.via does not name this connector");
        if (!(await o.webhook.store(parsed.data))) throw new HttpError(403, "unknown_project", "the project is not one of gitlab.projects");
        return { ok: true };
      },
    },
  });

  /**
   * `fetch` for a GitlabApi whose baseUrl only `connector` reaches. It tells a call that was not sent (429) from one
   * that may have been (a thrown error), which the reply outbox treats differently (docs/design/027 §5). The request's
   * headers go nowhere. `as`: the connector's account for its calls; absent, the one that comments.
   */
  function fetchVia(connector: string, baseUrl: string, as?: "publish"): typeof fetch {
    const api = `${baseUrl}/api/v4`;
    const count = (outcome: (typeof OUTCOMES)[number]) => void counts.get(connector)![outcome]++;
    return async (input, init) => {
      const url = String(input);
      if (!url.startsWith(`${api}/`)) throw new Error("not a call to this GitLab's API");
      const rest = url.slice(api.length);
      const at = rest.indexOf("?");
      const method = (init?.method ?? "GET") as ConnectorQuery["method"];
      const body = typeof init?.body === "string" ? init.body : undefined;
      const notSent = () => {
        count("not_sent");
        return new Response(null, { status: 429, headers: { "retry-after": String(RETRY_AFTER_SEC) } });
      };
      const to = { method, path: at < 0 ? rest : rest.slice(0, at), ...(as && { as }) };
      const size = body === undefined ? 0 : Buffer.byteLength(body);
      if (size > maxRequestBytes(to)) {
        count("rejected");
        return new Response(null, { status: 422, headers: { [REFUSAL_HEADER]: `the request is ${size} bytes; at most ${maxRequestBytes(to)} go through the private network connector` } });
      }
      const query: ConnectorQuery = { ...to, search: at < 0 ? "" : rest.slice(at + 1), ...(body !== undefined && { body: JSON.parse(body) as unknown }) };
      try {
        if (!(await store.up(connector))) return notSent();
      } catch {
        return notSent();
      }
      const until = Date.now() + (o.waitMs ?? CALL_WAIT_MS);
      let id: string | undefined;
      try {
        id = await store.submit(connector, query, CALL_TTL_MS);
      } catch (err) {
        // The store may have queued it and lost the answer: a write is then "maybe sent".
        if (method === "GET") return notSent();
        count("unsure");
        throw err;
      }
      if (id === undefined) return notSent();
      for (;;) {
        // Read once more at the deadline: forgetting drops a result that has just arrived.
        const last = Date.now() >= until || !!init?.signal?.aborted;
        const result = await store.result(connector, id).catch(() => undefined);
        if (result) {
          await store.forget(connector, id).catch(() => {});
          count(result.notRun ? "not_sent" : result.status < 400 ? "ok" : "rejected");
          const headers = {
            ...(result.nextPage !== undefined && { "x-next-page": result.nextPage }),
            ...(result.retryAfterSec !== undefined && { "retry-after": String(result.retryAfterSec) }),
            // A header takes no other characters.
            ...(result.status >= 400 && result.body && { [REFUSAL_HEADER]: `the private network connector refused it: ${result.body.slice(0, 300).replace(/[^\x20-\x7e]/g, "?")}` }),
          };
          return new Response(result.body || null, { status: result.status, headers });
        }
        if (last) break;
        await new Promise((r) => setTimeout(r, RESULT_TICK_MS));
      }
      if (await store.forget(connector, id).catch(() => false)) return notSent();
      count("unsure");
      throw new Error("the connector did not answer in time");
    };
  }

  return {
    route: queue.route,
    fetchVia,
    stop: () => clearInterval(timer),
    /** After the drain: calls under way need the store until then. */
    close: () => redis?.disconnect(),
    /** Prometheus lines for GET /metrics. */
    render: (): string[] => [
      "# HELP moose_connector_up 1 while the connector has polled within the last minute.",
      "# TYPE moose_connector_up gauge",
      ...names.map((n) => `moose_connector_up{connector="${n}"} ${up.get(n) ? 1 : 0}`),
      "# HELP moose_connector_calls_total Calls made through a connector, by outcome.",
      "# TYPE moose_connector_calls_total counter",
      ...names.flatMap((n) => OUTCOMES.map((k) => `moose_connector_calls_total{connector="${n}",outcome="${k}"} ${counts.get(n)![k]}`)),
    ],
  };
}
