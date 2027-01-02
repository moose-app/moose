import type { IncomingMessage, ServerResponse } from "node:http";
import type { Logger } from "pino";
import { z } from "zod";
import type { Config } from "../config/index.js";
import { DatabaseUnavailable } from "../db/tx.js";
import { header, HttpError, keyMatches, readBody, sendJson, type Route } from "../entries/http.js";
import type { createFlows } from "../sessions/flow-command.js";
import type { Transactor, Tx } from "../store/index.js";
import { routineSchedules } from "./schedules.js";
import { CHANGE_WINDOW_MS, MAX_NEXT_STEP, MAX_NOTE, TASK_STATES, TaskRefused, type PgTasks, type Task } from "./store.js";

// The task API (docs/api/tasks.openapi.yaml) on the in-cluster port. A caller's Bearer key opens it; a write also
// names the person it is for. No answer carries content that not everyone in the company may read.

export const TASKS_PATH = "/api/v1/";
const STREAM_MS = 2000;
const PING_MS = 15_000;
const MAX_STREAMS = 100;
const MAX_REQUEST_BYTES = 32 * 1024;
const ACTOR = /^[A-Za-z0-9_.@+:-]{1,128}$/;

const listQuery = z.strictObject({
  state: z.array(z.enum(TASK_STATES)).optional(),
  owner: z.string().max(200).optional(),
  team: z.string().max(200).optional(),
  source: z.string().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
const flowsQuery = z.strictObject({ about: z.string().max(2000) });
const noteBody = z
  .strictObject({ note: z.string().trim().min(1).max(MAX_NOTE).optional(), nextStep: z.string().trim().min(1).max(MAX_NEXT_STEP).nullable().optional() })
  .refine((b) => b.note !== undefined || b.nextStep !== undefined, "give note or nextStep");

export interface TasksApiOptions {
  keys: Readonly<Record<string, readonly string[]>>;
  cfg: Pick<Config, "routines" | "jobQueue">;
  db: Transactor;
  tasks: PgTasks;
  flows: Pick<ReturnType<typeof createFlows>, "read">;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** Tests only. */
  streamMs?: number;
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new HttpError(
      400,
      "bad_request",
      parsed.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")
        .slice(0, 300),
    );
  return parsed.data;
}

export function createTasksApi(o: TasksApiOptions) {
  const { db, tasks, log } = o;
  const streams = new Set<ServerResponse>();
  /** Task id to the JSON of what changed lately, as last read; undefined while nobody listens. */
  let snapshot: Promise<Map<string, string>> | undefined;
  let readAt = 0;
  let timer: NodeJS.Timeout | undefined;
  let lastPing = 0;
  let stopped = false;

  const tx = <T>(fn: (t: Tx) => Promise<T>) => db.transaction(fn);
  const send = (text: string) => {
    for (const res of streams) if (res.headersSent) res.write(text);
  };
  const end = () => {
    // One still reading has sent nothing: it answers itself.
    for (const res of streams) if (res.headersSent) res.end();
    streams.clear();
    snapshot = undefined;
  };

  const read = async () => {
    const started = Date.now();
    const changed = await tx((t) => tasks.changed(t));
    readAt = started;
    return changed;
  };
  const asMap = (changed: Task[]) => new Map(changed.map((task): [string, string] => [task.id, JSON.stringify(task)]));

  /** One read for all the streams of this Pod; the database is what the Pods share. */
  async function push(): Promise<void> {
    const before = await snapshot!;
    const changed = await read();
    for (const task of changed) if (before.get(task.id) !== JSON.stringify(task)) send(`event: task\ndata: ${JSON.stringify(task)}\n\n`);
    snapshot = Promise.resolve(asMap(changed));
  }

  function watch(): void {
    if (timer || stopped || streams.size === 0) return;
    timer = setTimeout(async () => {
      try {
        // The last stream may have left since the timer was set.
        if (streams.size > 0) await push();
      } catch (err) {
        log.warn({ err: (err as Error).message }, "task stream could not read the tasks");
        // Changes older than the window are not read again: the clients reconnect and list.
        if (Date.now() - readAt > CHANGE_WINDOW_MS / 2) end();
      }
      if (Date.now() - lastPing >= PING_MS) {
        lastPing = Date.now();
        send(": ping\n\n");
      }
      timer = undefined;
      if (streams.size === 0) snapshot = undefined;
      watch();
    }, o.streamMs ?? STREAM_MS);
    timer.unref();
  }

  async function stream(res: ServerResponse): Promise<void> {
    if (streams.size >= MAX_STREAMS) throw new HttpError(429, "too_many_streams", "too many open streams", 30);
    // Listed before the read: a client that leaves meanwhile is taken off again, and `stop` ends this one too.
    streams.add(res);
    res.once("close", () => streams.delete(res));
    try {
      // Read before answering, once for all who arrive together: a change after `ready` is then sent.
      snapshot ??= read().then(asMap);
      await snapshot;
    } catch (err) {
      streams.delete(res);
      snapshot = undefined;
      throw err;
    }
    // No timer runs to clear it when the only client left during the first read.
    if (streams.size === 0 && !timer) snapshot = undefined;
    if (res.destroyed || stopped) return void (streams.delete(res), res.destroyed || sendJson(res, { detail: { code: "shutting_down", message: "shutting down; ask again" } }, 503));
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
    res.write("event: ready\ndata: {}\n\n");
    watch();
  }

  function authenticate(authorization: string | undefined): string | undefined {
    const given = /^bearer\s+(\S+)\s*$/i.exec(authorization ?? "")?.[1];
    let found: string | undefined;
    // Every key is compared, whichever matches.
    for (const [name, keys] of Object.entries(o.keys)) for (const key of keys) if (keyMatches(given, key)) found ??= name;
    return found;
  }

  async function detail(id: string): Promise<Task & { keys: string[] }> {
    const task = await tx((t) => tasks.get(t, id));
    if (!task) throw new HttpError(404, "not_found", "unknown task");
    return task;
  }

  async function handle(caller: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://moose");
    const [resource, id, sub, ...more] = url.pathname.slice(TASKS_PATH.length).split("/");
    const writes = resource === "tasks" && (sub === "notes" || sub === "cancel" || sub === "retry");
    const known =
      more.length === 0 &&
      (resource === "tasks"
        ? id === undefined || (id !== "" && (sub === undefined || sub === "timeline" || writes))
        : (resource === "flows" || resource === "schedules" || resource === "runners" || resource === "stream") && id === undefined);
    if (!known) throw new HttpError(404, "not_found", "not found");
    const method = writes ? "POST" : "GET";
    if (req.method !== method) throw new HttpError(405, "method_not_allowed", `use ${method}`);

    if (writes) {
      const person = header(req, "x-moose-actor");
      if (!person || !ACTOR.test(person)) throw new HttpError(400, "bad_request", "name the person in the x-moose-actor header, e.g. their email");
      const actor = `${caller}:${person}`;
      const body = sub === "notes" ? parse(noteBody, await readBody(req, MAX_REQUEST_BYTES, 413)) : undefined;
      // Read in the write's transaction: a failure after the commit would ask for a second note.
      const changed = await tx(async (t) => {
        if (body) await tasks.note(t, id!, actor, body);
        else await tasks[sub as "cancel" | "retry"](t, id!, actor);
        return tasks.get(t, id!);
      });
      log.info({ caller, actor: person, taskId: id, action: sub }, "task changed");
      return sendJson(res, changed);
    }
    if (resource === "stream") return stream(res);
    if (resource === "schedules") return sendJson(res, { routines: routineSchedules(o.cfg.routines), timers: await tx((t) => tasks.timers(t)) });
    if (resource === "runners") return sendJson(res, await tx((t) => tasks.runners(t, o.cfg.jobQueue.runners)));
    if (resource === "flows") {
      const found = await o.flows.read(parse(flowsQuery, Object.fromEntries(url.searchParams)).about);
      if (found === "unclear") throw new HttpError(400, "bad_request", "give a flow id, a ticket key, or the link of a merge request or a Slack thread");
      if (found === "no_workspace") throw new HttpError(503, "unavailable", "Slack did not say which workspace this is; send again", 5);
      return sendJson(res, found);
    }
    if (id === undefined) {
      const q = url.searchParams;
      const state = q.getAll("state").flatMap((s) => s.split(","));
      const filter = parse(listQuery, { ...Object.fromEntries(q), ...(state.length && { state }) });
      return sendJson(res, { tasks: await tx((t) => tasks.list(t, filter)) });
    }
    if (sub === "timeline") {
      const items = await tx((t) => tasks.timeline(t, id));
      if (!items) throw new HttpError(404, "not_found", "unknown task");
      return sendJson(res, { items });
    }
    sendJson(res, await detail(id));
  }

  const route: Route = async (req, res) => {
    let caller: string | undefined;
    try {
      caller = authenticate(header(req, "authorization"));
      if (!caller) {
        // The body stays unread, so the connection cannot be used again.
        res.setHeader("connection", "close");
        throw new HttpError(401, "unauthorized", "missing or wrong Authorization: Bearer key");
      }
      await handle(caller, req, res);
    } catch (err) {
      if (res.destroyed) return;
      const e =
        err instanceof HttpError
          ? err
          : err instanceof TaskRefused
            ? new HttpError(err.code === "not_found" ? 404 : 409, err.code, err.message)
            : err instanceof DatabaseUnavailable
              ? new HttpError(
                  503,
                  "unavailable",
                  req.method === "POST" ? "the database failed; whether this was recorded is unknown: read the task before sending again" : "the database is unavailable; send again",
                  5,
                )
              : new HttpError(500, "internal_error", "internal error");
      if (e.status === 500) log.error({ err, caller }, "task API request failed");
      if (e.retryAfterSec !== undefined) res.setHeader("retry-after", String(e.retryAfterSec));
      sendJson(res, { detail: { code: e.code, message: e.message } }, e.status);
    }
  };

  return {
    route,
    /** Ends the streams: their clients connect to another Pod. */
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      end();
    },
  };
}
