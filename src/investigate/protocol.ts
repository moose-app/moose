import { z } from "zod";

// What Moose and the executor beside an investigation workspace say to each other (docs/design/036 §4, §6). Both
// import it, and both check a query and a result with it: there is no field for a command, an option or a Git revision.
// A path, pattern or glob may begin with `-` or `:(`, as a file may: what starts a program passes it as a value.

/** On the relay port; `/runners/v1/` itself is the job queue's. */
export const CALLS_PATH = "/runners/v1/calls";
/** Raised when a query or result changes shape: an executor that speaks another one gets no calls. */
export const PROTOCOL_VERSION = 1;
/** Calls one executor works on at once. */
export const MAX_SLOTS = 4;
/** One call, a checkout included. */
export const CALL_TIMEOUT_MS = 20_000;
/** A result's JSON. */
export const MAX_RESULT_BYTES = 512 * 1024;
export const MAX_PLACES = 20;
export const MAX_READ_LINES = 200;
export const MAX_COMMITS = 50;
export const MAX_NAMES = 500;
export const MAX_LINE_CHARS = 2_000;
/** Directories of one repository in the list of recent changes. */
export const MAX_DIRS = 20;

const REPO = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
/** An image's tag, with a digest or not. No `^`, `~`, `:`, `/` or `..` outside the digest, so none is a Git expression. */
const VERSION = /^(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9._+-]{0,127}(@sha256:[0-9a-f]{64})?$/;

export const repoName = z.string().regex(REPO, "not a repository name");
export const versionName = z.string().regex(VERSION, "not a version");
/** In the repository, from its root. Nothing that leaves it; the workspace also checks it against the commit's tree. */
export const repoPath = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => !/[\0-\x1f]/.test(p) && p.split("/").every((s) => s !== "" && s !== "." && s !== ".." && s.toLowerCase() !== ".git"), "not a path in the repository");
const time = z.iso.datetime();

/** The newest commit of the default branch, where a version is asked for. */
export const DEFAULT_BRANCH = "default";

const search = z.strictObject({
  pattern: z.string().min(1).max(500),
  /** All of `allowed` when absent. */
  repos: z
    .array(z.strictObject({ repo: repoName, version: versionName.optional() }))
    .min(1)
    .max(20)
    .refine((r) => new Set(r.map((x) => x.repo)).size === r.length, "each repository once")
    .optional(),
  under: repoPath.optional(),
  /** ripgrep's `--glob`, e.g. `*.go`; not a `!` exclusion. */
  glob: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^!\0-\x1f][^\0-\x1f]*$/, "not a glob")
    .optional(),
});
const read = z.strictObject({
  repo: repoName,
  version: versionName.optional(),
  path: repoPath,
  line: z.number().int().min(1).max(10_000_000).default(1),
  lines: z.number().int().min(1).max(MAX_READ_LINES).default(80),
});
const list = z.strictObject({ repo: repoName, version: versionName.optional(), path: repoPath.optional() });
const history = z
  .strictObject({
    repo: repoName,
    version: versionName.optional(),
    /** Only commits that this version does not have. */
    since: versionName.optional(),
    path: repoPath.optional(),
    /** Those that changed these lines of `path`, e.g. 120-140. */
    lines: z
      .string()
      .regex(/^[1-9]\d{0,6}-[1-9]\d{0,6}$/, "not a range such as 120-140")
      .optional(),
    limit: z.number().int().min(1).max(MAX_COMMITS).default(20),
  })
  .refine((a) => !a.lines || a.path, "lines needs path");
const diff = z.strictObject({ repo: repoName, from: versionName, version: versionName.optional(), path: repoPath.optional() });
/** Only code asks this (§5, "What changed just before"); no model is offered it. */
const changes = z.strictObject({
  since: time,
  until: time,
  /** Directories of each repository; a repository that is not named is not looked at. */
  dirs: z.record(repoName, z.array(repoPath).min(1).max(MAX_DIRS)),
});

/** What a model is offered. An executor says which it has. */
export const TOOLS = ["code_search", "code_read", "code_list", "code_history", "code_diff"] as const;
export type CodeTool = (typeof TOOLS)[number];

