import { readFileSync } from "node:fs";
import { pino, type Logger } from "pino";
import { parse } from "yaml";
import { z } from "zod";
import { dialOut, keyedPost, reason } from "../dial-out.js";
import { gitlabProject } from "../config/gitlab.js";
import { noteOf } from "../entries/gitlab-note.js";
import { createPortServer, header, HttpError, keyMatches, readBody, sendJson, type Route } from "../entries/http.js";
import { projectList, projectOfReference, type ProjectList } from "../gitlab-projects.js";
import type { GitlabUser } from "../integrations/gitlab.js";
import { CONNECTOR_PATH, type ConnectorResult, MAX_RESPONSE_BYTES, MAX_RESULT_BYTES, MAX_SLOTS, MAX_TRACE_BYTES, pollReplySchema, querySchema } from "./protocol.js";
import { checkCall, LEVELS } from "./routes.js";

// `node dist/index.js connector`: the private network connector (docs/design/027). It runs beside a GitLab that Moose
// cannot reach, dials out to Moose, makes the calls of its route table with its own token and relays GitLab's webhook
// as three fields. It never reads the bot's configuration.

const WEBHOOK_PATH = "/gitlab/webhook";
const MAX_WEBHOOK_BODY_BYTES = 5 * 1024 * 1024;
/** A query whose poll was sent longer ago is dropped: no write may start after the reply's lease (60 s). */
const STALE_POLL_MS = 30_000;
const CALLS_PER_MINUTE = 600;
/** For `/user` and for Moose, under GitLab's webhook timeout. */
const WEBHOOK_CALL_MS = 4_000;

const url = (protocol: RegExp) => z.url({ protocol }).transform((u) => u.replace(/\/+$/, ""));

export const connectorSchema = z
  .strictObject({
    // allowHttp: a Moose on the same network. The key and the GitLab data travel in the clear.
    moose: z.strictObject({ url: url(/^https?$/), allowHttp: z.boolean().default(false) }),
    gitlab: z.strictObject({
      // https only: every request carries the token.
      url: url(/^https$/),
      // No other project exists for Moose.
      projects: z.array(gitlabProject).min(1),
      // The webhook's filter reads the bot's name, so `read` is always among them.
      allow: z.array(z.enum(LEVELS)).refine((a) => a.includes("read"), "needs read"),
      // Absent: Moose finds comments by polling alone.
      webhook: z.strictObject({ port: z.number().int().min(0).max(65535).default(3003) }).optional(),
      // The branches `publish` may write to: `<Moose's bot.name>/`, in lower case, with `-` for anything but a-z and 0-9.
      branchPrefix: z
        .string()
        .regex(/^[a-z0-9]+(-[a-z0-9]+)*\/$/, "must be the bot's name and a slash, e.g. moose/")
        .optional(),
    }),
  })
  .refine((c) => !c.gitlab.allow.includes("publish") || c.gitlab.branchPrefix !== undefined, { path: ["gitlab", "branchPrefix"], message: "is needed when allow has publish" })
  .refine((c) => c.moose.allowHttp || c.moose.url.startsWith("https:"), {
    path: ["moose", "url"],
    message: "must be an https URL, or the key and GitLab's data travel in the clear (moose.allowHttp: true for a Moose on the same network)",
  });

export type ConnectorConfig = z.infer<typeof connectorSchema>;

export interface ConnectorSecrets {
  key: string;
  token: string;
  /** A second account's, set with `publish`. */
  publishToken?: string;
  webhookSecret?: string;
}

export interface ConnectorOptions {
  cfg: ConnectorConfig;
  secrets: ConnectorSecrets;
  log: Pick<Logger, "info" | "warn" | "error">;
  signal: AbortSignal;
  /** Tests only, as is `now`. */
  fetch?: typeof fetch;
  now?: () => number;
}

