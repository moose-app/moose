import type { Logger } from "pino";
import { resultSchema, versionSchema } from "../action-executor/protocol.js";
import type { ActionService } from "../actions/service.js";
import { DatabaseUnavailable } from "../db/tx.js";
import { header, HttpError, keyMatches, readBody, sendJson, type Route } from "./http.js";

// /executors/v1/ on the relay port (docs/actions.md): what a cluster's action executor dials out to. The Bearer key
// names the cluster; no request can name another one.
//   POST /executors/v1/claim          {action} or {action: null}; claimed once, never handed out again
//   POST /executors/v1/versions       {inspect}: proposals whose Deployment version is not recorded
//   POST /executors/v1/versions/{id}  {version}; 404 when it is not asked for
//   POST /executors/v1/results/{id}   {outcome, detail?}; 404 when this cluster is not running it

const MAX_BODY_BYTES = 8 * 1024;
const ID_PATH = /^\/executors\/v1\/(results|versions)\/([0-9a-f-]{36})$/;

export interface ActionQueueOptions {
  /** Each cluster's keys: the current one and, during a rotation, the next. */
  keys: Readonly<Record<string, readonly string[]>>;
  actions: Pick<ActionService, "claim" | "finish" | "inspect" | "recordVersion">;
  isDraining: () => boolean;
  log: Pick<Logger, "warn" | "error">;
}

export function createActionQueue(o: ActionQueueOptions): { route: Route } {
  function authenticate(authorization: string | undefined): string | undefined {
    const given = /^bearer\s+(\S+)\s*$/i.exec(authorization ?? "")?.[1];
    let found: string | undefined;
    // Every key is compared, whichever matches.
    for (const [cluster, keys] of Object.entries(o.keys)) for (const key of keys) if (keyMatches(given, key)) found ??= cluster;
    return found;
  }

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
      const [, kind, id] = ID_PATH.exec(path) ?? [];
      if (path !== "/executors/v1/claim" && path !== "/executors/v1/versions" && !id) throw new HttpError(404, "not_found", "not found");
      if (req.method !== "POST") throw new HttpError(405, "method_not_allowed", "use POST");
      const body = await readBody(req, MAX_BODY_BYTES, 413);
      // The name an action is claimed under: its results are taken from the same cluster's key only.
      const executor = `executor:${cluster}`;
      if (path === "/executors/v1/versions") return sendJson(res, { inspect: await o.actions.inspect(cluster) });
      if (!id) {
        if (o.isDraining()) throw new HttpError(503, "shutting_down", "shutting down; ask again", 5);
        // Gone already: what is claimed now would reach nobody.
        if (res.destroyed) return;
        const checksVersion = (body as { checksVersion?: unknown } | null)?.checksVersion === true;
        return sendJson(res, { action: (await o.actions.claim(cluster, executor, { checksVersion })) ?? null });
      }
      if (kind === "versions") {
        const given = versionSchema.safeParse(body);
        if (!given.success) throw new HttpError(400, "bad_version", "expected {version}");
        if (!(await o.actions.recordVersion(id, cluster, executor, given.data.version))) throw new HttpError(404, "not_asked", "no version is asked for that action");
        return sendJson(res, {});
      }
      const result = resultSchema.safeParse(body);
      if (!result.success) throw new HttpError(400, "bad_result", "expected {outcome, detail?}");
      if (!(await o.actions.finish(id, executor, result.data.outcome, result.data.detail))) {
        o.log.warn({ cluster, actionId: id, ...result.data }, "result for an action this cluster is not running");
        throw new HttpError(404, "not_running", "that action is not running for this cluster");
      }
      sendJson(res, {});
    } catch (err) {
      if (res.destroyed) return;
      const e =
        err instanceof HttpError
          ? err
          : err instanceof DatabaseUnavailable
            ? new HttpError(503, "unavailable", "the database is unavailable", 5)
            : // The write controls could not be read, or the step could not be recorded: nothing was claimed.
              new HttpError(503, "unavailable", "the action queue is unavailable", 5);
      // A drain is no fault: every rolling deploy has one.
      if (e.status >= 500 && e.code !== "shutting_down") o.log.error({ err, cluster }, "action queue request failed");
      if (e.retryAfterSec !== undefined) res.setHeader("retry-after", String(e.retryAfterSec));
      sendJson(res, { detail: { code: e.code, message: e.message } }, e.status);
    }
  };

  return { route };
}
