// Admin gateway client (pure module): a signed-ticket login and per-user token calls against an internal
// admin gateway. Code calls it, never the model. No env reads, no logging, no retries: failures surface
// as GatewayError for the caller to turn into a user-facing reply.
import { createHmac } from "node:crypto";

export type FetchLike = typeof fetch;
export type GatewayStep = "ticket" | "exchange" | "request";

export class GatewayError extends Error {
  readonly step: GatewayStep;
  readonly httpStatus: number;
  readonly code: number | undefined;

  constructor(step: GatewayStep, httpStatus: number, code: number | undefined, message: string) {
    super(message);
    this.name = "GatewayError";
    this.step = step;
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

const SIGN_EXCLUDED: Record<string, true> = { access_key: true, nonce: true, signature: true };

function formatValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return "<nil>";
  if (typeof value === "string") return value === "" ? undefined : value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(obj).sort()) {
      const inner = formatValue(obj[key]);
      if (inner === undefined) continue;
      parts.push(`${key}=${inner}`);
    }
    return parts.join("&");
  }
  return String(value);
}

/**
 * The gateway's "orderString": top-level keys sorted ascending, joined `k=v` with `&`.
 * Excludes access_key, nonce and signature. Empty strings are dropped; 0/false kept;
 * null becomes literal `<nil>`; objects recurse with sorted keys; arrays are compact JSON.
 */
export function orderString(params: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of Object.keys(params).sort()) {
    if (SIGN_EXCLUDED[key]) continue;
    const value = formatValue(params[key]);
    if (value === undefined) continue;
    parts.push(`${key}=${value}`);
  }
  return parts.join("&");
}

/**
 * Message to sign for a business call: query params for GET/DELETE, JSON body for
 * POST/PUT/PATCH. Unused source is ignored.
 */
export function messageForRequest(method: string, opts: { query?: Record<string, unknown>; body?: unknown }): string {
  const m = method.toUpperCase();
  if (m === "GET" || m === "DELETE") return orderString(opts.query ?? {});
  if (m === "POST" || m === "PUT" || m === "PATCH") {
    const body = opts.body;
    return body && typeof body === "object" && !Array.isArray(body) ? orderString(body as Record<string, unknown>) : "";
  }
  return orderString(opts.query ?? {});
}

export interface SignOptions {
  message: string;
  nonce: number | string;
  appName: string;
  accessKey: string;
  apiSecret: string;
}

/** signature = lowercase hex HMAC-SHA256(apiSecret, message + nonce + appName + accessKey). */
export function sign(opts: SignOptions): string {
  const signMsg = `${opts.message}${opts.nonce}${opts.appName}${opts.accessKey}`;
  return createHmac("sha256", opts.apiSecret).update(signMsg).digest("hex");
}

export interface AdminGatewayClientOptions {
  baseUrl: string;
  accessKey: string;
  apiSecret: string;
  appName: string;
  fetch?: FetchLike;
  /** Epoch milliseconds; defaults to Date.now. */
  now?: () => number;
  timeoutMs?: number;
}

export interface ExchangeResult {
  identifier: string;
  token: string;
  auth_type?: string;
  [key: string]: unknown;
}

export interface TokenResult {
  identifier: string;
  token: string;
}

export interface RequestOptions {
  method: string;
  path: string;
  query?: Record<string, unknown>;
  body?: unknown;
}

export interface GatewayResponse {
  httpStatus: number;
  code?: number | string;
  body: unknown;
}

const CODE_MESSAGES: Record<number, string> = {
  40003: "invalid gateway request parameters",
  40005: "user is not authorised for the admin gateway",
  40006: "invalid request body",
  40011: "signature invalid: check the app name/secret pair, clock skew ±30s",
  40057: "permission denied (write)",
  40063: "permission denied (read)",
  40077: "unregistered gateway route",
};

const DEFAULT_TIMEOUT_MS = 10_000;
// A gateway answer larger than this is not something we can show a user; refuse it rather than buffer it all.
const MAX_BODY_BYTES = 2 * 1024 * 1024;

interface RawResponse {
  httpStatus: number;
  parsed: unknown;
  text: string;
}

