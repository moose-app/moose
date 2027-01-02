import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { KubeOptions } from "../cluster-reader/kube.js";

// The executor's whole use of the Kubernetes API: read one Deployment, patch one. Its Role grants no more.

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

export class KubeError extends Error {
  /** No status: the request may or may not have reached the server. */
  constructor(
    readonly status: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = "KubeError";
  }
}

export interface Deployment {
  metadata?: { generation?: number; deletionTimestamp?: string; labels?: Record<string, string> };
  spec?: { replicas?: number; paused?: boolean; template?: { metadata?: { annotations?: Record<string, string> } } };
  status?: {
    observedGeneration?: number;
    replicas?: number;
    updatedReplicas?: number;
    availableReplicas?: number;
    conditions?: { type?: string; status?: string; reason?: string }[];
  };
}

export interface Kube {
  get(namespace: string, name: string): Promise<Deployment>;
  patch(namespace: string, name: string, patch: object): Promise<Deployment>;
}

export function createKube(o: KubeOptions): Kube {
  async function send(method: "GET" | "PATCH", namespace: string, name: string, body?: string): Promise<Deployment> {
    const url = new URL(`/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments/${encodeURIComponent(name)}`, o.server);
    // Read for each request, so a rotated token or CA is used at once.
    const [token, ca] = await Promise.all([readFile(o.tokenFile, "utf8"), o.caFile ? readFile(o.caFile) : undefined]);
    return new Promise((resolve, reject) => {
      const headers = {
        authorization: `Bearer ${token.trim()}`,
        accept: "application/json",
        ...(body && { "content-type": "application/merge-patch+json", "content-length": Buffer.byteLength(body) }),
      };
      const fail = (err: Error) => reject(err instanceof KubeError ? err : new KubeError(undefined, (err as NodeJS.ErrnoException).code ?? err.name));
      const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, { method, headers, signal: AbortSignal.timeout(TIMEOUT_MS), ...(ca && { ca }) }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          if ((size += c.length) <= MAX_BODY_BYTES) return void chunks.push(c);
          reject(new KubeError(undefined, "response too large"));
          req.destroy();
        });
        res.on("error", fail);
        res.on("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Deployment & { message?: string };
            if (res.statusCode === 200) resolve(parsed);
            else reject(new KubeError(res.statusCode, parsed.message ?? `HTTP ${res.statusCode}`));
          } catch {
            reject(new KubeError(res.statusCode === 200 ? undefined : res.statusCode, `HTTP ${res.statusCode}, not JSON`));
          }
        });
      });
      req.on("error", fail);
      req.end(body);
    });
  }
  return { get: (ns, name) => send("GET", ns, name), patch: (ns, name, patch) => send("PATCH", ns, name, JSON.stringify(patch)) };
}
