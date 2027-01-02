import { z } from "zod";
import { type AllowedRepo, type CodeTool, repoName } from "../../src/investigate/protocol.js";

// The three programs of an investigation workspace (docs/design/036 §2) and what they say to each other. Each runs as
// its own container or user:
//
//   sync       has the Git token. Writes the mirrors. Takes one request on its socket: sync this repository now.
//   executor   has the relay key. Takes calls from Moose, asks the other two, filters, answers. Writes nothing.
//   workspace  has nothing. Reads the mirrors, keeps checkouts in its scratch directory, starts git and rg.
//
// Both sockets speak HTTP with JSON bodies, POST only, one path for each operation below. An operation that fails
// answers 200 with `{error: {code, message}}`: the codes are the protocol's. Anything else is a broken program.

/** One file for all three, without secrets. Each reads what it needs. */
export const workspaceConfigSchema = z.strictObject({
  moose: z.strictObject({ url: z.url(), allowHttp: z.boolean().default(false) }),
  /** https; each project is cloned from `<url>/<project>.git`. */
  gitUrl: z.url(),
  /** The name Moose knows -> the project on the Git host. This list is what exists. */
  repos: z.record(repoName, z.string().regex(/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/, "not a project path")).refine((r) => Object.keys(r).length > 0, "at least one repository"),
  /** Written by sync alone: `<name>.git`, `<name>.json` (RepoState). */
  mirrors: z.string().startsWith("/"),
  /** The workspace's own. */
  scratch: z.string().startsWith("/"),
  sockets: z.strictObject({ workspace: z.string().startsWith("/"), sync: z.string().startsWith("/") }),
  syncEverySec: z.number().int().min(30).max(86_400).default(300),
  /** More files that are refused by name, as globs on the whole path, e.g. `deploy/private/**`. */
  secretFiles: z.array(z.string().min(1).max(200)).max(100).default([]),
});
export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>;

/** `<mirrors>/<name>.json`, replaced in one step (write aside, rename). */
export const repoStateSchema = z.strictObject({
  /** ISO time at which the last sync that succeeded began: what was merged before it is in the mirror. */
  syncedAt: z.string(),
  defaultBranch: z.string(),
  /**
   * Each commit the default branch stood at, oldest first, at most 1,000. The branch moved there between `after`, when
   * the sync before began, and `by`, when the fetch that brought it had ended; the first has no `after`: where it stood
   * when the record began.
   */
  moves: z.array(z.strictObject({ commit: z.string(), after: z.string().optional(), by: z.string() })).min(1),
});
export type RepoState = z.infer<typeof repoStateSchema>;

/** An operation's own failure; the executor passes `code` and, filtered, `message` on. */
export interface OpError {
  error: { code: "not_found" | "bad_request" | "pick_version" | "no_version" | "not_mirrored" | "refused" | "preparing" | "too_broad" | "timeout"; message: string };
}

/** What a version, a branch or a time came to. The fields are the protocol's Source. */
export interface Resolved {
  commit: string;
  version?: string;
  asOf?: string;
  uncertain?: string;
}
export interface Hit {
  repo: string;
  path: string;
  line: number;
}
/** A repository of a search that could not be searched. */
export interface Unsearched {
  repo: string;
  why: string;
}
export interface RawCommit {
  id: string;
  /** ISO, the committer's date. */
  date: string;
  title: string;
  files: string[];
}

/**
 * The workspace's operations: path -> request -> reply. `workspace` is the triage's id. Everything that comes back is
 * unfiltered. A `commit` is always a full id that `resolve` gave.
 */
export interface WorkspaceOps {
  /**
   * `version` absent: the one of `allowed.versions`, or the branch as it stood at `allowed.at`; several or none and no
   * `at`: `pick_version`, naming them. Otherwise the tag of exactly that name, then with or without a leading `v`, then
   * the one commit that it names, as an image that is called after what it was built from; "default" is the default branch. Only tags, never an expression.
   */
  "/resolve": { req: { repo: AllowedRepo; version?: string }; res: Resolved };
  /**
   * ripgrep over checkouts of these commits. Newline-delimited JSON: each `Hit` as it is found, then `{end: true}`, or
   * an OpError in its place; an `Unsearched` for a repository that could not be searched. Ends early when the caller
   * closes the connection. Binary files, files over 1 MB and files with a line over 32 KB are not searched, whatever the
   * pattern; there is no limit on hits. `under` is checked against each commit's tree; a repository without it
   * has no hits. `preparing` when a checkout takes longer than `waitMs`: it goes on, and the next call finds it.
   */
  "/search": { req: { workspace: string; repos: { repo: string; commit: string }[]; pattern: string; under?: string; glob?: string; waitMs: number }; res: "ndjson" };
  /** A file's whole text (UTF-8), from Git's objects. `refused` for a link, a submodule, a binary file, one over 1 MB. */
  "/file": { req: { repo: string; commit: string; path: string }; res: { text: string } };
  /** Names in a directory, a directory's with a `/` at the end; links and submodules are left out. */
  "/list": { req: { repo: string; commit: string; path?: string }; res: { names: string[] } };
  /** Newest first, one more than `limit` when there are more. `lines` [from, to] of `path` at `commit`. */
  "/log": { req: { repo: string; commit: string; since?: string; path?: string; lines?: [number, number]; limit: number }; res: { commits: RawCommit[] } };
  /** The files that differ. Renames are a removal and an addition. */
  "/names": { req: { repo: string; from: string; to: string }; res: { files: { path: string; change: "added" | "changed" | "removed" }[] } };
  /**
   * The moves of the default branch whose `by` lies after `since` and whose `after` lies before `until`, newest first,
   * each with those of `dirs` in which a file differs from the move before; one that touches none is left out. So is the
   * first move of a record, which has none to compare with.
   */
  "/changes": { req: { repo: string; since: string; until: string; dirs: string[] }; res: { moves: { commit: string; after?: string; by: string; dirs: string[] }[]; syncedAt: string } };
}

/** The sync's one operation: answers when that sync has ended, with the state's `syncedAt`, also when it failed. */
export interface SyncOps {
  "/sync": { req: { repo: string }; res: { ok: boolean; syncedAt?: string } };
}

/** The client that the executor uses for both; tests give their own. Throws CallFailed for an OpError. */
export interface Ops {
  workspace<K extends Exclude<keyof WorkspaceOps, "/search">>(op: K, req: WorkspaceOps[K]["req"], signal: AbortSignal): Promise<WorkspaceOps[K]["res"]>;
  search(req: WorkspaceOps["/search"]["req"], signal: AbortSignal): AsyncIterable<Hit | Unsearched>;
  sync(repo: string, signal: AbortSignal): Promise<SyncOps["/sync"]["res"]>;
}
export class CallFailed extends Error {
  constructor(
    readonly code: OpError["error"]["code"] | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "CallFailed";
  }
}

export const MAX_FILE_BYTES = 1024 * 1024;
export type { CodeTool };
