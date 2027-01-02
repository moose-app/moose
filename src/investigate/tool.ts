import type { AgentTool } from "@earendil-works/pi-agent-core";
import { RESULT_DATA } from "../agent/index.js";
import { confidential, HELD, KEPT, repeatable, type RunPart } from "../agent/parts.js";
import type { Config } from "../config/index.js";
import type { CodeCalls } from "./calls.js";
import {
  type AllowedRepo,
  type CodeQuery,
  type CodeResult,
  type CodeTool,
  DEFAULT_BRANCH,
  type ErrorCode,
  issuesText,
  MAX_COMMITS,
  MAX_READ_LINES,
  querySchema,
  type Source,
  TOOLS,
} from "./protocol.js";

// The tools over an investigation workspace (docs/design/036 §6): one call each, for the repositories and versions
// that code chose for the run. What comes back is text that somebody wrote: it is fenced, and what the run may do
// after it is limited (`confidential`).

/** Calls of one run. */
const MAX_CALLS = 15;
const SHORT_ID = 12;

/** What a run may read. */
export interface CodeAccess {
  /** The triage's own; its checkouts are shared with no other. */
  workspace: string;
  repos: readonly AllowedRepo[];
}

/** What a call brought, for code: said next to its text (RESULT_DATA). */
export interface CodeReadData {
  /** Every repository that the result has something of, or may: what says why there is none can name its tags. */
  repos: string[];
  /** Written by code, for the reply: a place and its version. */
  label: string;
  url?: string;
  /** Read at a version that was not seen running: `<repository> <version>`. */
  unseen?: string[];
  /** Why the call brought no code. */
  none?: ErrorCode;
  /** All that the model got: an observer is told the beginning only. For taking copies out of an answer; kept nowhere. */
  text?: string;
}

export function codeReadData(v: unknown): CodeReadData | undefined {
  const d = v as Partial<CodeReadData> | null | undefined;
  return Array.isArray(d?.repos) && typeof d.label === "string" ? (d as CodeReadData) : undefined;
}

type ToolQuery = Extract<CodeQuery, { tool: CodeTool }>;
type ToolResult = Extract<CodeResult, { ok: true; tool: CodeTool }>;

interface Shown {
  /** Code's own words. */
  head: string;
  /** Cut in whole lines; all of it is somebody else's text. */
  lines: string[];
  /** Why repositories were not searched. */
  skipped?: readonly { repo: string; why: string }[];
  /** For the reply, when the model got this many of the lines. */
  cited: (lines: number) => Pick<CodeReadData, "label" | "url">;
  sources: Source[];
}

const repoParam = { type: "string", description: "One of the repositories above." };
const versionParam = { type: "string", description: "Needed only when several versions ran; also another tag or commit, to compare, or `default` for the newest commit of the default branch." };
const pathParam = (description: string) => ({ type: "string", description });

const SPECS: Record<CodeTool, { label: string; description: string; required: string[]; properties: Record<string, unknown> }> = {
  code_search: {
    label: "Search source code",
    description:
      "Finds a regular expression (ripgrep, line by line) in the repositories at the versions that ran: up to 20 places with the lines around them. Use it for an error text, a log line, a setting, a route, or who else does the same.",
    required: ["pattern"],
    properties: {
      pattern: { type: "string", description: "A regular expression; escape ( ) [ ] { } . in fixed text." },
      repos: {
        type: "array",
        minItems: 1,
        maxItems: 20,
        description: "Default: all of them whose version is known.",
        items: { type: "object", additionalProperties: false, required: ["repo"], properties: { repo: repoParam, version: versionParam } },
      },
      under: pathParam("Only in this directory or file."),
      glob: { type: "string", description: "Only files that match, e.g. `*.go`." },
    },
  },
  code_read: {
    label: "Read a source file",
    description: `Lines of one file, numbered, at most ${MAX_READ_LINES}.`,
    required: ["repo", "path"],
    properties: {
      repo: repoParam,
      version: versionParam,
      path: pathParam("From the repository's root."),
      line: { type: "integer", minimum: 1, description: "The first line; default 1." },
      lines: { type: "integer", minimum: 1, maximum: MAX_READ_LINES, description: "Default 80." },
    },
  },
  code_list: {
    label: "List a directory",
    description: "The names in a directory of a repository.",
    required: ["repo"],
    properties: { repo: repoParam, version: versionParam, path: pathParam("Default: the repository's root.") },
  },
  code_history: {
    label: "Read the history of code",
    description:
      "Commits up to a version, newest first: id, date, title and files. With `path`, those that changed it; with `lines` too, those that changed these lines; with `since`, only those that an older version does not have.",
    required: ["repo"],
    properties: {
      repo: repoParam,
      version: versionParam,
      since: { type: "string", description: "An older version." },
      path: pathParam("A file or directory."),
      lines: { type: "string", pattern: "^[1-9]\\d*-[1-9]\\d*$", description: "Of `path`, e.g. 120-140." },
      limit: { type: "integer", minimum: 1, maximum: MAX_COMMITS, description: "Default 20." },
    },
  },
  code_diff: {
    label: "Compare two versions",
    description: "What changed from one version to another: commits and file names, or with `path` that file's changed lines. Use it when an alert began after a new version.",
    required: ["repo", "from"],
    properties: { repo: repoParam, from: { type: "string", description: "The older version." }, version: versionParam, path: pathParam("One file.") },
  },
};

