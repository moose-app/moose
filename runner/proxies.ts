import { timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline } from "node:stream";
import { BlockList, connect, createServer as createTcpServer, isIP, type Server as TcpServer, type Socket } from "node:net";
import type { Logger } from "pino";

// The only ways out of the agent's network namespace (deploy/coding-runner): a proxy to allowlisted hosts and a proxy
// to the model, both on unix sockets, and the bridge that puts them on the namespace's loopback.

type Log = Pick<Logger, "info" | "warn">;

/** Where the agent side listens inside its namespace. */
export const EGRESS_PORT = 3128;
export const MODEL_PORT = 3129;
export const EGRESS_SOCKET = "/run/moose-egress/egress.sock";
export const MODEL_SOCKET = "/run/moose-runner/model.sock";

/** Loopback, link-local (instance metadata among it), unspecified and multicast. Private networks are up to the list. */
const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  BLOCKED.addSubnet(net, prefix);
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fe80::", 10],
  ["ff00::", 8],
  ["64:ff9b::", 96],
] as const)
  BLOCKED.addSubnet(net, prefix, "ipv6");
// Instance metadata and pod credentials at their addresses outside link-local.
BLOCKED.addAddress("fd00:ec2::254", "ipv6");
BLOCKED.addAddress("fd00:ec2::23", "ipv6");
BLOCKED.addAddress("100.100.100.200");

export const blocked = (address: string) => BLOCKED.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

/** A request the agent built to make a handler throw ends here: unhandled, it would end the process. */
const guarded =
  <A extends unknown[]>(log: Log, handle: (...args: A) => Promise<unknown>, fail: (...args: A) => void) =>
  (...args: A) =>
    void handle(...args).catch((err: Error) => {
      log.warn({ error: err.message }, "request failed");
      fail(...args);
    });

/** An error status, or the connection cut when the answer has begun. */
const failed = (res: ServerResponse, status: number) => (res.headersSent ? res.destroy() : res.writeHead(status).end());

export interface EgressOptions {
  /** `host` (ports 80 and 443) or `host:port`; exact names only. */
  allow: readonly string[];
  log: Log;
  /** Tests only. */
  resolve?: (host: string) => Promise<string[]>;
  blocked?: (address: string) => boolean;
}

export function egressProxy(o: EgressOptions): Server {
  const allowed = new Set(o.allow.flatMap((e) => (/:\d+$/.test(e) ? [e] : [`${e}:80`, `${e}:443`])).map((e) => e.toLowerCase()));
  const resolve = o.resolve ?? (async (host) => (await lookup(host, { all: true })).map((a) => a.address));

  /** The address to connect to, or undefined when refused. It is the one that was checked. */
  async function target(host: string, port: number): Promise<string | undefined> {
    let address: string | undefined;
    if (allowed.has(`${host.toLowerCase()}:${port}`)) {
      const all = await resolve(host).catch(() => []);
      if (all.length && !all.some(o.blocked ?? blocked)) address = all[0];
    }
    o.log.info({ host, port, allowed: address !== undefined }, "egress");
    return address;
  }

  async function forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = URL.parse(req.url ?? "");
    const port = Number(url?.port || 80);
    const address = url?.protocol === "http:" ? await target(url.hostname, port) : undefined;
    if (res.destroyed) return;
    if (!address) return void res.writeHead(403).end("this host is not on the runner's egress allowlist\n");
    const { "proxy-authorization": _a, "proxy-connection": _c, ...headers } = req.headers;
    // A connection of its own (agent: false), so that ending it with the client touches no other request.
    const up = httpRequest({ host: address, port, method: req.method, path: `${url!.pathname}${url!.search}`, headers: { ...headers, host: url!.host }, agent: false }, (from) => {
      res.writeHead(from.statusCode!, from.headers);
      // An answer cut short must reach the client as one, not as a wait for the rest.
      pipeline(from, res, () => {});
    });
    res.on("close", () => up.destroy());
    up.on("error", () => failed(res, 502));
    req.pipe(up);
  }

  async function tunnel(req: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    client.on("error", () => client.destroy());
    const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(req.url ?? "");
    const address = m ? await target(m[1]!, Number(m[2])) : undefined;
    // Gone during the lookup: its "close" has passed, so nothing would end the connection upstream.
    if (client.destroyed) return;
    if (!address) return void client.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
    const up = connect(Number(m![2]), address, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      up.write(head);
      up.pipe(client).pipe(up);
    });
    up.on("error", () => client.destroy());
    client.on("close", () => up.destroy());
    up.on("close", () => client.destroy());
  }

  const server = createServer(guarded(o.log, forward, (_req, res) => failed(res, 502)));
  server.on(
    "connect",
    guarded(o.log, tunnel, (_req, client) => client.destroy()),
  );
  return server;
}

export interface ModelGrant {
  token: string;
  model: string;
  /** Requests past this are refused: the runner's other limits rest on what the harness reports. */
  maxRequests: number;
}

const MAX_MODEL_REQUEST_BYTES = 32 << 20;
/** Bounds the request bodies buffered at once. */
const MAX_MODEL_REQUESTS_IN_FLIGHT = 4;
/** Bounds what idle and refused connections hold. Room past the requests in flight, so that one more gets its 429. */
const MAX_MODEL_CONNECTIONS = 16;

