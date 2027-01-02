import type { IncomingMessage, ServerResponse } from "node:http";
import type { Logger } from "pino";
import { z } from "zod";
import { DatabaseUnavailable } from "../db/tx.js";
import { header, HttpError, keyMatches, readBody, sendJson, type Route } from "../entries/http.js";
import { Refused, type WriteControlService } from "./service.js";

// `/api/v1/write-controls` on the in-cluster port. A key is one SRE's, so the two people a resume takes are two keys.

export const API_PREFIX = "/api/v1/write-controls";

const value = z.string().min(1).max(200);
const StopRequest = z.strictObject({
  level: z.enum(["actions", "writes"]).default("actions"),
  // Strict: a misspelt key must not turn a narrow stop into a global one, or back.
  scope: z.strictObject({ cluster: value.optional(), service: value.optional(), actionType: value.optional() }).default({}),
  reason: z.string().max(1000).default("no reason given"),
});
const ResumeRequest = z.strictObject({ stopId: z.string().min(1), reason: z.string().max(1000).default("") });

const STATUS = { forbidden: 403, bad_request: 400, conflict: 409 } as const;

export function createApi(o: { keys: { user: string; key: string }[]; service: WriteControlService; log: Pick<Logger, "error"> }): Route {
  function caller(req: IncomingMessage): string {
    const given = /^bearer\s+(\S+)\s*$/i.exec(header(req, "authorization") ?? "")?.[1];
    let user: string | undefined;
    for (const k of o.keys) if (keyMatches(given, k.key)) user = k.user;
    if (!user) throw new HttpError(401, "unauthorized", "missing or wrong Authorization: Bearer key");
    return user;
  }

  async function body<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
    const parsed = schema.safeParse(await readBody(req, 64 * 1024, 413));
    if (!parsed.success) throw new HttpError(400, "bad_request", z.prettifyError(parsed.error));
    return parsed.data;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const user = caller(req);
    const path = (req.url ?? "/").split("?")[0]!;
    if (req.method === "GET" && path === API_PREFIX) return sendJson(res, await o.service.state());
    if (req.method === "POST" && path === `${API_PREFIX}/stop`) {
      const stop = await body(req, StopRequest);
      const stopId = await o.service.stop(user, stop);
      const warning = [o.service.warning(stop), o.service.note(stop)].filter(Boolean).join("\n");
      return sendJson(res, { stopId, ...(warning && { warning }) });
    }
    if (req.method === "POST" && path === `${API_PREFIX}/resume`) {
      const { stopId, reason } = await body(req, ResumeRequest);
      const r = await o.service.resume(user, stopId, reason);
      return sendJson(res, { resumed: r.resumed }, r.resumed ? 200 : 202);
    }
    throw new HttpError(404, "not_found", "not found");
  }

  return (req, res) =>
    handle(req, res).catch((err: unknown) => {
      let e: HttpError;
      if (err instanceof HttpError) e = err;
      else if (err instanceof Refused) e = new HttpError(STATUS[err.code], err.code, err.message);
      else {
        o.log.error({ err }, "write controls api request failed");
        e =
          err instanceof DatabaseUnavailable
            ? new HttpError(503, "unavailable", "the database failed; whether this was recorded is unknown: GET the state before sending again")
            : new HttpError(500, "internal_error", "internal error; GET the state to see what was recorded");
      }
      if (res.destroyed || res.headersSent) return void res.end();
      sendJson(res, { error: { code: e.code, message: e.message } }, e.status);
    });
}
