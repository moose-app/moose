import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { createAuth, Refused, type User } from "./auth.js";
import { LOCAL_HOSTS, type Config } from "./config.js";

// The console's one server: the pages, the sign-in, and the task API's reads (and notes, when on) forwarded with the
// console's key. The browser never gets that key, and reaches nothing of the API that is not listed here.

const API_MS = 4000;
const MAX_BODY = 32 * 1024;
const ID = "[0-9a-fA-F-]{36}";
const READS = new RegExp(`^/api/v1/(tasks|tasks/${ID}|tasks/${ID}/timeline|flows|schedules|runners)$`);
const NOTES = new RegExp(`^/api/v1/tasks/${ID}/notes$`);
const PAGES = new RegExp(`^/(tasks/${ID}|flows(/${ID})?|schedules|runners)?$`);
const ASSETS = { "/app.js": "text/javascript; charset=utf-8", "/app.css": "text/css; charset=utf-8" } as const;

const HEADERS = {
  "content-security-policy": "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
};

const page = (body: string) => `<!doctype html><meta charset="utf-8"><title>Moose console</title><p>${body}</p>`;
const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
/** The task API's actor takes fewer characters than an email: each other one becomes `:` and its hex code. */
const actorOf = (email: string) => email.replace(/[^A-Za-z0-9_.@+-]/g, (c) => `:${c.charCodeAt(0).toString(16)}`);