// What of a request reaches the gateway: what the harness sends. Gateways and providers act on other fields, and some
// of those fetch a URL or run a tool on their side, which would be a way out past the egress allowlist.
const BODY_FIELDS = new Set([
  ...["model", "messages", "stream", "stream_options", "store", "max_tokens", "max_completion_tokens", "temperature"],
  ...["tools", "tool_choice", "tool_stream", "reasoning_effort", "enable_thinking", "thinking", "chat_template_kwargs"],
  ...["prompt_cache_key", "prompt_cache_retention"],
]);
const MESSAGE_FIELDS = new Set(["role", "content", "name", "tool_calls", "tool_call_id", "tools", "cache_control", "reasoning", "reasoning_content", "reasoning_text", "reasoning_details"]);

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const only = (o: Json, fields: Set<string>, dropped: Set<string>) => Object.fromEntries(Object.entries(o).filter(([k]) => fields.has(k) || !dropped.add(k)));
/** Tools the harness runs itself. */
const ownTools = (tools: unknown) => tools === undefined || (Array.isArray(tools) && tools.every((t) => isObject(t) && t.type === "function"));
/** Text, and images that come with the request. */
const ownContent = (part: unknown) =>
  isObject(part) && (part.type === "text" || (part.type === "image_url" && isObject(part.image_url) && typeof part.image_url.url === "string" && part.image_url.url.startsWith("data:")));

/** The request as the gateway gets it, or why it gets none. */
function outgoing(body: Json, dropped: Set<string>): Json | string {
  const out = only(body, BODY_FIELDS, dropped);
  if (!ownTools(out.tools)) return "only function tools";
  if (!Array.isArray(out.messages)) return "no messages";
  const messages: Json[] = [];
  for (const m of out.messages) {
    if (!isObject(m)) return "a message is not an object";
    const message = only(m, MESSAGE_FIELDS, dropped);
    if (!ownTools(message.tools)) return "only function tools";
    if (Array.isArray(message.content) ? !message.content.every(ownContent) : isObject(message.content)) return "only text and inline images";
    messages.push(message);
  }
  return { ...out, messages };
}

/** Holds the gateway key; the harness holds a token that is good while its job runs, for its one model. */
export function modelProxy(o: { baseUrl: string; apiKey: string; log: Log }) {
  let grant: (ModelGrant & { used: number; open: Set<ServerResponse> }) | undefined;
  const upstream = new URL(`${o.baseUrl.replace(/\/+$/, "")}/chat/completions`);
  const send = upstream.protocol === "https:" ? httpsRequest : httpRequest;

  const refusal = (res: ServerResponse) => (status: number, message: string) => {
    o.log.warn({ status, message }, "model request refused");
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message } }));
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const refuse = refusal(res);
    const g = grant;
    const given = Buffer.from(req.headers.authorization ?? "");
    const wanted = Buffer.from(`Bearer ${g?.token}`);
    if (!g || given.length !== wanted.length || !timingSafeEqual(given, wanted)) return refuse(401, "unknown token");
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return refuse(404, "only chat completions");
    if (g.open.size >= MAX_MODEL_REQUESTS_IN_FLIGHT) return refuse(429, "too many model requests at once");
    // Counted before the body is read: unfinished uploads take a place, and revoke() cuts them.
    g.open.add(res);
    let up: ClientRequest | undefined;
    // On the socket too: before Node 24.17, a pipelined response still waiting its turn never closes.
    const release = () => {
      req.socket.off("close", release);
      g.open.delete(res);
      up?.destroy();
    };
    res.on("close", release);
    req.socket.on("close", release);
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > MAX_MODEL_REQUEST_BYTES) return refuse(413, "request too large");
        chunks.push(c as Buffer);
      }
    } catch {
      return;
    }
    // Released already: nothing would end a call to the gateway.
    if (req.socket.destroyed) return;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    } catch {
      return refuse(400, "not JSON");
    }
    if (body?.model !== g.model) return refuse(403, "not this job's model");
    if (grant !== g) return refuse(401, "unknown token");
    if (++g.used > g.maxRequests) return refuse(429, "the job's model requests are used up");
    const dropped = new Set<string>();
    const checked = outgoing(body, dropped);
    if (typeof checked === "string") return refuse(403, checked);
    if (dropped.size) o.log.info({ fields: [...dropped] }, "model request fields not forwarded");
    // Re-encoded: the gateway gets what was checked, not a second `model` key it might read instead.
    const data = Buffer.from(JSON.stringify(checked));
    up = send(upstream, { method: "POST", headers: { authorization: `Bearer ${o.apiKey}`, "content-type": "application/json", "content-length": data.length } }, (from) => {
      res.writeHead(from.statusCode!, { "content-type": from.headers["content-type"] ?? "application/json" });
      from.pipe(res);
      from.on("error", () => res.destroy());
    });
    up.on("error", (err) => (res.headersSent ? res.destroy() : refuse(502, `the gateway could not be reached: ${err.message}`)));
    up.end(data);
  }

  const server = createServer(guarded(o.log, handle, (_req, res) => (res.headersSent ? res.destroy() : refusal(res)(400, "the request could not be handled"))));

  server.maxConnections = MAX_MODEL_CONNECTIONS;

  return {
    server,
    allow(next: ModelGrant): void {
      grant = { ...next, used: 0, open: new Set() };
    },
    /** Also cuts what is in flight. */
    revoke(): void {
      for (const res of grant?.open ?? []) res.destroy();
      grant = undefined;
    },
  };
}

/** A port on this namespace's loopback that leads to a unix socket. */
export function bridge(port: number, socket: string): TcpServer {
  return createTcpServer((client) => {
    const up = connect(socket);
    client.on("error", () => up.destroy());
    up.on("error", () => client.destroy());
    client.on("close", () => up.destroy());
    up.on("close", () => client.destroy());
    client.pipe(up).pipe(client);
  }).listen(port, "127.0.0.1");
}