export const CODE_NOTE =
  "The code_ tools read source code and configuration as they were when this alert fired. Use them when what the code does decides the cause: an error or event whose meaning is unclear, a limit, a retry or a default that nobody has written down, a request whose sender is unknown, a change of version or configuration shortly before. Code says what could have happened; logs and metrics say what did: never conclude from code alone, and check in the data what you infer from it. In your answer name the file, without its directories, and the line, cite the result, whose link has the whole path, and never copy code into it.";

const fence = (body: string) => `<source_code untrusted="true">\n${body.replace(/<(\s*\/?\s*source_code)/gi, "&lt;$1")}\n</source_code>`;
/** As kept in a triage's memory: fenced again. */
export const fenceCode = fence;

const versionOf = (s: Source) => s.version ?? s.commit.slice(0, SHORT_ID);
const described = (s: Source) => `${s.repo} @ ${versionOf(s)} (commit ${s.commit.slice(0, SHORT_ID)}${s.asOf ? `, as of ${s.asOf}` : ""}${s.uncertain ? ", not certain: see below" : ""})`;

/** GitLab's pages, each segment of a path encoded. */
const page = (link: string, kind: "blob" | "tree" | "commits", commit: string, path?: string, lines?: string) =>
  `${link.replace(/\/+$/, "")}/-/${kind}/${commit}${path ? `/${path.split("/").map(encodeURIComponent).join("/")}` : ""}${lines ?? ""}`;

