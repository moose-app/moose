import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { z } from "zod";
import {
  type AllowedRepo,
  allowedRepo,
  CALL_TIMEOUT_MS,
  DEFAULT_BRANCH,
  issuesText,
  MAX_COMMITS,
  MAX_DIRS,
  repoName,
  repoPath,
  toolArgs,
  versionName,
  workspaceId,
} from "../../src/investigate/protocol.js";
import {
  CallFailed,
  type Hit,
  MAX_FILE_BYTES,
  type OpError,
  type RawCommit,
  type RepoState,
  repoStateSchema,
  type Resolved,
  type Unsearched,
  type WorkspaceConfig,
  type WorkspaceOps,
} from "./contract.js";
import { git, GitError, type GitOptions } from "./git.js";

// The workspace (docs/design/036 §3, §5, §6): reads the mirrors, keeps each triage's checkouts in the scratch
// directory and answers fixed questions on a Unix socket. It has no credential, and the only programs it starts are git
// and rg, with arguments built here. What it answers is unfiltered: the executor filters.

/** One operation; the call it belongs to has 20 s. */
const OP_MS = 18_000;
/** A checkout that takes longer is given up. */
const CHECKOUT_MS = 5 * 60_000;
const PARALLEL_CHECKOUTS = 4;
const MAX_WORKSPACES = 8;
const IDLE_MS = 30 * 60_000;
const LIFE_MS = 3 * 3_600_000;
const SWEEP_MS = 60_000;
const MAX_REQUESTS = 32;
const MAX_BODY_BYTES = 256 * 1024;
/** All that one triage has checked out. */
const MAX_CHECKOUT_BYTES = 1024 ** 3;
/** Commits looked up for one version. */
const MAX_IDS = 4;
/** One commit's checkout. */
const MAX_CHECKOUT_FILES = 200_000;
/** Read from Git and written at once. */
const BATCH_BYTES = 16 << 20;
const BATCH_FILES = 500;
/** A file with a longer line is generated or packed; a pattern could also be made to take very long on one. */
const MAX_LINE_BYTES = 32 * 1024;
/** Names of one commit; the executor shows fewer. */
const MAX_COMMIT_FILES = 1_000;
const MAX_CHANGED_FILES = 20_000;
const MAX_LISTING_BYTES = 64 << 20;

const commitId = z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/, "not a full commit id");
const lineNo = z.number().int().min(1);
const requests = {
  "/resolve": z.strictObject({ repo: allowedRepo, version: versionName.optional() }),
  "/search": z.strictObject({
    workspace: workspaceId,
    repos: z
      .array(z.strictObject({ repo: repoName, commit: commitId }))
      .min(1)
      .max(100),
    pattern: toolArgs.code_search.shape.pattern,
    under: repoPath.optional(),
    glob: toolArgs.code_search.shape.glob,
    waitMs: z.number().int().min(0).max(CALL_TIMEOUT_MS),
  }),
  "/file": z.strictObject({ repo: repoName, commit: commitId, path: repoPath }),
  "/list": z.strictObject({ repo: repoName, commit: commitId, path: repoPath.optional() }),
  "/log": z
    .strictObject({
      repo: repoName,
      commit: commitId,
      since: commitId.optional(),
      path: repoPath.optional(),
      lines: z.tuple([lineNo, lineNo]).optional(),
      limit: z.number().int().min(1).max(MAX_COMMITS),
    })
    .refine((r) => !r.lines || (r.path && r.lines[0] <= r.lines[1]), "lines need a path, and a first line before the last"),
  "/names": z.strictObject({ repo: repoName, from: commitId, to: commitId }),
  "/changes": z.strictObject({ repo: repoName, since: z.iso.datetime(), until: z.iso.datetime(), dirs: z.array(repoPath).min(1).max(MAX_DIRS) }),
} satisfies { [K in keyof WorkspaceOps]: z.ZodType<WorkspaceOps[K]["req"]> };

type JsonOp = Exclude<keyof WorkspaceOps, "/search">;
type JsonOps = { [K in JsonOp]: (req: WorkspaceOps[K]["req"], signal: AbortSignal) => Promise<WorkspaceOps[K]["res"]> };