export function createConnector(o: ConnectorOptions) {
  const { cfg, secrets, log } = o;
  const doFetch = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const base = `${cfg.gitlab.url}/api/v4`;
  const moose = `${cfg.moose.url}${CONNECTOR_PATH}`;
  const projects = projectList(cfg.gitlab.projects);
  let windowStart = 0;
  let calls = 0;

  /** Makes one call, or refuses it. Never repeats it. */
  async function answer(query: unknown, timeoutMs: number): Promise<ConnectorResult> {
    const parsed = querySchema.safeParse(query);
    const call = parsed.success ? checkCall(parsed.data, { base, ...cfg.gitlab }) : { ok: false as const, reason: "not a query this version knows" };
    // Also of a query that does not parse: its refusal says why too.
    const publishing = (query as { as?: unknown } | null | undefined)?.as === "publish";
    const refused = (reason: string): ConnectorResult => {
      // JSON keeps a path of the caller's choice on one line.
      log.warn({ method: parsed.data?.method, path: parsed.data?.path.slice(0, 200), ...(publishing && { as: "publish" }), reason, status: 403 }, "call refused");
      // Whoever asked for the change is told why.
      return { status: 403, body: publishing ? reason : "" };
    };
    if (!call.ok) return refused(call.reason);
    const token = publishing ? secrets.publishToken : secrets.token;
    if (!token) return refused("there is no token for this account");
    const method = parsed.data!.method;
    const report = (status: number, extra: object = {}) =>
      log.info(
        { method, row: call.row, project: call.project, ...(call.group !== undefined && { group: call.group }), ...(publishing && { as: "publish" }), mr: call.iid, status, ...extra },
        "gitlab call",
      );
    if (now() - windowStart >= 60_000) [windowStart, calls] = [now(), 0];
    calls += 1 + (call.look?.urls.length ?? 0);
    if (calls > CALLS_PER_MINUTE) {
      report(429);
      return { status: 429, retryAfterSec: Math.ceil((windowStart + 60_000 - now()) / 1000), body: "" };
    }
    // A write's answer that cannot be passed on may have happened: 502, which Moose takes for "maybe".
    const tooLarge: ConnectorResult = { status: method === "GET" ? 413 : 502, body: "" };
    // One limit for the call and what is read before it.
    const signal = AbortSignal.timeout(timeoutMs);
    // The token must not follow a redirect elsewhere.
    const send = (url: string, init: RequestInit = {}) =>
      doFetch(url, { ...init, headers: { "private-token": token, ...(init.body !== undefined && { "content-type": "application/json" }) }, redirect: "error", signal });
    try {
      const extra = (res: Response) => {
        const retryAfter = Number(res.headers.get("retry-after"));
        return {
          ...(/^\d{1,9}$/.test(res.headers.get("x-next-page") ?? "") && { nextPage: res.headers.get("x-next-page")! }),
          ...(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 86_400 && { retryAfterSec: retryAfter }),
        };
      };
      const failed = async (res: Response): Promise<ConnectorResult> => {
        await res.body?.cancel();
        // Under 200 and 3xx do not get here: a redirect throws.
        return { status: res.status >= 400 ? res.status : 502, ...extra(res), body: "" };
      };
      const answers: unknown[] = [];
      for (const url of call.look?.urls ?? []) {
        const res = await send(url);
        if (res.ok) {
          const text = await read(res, false);
          if (text === undefined) throw new Error("what is read before a write is too large");
          answers.push(JSON.parse(text));
          continue;
        }
        if (res.status !== 404) {
          report(res.status, { step: "before the write" });
          return await failed(res);
        }
        await res.body?.cancel();
        answers.push(undefined);
      }
      const why = call.look?.refuse(answers);
      if (why) return refused(why);
      const res = await send(call.url, { method, ...(call.body !== undefined && { body: call.body }) });
      report(res.status);
      if (!res.ok) return await failed(res);
      let body = await read(res, call.trace);
      if (body === undefined) return tooLarge;
      // A group's listing may name projects shared with the group.
      if (call.group !== undefined) body = onlyListed(body, projects, log);
      const result = { status: res.status, ...extra(res), body };
      return Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES ? tooLarge : result;
    } catch (err) {
      report(502, { error: reason(err) });
      return { status: 502, body: "" };
    }
  }

  let self: Promise<GitlabUser> | undefined;
  /** The token's account, for the webhook's filter. */
  const me = () =>
    (self ??= (async () => {
      const res = await doFetch(`${base}/user`, { headers: { "private-token": secrets.token }, redirect: "error", signal: AbortSignal.timeout(WEBHOOK_CALL_MS) });
      if (!res.ok) throw new Error(`GitLab: HTTP ${res.status}`);
      return (await res.json()) as GitlabUser;
    })().catch((err: unknown) => {
      self = undefined;
      throw new HttpError(503, "unavailable", `GitLab's API did not answer: ${reason(err)}`);
    }));

  const webhook: Route = async (req, res) => {
    try {
      if ((req.url ?? "/").split("?")[0] !== WEBHOOK_PATH) throw new HttpError(404, "not_found", "not found");
      if (req.method !== "POST") throw new HttpError(405, "method_not_allowed", "use POST");
      if (!secrets.webhookSecret || !keyMatches(header(req, "x-gitlab-token"), secrets.webhookSecret)) throw new HttpError(401, "unauthorized", "missing or wrong X-Gitlab-Token");
      // GitLab's spelling goes to Moose, not this file's: Moose keys records by it under its own wildcard.
      const listed = (path: string) => (projects.find(path) === undefined ? undefined : path);
      const ref = await noteOf(await readBody(req, MAX_WEBHOOK_BODY_BYTES, 413), listed, me);
      // 200 even when Moose cannot take it: GitLab disables a webhook that keeps failing, and Moose's reconciliation
      // finds the comment.
      if (ref) {
        try {
          const sent = await keyedPost(moose, secrets.key, doFetch)("/webhook", ref, AbortSignal.timeout(WEBHOOK_CALL_MS));
          await sent.body?.cancel();
          if (!sent.ok) throw new Error(`HTTP ${sent.status}`);
          log.info({ ...ref }, "comment relayed");
        } catch (err) {
          log.warn({ ...ref, error: reason(err) }, "Moose did not take the comment; its polling finds it");
        }
      }
      sendJson(res, { ok: true });
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      if (err.status === 503) log.warn({ error: err.message }, "webhook not handled");
      // The body may be unread.
      res.setHeader("connection", "close");
      sendJson(res, { detail: { code: err.code, message: err.message } }, err.status);
    }
  };

  /** Polls Moose until `signal` aborts, then waits for the calls under way. */
  const run = () =>
    dialOut({
      base: moose,
      url: cfg.moose.url,
      key: secrets.key,
      slots: MAX_SLOTS,
      reply: pollReplySchema,
      log,
      signal: o.signal,
      now,
      ...(o.fetch && { fetch: o.fetch }),
      async handle(q, deliver, polledAt) {
        if (now() - polledAt > STALE_POLL_MS) return log.warn({ id: q.id }, "query dropped: its poll was sent too long ago");
        await deliver(q.id, await answer(q.query, q.timeoutMs));
      },
    });

  return { webhook, run, answer };
}