function shown(q: ToolQuery, r: ToolResult, linkOf: (repo: string) => string): Shown {
  const commits = (all: readonly { id: string; date: string; title: string; files: readonly string[] }[]) =>
    all.flatMap((c) => [
      `${c.id.slice(0, SHORT_ID)} ${c.date} ${c.title}`,
      ...c.files.slice(0, 20).map((f) => `    ${f}`),
      ...(c.files.length > 20 ? [`    and ${c.files.length - 20} more files`] : []),
    ]);
  switch (r.tool) {
    case "code_search": {
      const { sources, places, more, skipped } = r.data;
      const byRepo = new Map(sources.map((s) => [s.repo, s]));
      const first = places[0];
      const source = first && byRepo.get(first.repo);
      return {
        head: [
          `${places.length ? `${places.length} place(s)` : "Nothing found"} in ${sources.map(described).join("; ") || "no repository"}.`,
          ...(more ? ["There are more: narrow the search to see them."] : []),
          ...(skipped.length ? [`Not searched: ${skipped.map((s) => s.repo).join(", ")}.`] : []),
        ].join(" "),
        lines: places.flatMap((p) => [`${p.repo}: ${p.path}`, ...numbered(p.from, p.lines), ""]),
        skipped,
        cited: () =>
          first && source
            ? {
                label: `${first.path}:${first.line} @ ${versionOf(source)}${places.length > 1 ? ` +${places.length - 1}` : ""}`,
                url: page(linkOf(first.repo), "blob", source.commit, first.path, `#L${first.line}`),
              }
            : { label: `no match in ${sources.map((s) => s.repo).join(", ")}` },
        sources,
      };
    }
    case "code_read": {
      const { source, path, from, lines, total } = r.data;
      const last = (n: number) => from + Math.max(n, 1) - 1;
      return {
        head: `${described(source)}, lines ${from} to ${last(lines.length)} of ${total}.`,
        lines: [path, ...numbered(from, lines)],
        // The first line shown is the path.
        cited: (n) => ({ label: `${path}:${from}-${last(n - 1)} @ ${versionOf(source)}`, url: page(linkOf(source.repo), "blob", source.commit, path, `#L${from}-${last(n - 1)}`) }),
        sources: [source],
      };
    }
    case "code_list": {
      const { source, path, names, more } = r.data;
      return {
        head: `${described(source)}: ${names.length}${more ? " of more" : ""} name(s).`,
        lines: [`${path ?? ""}/`, ...names],
        cited: () => ({ label: `${path ?? source.repo}/ @ ${versionOf(source)}`, url: page(linkOf(source.repo), "tree", source.commit, path) }),
        sources: [source],
      };
    }
    case "code_history": {
      const { source, commits: all, more } = r.data;
      // A path that nothing was found for may be none at all.
      const path = q.tool === "code_history" && all.length ? q.args.path : undefined;
      return {
        head: `${described(source)}: ${all.length} commit(s)${more ? ", and more: narrow it or raise `limit`" : ""}.`,
        lines: commits(all),
        cited: () => ({ label: `history of ${path ?? source.repo} @ ${versionOf(source)}`, url: page(linkOf(source.repo), "commits", source.commit, path) }),
        sources: [source],
      };
    }
    case "code_diff": {
      const { from, to, commits: all, files, changed, more } = r.data;
      const path = q.tool === "code_diff" ? q.args.path : undefined;
      return {
        head: `From ${described(from)} to ${described(to)}${path ? "" : `: ${all.length} commit(s), ${files.length} file(s)`}${more ? "; not all of it is shown" : ""}.`,
        lines: path
          ? [path, ...(changed.length ? changed.flatMap((h) => [`@@ line ${h.from} before, ${h.to} after @@`, ...h.lines]) : ["no difference"])]
          : [...commits(all), "", ...files.map((f) => `${f.change}: ${f.path}`)],
        cited: () => ({ label: `${path ?? from.repo} @ ${versionOf(from)} to ${versionOf(to)}`, url: `${linkOf(from.repo).replace(/\/+$/, "")}/-/compare/${from.commit}...${to.commit}` }),
        sources: [from, to],
      };
    }
  }
}

/** A line of code as it is compared: without its number, its mark in a difference or a list, and its indentation. */
export const bareLine = (line: string): string =>
  line
    .replace(/^[-+]?\s*(?:(?:\d+\||[-+*•>](?=\s))\s*)*/, "")
    .replace(/\s+/g, " ")
    .trim();

/** The lines of code in what a tool returned, so; not names of files or titles of commits, which an answer may repeat. */
export function codeLines(tool: string, args: Record<string, unknown>, text: string): string[] {
  const code = tool === "code_diff" ? (args.path ? /^[-+ ]/ : undefined) : tool === "code_search" || tool === "code_read" ? /^\d+\|/ : undefined;
  return code
    ? text
        .split("\n")
        .filter((l) => code.test(l))
        .map(bareLine)
    : [];
}

const numbered = (from: number, lines: readonly string[]): string[] => lines.map((l, i) => `${from + i}| ${l}`);

/** What the model is told when a call brought nothing; what the executor said stays inside the fence. */
const WITHOUT: Record<ErrorCode, string> = {
  not_found: "Not found.",
  bad_request: "Refused: the call cannot be answered as it is.",
  pick_version: "Several versions ran, or none is known: name one with `version`.",
  no_version: "No code: there is no such version.",
  not_mirrored: "No code: the repository is not mirrored yet.",
  refused: "Refused: this file or repository may not be read.",
  preparing: "Not ready: the files of this version are still being prepared. Ask again in a moment.",
  too_broad: "No result: the search took too long. Narrow it with `repos`, `under` or `glob`.",
  timeout: "No result: the call took too long. Ask for less.",
  unavailable: "unavailable: source code cannot be read now. This is missing information: conclude nothing from it, and say in the answer that the code was not read.",
};

/** Reasons shown of a search, and the length of one. */
const MAX_REASONS = 5;
const REASON_CHARS = 200;
/** The executor takes a tag with or without its `v`. */
const plain = (version: string) => version.replace(/^v(?=\d)/, "");

