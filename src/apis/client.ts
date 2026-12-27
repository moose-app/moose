import type { Config } from "../config/index.js";
import type { ApiCall } from "./request.js";

// HTTP to a configured API with its read-only credential (docs/design/024-api-operations.md §4). It is only ever used
// for reads: the bot holds no credential that could write.

const TIMEOUT_MS = 30_000;
const MAX_ANSWER_BYTES = 5 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 30 * 1024 * 1024;

export type ApiConfig = Config["apis"][string];

export type Answer = { status: number; json?: unknown } | { error: string };

export class ApiClient {
  private readonly headers: Record<string, string> = {};
  private readonly base: URL;

  /** Throws when a header's env var is not set or cannot be sent. */
  constructor(
    private readonly cfg: Pick<ApiConfig, "baseUrl" | "spec" | "headersFromEnv">,
    env: NodeJS.ProcessEnv,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    for (const [header, name] of Object.entries(cfg.headersFromEnv)) {
      const v = env[name];
      if (!v) throw new Error(`env var ${name} (header ${header}) is not set`);
      // Said here by its name: fetch would put the value itself into its error.
      if (/[^\t\x20-\x7e\x80-\xff]/.test(v)) throw new Error(`env var ${name} (header ${header}) has a character that no header can have, such as a line break`);
      this.headers[header] = v;
    }
    this.base = new URL(cfg.baseUrl);
  }

  get host(): string {
    return this.base.host;
  }

  /** Runs a read. Never throws: what went wrong is the answer. */
  async read(call: Pick<ApiCall, "op" | "target" | "headers">, signal?: AbortSignal): Promise<Answer> {
    if (!call.op.read) return { error: "not a read" };
    const url = `${this.base.origin}${this.base.pathname.replace(/\/+$/, "")}${call.target}`;
    const parsed = new URL(url);
    // A URL parser may still read the path its own way (`/./`): then it is not the one that was checked.
    if (`${parsed.origin}${parsed.pathname}${parsed.search}` !== url) return { error: "the path is not a plain one" };
    try {
      const res = await this.get(url, { method: call.op.method, headers: { ...call.headers, accept: "application/json", ...this.headers } }, signal);
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        return { status: res.status };
      }
      const text = await bodyOf(res, MAX_ANSWER_BYTES);
      if (!text.trim()) return { status: res.status };
      try {
        return { status: res.status, json: JSON.parse(text) };
      } catch {
        return res.ok ? { error: `HTTP ${res.status} without JSON` } : { status: res.status };
      }
    } catch (err) {
      return { error: reasonOf(err) };
    }
  }

  /** The API's document. Gets the credential only where the API itself is: elsewhere it is none of that host's. */
  async document(): Promise<string> {
    const own = new URL(this.cfg.spec).origin === this.base.origin;
    const res = await this.get(this.cfg.spec, { headers: { accept: "application/json, application/yaml;q=0.9, */*;q=0.5", ...(own && this.headers) } });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    return bodyOf(res, MAX_DOCUMENT_BYTES);
  }

  private get(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    // A redirect would take the credential, or the request, somewhere nobody checked.
    return this.fetchImpl(url, { ...init, redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  }
}

async function bodyOf(res: Response, max: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let got = 0;
  for await (const chunk of res.body ?? []) {
    got += chunk.length;
    if (got > max) throw new Error(`the answer is over ${Math.floor(max / 1024 / 1024)} MB`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** fetch hides the reason (ECONNREFUSED, a certificate) in `cause`. */
export function reasonOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err).slice(0, 300);
  if (err.name === "TimeoutError") return `no answer within ${TIMEOUT_MS / 1000} s`;
  const cause = err.cause instanceof Error ? ("code" in err.cause && typeof err.cause.code === "string" ? err.cause.code : err.cause.message) : undefined;
  return [err.message, cause].filter(Boolean).join(": ").slice(0, 300);
}
