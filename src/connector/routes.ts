import { z } from "zod";
import { ciPath, DENIED_PATHS, pathMatches, Refused, safePath } from "../guardrails/patch.js";
import { projectList } from "../gitlab-projects.js";
import { type ConnectorQuery, maxRequestBytes } from "./protocol.js";

// Every call the connector makes for Moose (docs/design/027 §3). Deny by default: a method and path must match one
// row, only that row's query and body fields pass, and the connector builds the URL itself. No row approves, merges,
// deletes, or changes members, settings, variables or webhooks.

export const LEVELS = ["read", "comment", "publish"] as const;
export type Level = (typeof LEVELS)[number];

const int = (max: number) =>
  z
    .string()
    .regex(/^[1-9]\d{0,8}$/)
    .refine((v) => Number(v) <= max);
const page = { per_page: int(100).optional(), page: int(10_000).optional() };
const sha = z.string().regex(/^[0-9a-f]{7,64}$/);
const filePath = z.string().min(1).max(1024);

/**
 * GitLab runs a line such as `/merge` or `/approve` of a comment with the token's permissions. No line end in the
 * indent, or a run of U+2028 is read once from each of them.
 */
const QUICK_ACTION = /(^|[\n\r\u2028\u2029])[^\S\n\r\u2028\u2029]*\/[a-z]/i;
/** GitLab deletes every `\r` before it looks, so `/\rmerge` is `/merge`; here a lone `\r` ends a line too. */
const text = z.string().refine((v) => !QUICK_ACTION.test(v) && !QUICK_ACTION.test(v.replaceAll("\r", "")), "holds a quick action");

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

/** Reads made before a write, with its own token, and why their answers forbid it. A 404 answers undefined. */
interface Look {
  paths: string[];
  refuse: (answers: unknown[]) => string | undefined;
}

interface CheckOptions {
  branchPrefix: string;
  project: string;
  /** The call's own path. */
  path: string;
}

interface Row {
  /** `publish`: for the publishing account alone. */
  level: Level;
  /** A `read` that code changes make too, as the publishing account. */
  publisher?: true;
  method: ConnectorQuery["method"];
  /** Segments; `{name}` is checked by `SEGMENTS`. */
  path: string;
  query?: z.ZodType<Record<string, string | undefined>>;
  body?: z.ZodType;
  /** What the schema cannot say: why the body is refused, or what to look at first. */
  check?: (body: never, o: CheckOptions) => string | Look | undefined;
}

const MR = "/projects/{project}/merge_requests";
const get = (path: string, query: z.ZodRawShape = {}, level: Level = "read"): Row => ({ level, method: "GET", path, query: z.strictObject(query) as never });
/** Also a call of the publishing account. */
const both = (path: string, query?: z.ZodRawShape): Row => ({ ...get(path, query), publisher: true });
const write = (method: "POST" | "PUT", path: string, body: z.ZodType): Row => ({ level: "comment", method, path, body });

const MR_LIST = {
  scope: z.literal("all"),
  state: z.enum(["all", "opened"]),
  order_by: z.literal("updated_at"),
  sort: z.literal("asc"),
  updated_after: z.iso.datetime(),
  ...page,
};

const ref = z.string().min(1).max(255);
const fullSha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

// Strict, so no `force`, `start_branch`, `start_project`, `previous_path` or `execute_filemode`. `last_commit_id` makes
// GitLab refuse the same commit a second time.
const commitBody = z.strictObject({
  branch: ref,
  start_sha: fullSha.optional(),
  commit_message: text.min(1).max(2000),
  actions: z
    .array(
      z.discriminatedUnion("action", [
        z.strictObject({ action: z.literal("create"), file_path: filePath, content: z.string(), encoding: z.literal("base64") }),
        z.strictObject({ action: z.literal("update"), file_path: filePath, content: z.string(), encoding: z.literal("base64"), last_commit_id: sha }),
        z.strictObject({ action: z.literal("delete"), file_path: filePath, last_commit_id: sha }),
      ]),
    )
    .min(1)
    .max(100),
});
const mergeRequestBody = z.strictObject({
  source_branch: ref,
  target_branch: ref,
  // One line.
  title: z.string().regex(/^Draft: [^\p{Cc}\u2028\u2029]{1,240}$/u, "must start with Draft: and be one line"),
  description: text,
  remove_source_branch: z.literal(true),
});