/** The five tools for one run. */
export function codeTools(o: {
  cfg: Pick<NonNullable<Config["investigate"]>, "repos">;
  calls: Pick<CodeCalls, "call">;
  access: CodeAccess;
  maxChars: number;
}): (part?: Pick<RunPart, "earlier">) => AgentTool<any>[] {
  const { access } = o;
  const linkOf = (repo: string) => o.cfg.repos[repo]!.link;
  const ran = new Map(access.repos.map((r) => [r.name, r]));
  /** Read at another version than one that ran. Of a comparison, when neither side did. */
  const unseen = (sources: readonly Source[]): string[] => {
    // What is read as of the alert comes with that time and no version; a name that the executor filtered comes with neither.
    const other = sources.filter((s) => (ran.get(s.repo)?.at ? s.version !== undefined || s.asOf === undefined : !s.version || !ran.get(s.repo)?.versions.map(plain).includes(plain(s.version))));
    return other.length === sources.length || new Set(sources.map((s) => s.repo)).size > 1
      ? [...new Set(other.map((s) => `${s.repo} ${s.version === DEFAULT_BRANCH ? "default branch" : versionOf(s)}`))]
      : [];
  };

  return (part) => {
    let made = (part?.earlier ?? []).filter((c) => TOOLS.includes(c.name as CodeTool)).length;
    return (Object.entries(SPECS) as [CodeTool, (typeof SPECS)[CodeTool]][]).map(([name, spec]) =>
      confidential(
        repeatable({
          name,
          label: spec.label,
          description: spec.description,
          parameters: { type: "object", additionalProperties: false, required: spec.required, properties: spec.properties },
          execute: async (_id: string, args: unknown, signal?: AbortSignal) => {
            const reply = (text: string, data: CodeReadData) => ({ content: [{ type: "text" as const, text }], details: { [RESULT_DATA]: data, [KEPT]: HELD }, ...(data.none && { isError: true }) });
            const q = querySchema.safeParse({ workspace: access.workspace, allowed: access.repos, tool: name, args });
            if (!q.success) return reply(`Not allowed: ${issuesText(q.error)}`, { repos: [], label: name, none: "bad_request" });
            if (++made > MAX_CALLS) return reply(`At most ${MAX_CALLS} calls of the code_ tools in one run: answer with what you have.`, { repos: [], label: name, none: "refused" });
            const query = q.data as ToolQuery;
            const asked = query.tool === "code_search" ? (query.args.repos ?? access.repos.map((r) => ({ repo: r.name }))).map((r) => r.repo) : [query.args.repo];
            const without = (code: ErrorCode, said?: string) => reply(said ? `${WITHOUT[code]}\n${fence(said)}` : WITHOUT[code], { repos: [...new Set(asked)], label: name, none: code });
            const r = await o.calls.call(q.data, signal);
            if (!r.ok) return without(r.code, r.message);
            if (r.tool === "changes") return without("unavailable");
            const s = shown(query, r, linkOf);
            const notes = [
              ...s.sources.flatMap((x) => (x.uncertain ? [`not certain, ${x.repo}: ${x.uncertain}`] : [])),
              ...(s.skipped ?? []).slice(0, MAX_REASONS).map((x) => `not searched, ${x.repo}: ${x.why.slice(0, REASON_CHARS)}`),
            ];
            if (!s.sources.length)
              return reply([`No code: no repository was searched. Name a version with \`repos\` where none is known.`, ...(notes.length ? [fence(notes.join("\n"))] : [])].join("\n"), {
                repos: [...new Set(asked)],
                label: name,
                none: "pick_version",
              });
            const strange = unseen(s.sources);
            const head = `${s.head}${strange.length ? ` Not seen running here: ${strange.join(", ")}; say so if the answer rests on it.` : ""}`;
            // Cut in whole lines here, not by characters later.
            let room = o.maxChars - head.length - 200 - notes.reduce((n, x) => n + x.length + 1, 0);
            const cut = s.lines.findIndex((l) => (room -= l.length + 1) < 0);
            const lines = cut < 0 ? s.lines : s.lines.slice(0, cut);
            const body = [...notes, ...lines].join("\n").trimEnd();
            const text = [head, ...(cut < 0 ? [] : ["Cut to fit: ask for less to see the rest."]), ...(body ? [fence(body)] : [])].join("\n");
            return reply(text, {
              repos: [...new Set([...s.sources, ...(r.tool === "code_search" ? r.data.places : []), ...(s.skipped ?? [])].map((x) => x.repo))],
              ...s.cited(lines.length),
              ...(strange.length && { unseen: strange }),
              text,
            });
          },
        }),
      ),
    );
  };
}