function parseBody(text: string): unknown {
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function extractCode(body: unknown): number | string | undefined {
  const rec = asRecord(body);
  const code = rec?.code;
  return typeof code === "number" || typeof code === "string" ? code : undefined;
}

/** A client for an admin gateway's signed-ticket login and token calls. */
export class AdminGatewayClient {
  private readonly baseUrl: string;
  private readonly accessKey: string;
  private readonly apiSecret: string;
  private readonly appName: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(opts: AdminGatewayClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.accessKey = opts.accessKey;
    this.apiSecret = opts.apiSecret;
    this.appName = opts.appName;
    this.fetchImpl = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Error messages are user-visible and logged, so nothing that identifies the requester or the credentials survives. */
  private scrub(text: string, extra: string[] = []): string {
    let out = text;
    for (const secret of [this.apiSecret, this.accessKey, ...extra]) {
      if (secret) out = out.split(secret).join("***");
    }
    return out;
  }

  private buildError(
    step: GatewayStep,
    httpStatus: number,
    code: number | undefined,
    serverMessage?: string,
    extraSecrets: string[] = [],
  ): GatewayError {
    const mapped = code !== undefined ? CODE_MESSAGES[code] : undefined;
    let message: string;
    if (mapped && code !== undefined) {
      message = `${mapped} (code ${code})`;
    } else if (code !== undefined) {
      const detail = serverMessage ? `: ${this.scrub(serverMessage, extraSecrets)}` : "";
      message = `gateway ${step} failed: HTTP ${httpStatus}, code ${code}${detail}`;
    } else if (httpStatus !== 0) {
      message = `gateway ${step} failed: HTTP ${httpStatus}`;
    } else {
      message = `gateway ${step} failed${serverMessage ? `: ${this.scrub(serverMessage, extraSecrets)}` : ""}`;
    }
    return new GatewayError(step, httpStatus, code, message);
  }

  private async send(url: string, init: RequestInit, step: GatewayStep, extraSecrets: string[] = []): Promise<RawResponse> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { ...init, signal });
    } catch (err) {
      const e = err as { name?: string; message?: string };
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        throw new GatewayError(step, 0, undefined, `gateway ${step} timed out after ${this.timeoutMs}ms`);
      }
      const rawMessage = typeof e?.message === "string" ? e.message : "network error";
      // Network errors can embed the request URL (query carries access_key, signature and the user's email); scrub it.
      throw new GatewayError(step, 0, undefined, this.scrub(`gateway ${step} network error: ${rawMessage}`, extraSecrets));
    }
    let text: string;
    try {
      // Refuse before reading anything when the server already says it is too large.
      const declared = Number(res.headers?.get?.("content-length"));
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        throw new GatewayError(step, res.status, undefined, `gateway ${step} response too large (${declared} bytes)`);
      }
      text = await this.readBody(res, step);
    } catch (err) {
      if (err instanceof GatewayError) throw err;
      const e = err as { name?: string };
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        throw new GatewayError(step, 0, undefined, `gateway ${step} timed out after ${this.timeoutMs}ms`);
      }
      throw new GatewayError(step, 0, undefined, `gateway ${step} failed reading response`);
    }
    return { httpStatus: res.status, parsed: parseBody(text), text };
  }

  /** Read the body with a byte counter: stream when the fetch result has one, so a lie about Content-Length or a chunked reply past the cap never gets buffered whole. Errors carry the failing step. */
  private async readBody(res: Response, step: GatewayStep): Promise<string> {
    if (res.body instanceof ReadableStream) {
      const chunks: Uint8Array[] = [];
      let seen = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        seen += chunk.byteLength;
        if (seen > MAX_BODY_BYTES) {
          await (res.body as ReadableStream<Uint8Array>).cancel().catch(() => {});
          throw new GatewayError(step, res.status, undefined, `gateway ${step} response too large (${seen} bytes)`);
        }
        chunks.push(chunk);
      }
      const bytes = new Uint8Array(seen);
      let at = 0;
      for (const c of chunks) {
        bytes.set(c, at);
        at += c.byteLength;
      }
      return new TextDecoder().decode(bytes);
    }
    const text = await res.text();
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > MAX_BODY_BYTES) throw new GatewayError(step, res.status, undefined, `gateway ${step} response too large (${bytes} bytes)`);
    return text;
  }

  private buildUrl(path: string, query?: Record<string, unknown>): string {
    let url = `${this.baseUrl}${path}`;
    if (query) {
      const usp = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        usp.append(key, String(value));
      }
      const qs = usp.toString();
      if (qs) url += (url.includes("?") ? "&" : "?") + qs;
    }
    return url;
  }

  /** Step 1: GET a single-use signed ticket for the user's email. */
  async getTicket(email: string): Promise<string> {
    if (!email) {
      throw new GatewayError("ticket", 0, undefined, "gateway ticket failed: email is required");
    }
    const nonce = Math.floor(this.now() / 1000);
    const message = orderString({ email });
    const signature = sign({ message, nonce, appName: this.appName, accessKey: this.accessKey, apiSecret: this.apiSecret });
    const raw = await this.send(
      this.buildUrl("/okta/api/v1/ticket", { email, access_key: this.accessKey, nonce, signature }),
      { method: "GET", headers: { "X-AUTH-TYPE": "INTERNAL", accept: "application/json" } },
      "ticket",
      [signature, email],
    );
    const rec = asRecord(raw.parsed);
    const code = extractCode(raw.parsed);
    if (raw.httpStatus < 200 || raw.httpStatus >= 300 || (code !== undefined && code !== 2000) || !rec) {
      const serverMessage = typeof rec?.msg === "string" ? rec.msg : typeof rec?.message === "string" ? rec.message : undefined;
      throw this.buildError("ticket", raw.httpStatus, typeof code === "number" ? code : undefined, serverMessage, [signature, email]);
    }
    const ticket = rec.data;
    if (typeof ticket !== "string" || ticket === "") {
      throw new GatewayError("ticket", raw.httpStatus, undefined, "gateway ticket failed: missing ticket in response");
    }
    return ticket;
  }

  /** Step 2: exchange the ticket for the user's session token. No signature, no auth headers. */
  async exchangeTicket(ticket: string): Promise<ExchangeResult> {
    if (!ticket) {
      throw new GatewayError("exchange", 0, undefined, "gateway exchange failed: ticket is required");
    }
    const raw = await this.send(
      this.buildUrl("/okta/api/v1/ticket"),
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ ticket }),
      },
      "exchange",
      [ticket],
    );
    const rec = asRecord(raw.parsed);
    const code = extractCode(raw.parsed);
    if (raw.httpStatus < 200 || raw.httpStatus >= 300 || (code !== undefined && code !== 2000) || !rec) {
      const serverMessage = typeof rec?.msg === "string" ? rec.msg : typeof rec?.message === "string" ? rec.message : undefined;
      throw this.buildError("exchange", raw.httpStatus, typeof code === "number" ? code : undefined, serverMessage, [ticket]);
    }
    const data = asRecord(rec.data);
    if (!data || typeof data.token !== "string" || data.token === "" || typeof data.identifier !== "string" || data.identifier === "") {
      throw new GatewayError("exchange", raw.httpStatus, undefined, "gateway exchange failed: missing identifier or token in response");
    }
    return data as ExchangeResult;
  }

  /** Steps 1 + 2 back to back. */
  async tokenFor(email: string): Promise<TokenResult> {
    const ticket = await this.getTicket(email);
    try {
      const result = await this.exchangeTicket(ticket);
      return { identifier: result.identifier, token: result.token };
    } catch (err) {
      if (err instanceof GatewayError) {
        const scrubbed = this.scrub(err.message, [ticket]);
        if (scrubbed !== err.message) {
          throw new GatewayError("exchange", err.httpStatus, err.code, scrubbed);
        }
      }
      throw err;
    }
  }

  /**
   * Business call through the gateway with `Authorization: <token>` (raw, no Bearer).
   * Never throws on HTTP failures: returns status, body code (if present) and body.
   * Network/timeout failures throw GatewayError.
   */
  async request(token: string, opts: RequestOptions): Promise<GatewayResponse> {
    const method = opts.method.toUpperCase();
    const url = this.buildUrl(opts.path, opts.query);
    const headers: Record<string, string> = {
      Authorization: token,
      accept: "application/json",
    };
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    const raw = await this.send(url, init, "request", [token]);
    return { httpStatus: raw.httpStatus, code: extractCode(raw.parsed), body: raw.parsed };
  }
}