export const toolArgs = { code_search: search, code_read: read, code_list: list, code_history: history, code_diff: diff, changes } as const;

/**
 * A repository that the run may read. `versions`: those that ran, several in a rollout, none when nobody could say.
 * `at`: it has no running version, and is read as its default branch stood then.
 */
export const allowedRepo = z
  .strictObject({ name: repoName, versions: z.array(versionName).max(20), at: time.optional() })
  .refine((r) => r.at === undefined || r.versions.length === 0, "either versions or at");
export type AllowedRepo = z.infer<typeof allowedRepo>;

/** The triage's own; its checkouts are shared with no other. */
export const workspaceId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "not a workspace id");
const call = {
  workspace: workspaceId,
  allowed: z
    .array(allowedRepo)
    .min(1)
    .max(100)
    .refine((r) => new Set(r.map((x) => x.name)).size === r.length, "each repository once"),
};
export const querySchema = z
  .discriminatedUnion("tool", [
    z.strictObject({ ...call, tool: z.literal("code_search"), args: search }),
    z.strictObject({ ...call, tool: z.literal("code_read"), args: read }),
    z.strictObject({ ...call, tool: z.literal("code_list"), args: list }),
    z.strictObject({ ...call, tool: z.literal("code_history"), args: history }),
    z.strictObject({ ...call, tool: z.literal("code_diff"), args: diff }),
    z.strictObject({ ...call, tool: z.literal("changes"), args: changes }),
  ])
  .superRefine((q, ctx) => {
    const names = new Set(q.allowed.map((r) => r.name));
    const asked = q.tool === "code_search" ? (q.args.repos ?? []).map((r) => r.repo) : q.tool === "changes" ? Object.keys(q.args.dirs) : [q.args.repo];
    for (const name of asked) if (!names.has(name)) ctx.addIssue({ code: "custom", path: ["args"], message: `no repository "${name}" for this run; it has ${[...names].join(", ")}` });
  });
export type CodeQuery = z.infer<typeof querySchema>;
export type QueryOf<T extends CodeQuery["tool"]> = Extract<CodeQuery, { tool: T }>;

/** What an executor says of itself with each poll. */
export const pollSchema = z.object({ protocol: z.number().int(), tools: z.array(z.string().max(64)).max(32) });

/** Why an executor that said this gets no calls, or undefined. */
export function incompatible(body: unknown): string | undefined {
  const p = pollSchema.safeParse(body);
  if (!p.success) return "say `protocol` and `tools` with each poll";
  if (p.data.protocol !== PROTOCOL_VERSION) return `this Moose speaks protocol ${PROTOCOL_VERSION}, the executor ${p.data.protocol}; run the same release of both`;
  const missing = [...TOOLS, "changes"].filter((t) => !p.data.tools.includes(t));
  return missing.length ? `the executor lacks ${missing.join(", ")}; run the same release of both` : undefined;
}

export const pollReplySchema = z.object({
  queries: z.array(z.object({ id: z.uuid(), query: z.unknown(), timeoutMs: z.number().int().min(1).max(CALL_TIMEOUT_MS) })).max(MAX_SLOTS),
});

const text = z.string().max(MAX_LINE_CHARS);
const commitId = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

/** Where a part of a result is from. */
const source = z.strictObject({
  repo: repoName,
  commit: commitId,
  /** The version that led to the commit, or `default`; absent for a repository read as of a time. */
  version: versionName.optional(),
  /** The commit the default branch stood at then. */
  asOf: time.optional(),
  /** That commit is not certain: the branch moved between two syncs around `asOf`, or nothing was recorded yet. */
  uncertain: z.string().max(200).optional(),
});
export type Source = z.infer<typeof source>;

const commit = z.strictObject({ id: commitId, date: time, title: z.string().max(300), files: z.array(text).max(MAX_NAMES) });
export type Commit = z.infer<typeof commit>;
/** Repositories left out of an answer, and why. */
const skipped = z.array(z.strictObject({ repo: repoName, why: z.string().max(500) })).max(100);
/** Lines of a file, `from` the number of the first. */
const excerpt = { path: repoPath, from: z.number().int().min(1), lines: z.array(text).max(MAX_READ_LINES) };

