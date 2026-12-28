import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { parseAllDocuments } from "yaml";

export interface Rule {
  apiGroups: string[];
  resources: string[];
  verbs: string[];
  [k: string]: unknown;
}

/** The chart's ClusterRoles without helm: whole-line directives go, inline ones become a word. */
export function chartDocs(file: string): Record<string, any>[] {
  const text = readFileSync(`deploy/helm/cluster-reader/templates/${file}`, "utf8")
    .replace(/^\s*\{\{[^}]*\}\}\s*$/gm, "")
    .replace(/\{\{[^}]*\}\}/g, "x");
  return parseAllDocuments(text).map((d) => {
    if (d.errors.length) throw d.errors[0]!;
    return d.toJS() as Record<string, any>;
  });
}

export const chartRules = (): Rule[] => chartDocs("clusterroles.yaml").flatMap((d) => d.rules as Rule[]);

/** Whether RBAC `rules` let a request through, as the API server decides it (GET of a list is `list`). */
export function allowed(rules: Rule[], method: string, path: string): boolean {
  const m = /^\/(?:api\/v1|apis\/([^/]+)\/v1)(?:\/namespaces\/[^/]+(?=\/))?\/([a-z]+)(?:\/([^/]+)(?:\/([a-z]+))?)?$/.exec(path);
  if (!m) return false;
  const [, group = "", resource, name, sub] = m;
  const verb = method === "GET" ? (name ? "get" : "list") : method === "DELETE" ? "delete" : method === "POST" ? "create" : "update";
  const full = sub ? `${resource}/${sub}` : resource!;
  return rules.some((r) => r.apiGroups.includes(group) && r.resources.includes(full) && r.verbs.includes(verb));
}

export interface FakeKube {
  url: string;
  requests: { method: string; path: string; params: Record<string, string>; auth: string | undefined }[];
  /** Path (without query) -> object, log text, a function of the parameters, or "hang". */
  routes: Record<string, unknown>;
  close(): void;
}

/** A Kubernetes API server on node:http that enforces the chart's own RBAC rules. */
export async function fakeKube(routes: Record<string, unknown>, rules = chartRules()): Promise<FakeKube> {
  const requests: FakeKube["requests"] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const params = Object.fromEntries(url.searchParams);
    requests.push({ method: req.method!, path: url.pathname, params, auth: req.headers.authorization });
    const status = (code: number, message: string) => void res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify({ kind: "Status", code, message }));
    if (!allowed(rules, req.method!, url.pathname)) return status(403, `forbidden: ${url.pathname}`);
    let r = routes[url.pathname];
    if (typeof r === "function") r = r(params);
    if (r === "hang") return;
    if (r instanceof Error) return status(400, r.message);
    if (r === undefined) return status(404, `"${url.pathname.split("/").at(-1)}" not found`);
    res.writeHead(200).end(typeof r === "string" ? r : JSON.stringify(r));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    routes,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