export interface WorkspaceOptions {
  cfg: WorkspaceConfig;
  log: Pick<Logger, "info" | "warn" | "error">;
  signal: AbortSignal;
  /** Tests only. */
  now?: () => number;
}

/** One entry of a commit's tree. */
interface Entry {
  mode: string;
  type: string;
  id: string;
  /** Of a blob. */
  size: number;
  path: string;
}
const isFile = (e: Entry): boolean => e.type === "blob" && (e.mode === "100644" || e.mode === "100755");

/** The parts of a NUL-terminated list. */
const parts = (out: Buffer): string[] => out.toString("utf8").split("\0").slice(0, -1);

/** `git ls-tree -z -l`. */
function entries(out: Buffer): Entry[] {
  return parts(out).map((line) => {
    const tab = line.indexOf("\t");
    const [mode = "", type = "", id = "", size = ""] = line.slice(0, tab).split(/ +/);
    return { mode, type, id, size: Number(size) || 0, path: line.slice(tab + 1) };
  });
}

/**
 * The ids of commits that an image's tag holds, which is often named after the one it is built from: `2242f6b0`,
 * `main-2242f6b0`, `2242f6b0-1507` with a pipeline's number, `v1.2.0-4-g2242f6b0` as `git describe` has it.
 */
function commitsIn(tag: string): string[] {
  const text = tag.toLowerCase();
  if (/^[0-9a-f]{7,40}$/.test(text)) return [text];
  // Built from what no commit has.
  if (/(?:^|[-_.+])dirty$|[0-9a-f]{7}[-_.+]dirty[-_.+]/.test(text)) return [];
  // GitLab names a branch after the commit that it reverts or picks: the image was built from another one.
  const own = text.replace(/(^|[-_.+])(?:revert|cherry[-_]?pick|backport)[-_]g?[0-9a-f]{7,40}(?![0-9a-z])/g, "$1");
  const parts = own.split(/[-_.+]/).filter((part) => /^g?[0-9a-f]{7,40}$/.test(part));
  // Digits alone are a date or a pipeline's number beside an id with a letter; by themselves they may be one.
  const sure = parts.filter((part) => /[a-g]/.test(part));
  return [...new Set((sure.length ? sure : parts).map((part) => part.replace("g", "")))];
}

/** A commit's time, in seconds; whoever makes the commit chooses it. */
const dateOf = (seconds: string): string => new Date(Math.min(Math.max(Number(seconds) || 0, 0), 253_402_300_799) * 1000).toISOString();

/** Whether a file is searched: text, without a line that is too long. */
function searchable(file: Buffer): boolean {
  if (file.includes(0)) return false;
  for (let at = 0; file.length - at > MAX_LINE_BYTES;) {
    const end = file.lastIndexOf(10, at + MAX_LINE_BYTES);
    if (end < at) return false;
    at = end + 1;
  }
  return true;
}