const data = {
  code_search: z.strictObject({
    sources: z.array(source).max(100),
    places: z.array(z.strictObject({ repo: repoName, line: z.number().int().min(1), ...excerpt })).max(MAX_PLACES),
    more: z.boolean(),
    skipped,
  }),
  /** `total`: lines of the file. */
  code_read: z.strictObject({ source, ...excerpt, total: z.number().int().min(0) }),
  /** A directory's name ends in `/`. */
  code_list: z.strictObject({ source, path: repoPath.optional(), names: z.array(text).max(MAX_NAMES), more: z.boolean() }),
  code_history: z.strictObject({ source, commits: z.array(commit).max(MAX_COMMITS), more: z.boolean() }),
  /** Without `path`, the commits and files; with it, `changed`: its hunks, each line with ` `, `-` or `+` in front. */
  code_diff: z.strictObject({
    from: source,
    to: source,
    commits: z.array(commit).max(MAX_COMMITS),
    files: z.array(z.strictObject({ path: text, change: z.enum(["added", "changed", "removed"]) })).max(MAX_NAMES),
    changed: z.array(z.strictObject({ from: z.number().int().min(0), to: z.number().int().min(0), lines: z.array(z.string().max(MAX_LINE_CHARS + 1)).max(400) })).max(100),
    more: z.boolean(),
  }),
  /** No title, name or author: nothing that somebody wrote. `known`: when each repository was last synced. */
  changes: z.strictObject({
    commits: z.array(z.strictObject({ repo: repoName, id: commitId, after: time.optional(), by: time, dirs: z.array(repoPath).max(MAX_DIRS) })).max(20),
    known: z.record(repoName, time),
    more: z.boolean(),
    skipped,
  }),
} as const;
export type DataOf<T extends CodeQuery["tool"]> = z.infer<(typeof data)[T]>;

/** `not_found` and `bad_request` answer the call; every other code means that no code could be read. */
export const ERROR_CODES = ["not_found", "bad_request", "pick_version", "no_version", "not_mirrored", "refused", "preparing", "too_broad", "timeout", "unavailable"] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

const failed = z.strictObject({ ok: z.literal(false), code: z.enum(ERROR_CODES), message: z.string().max(1000) });
export const resultSchema = z.union([
  failed,
  z.discriminatedUnion("tool", [
    z.strictObject({ ok: z.literal(true), tool: z.literal("code_search"), data: data.code_search }),
    z.strictObject({ ok: z.literal(true), tool: z.literal("code_read"), data: data.code_read }),
    z.strictObject({ ok: z.literal(true), tool: z.literal("code_list"), data: data.code_list }),
    z.strictObject({ ok: z.literal(true), tool: z.literal("code_history"), data: data.code_history }),
    z.strictObject({ ok: z.literal(true), tool: z.literal("code_diff"), data: data.code_diff }),
    z.strictObject({ ok: z.literal(true), tool: z.literal("changes"), data: data.changes }),
  ]),
]);
export type CodeResult = z.infer<typeof resultSchema>;

/** Every repository that a result has anything of. */
export function reposOf(r: CodeResult): string[] {
  if (!r.ok) return [];
  switch (r.tool) {
    case "code_search":
      return [...r.data.sources, ...r.data.places, ...r.data.skipped].map((x) => x.repo);
    case "code_diff":
      return [r.data.from.repo, r.data.to.repo];
    case "changes":
      return [...r.data.commits, ...r.data.skipped].map((x) => x.repo).concat(Object.keys(r.data.known));
    default:
      return [r.data.source.repo];
  }
}

/** A zod error as one line for the model or a log: field and problem, never the value. */
export const issuesText = (e: z.ZodError): string =>
  e.issues
    .map((i) => `${i.path.join(".") || "query"}: ${i.message}`)
    .join("; ")
    .slice(0, 500);
