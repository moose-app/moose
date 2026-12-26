import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

// The reader's Kubernetes API client: GET only, with the Pod's own ServiceAccount. The token and the CA are read for
// each request, so a rotated one is used at once.

const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";
/** One API response. A page of a list stays well under it; past it the query has to be narrowed. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export class KubeError extends Error {
  constructor(
    /** The API's HTTP status, or why there is none. */
    public readonly status: number | "too_large" | "network",
    message: string,
  ) {
    super(message);
    this.name = "KubeError";
  }
}

export interface Kube {
  /** The response body of one GET. `path` is built by code (queries.ts) from checked names. */
  get(path: string, params: Record<string, string>, signal: AbortSignal): Promise<string>;
}

export interface KubeOptions {
  /** https://<host>:<port>; plain http only in tests. */
  server: string;
  tokenFile: string;
  caFile?: string;
  maxBodyBytes?: number;
}

/** The API server and ServiceAccount files every Pod gets. */
export function inClusterKube(env: NodeJS.ProcessEnv): KubeOptions | undefined {
  const host = env.KUBERNETES_SERVICE_HOST;
  if (!host) return undefined;
  return { server: `https://${host.includes(":") ? `[${host}]` : host}:${env.KUBERNETES_SERVICE_PORT || "443"}`, tokenFile: `${SA_DIR}/token`, caFile: `${SA_DIR}/ca.crt` };
}

export function createKube(o: KubeOptions): Kube {
  const maxBytes = o.maxBodyBytes ?? MAX_BODY_BYTES;
  return {
    async get(path, params, signal) {
      const url = new URL(path, o.server);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      const [token, ca] = await Promise.all([readFile(o.tokenFile, "utf8"), o.caFile ? readFile(o.caFile) : undefined]);
      return new Promise<string>((resolve, reject) => {
        const fail = (err: Error) => reject(err instanceof KubeError || signal.aborted ? err : new KubeError("network", (err as NodeJS.ErrnoException).code ?? "connection failed"));
        const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
          url,
          { method: "GET", headers: { authorization: `Bearer ${token.trim()}`, accept: "application/json, */*" }, signal, ...(ca && { ca }) },
          (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (c: Buffer) => {
              size += c.length;
              if (size <= maxBytes) return void chunks.push(c);
              // Destroyed without the error: with the whole body already in, the socket is free of this request, and
              // an error on it would have no listener.
              reject(new KubeError("too_large", "the API's response is too large; narrow the query"));
              req.destroy();
            });
            res.on("error", fail);
            res.on("end", () => {
              const body = Buffer.concat(chunks).toString("utf8");
              if (res.statusCode === 200) resolve(body);
              else reject(new KubeError(res.statusCode ?? 0, statusMessage(body) ?? `HTTP ${res.statusCode}`));
            });
          },
        );
        req.on("error", fail);
        req.end();
      });
    },
  };
}

/** The message of the `Status` object the API answers an error with. */
function statusMessage(body: string): string | undefined {
  try {
    const m = (JSON.parse(body) as { message?: unknown } | null)?.message;
    return typeof m === "string" ? m : undefined;
  } catch {
    return undefined;
  }
}