/** As Moose names a change's branch: the prefix, then one plain segment. */
const outside = (branch: string, prefix: string) =>
  branch.startsWith(prefix) && /^[\w-]{1,64}$/.test(branch.slice(prefix.length))
    ? undefined
    : `the branch ${JSON.stringify(branch.slice(0, 100))} is not under gitlab.branchPrefix ${JSON.stringify(prefix)}`;

/** GitLab gets paths as they are; one that only looks different after decoding or trimming is refused. */
const plainPath = (path: string) => safePath(path) && !/%[0-9a-f]{2}/i.test(path) && path.split("/").every((s) => s === s.trim());

function checkCommit(b: z.infer<typeof commitBody>, o: CheckOptions): string | Look {
  const project = `/projects/${encodeURIComponent(o.project)}`;
  const files = b.actions.map((a) => a.file_path);
  const no = outside(b.branch, o.branchPrefix);
  if (no) return no;
  if (!files.every(plainPath)) return "a file path is not plain";
  if (files.some((f) => DENIED_PATHS.some((p) => pathMatches(p, f)))) return "it changes a CI or protected file";
  return {
    paths: [project, `${project}/repository/branches/${encodeURIComponent(b.branch)}`, ...(b.start_sha ? [`${project}/repository/commits/${b.start_sha}/refs?type=branch&per_page=1`] : [])],
    refuse([found, branch, startIn]) {
      const info = found as { default_branch?: string; ci_config_path?: string | null } | undefined;
      const at = branch as { default?: boolean; protected?: boolean } | undefined;
      if (!info) return "the project cannot be read";
      if (b.branch === info.default_branch || (at && (at.default !== false || at.protected !== false))) return "the branch is the default or a protected one";
      if (at && b.start_sha) return "start_sha is for a new branch, and this one exists";
      if (!at && !b.start_sha) return "the branch does not exist, and there is no start_sha to make it from";
      try {
        const ci = ciPath(info.ci_config_path ?? "", o.project);
        if (files.some((f) => pathMatches(ci, f))) return "it changes the project's CI file";
      } catch (err) {
        if (err instanceof Refused) return err.message;
        throw err;
      }
      // GitLab also holds the commits of forks' merge requests, whose CI files nobody here accepted.
      return b.start_sha && !(Array.isArray(startIn) && startIn.length) ? "start_sha is on no branch of the project" : undefined;
    },
  };
}

/** The source branch of a merge request to describe: under the prefix, and not a fork's of that name. */
const ownMergeRequest = (_: unknown, o: CheckOptions): Look => ({
  paths: [o.path],
  refuse([found]) {
    const mr = found as { source_branch?: string; source_project_id?: number; target_project_id?: number } | undefined;
    if (!mr) return "there is no such merge request";
    if (mr.source_project_id === undefined || mr.source_project_id !== mr.target_project_id) return "the merge request comes from another project";
    return outside(mr.source_branch ?? "", o.branchPrefix);
  },
});