export function createWorkspace(o: WorkspaceOptions) {
  const { cfg, log } = o;
  const now = o.now ?? Date.now;

  const mirrorOf = (repo: string): string => join(cfg.mirrors, `${repo}.git`);
  /** Git in a repository's mirror. Protocols none: nothing here talks to a remote. */
  const run = (repo: string, args: string[], opts: GitOptions = {}): Promise<Buffer> => git([`--git-dir=${mirrorOf(repo)}`, ...args], { protocols: [], ...opts });

  async function stateOf(repo: string): Promise<RepoState> {
    if (!Object.hasOwn(cfg.repos, repo)) throw new CallFailed("refused", `${repo} is not a repository of this workspace`);
    let text: string;
    try {
      text = await readFile(join(cfg.mirrors, `${repo}.json`), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new CallFailed("not_mirrored", `${repo} is not mirrored yet`);
      throw err;
    }
    return repoStateSchema.parse(JSON.parse(text));
  }

  /** The entry of exactly this path, and none for one that leads through a link. */
  async function entryOf(repo: string, commit: string, path: string, signal: AbortSignal): Promise<Entry | undefined> {
    return entries(await run(repo, ["ls-tree", "-z", "-l", commit, "--", path], { signal })).find((e) => e.path === path);
  }

  // ---- versions ----

  async function resolve(req: { repo: AllowedRepo; version?: string }, signal: AbortSignal): Promise<Resolved> {
    const { name, versions, at } = req.repo;
    const state = await stateOf(name);
    if (req.version === DEFAULT_BRANCH) return { commit: state.moves.at(-1)!.commit, version: DEFAULT_BRANCH, asOf: state.syncedAt };
    const version = req.version ?? (versions.length === 1 ? versions[0] : undefined);
    if (version !== undefined) return { commit: await commitOfVersion(name, version, state, signal), version };
    if (at !== undefined) return branchAt(name, at, state, signal);
    throw new CallFailed("pick_version", versions.length ? `version is needed: ${name} ran ${versions.join(", ")}` : `version is needed: no running version of ${name} is known`);
  }

  async function commitOfVersion(repo: string, version: string, state: RepoState, signal: AbortSignal): Promise<string> {
    // `versionName` has none of the characters that a ref pattern gives a meaning to.
    const tag = version.replace(/@.*$/, "");
    const names = [tag, tag.startsWith("v") ? tag.slice(1) : `v${tag}`];
    const tags = new Map(
      (await run(repo, ["for-each-ref", "--format=%(refname)%00%(objectname)", ...names.map((n) => `refs/tags/${n}`)], { signal }))
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\0") as [string, string]),
    );
    for (const n of names) {
      const id = tags.get(`refs/tags/${n}`);
      if (!id) continue;
      const commit = await commitOf(repo, id, signal);
      if (commit) return commit;
    }
    const named = commitsIn(tag);
    if (named.length > MAX_IDS) named.length = 0;
    const found = await Promise.all(named.map((hex) => commitsFrom(repo, hex, signal)));
    const commits = new Set(found.flat());
    // One that is not here may be the one that it was built from, not mirrored yet.
    if (commits.size === 1 && found.every((c) => c.length)) return [...commits][0]!;
    if (commits.size > 1) throw new CallFailed("no_version", `${tag} may mean ${commits.size} commits of ${repo}`);
    const newest = (await run(repo, ["for-each-ref", "--sort=-creatordate", "--count=5", "--format=%(refname:strip=2)", "refs/tags/"], { signal })).toString("utf8").split("\n").filter(Boolean);
    throw new CallFailed("no_version", `${repo} has no tag or commit ${tag} as of ${state.syncedAt}; ${newest.length ? `its newest tags: ${newest.join(", ")}` : "it has no tags"}`);
  }

  /** The commits whose ids begin with this. Not `rev-parse <hex>`: a branch may have that name. */
  async function commitsFrom(repo: string, hex: string, signal: AbortSignal): Promise<string[]> {
    const ids = (await run(repo, ["rev-parse", `--disambiguate=${hex}`], { signal })).toString("utf8").split("\n").filter(Boolean);
    if (!ids.length) return [];
    const types = (await run(repo, ["cat-file", "--batch-check=%(objecttype)"], { signal, input: `${ids.join("\n")}\n` })).toString("utf8").split("\n");
    return ids.filter((_, i) => types[i] === "commit");
  }

  /** The commit that an object's full id leads to. */
  async function commitOf(repo: string, id: string, signal: AbortSignal): Promise<string | undefined> {
    try {
      return (await run(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${id}^{commit}`], { signal })).toString("utf8").trim();
    } catch (err) {
      if (err instanceof GitError && err.code === 1) return undefined;
      throw err;
    }
  }

  /** Where the default branch stood at a time, and what is not sure about that. */
  async function branchAt(repo: string, at: string, state: RepoState, signal: AbortSignal): Promise<Resolved> {
    const t = Date.parse(at);
    const first = state.moves[0]!;
    if (t < Date.parse(first.by)) {
      // --first-parent: a merged branch's own commits never were the default branch. Whoever makes a commit sets its date.
      const commit = (await run(repo, ["rev-list", "-1", "--first-parent", `--min-age=${Math.floor(t / 1000)}`, first.commit], { signal })).toString("utf8").trim();
      if (!commit) throw new CallFailed("no_version", `${repo} has no commit from before ${at}`);
      return { commit, asOf: at, uncertain: `by commit date: merges are recorded since ${first.by}` };
    }
    const i = state.moves.findLastIndex((m) => Date.parse(m.by) <= t);
    const { commit } = state.moves[i]!;
    const next = state.moves[i + 1];
    if (next?.after !== undefined && Date.parse(next.after) < t) return { commit, asOf: at, uncertain: `the branch moved to ${next.commit.slice(0, 12)} between ${next.after} and ${next.by}` };
    if (!next && Date.parse(state.syncedAt) < t) return { commit, asOf: at, uncertain: `known up to ${state.syncedAt}` };
    return { commit, asOf: at };
  }

  // ---- reading from Git's objects ----

  async function file(req: { repo: string; commit: string; path: string }, signal: AbortSignal): Promise<{ text: string }> {
    const e = await entryOf(req.repo, req.commit, req.path, signal);
    if (!e) throw new CallFailed("not_found", `no file ${req.path} at this commit`);
    if (e.type === "tree") throw new CallFailed("bad_request", `${req.path} is a directory`);
    if (!isFile(e)) throw new CallFailed("refused", `${req.path} is a link or a submodule`);
    if (e.size > MAX_FILE_BYTES) throw new CallFailed("refused", `${req.path} is over ${MAX_FILE_BYTES} bytes`);
    const blob = await run(req.repo, ["cat-file", "blob", e.id], { signal });
    if (blob.includes(0)) throw new CallFailed("refused", `${req.path} is a binary file`);
    return { text: blob.toString("utf8") };
  }

  async function list(req: { repo: string; commit: string; path?: string }, signal: AbortSignal): Promise<{ names: string[] }> {
    const { repo, commit, path } = req;
    if (path !== undefined) {
      const e = await entryOf(repo, commit, path, signal);
      if (!e) throw new CallFailed("not_found", `no directory ${path} at this commit`);
      if (e.type !== "tree") throw new CallFailed("bad_request", `${path} is not a directory`);
    }
    const prefix = path === undefined ? "" : `${path}/`;
    const all = entries(await run(repo, ["ls-tree", "-z", "-l", commit, ...(prefix ? ["--", prefix] : [])], { signal }));
    return { names: all.filter((e) => e.type === "tree" || isFile(e)).map((e) => `${e.path.slice(prefix.length)}${e.type === "tree" ? "/" : ""}`) };
  }

  async function history(req: WorkspaceOps["/log"]["req"], signal: AbortSignal): Promise<{ commits: RawCommit[] }> {
    const { repo, commit, since, path, lines } = req;
    const scope: string[] = [];
    if (path !== undefined && lines) {
      const text = (await file({ repo, commit, path }, signal)).text;
      const total = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
      if (lines[0] > total) throw new CallFailed("not_found", `${path} has ${total} lines`);
      scope.push("--no-patch", `-L${lines[0]},${Math.min(lines[1], total)}:${path}`);
    }
    const args = ["log", "-z", `--max-count=${req.limit + 1}`, "--format=%H%x00%ct%x00%s", ...scope, commit, ...(since ? [`^${since}`] : []), "--", ...(path !== undefined && !lines ? [path] : [])];
    const fields = parts(await run(repo, args, { signal }));
    const commits: RawCommit[] = [];
    for (let i = 0; i + 2 < fields.length; i += 3) commits.push({ id: fields[i]!, date: dateOf(fields[i + 1]!), title: fields[i + 2]!, files: [] });
    if (!commits.length) return { commits };
    // A merge against its first parent: what it brought. Ids come back in the order they went in.
    const named = parts(
      await run(repo, ["diff-tree", "--stdin", "--always", "--root", "-r", "-z", "--name-only", "--no-renames", "--diff-merges=first-parent"], {
        signal,
        input: `${commits.map((c) => c.id).join("\n")}\n`,
        maxBuffer: MAX_LISTING_BYTES,
      }),
    );
    let at = -1;
    for (const name of named) {
      if (name === commits[at + 1]?.id) at++;
      else if (commits[at] && commits[at]!.files.length < MAX_COMMIT_FILES) commits[at]!.files.push(name);
    }
    return { commits };
  }

  async function names(req: { repo: string; from: string; to: string }, signal: AbortSignal): Promise<WorkspaceOps["/names"]["res"]> {
    const fields = parts(await run(req.repo, ["diff-tree", "-r", "-z", "--name-status", "--no-renames", req.from, req.to], { signal, maxBuffer: MAX_LISTING_BYTES }));
    const files: WorkspaceOps["/names"]["res"]["files"] = [];
    for (let i = 0; i + 1 < fields.length && files.length < MAX_CHANGED_FILES; i += 2)
      files.push({ path: fields[i + 1]!, change: fields[i] === "A" ? "added" : fields[i] === "D" ? "removed" : "changed" });
    return { files };
  }

  async function changes(req: WorkspaceOps["/changes"]["req"], signal: AbortSignal): Promise<WorkspaceOps["/changes"]["res"]> {
    const state = await stateOf(req.repo);
    const [since, until] = [Date.parse(req.since), Date.parse(req.until)];
    const moves: WorkspaceOps["/changes"]["res"]["moves"] = [];
    for (let i = state.moves.length - 1; i > 0; i--) {
      const m = state.moves[i]!;
      if (Date.parse(m.by) <= since) break;
      if (m.after !== undefined && Date.parse(m.after) >= until) continue;
      const files = parts(
        await run(req.repo, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", state.moves[i - 1]!.commit, m.commit, "--", ...req.dirs], { signal, maxBuffer: MAX_LISTING_BYTES }),
      );
      const dirs = req.dirs.filter((d) => files.some((f) => f === d || f.startsWith(`${d}/`)));
      if (dirs.length) moves.push({ ...m, dirs });
    }
    return { moves, syncedAt: state.syncedAt };
  }

  // ---- checkouts ----

  interface Triage {
    dir: Promise<string>;
    firstAt: number;
    lastAt: number;
    /** Searches that use it now. */
    users: number;
    trees: Map<string, Promise<string>>;
    bytes: number;
    /** Ends its checkouts when it goes. */
    gone: AbortController;
  }
  const triages = new Map<string, Triage>();
  const removing = new Set<Promise<void>>();

  function drop(id: string, t: Triage): void {
    triages.delete(id);
    t.gone.abort(new Error("the workspace was removed"));
    const removed = Promise.allSettled(t.trees.values())
      .then(async () => rm(await t.dir, { recursive: true, force: true }))
      .catch((err: unknown) => log.warn({ error: (err as Error).message }, "workspace not removed"))
      .finally(() => removing.delete(removed));
    removing.add(removed);
  }

  /** Removes what is idle or old; a triage in use goes with the next sweep. */
  function sweep(): void {
    for (const [id, t] of triages) if (t.users === 0 && (now() - t.lastAt > IDLE_MS || now() - t.firstAt > LIFE_MS)) drop(id, t);
  }

  function triageOf(id: string): Triage {
    sweep();
    const has = triages.get(id);
    if (has) return has;
    if (triages.size >= MAX_WORKSPACES) {
      const idle = [...triages].filter(([, t]) => t.users === 0).sort(([, a], [, b]) => a.lastAt - b.lastAt)[0];
      if (!idle) throw new CallFailed("preparing", "all workspaces are in use; ask again");
      drop(...idle);
    }
    const dir = mkdtemp(join(cfg.scratch, "w-"));
    dir.catch(() => triages.delete(id));
    const t: Triage = { dir, firstAt: now(), lastAt: now(), users: 0, trees: new Map(), bytes: 0, gone: new AbortController() };
    triages.set(id, t);
    return t;
  }

  let running = 0;
  const queue: (() => void)[] = [];
  async function oneOfFew<T>(work: () => Promise<T>): Promise<T> {
    if (running >= PARALLEL_CHECKOUTS) await new Promise<void>((next) => queue.push(next));
    else running++;
    try {
      return await work();
    } finally {
      const next = queue.shift();
      if (next) next();
      else running--;
    }
  }

  /**
   * A directory with the commit's files that can be searched, byte for byte as Git has them: a checkout of Git's own
   * would follow the attributes that the repository gives its files, and write its links.
   */
  function treeOf(t: Triage, repo: string, commit: string): Promise<string> {
    const key = `${repo}@${commit}`;
    let tree = t.trees.get(key);
    if (!tree) {
      const signal = AbortSignal.any([o.signal, t.gone.signal, AbortSignal.timeout(CHECKOUT_MS)]);
      tree = oneOfFew(async () => {
        signal.throwIfAborted();
        const all = entries(await run(repo, ["ls-tree", "-r", "-z", "-l", commit], { signal, maxBuffer: MAX_LISTING_BYTES }));
        const files = all.filter((e) => isFile(e) && e.size <= MAX_FILE_BYTES && repoPath.safeParse(e.path).success);
        // As a disk counts them.
        const bytes = files.reduce((n, e) => n + Math.ceil(e.size / 4096) * 4096, 0);
        if (files.length > MAX_CHECKOUT_FILES || t.bytes + bytes > MAX_CHECKOUT_BYTES) throw new CallFailed("refused", "too large to search");
        t.bytes += bytes;
        const dir = join(await t.dir, key);
        const aside = `${dir}.partial`;
        try {
          await mkdir(aside);
          await write(repo, files, aside, signal);
          await rename(aside, dir);
        } catch (err) {
          t.bytes -= bytes;
          await rm(aside, { recursive: true, force: true });
          throw err;
        }
        return dir;
      });
      t.trees.set(key, tree);
      // One that failed is tried again by the next call.
      tree.catch(() => t.trees.delete(key));
    }
    return tree;
  }

  async function write(repo: string, files: readonly Entry[], dir: string, signal: AbortSignal): Promise<void> {
    for (const parent of new Set(files.map((e) => dirname(e.path)))) await mkdir(join(dir, parent), { recursive: true });
    for (let i = 0; i < files.length;) {
      const from = i;
      for (let bytes = 0; i < files.length && i - from < BATCH_FILES && bytes < BATCH_BYTES; i++) bytes += files[i]!.size;
      const some = files.slice(from, i);
      const out = await run(repo, ["cat-file", "--batch"], { signal, input: some.map((e) => `${e.id}\n`).join(""), maxBuffer: 2 * BATCH_BYTES });
      let at = 0;
      await Promise.all(
        some.map((e) => {
          // <id> SP blob SP <size> LF <content> LF
          const start = out.indexOf(10, at) + 1;
          if (out.toString("latin1", at, start) !== `${e.id} blob ${e.size}\n`) throw new Error("git gave another object than asked for");
          const content = out.subarray(start, start + e.size);
          at = start + e.size + 1;
          return searchable(content) ? writeFile(join(dir, e.path), content) : Promise.resolve();
        }),
      );
    }
  }

  async function search(req: WorkspaceOps["/search"]["req"], found: (line: Hit | Unsearched) => Promise<void>, signal: AbortSignal): Promise<void> {
    for (const r of req.repos) await stateOf(r.repo);
    const t = triageOf(req.workspace);
    t.users++;
    try {
      const trees = req.repos.map((r) => treeOf(t, r.repo, r.commit));
      for (const tree of trees) tree.catch(() => {});
      const waited = delay(req.waitMs, undefined, { signal }).then(() => {
        throw new CallFailed("preparing", "the checkout is still being made; ask again");
      });
      waited.catch(() => {});
      for (const [i, { repo, commit }] of req.repos.entries()) {
        const under = req.under === undefined ? undefined : await entryOf(repo, commit, req.under, signal);
        if (req.under !== undefined && !(under && (under.type === "tree" || (isFile(under) && under.size <= MAX_FILE_BYTES)))) continue;
        let tree: string;
        try {
          tree = await Promise.race([trees[i]!, waited]);
        } catch (err) {
          if (signal.aborted || (err instanceof CallFailed && err.code === "preparing")) throw err;
          if (!(err instanceof CallFailed)) log.error({ repo, error: (err as Error).message.slice(0, 500) }, "checkout failed");
          await found({ repo, why: err instanceof CallFailed ? err.message : "its checkout failed" });
          continue;
        }
        // All under it may be left out of the checkout.
        if (!req.under || (await stat(join(tree, req.under)).catch(() => undefined))) await grep(tree, { ...req, repo }, found, signal);
      }
    } finally {
      t.users--;
      t.lastAt = now();
    }
  }

  /** ripgrep in one checkout: path and number of each matching line, in the order of the paths. */
  async function grep(tree: string, q: { repo: string; pattern: string; under?: string; glob?: string }, found: (hit: Hit) => Promise<void>, signal: AbortSignal, ascii = false): Promise<void> {
    // --max-columns: the line itself is not wanted.
    // The two limits: without them a pattern of a few characters can take a gigabyte, and seconds for each line that
    // begins as it does, which would tell of a withheld line by the time it takes. Over the first it is refused, unread.
    const args = [
      "--regex-size-limit=1M",
      "--dfa-size-limit=10M",
      "--no-config",
      "--engine=default",
      "--encoding=none",
      "--crlf",
      "--text",
      "--no-ignore",
      "--hidden",
      "--sort=path",
      "--color=never",
      "--no-heading",
      "--with-filename",
      "--line-number",
      "--null",
      "--max-columns=1",
    ];
    if (ascii) args.push("--no-unicode");
    if (q.glob !== undefined) args.push(`--glob=${q.glob}`);
    args.push(`--regexp=${q.pattern}`, "--", `./${q.under ?? ""}`);
    const child = spawn("rg", args, { cwd: tree, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/nonexistent" }, stdio: ["ignore", "pipe", "pipe"], signal, killSignal: "SIGKILL" });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (s: string) => {
      if (stderr.length < 4_000) stderr += s;
    });
    const ended = new Promise<number | null>((done, fail) => {
      child.once("error", fail);
      child.once("close", done);
    });
    ended.catch(() => {});
    try {
      // <path> NUL <number> ":" <something short> LF
      let rest: Buffer = Buffer.alloc(0);
      for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
        rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
        for (;;) {
          const nul = rest.indexOf(0);
          const colon = nul < 0 ? -1 : rest.indexOf(0x3a, nul);
          const end = colon < 0 ? -1 : rest.indexOf(0x0a, colon);
          if (end < 0) break;
          const path = rest.toString("utf8", 2, nul);
          const line = Number(rest.toString("latin1", nul + 1, colon));
          rest = rest.subarray(end + 1);
          await found({ repo: q.repo, path, line });
        }
      }
      const code = await ended;
      // 0 some, 1 none, 2 a pattern or a glob that it cannot read.
      // \w and its like take the most of the limit, one of each script's letters; they fit when they stand for ASCII.
      if (code === 2 && !ascii && stderr.includes("size limit")) {
        await grep(tree, q, found, signal, true);
        return;
      }
      if (code === 2) throw new CallFailed("bad_request", stderr.trim().slice(0, 1_000) || "ripgrep refused the pattern");
      if (code !== 0 && code !== 1) throw new Error(`rg ended with ${String(code ?? child.signalCode)}`);
    } finally {
      child.kill("SIGKILL");
    }
  }

  // ---- the socket ----

  const ops: JsonOps = { "/resolve": resolve, "/file": file, "/list": list, "/log": history, "/names": names, "/changes": changes };
  const isOp = (path: string): path is keyof typeof requests => Object.hasOwn(requests, path);

  /** What a caller is told of a failure; undefined for a fault of this program's own. */
  function opError(err: unknown, timedOut: boolean, search: boolean): OpError | undefined {
    if (err instanceof CallFailed && err.code !== "unavailable") return { error: { code: err.code, message: err.message } };
    if (timedOut) return { error: search ? { code: "too_broad", message: "the search took too long; narrow it" } : { code: "timeout", message: "took too long" } };
    return undefined;
  }

  async function body(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new CallFailed("bad_request", `the body is over ${MAX_BODY_BYTES} bytes`);
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new CallFailed("bad_request", "the body is not JSON");
    }
  }

  function parsed<K extends keyof WorkspaceOps>(op: K, value: unknown): WorkspaceOps[K]["req"] {
    const r = requests[op].safeParse(value);
    if (!r.success) throw new CallFailed("bad_request", issuesText(r.error));
    return r.data;
  }

  async function answer<K extends JsonOp>(op: K, value: unknown, signal: AbortSignal): Promise<WorkspaceOps[K]["res"]> {
    const req = parsed(op, value);
    // Every operation names a repository; one that is not listed or not mirrored is found here.
    if ("commit" in req || "from" in req) await stateOf(req.repo);
    return ops[op](req, signal);
  }

  let open = 0;
  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const op = req.url ?? "";
    if (!isOp(op) || req.method !== "POST" || open >= MAX_REQUESTS) {
      res.writeHead(!isOp(op) ? 404 : req.method !== "POST" ? 405 : 503).end();
      return;
    }
    const closed = new AbortController();
    res.once("close", () => closed.abort(new Error("the caller left")));
    const time = AbortSignal.timeout(OP_MS);
    const signal = AbortSignal.any([closed.signal, time, o.signal]);
    const send = (value: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(`${JSON.stringify(value)}\n`);
    open++;
    try {
      const value = await body(req);
      if (op !== "/search") return void send(await answer(op, value, signal));
      await search(
        parsed(op, value),
        async (line) => {
          if (!res.headersSent) res.writeHead(200, { "content-type": "application/x-ndjson" });
          if (!res.write(`${JSON.stringify(line)}\n`)) await drained(res, signal);
        },
        signal,
      );
      res.end(`${JSON.stringify({ end: true })}\n`);
    } catch (err) {
      if (closed.signal.aborted) return;
      const told = opError(err, time.aborted, op === "/search");
      if (told) {
        if (res.headersSent) res.end(`${JSON.stringify(told)}\n`);
        else send(told);
        return;
      }
      if (!o.signal.aborted) log.error({ op, error: (err as Error).message.slice(0, 500) }, "operation failed");
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    } finally {
      open--;
    }
  }

  function drained(res: ServerResponse, signal: AbortSignal): Promise<void> {
    return new Promise((done, fail) => {
      const over = () => {
        res.off("drain", over);
        signal.removeEventListener("abort", over);
        if (signal.aborted) fail(signal.reason as Error);
        else done();
      };
      res.once("drain", over);
      signal.addEventListener("abort", over, { once: true });
      if (signal.aborted) over();
    });
  }

  return {
    /** Serves the socket until the signal aborts, then leaves the scratch directory empty. */
    async run(): Promise<void> {
      await mkdir(cfg.scratch, { recursive: true });
      // What a run before this one left.
      for (const name of await readdir(cfg.scratch)) await rm(join(cfg.scratch, name), { recursive: true, force: true });
      await mkdir(dirname(cfg.sockets.workspace), { recursive: true });
      await rm(cfg.sockets.workspace, { force: true });
      const server = createServer((req, res) => void serve(req, res));
      await new Promise<void>((done, fail) => {
        server.once("error", fail);
        server.listen(cfg.sockets.workspace, done);
      });
      await chmod(cfg.sockets.workspace, 0o660);
      log.info({ repos: Object.keys(cfg.repos).length }, "workspace started");
      const sweeper = setInterval(sweep, SWEEP_MS);
      await new Promise<void>((done) => (o.signal.aborted ? done() : o.signal.addEventListener("abort", () => done(), { once: true })));
      clearInterval(sweeper);
      const closed = new Promise<void>((done) => server.close(() => done()));
      server.closeAllConnections();
      await closed;
      for (const [id, t] of triages) drop(id, t);
      await Promise.all(removing);
    },
  };
}

export const workspaceMain = (cfg: WorkspaceConfig, log: WorkspaceOptions["log"], signal: AbortSignal): Promise<void> => createWorkspace({ cfg, log, signal }).run();