/** A group's merge requests of listed projects alone. Throws on anything but a list. */
function onlyListed(body: string, projects: ProjectList, log: Pick<Logger, "info">): string {
  const all = JSON.parse(body) as unknown;
  if (!Array.isArray(all)) throw new Error("not a list");
  const kept = all.filter((mr) => projects.find(projectOfReference(mr) ?? "") !== undefined);
  if (kept.length < all.length) log.info({ dropped: all.length - kept.length }, "merge requests of unlisted projects left out of a group's list");
  return JSON.stringify(kept);
}

/** The body of a response; undefined when it is over the limit. A job's log keeps its end. */
async function read(res: Response, trace: boolean): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    chunks.push(chunk);
    size += chunk.length;
    if (!trace && size > MAX_RESPONSE_BYTES) return undefined;
    while (trace && chunks.length > 1 && size - chunks[0]!.length >= MAX_TRACE_BYTES) size -= chunks.shift()!.length;
  }
  const all = Buffer.concat(chunks);
  return (trace ? all.subarray(-MAX_TRACE_BYTES) : all).toString("utf8");
}

/** The config and secrets from the file and env; a string is what is wrong with them. */
export function connectorEnv(env: NodeJS.ProcessEnv, readFile = (path: string) => readFileSync(path, "utf8")): { cfg: ConnectorConfig; secrets: ConnectorSecrets } | string {
  if (!env.MOOSE_CONNECTOR_CONFIG) return "MOOSE_CONNECTOR_CONFIG is not set: the path of the connector's YAML file";
  let file: unknown;
  try {
    file = parse(readFile(env.MOOSE_CONNECTOR_CONFIG));
  } catch (err) {
    return `cannot read ${env.MOOSE_CONNECTOR_CONFIG}: ${(err as Error).message}`;
  }
  const cfg = connectorSchema.safeParse(file);
  if (!cfg.success) return `invalid connector config: ${cfg.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`;
  const { MOOSE_CONNECTOR_KEY: key, GITLAB_TOKEN: token, GITLAB_PUBLISH_TOKEN: publishToken, GITLAB_WEBHOOK_SECRET: webhookSecret } = env;
  if (!key || key.length < 32) return "MOOSE_CONNECTOR_KEY must be set, at least 32 characters";
  if (!token) return "GITLAB_TOKEN is not set";
  const publish = cfg.data.gitlab.allow.includes("publish");
  if (publish && !publishToken) return "gitlab.allow has publish, which needs GITLAB_PUBLISH_TOKEN";
  if (publish && publishToken === token) return "GITLAB_PUBLISH_TOKEN must be another account's token than GITLAB_TOKEN";
  if (cfg.data.gitlab.webhook && (!webhookSecret || webhookSecret.length < 32)) return "gitlab.webhook needs GITLAB_WEBHOOK_SECRET, at least 32 characters";
  return { cfg: cfg.data, secrets: { key, token, ...(publish && { publishToken: publishToken! }), ...(webhookSecret && { webhookSecret }) } };
}

/** The `connector` command: runs until SIGTERM. */
export async function connectorMain(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const log = pino({ level: env.LOG_LEVEL || "info" });
  const usage = (message: string) => {
    log.error({ exitCode: 2 }, message);
    return 2;
  };
  if (argv.length) return usage("connector takes no arguments; it reads the environment");
  const o = connectorEnv(env);
  if (typeof o === "string") return usage(o);
  if (env.GITLAB_PUBLISH_TOKEN && !o.secrets.publishToken) log.warn("GITLAB_PUBLISH_TOKEN is not used: gitlab.allow has no publish");
  const stop = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => stop.abort());
  const connector = createConnector({ ...o, log, signal: stop.signal });
  const server = o.cfg.gitlab.webhook && createPortServer({ routes: { "/gitlab/": connector.webhook }, log, name: "gitlab webhook" });
  await server?.listen(o.cfg.gitlab.webhook!.port);
  log.info({ url: o.cfg.moose.url, projects: o.cfg.gitlab.projects, allow: o.cfg.gitlab.allow, branchPrefix: o.cfg.gitlab.branchPrefix, webhookPort: o.cfg.gitlab.webhook?.port }, "connector started");
  await connector.run();
  await server?.close();
  return 0;
}