export const ROUTES: readonly Row[] = [
  both("/user"),
  both("/projects/{project}"),
  both("/projects/{project}/members/all/{id}"),
  get(MR, MR_LIST),
  // Under a `group/*` entry only; the connector filters what it answers.
  get("/groups/{group}/merge_requests", MR_LIST),
  both(`${MR}/{id}`),
  get(`${MR}/{id}/diffs`, page),
  get(`${MR}/{id}/discussions`, page),
  both("/projects/{project}/pipelines/{id}/jobs", { per_page: int(100).optional() }),
  both("/projects/{project}/jobs/{id}/trace"),
  both("/projects/{project}/repository/files/{file}", { ref }),
  both("/projects/{project}/repository/commits/{sha}"),
  write("POST", `${MR}/{id}/discussions`, z.strictObject({ body: text, position })),
  write("POST", `${MR}/{id}/notes`, noteBody),
  write("POST", `${MR}/{id}/discussions/{discussion}/notes`, noteBody),
  write("PUT", `${MR}/{id}/notes/{id}`, noteBody),
  write("PUT", `${MR}/{id}/discussions/{discussion}`, z.strictObject({ resolved: z.boolean() })),
  get(MR, { scope: z.literal("all"), state: z.literal("all"), source_branch: ref }, "publish"),
  get("/projects/{project}/repository/branches/{file}", {}, "publish"),
  get("/projects/{project}/repository/tree", { ref, path: filePath.optional(), ...page }, "publish"),
  { level: "publish", method: "POST", path: "/projects/{project}/repository/commits", body: commitBody, check: checkCommit },
  { level: "publish", method: "POST", path: MR, body: mergeRequestBody, check: (b: z.infer<typeof mergeRequestBody>, o) => outside(b.source_branch, o.branchPrefix) },
  { level: "publish", method: "PUT", path: `${MR}/{id}`, body: z.strictObject({ description: text }), check: ownMergeRequest },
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
  | { ok: true; row: string; project?: string; group?: string; iid?: number; url: string; body?: string; trace: boolean; look?: { urls: string[]; refuse: Look["refuse"] } }
  | { ok: false; reason: string };

/** The request a query becomes, under `base` (…/api/v4) and on `projects` only; or why it is refused. */
export function checkCall(q: ConnectorQuery, o: { base: string; projects: readonly string[]; allow: readonly Level[]; branchPrefix?: string }): Checked {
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

  const rows = ROUTES.filter((r) => {
    const want = r.path.slice(1).split("/");
    return r.method === q.method && want.length === parts.length && want.every((w, i) => (w === "{project}" || w === "{group}" ? true : SEGMENTS[w] ? SEGMENTS[w](parts[i]!) : w === parts[i]));
  });
  if (!rows.length) return no("no such call");
  // The publishing account makes the calls of code changes and no other, and no other account makes those of `publish`.
  const row = rows.find((r) => (q.as === "publish" ? r.level === "publish" || r.publisher : r.level !== "publish"));
  if (!row) return no(q.as === "publish" ? "not a call of the publishing account" : "only the publishing account makes this call");
  const level = q.as === "publish" ? "publish" : row.level;
  if (!o.allow.includes(level)) return no(`${level} is not allowed`);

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
  let look: Look | undefined;
  const path = `/${parts.map(encodeURIComponent).join("/")}`;
  if (row.body) {
    const parsed = row.body.safeParse(q.body);
    if (!parsed.success)
      return no(
        parsed.error.issues.some((i) => i.message === "holds a quick action")
          ? "the text holds a quick action"
          : `the body is not allowed: ${parsed.error.issues[0]!.path.join(".")} ${parsed.error.issues[0]!.message}`.slice(0, 200),
      );
    body = JSON.stringify(parsed.data);
    if (Buffer.byteLength(body) > maxRequestBytes(q)) return no("the body is too large");
    const checked = row.check?.(parsed.data as never, { branchPrefix: o.branchPrefix!, project: project!, path });
    if (typeof checked === "string") return no(checked);
    look = checked;
  } else if (q.body !== undefined) return no("this call takes no body");

  const search = new URLSearchParams(query.data as Record<string, string>).toString();
  const url = `${o.base}${path}${search && `?${search}`}`;
  return {
    ok: true,
    row: `${row.method} ${row.path}`,
    ...(project && { project }),
    ...(group !== undefined && { group }),
    ...(iid !== undefined && { iid }),
    url,
    ...(body !== undefined && { body }),
    trace: row.path.endsWith("/trace"),
    ...(look && { look: { urls: look.paths.map((p) => o.base + p), refuse: look.refuse } }),
  };
}