export interface Log {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

const localHost = (host = "") => LOCAL_HOSTS.has(host.toLowerCase().replace(/:\d{1,5}$/, ""));

/** Without sign-in, loopback only: a port-forward reaches it, other Pods do not. */
export const listen = (server: Server, cfg: Config, done: () => void) => server.listen(cfg.port, cfg.portForward ? "127.0.0.1" : undefined, done);

export function createApp(cfg: Config, webDir: string, log: Log) {
  const auth = cfg.portForward ? undefined : createAuth(cfg);
  const file = (name: string) => readFileSync(join(webDir, name));
  const index = file("index.html");
  const assets = new Map(Object.entries(ASSETS).map(([path, type]) => [path, { type, body: file(path.slice(1)) }]));

  const send = (res: ServerResponse, status: number, type: string, body: string | Buffer) => res.writeHead(status, { "content-type": type }).end(body);
  const json = (res: ServerResponse, status: number, body: unknown) => send(res, status, "application/json", JSON.stringify(body));
  const fail = (res: ServerResponse, status: number, code: string, message: string) => json(res, status, { detail: { code, message } });
  const text = (res: ServerResponse, status: number, message: string) => send(res, status, "text/plain; charset=utf-8", `${message}\n`);

  async function readNote(req: IncomingMessage): Promise<string | undefined> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size <= MAX_BODY) chunks.push(chunk as Buffer);
    }
    if (size > MAX_BODY) return undefined;
    try {
      const note = (JSON.parse(Buffer.concat(chunks).toString()) as { note?: unknown } | null)?.note;
      return typeof note === "string" ? note : undefined;
    } catch {
      return undefined;
    }
  }

  /** The API's answer, or a clear "unavailable". Only the path, the query and a note come from the browser. */
  async function forward(res: ServerResponse, path: string, write?: { actor: string; note: string }): Promise<void> {
    try {
      const answer = await fetch(new URL(cfg.apiUrl.pathname.replace(/\/$/, "") + path, cfg.apiUrl), {
        method: write ? "POST" : "GET",
        headers: { authorization: `Bearer ${cfg.apiKey}`, ...(write && { "content-type": "application/json", "x-moose-actor": write.actor }) },
        ...(write && { body: JSON.stringify({ note: write.note }) }),
        redirect: "error",
        signal: AbortSignal.timeout(API_MS),
      });
      const body = await answer.text();
      // A refused key is the console's fault, not the user's: a 401 here would read as "signed out".
      if (answer.status === 401) throw new Error("the API refused the console's key");
      if (answer.status >= 500) throw new Error(`the API answered ${answer.status}`);
      JSON.parse(body);
      // An unknown flow is an empty list, so this Moose does not have the read.
      if (answer.status === 404 && path.startsWith("/api/v1/flows")) {
        return void fail(res, 502, "not_supported", "it does not serve flows: its version is older than this console's, or its task API is off");
      }
      send(res, answer.status, "application/json", body);
    } catch (err) {
      log.warn({ path, err: (err as Error).message }, "the task API is unavailable");
      fail(res, 502, "api_unavailable", write ? "the task API is unavailable; read the task before sending the note again" : "the task API is unavailable");
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = URL.parse(`http://console${req.url ?? "/"}`);
    if (!url) return void text(res, 400, "bad request");
    const path = url.pathname;
    const get = req.method === "GET";
    // DNS rebinding: another site's name may resolve to 127.0.0.1, and its page would read as this one.
    if (!auth && !localHost(req.headers.host)) return void text(res, 403, "open the console as localhost or 127.0.0.1");
    if (path === "/healthz" && get) return void text(res, 200, "ok");

    // A browser sends Origin with every POST: another site's page cannot write as the user.
    const sameOrigin = req.headers.origin === cfg.publicUrl.origin;

    // No sign-in, so no email: the pages show none.
    let user: User = { email: "" };
    if (auth) {
      if (path === "/auth/login" && get) return auth.login(req, res, url.searchParams.get("next") ?? "/");
      if (path === "/auth/callback" && get) {
        try {
          const who = await auth.callback(req, res, url.searchParams);
          log.info({ user: who.email }, "signed in");
        } catch (err) {
          const refused = err instanceof Refused;
          log.warn({ err: (err as Error).message, ...(refused && err.detail && { detail: err.detail }) }, "sign-in failed");
          const why = refused ? `Sign-in refused: ${err.message}.` : "Sign-in failed: the SSO did not answer as expected.";
          send(res, refused ? 403 : 502, "text/html; charset=utf-8", page(`${escape(why)} <a href="/">Try again</a>`));
        }
        return;
      }
      if (path === "/auth/logout" && req.method === "POST") {
        if (!sameOrigin) return void fail(res, 403, "forbidden", "cross-site request");
        res.setHeader("set-cookie", auth.logoutCookie());
        return void res.writeHead(303, { location: "/signed-out" }).end();
      }
      if (path === "/signed-out" && get) return void send(res, 200, "text/html; charset=utf-8", page('Signed out. <a href="/">Sign in</a>'));

      const session = auth.session(req);
      if (!session) {
        if (get && PAGES.test(path)) return void res.writeHead(302, { location: `/auth/login?next=${encodeURIComponent(path + url.search)}` }).end();
        return void fail(res, 401, "unauthorized", "sign in");
      }
      user = session;
    }

    if (path === "/api/me" && get) return void json(res, 200, { email: user.email, notes: cfg.notes, traceUrl: cfg.traceUrl ?? null });
    if (path.startsWith("/api/")) {
      if (get && READS.test(path)) return forward(res, path + url.search);
      if (req.method === "POST" && cfg.notes && NOTES.test(path)) {
        if (!sameOrigin) return void fail(res, 403, "forbidden", "cross-site request");
        const note = await readNote(req);
        if (note === undefined) return void fail(res, 400, "bad_request", "send { note }");
        const actor = actorOf(user.email);
        if (actor.length > 128) return void fail(res, 400, "bad_request", "this email is too long to record");
        log.info({ user: user.email, path }, "note");
        return forward(res, path, { actor, note });
      }
      return void fail(res, 404, "not_found", "not found");
    }
    const asset = get ? assets.get(path) : undefined;
    if (asset) return void send(res, 200, asset.type, asset.body);
    if (get && PAGES.test(path)) return void send(res, 200, "text/html; charset=utf-8", index);
    text(res, 404, "not found");
  }

  return createServer((req, res) => {
    for (const [name, value] of Object.entries(HEADERS)) res.setHeader(name, value);
    handle(req, res).catch((err: unknown) => {
      log.warn({ err: (err as Error).message }, "request failed");
      if (res.headersSent) res.end();
      else text(res, 502, "The console could not answer. Try again.");
    });
  });
}
