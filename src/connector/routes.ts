import { z } from "zod";
import { projectList } from "../gitlab-projects.js";
import type { ConnectorQuery } from "./protocol.js";

// Every call the connector makes for Moose (docs/design/027 §3). Deny by default: a method and path must match one
// row, only that row's query and body fields pass, and the connector builds the URL itself. No row approves, merges,
// deletes, or changes members, settings, variables or webhooks.

export const LEVELS = ["read", "comment"] as const;
export type Level = (typeof LEVELS)[number];

const int = (max: number) => z.string().regex(/^[1-9]\d{0,8}$/).refine((v) => Number(v) <= max);
const page = { per_page: int(100).optional(), page: int(10_000).optional() };
const sha = z.string().regex(/^[0-9a-f]{7,64}$/);
const filePath = z.string().min(1).max(1024);

/**
 * GitLab runs a line such as `/merge` or `/approve` of a comment with the token's permissions. No line end in the
 * indent, or a run of U+2028 is read once from each of them.
 */
const QUICK_ACTION = /(^|[\n\r\u2028\u2029])[^\S\n\r\u2028\u2029]*\/[a-z]/i;
const text = z.string().refine((v) => !QUICK_ACTION.test(v), "holds a quick action");

const noteBody = z.strictObject({ body: text });
const position = z.strictObject({
  position_type: z.literal("text"),
  base_sha: sha,
  start_sha: sha,
  head_sha: sha,
  old_path: filePath,
  new_path: filePath,
  new_line: z.number().int().positive(),
  old_line: z.number().int().positive().optional(),
});

interface Row {
  level: Level;
  method: ConnectorQuery["method"];
  /** Segments; `{name}` is checked by `SEGMENTS`. */
  path: string;
  query?: z.ZodType<Record<string, string | undefined>>;
  body?: z.ZodType;
}

const MR = "/projects/{project}/merge_requests";
const get = (path: string, query: z.ZodRawShape = {}): Row => ({ level: "read", method: "GET", path, query: z.strictObject(query) as never });
const write = (method: "POST" | "PUT", path: string, body: z.ZodType): Row => ({ level: "comment", method, path, body });

const MR_LIST = {
  scope: z.literal("all"),
  state: z.enum(["all", "opened"]),
  order_by: z.literal("updated_at"),
  sort: z.literal("asc"),
  updated_after: z.iso.datetime(),
  ...page,
};

export const ROUTES: readonly Row[] = [
  get("/user"),
  get("/projects/{project}"),
  get("/projects/{project}/members/all/{id}"),
  get(MR, MR_LIST),
  // Under a `group/*` entry only; the connector filters what it answers.
  get("/groups/{group}/merge_requests", MR_LIST),
  get(`${MR}/{id}`),
  get(`${MR}/{id}/diffs`, page),
  get(`${MR}/{id}/discussions`, page),
  get("/projects/{project}/pipelines/{id}/jobs", { per_page: int(100).optional() }),
  get("/projects/{project}/jobs/{id}/trace"),
  get("/projects/{project}/repository/files/{file}", { ref: z.string().min(1).max(255) }),
  get("/projects/{project}/repository/commits/{sha}"),
  write("POST", `${MR}/{id}/discussions`, z.strictObject({ body: text, position })),
  write("POST", `${MR}/{id}/notes`, noteBody),
  write("POST", `${MR}/{id}/discussions/{discussion}/notes`, noteBody),
  write("PUT", `${MR}/{id}/notes/{id}`, noteBody),
  write("PUT", `${MR}/{id}/discussions/{discussion}`, z.strictObject({ resolved: z.boolean() })),
];

const SEGMENTS: Record<string, (value: string) => boolean> = {
  "{id}": (v) => /^[1-9]\d{0,15}$/.test(v),
  "{sha}": (v) => sha.safeParse(v).success,
  "{discussion}": (v) => /^[\w-]{1,64}$/.test(v),
  // One encoded segment that holds a whole path.
  // eslint-disable-next-line no-control-regex
  "{file}": (v) => filePath.safeParse(v).success && !/[\x00-\x1f]/.test(v) && v.split("/").every((part) => part && part !== "." && part !== ".."),
};

export type Checked =
  | { ok: true; row: string; project?: string; group?: string; iid?: number; url: string; body?: string; trace: boolean }
  | { ok: false; reason: string };

/** The request a query becomes, under `base` (…/api/v4) and on `projects` only; or why it is refused. */
export function checkCall(q: ConnectorQuery, o: { base: string; projects: readonly string[]; allow: readonly Level[] }): Checked {
  const no = (reason: string): Checked => ({ ok: false, reason });
  if (!q.path.startsWith("/")) return no("the path is not one");
  let parts: string[];
  try {
    parts = q.path.slice(1).split("/").map(decodeURIComponent);
    for (const p of parts) encodeURIComponent(p);
  } catch {
    return no("the path is malformed");
  }
  if (parts.some((p) => p === "" || p === "." || p === "..")) return no("the path has a dot or empty segment");

  const row = ROUTES.find((r) => {
    const want = r.path.slice(1).split("/");
    return r.method === q.method && want.length === parts.length && want.every((w, i) => (w === "{project}" || w === "{group}" ? true : SEGMENTS[w] ? SEGMENTS[w](parts[i]!) : w === parts[i]));
  });
  if (!row) return no("no such call");
  if (!o.allow.includes(row.level)) return no(`${row.level} is not allowed`);

  const want = row.path.slice(1).split("/");
  let project: string | undefined;
  let iid: number | undefined;
  const listed = projectList(o.projects);
  let group: string | undefined;
  const g = want.indexOf("{group}");
  if (g >= 0) {
    group = parts[g]!;
    if (!listed.coversGroup(group)) return no("the group is not listed");
  }
  const at = want.indexOf("{project}");
  if (at >= 0) {
    // The URL takes the spelling of an exact entry.
    project = listed.find(parts[at]!);
    if (!project) return no("the project is not listed");
    parts[at] = project;
    if (want[at + 1] === "merge_requests" && want[at + 2] === "{id}") iid = Number(parts[at + 2]);
  }

  const params = new URLSearchParams(q.search);
  const fields = Object.fromEntries(params);
  if (Object.keys(fields).length !== [...params].length) return no("a query field is repeated");
  const query = (row.query ?? z.strictObject({})).safeParse(fields);
  if (!query.success) return no("a query field is not allowed");
  let body: string | undefined;
  if (row.body) {
    const parsed = row.body.safeParse(q.body);
    if (!parsed.success) return no(parsed.error.issues.some((i) => i.message === "holds a quick action") ? "the text holds a quick action" : "the body is not allowed");
    body = JSON.stringify(parsed.data);
  } else if (q.body !== undefined) return no("this call takes no body");

  const search = new URLSearchParams(query.data as Record<string, string>).toString();
  const url = `${o.base}/${parts.map(encodeURIComponent).join("/")}${search && `?${search}`}`;
  return { ok: true, row: `${row.method} ${row.path}`, ...(project && { project }), ...(group !== undefined && { group }), ...(iid !== undefined && { iid }), url, ...(body !== undefined && { body }), trace: row.path.endsWith("/trace") };
}
