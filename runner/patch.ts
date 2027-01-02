import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readlink, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TextDecoder } from "node:util";
import { HarnessError, type Patch, type PatchFile } from "./types.js";

const GIT_TIMEOUT_MS = 120_000;
const LIST_BYTES = 64 << 20;
/** The base commit's files, packed, and the changed files' contents. Both are held in memory. */
const PACK_BYTES = 512 << 20;
const BLOB_BYTES = 256 << 20;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const STATUS: Record<string, PatchFile["status"]> = { A: "added", M: "modified", D: "deleted", T: "type_changed" };
const GITLINK = "160000";
/** Files that decide what git sees of the others. Lower case: some file systems ignore case. */
const RULES = new Set([".gitignore", ".gitattributes"]);
const ASIDE = ".harness-aside-";

/** Nothing in a checkout's attributes can run a program here: those name drivers, and no configuration defines one. */
const SAFE = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.autocrlf=false",
  "core.commitGraph=false",
  "core.multiPackIndex=false",
  "core.excludesFile=/dev/null",
  "core.attributesFile=/dev/null",
  "gc.auto=0",
].flatMap((c) => ["-c", c]);

interface GitOptions {
  input?: string | Buffer;
  maxBytes?: number;
  env?: Record<string, string>;
}
type Git = (args: string[], o?: GitOptions) => Promise<Buffer>;

function git(env: Record<string, string>): Git {
  return (args, o = {}) =>
    new Promise((resolve, reject) => {
      const child = execFile(
        "git",
        [...SAFE, ...args],
        { env: { ...env, ...o.env }, encoding: "buffer", maxBuffer: o.maxBytes ?? LIST_BYTES, timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL" },
        (err, stdout, stderr) => {
          if (!err) return resolve(stdout);
          const why =
            (err as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? `output over ${o.maxBytes ?? LIST_BYTES} bytes` : stderr.toString("utf8").trim().slice(0, 500) || err.message;
          const command = args[0] === "-C" ? args[2] : args[0];
          reject(Object.assign(new HarnessError("patch", `git ${command}: ${why}`), { exitCode: err.code }));
        },
      );
      child.stdin!.on("error", () => {}); // git exited early; its exit code says why.
      child.stdin!.end(o.input ?? "");
    });
}

/** Path lists keep their bytes: one character per byte, so a name that is not UTF-8 is not lost. */
const names = (out: Buffer) => out.toString("latin1").split("\0").filter(Boolean);
const list = (paths: string[]) => Buffer.from(paths.map((p) => `${p}\0`).join(""), "latin1");
const utf8 = new TextDecoder("utf-8", { fatal: true });
const shown = (p: string) => Buffer.from(p, "latin1").toString("utf8");
const some = (paths: string[]) => paths.slice(0, 5).map(shown).join(", ") + (paths.length > 5 ? `, and ${paths.length - 5} more` : "");
const isRules = (p: string) => RULES.has(p.slice(p.lastIndexOf("/") + 1).toLowerCase());
/** A path in `dir` from a name in git's bytes. */
const at = (dir: string, p: string) => Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(p, "latin1")]);

/** What is at `path` in `dir`, when every directory above it is a real one: a symlink there would lead elsewhere. */
async function within(dir: string, path: string) {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const s = await lstat(at(dir, parts.slice(0, i).join("/"))).catch(() => undefined);
    if (!s?.isDirectory()) return undefined;
  }
  return lstat(at(dir, path)).catch(() => undefined);
}

/** A digest of a directory's names, modes and contents, `.git` entries left out. */
async function snapshot(path: Buffer): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (p: Buffer, rel: string): Promise<void> => {
    const s = await lstat(p).catch(() => undefined);
    if (!s) return void hash.update(`${rel}\0missing\0`);
    hash.update(`${rel}\0${s.mode}\0`);
    if (s.isSymbolicLink()) hash.update(await readlink(p, { encoding: "buffer" }));
    else if (s.isFile()) {
      hash.update(`${s.size}\0`);
      for await (const chunk of createReadStream(p)) hash.update(chunk as Buffer);
    } else if (s.isDirectory()) {
      const entries = (await readdir(p, { encoding: "buffer" })).sort(Buffer.compare);
      for (const e of entries) {
        const name = e.toString("latin1");
        if (name !== ".git") await walk(Buffer.concat([p, Buffer.from("/"), e]), `${rel}/${name}`);
      }
    }
  };
  await walk(path, "");
  return hash.digest("hex");
}

interface Repo {
  /** git on this repository, with its own directory as the work tree. */
  run: Git;
  /** git on this repository, with the checkout as the work tree. */
  outside: Git;
  workTree: string;
  /** Holds all of it; remove when done. */
  dir: string;
}

/**
 * The checkout compared with its base commit. After the harness has run, nothing under the checkout's `.git` is read,
 * nor anything else the agent could have prepared: the base commit's objects are packed into memory before it starts,
 * and each comparison starts from a new repository, under a name it cannot guess, built from that pack. Ignore and
 * attribute rules are the base commit's.
 */
export class BaseTree {
  private readonly submodules: { path: string; digest: string }[] = [];
  /** Top-level names a patch never holds. */
  private hidden: readonly string[] = [];

  private constructor(
    private readonly workspace: string,
    readonly base: string,
    private readonly root: string,
    private readonly format: string,
    private readonly pack: Buffer,
    private readonly env: Record<string, string>,
  ) {}

  /** `workspace`: the real path of the checkout's root; `root`: a directory outside it, for the runner's own files. */
  static async open(o: { workspace: string; base: string; root: string; path: string }): Promise<BaseTree> {
    if (!COMMIT.test(o.base)) throw new HarnessError("invalid_job", "baseCommit must be a full commit id");
    const env = {
      PATH: o.path,
      LC_ALL: "C",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_LITERAL_PATHSPECS: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    try {
      // The agent has not run yet: the checkout's own configuration is still the runner's.
      const run = git({ ...env, HOME: o.root });
      const info = await run(["-C", o.workspace, "rev-parse", "--path-format=absolute", "--show-toplevel", "--show-object-format"]);
      const [top, format] = info.toString("utf8").trimEnd().split("\n");
      if (top !== o.workspace) throw new HarnessError("invalid_job", "workspace is not the root of a git checkout");
      await run(["-C", o.workspace, "cat-file", "-e", `${o.base}^{commit}`]);
      const objects = await run(["-C", o.workspace, "rev-list", "--objects", "--no-walk", o.base]);
      const pack = await run(["-C", o.workspace, "pack-objects", "-q", "--stdout"], { input: objects, maxBytes: PACK_BYTES });
      const tree = new BaseTree(o.workspace, o.base, o.root, format!, pack, env);
      for (const entry of names(await run(["-C", o.workspace, "ls-tree", "-r", "-z", "--full-tree", o.base]))) {
        if (!entry.startsWith(`${GITLINK} `)) continue;
        const path = entry.slice(entry.indexOf("\t") + 1);
        tree.submodules.push({ path, digest: await snapshot(at(o.workspace, path)) });
      }
      return tree;
    } catch (err) {
      throw err instanceof HarnessError ? new HarnessError("invalid_job", `not a usable checkout of the base commit: ${err.message}`) : err;
    }
  }

  /** Refuse a checkout that differs from the base: the difference would end up in the patch. */
  async assertClean(): Promise<void> {
    await this.withRepo(async (repo) => {
      await this.stage(repo);
      const paths = names(await repo.outside(["diff-index", "--cached", "--name-only", "--no-renames", "-z", this.base]));
      if (paths.length) throw new HarnessError("invalid_job", `the checkout differs from baseCommit: ${some(paths)}`);
    }).catch((err: Error) => {
      // Nothing has run yet: whatever is wrong came with the checkout.
      // A git command that failed is not the checkout's fault; it carries its exit code.
      throw err instanceof HarnessError && err.reason === "patch" && !("exitCode" in err) ? new HarnessError("invalid_job", `the checkout cannot be used: ${err.message}`) : err;
    });
  }

  /** A submodule under a hidden name could not be put back. Asked before `hide`, so nothing is removed. */
  async assertHideable(tops: readonly string[]): Promise<void> {
    const lost: string[] = [];
    for (const { path } of this.submodules) {
      // An uninitialized one is an empty directory.
      if (!tops.includes(path.split("/")[0]!)) continue;
      // Only an absent directory counts as empty: any other doubt refuses the run.
      const found = await readdir(at(this.workspace, path)).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? [] : [err.code]));
      if (found.length) lost.push(path);
    }
    if (lost.length) throw new HarnessError("invalid_job", `a run removes ${tops.join(" and ")}, which would lose a submodule: ${some(lost)}`);
  }

  /** Remove `tops` from the checkout until `restore`. */
  async hide(tops: readonly string[]): Promise<void> {
    this.hidden = tops;
    for (const name of tops) await rm(join(this.workspace, name), { recursive: true, force: true });
  }

  /** Put hidden names back as they are in the base; returns those the run had written to. */
  async restore(tops: readonly string[]): Promise<string[]> {
    if (tops.length === 0) return [];
    return this.withRepo(async ({ outside }) => {
      const written: string[] = [];
      for (const name of tops) {
        const path = join(this.workspace, name);
        if (
          await lstat(path).then(
            () => true,
            () => false,
          )
        ) {
          written.push(name);
          await rm(path, { recursive: true, force: true });
        }
        const files = await outside(["ls-files", "-z", "--", name]);
        if (files.length) await outside(["checkout-index", "-f", "-z", "--stdin"], { input: files });
      }
      return written;
    });
  }

  /**
   * Everything the checkout differs by, new and binary files included; files the base's .gitignore names are not.
   * `content` holds the changed files' new contents, which the diff may show only compressed.
   */
  async diff(maxBytes: number): Promise<{ patch: Patch; content: Buffer }> {
    for (const s of this.submodules) {
      if ((await snapshot(at(this.workspace, s.path))) !== s.digest) {
        throw new HarnessError("patch", `the run changed a submodule, which a patch cannot hold: ${some([s.path])}`);
      }
    }
    return this.withRepo(async (repo) => {
      await this.stage(repo);
      // Not the checkout: its .gitattributes would choose what reads as text. `!diff` decides by content alone.
      const { run } = repo;
      await writeFile(join(repo.workTree, ".git", "info", "attributes"), "* !diff\n");
      const against = ["diff-index", "--cached", "--no-renames", "--no-ext-diff", "--no-textconv"];
      const raw = names(await run([...against, "--raw", "--no-abbrev", "-z", this.base]));
      const files: PatchFile[] = [];
      const blobs: string[] = [];
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const [, mode, , oid, status] = raw[i]!.split(" ");
        let path: string;
        try {
          path = utf8.decode(Buffer.from(raw[i + 1]!, "latin1"));
        } catch {
          throw new HarnessError("patch", `the run changed a file whose name is not UTF-8: ${some([raw[i + 1]!])}`);
        }
        files.push({ path, status: STATUS[status!] ?? "modified", mode: mode! });
        if (mode !== "000000" && mode !== GITLINK) blobs.push(oid!);
      }
      const links = files.filter((f) => f.mode === GITLINK).map((f) => f.path);
      if (links.length) throw new HarnessError("patch", `the run turned a path into a git repository: ${links.slice(0, 5).join(", ")}`);
      const diff = await run([...against, "--patch", "--binary", "--full-index", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", this.base], { maxBytes });
      const content = await run(["cat-file", "--batch"], { input: blobs.map((b) => `${b}\n`).join(""), maxBytes: BLOB_BYTES });
      return { patch: { base: this.base, diff, files }, content };
    });
  }

  /** A new repository holding the base commit with `patch` applied, and nothing else. The caller removes `dir`. */
  async checkout(patch: Patch): Promise<{ workTree: string; dir: string }> {
    const { run, workTree, dir } = await this.repo();
    try {
      await run(["checkout-index", "-a", "-f", "-u"]);
      if (patch.diff.length) await run(["apply", "--index", "--binary", "--whitespace=nowarn", "-"], { input: patch.diff });
      return { workTree, dir };
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
  }

  /** Put the checkout's differences from the base into the index, seen through the base's rules. */
  private async stage({ outside: run }: Repo): Promise<void> {
    const tracked = names(await run(["ls-files", "-z"])).filter(isRules);
    // Everything untracked, ignored or not: any of it may be a rules file.
    let added = names(await run(["ls-files", "--others", "-z"])).filter(isRules);
    const suffix = `${ASIDE}${randomUUID()}`;
    const aside: string[] = [];
    const restored: string[] = [];
    try {
      for (const p of [...added, ...tracked]) {
        const s = await within(this.workspace, p);
        // git reads no rules from a directory, so the base's would be lost with it.
        if (s?.isDirectory() && tracked.includes(p)) throw new HarnessError("patch", `a rules file is now a directory: ${some([p])}`);
        if (s && !s.isDirectory()) {
          await rename(at(this.workspace, p), at(this.workspace, p + suffix));
          aside.push(p);
        }
      }
      for (const p of tracked) {
        const parent = p.includes("/") ? await within(this.workspace, p.slice(0, p.lastIndexOf("/"))) : undefined;
        if (p.includes("/") && !parent?.isDirectory()) continue;
        if (!(await lstat(at(this.workspace, p)).catch(() => undefined))) restored.push(p);
      }
      if (restored.length) await run(["checkout-index", "-f", "-z", "--stdin"], { input: list(restored) });
      const paths = (await this.changed(run)).filter((p) => !isRules(p) && !p.endsWith(suffix));
      // git lists a repository inside the checkout as one entry and would record a commit id in place of its files.
      const nested = paths.filter((p) => p.endsWith("/"));
      if (nested.length) throw new HarnessError("patch", `a git repository inside the checkout: ${some(nested)}`);
      await this.add(run, paths);
      if (added.length) {
        // check-ignore reads pathspecs and refuses the literal kind; "./" keeps a leading ":" from being magic.
        // Exit 1: none is ignored.
        const input = list(added.map((p) => `./${p}`));
        const ignored = await run(["check-ignore", "--no-index", "-z", "--stdin"], { input, env: { GIT_LITERAL_PATHSPECS: "0" } }).catch((err: { exitCode?: number }) => {
          if (err.exitCode === 1) return Buffer.alloc(0);
          throw err;
        });
        const skip = new Set(names(ignored).map((p) => p.slice(2)));
        added = added.filter((p) => !skip.has(p));
      }
    } finally {
      for (const p of restored) await rm(at(this.workspace, p), { force: true });
      for (const p of aside) await rename(at(this.workspace, p + suffix), at(this.workspace, p));
    }
    // The rules files themselves are part of the change.
    await this.add(run, [...tracked, ...added]);
  }

  /** Record `paths` as they are now; one that is gone, or now behind a symlink or a directory, is removed. */
  private async add(run: Git, paths: string[]): Promise<void> {
    const present: string[] = [];
    const gone: string[] = [];
    for (const p of paths) {
      if (this.hidden.includes(p.split("/")[0]!)) continue;
      const s = await within(this.workspace, p);
      (s && !s.isDirectory() ? present : gone).push(p);
    }
    if (gone.length) await run(["update-index", "--force-remove", "-z", "--stdin"], { input: list(gone) });
    if (present.length) await run(["update-index", "--add", "--replace", "-z", "--stdin"], { input: list(present) });
  }

  private async withRepo<T>(use: (repo: Repo) => Promise<T>): Promise<T> {
    const repo = await this.repo();
    try {
      return await use(repo);
    } finally {
      await rm(repo.dir, { recursive: true, force: true });
    }
  }

  /** A new repository with the base commit, checked out nowhere yet: its index is the base. */
  private async repo(): Promise<Repo> {
    const dir = await mkdtemp(join(this.root, "git-"));
    const workTree = join(dir, "repo");
    const gitDir = join(workTree, ".git");
    try {
      const env = { ...this.env, HOME: dir };
      await git(env)(["init", "-q", "--template=", `--object-format=${this.format}`, workTree]);
      const on = (tree: string): Git => {
        const own = git({ ...env, GIT_DIR: gitDir, GIT_WORK_TREE: tree });
        return (args, o) => own(["-C", tree, ...args], o);
      };
      const run = on(workTree);
      await run(["index-pack", "--stdin"], { input: this.pack });
      // The base has no parents here.
      await writeFile(join(gitDir, "shallow"), `${this.base}\n`);
      await mkdir(join(gitDir, "info"), { recursive: true });
      await run(["update-ref", "--no-deref", "HEAD", this.base]);
      await run(["read-tree", this.base]);
      return { run, outside: on(this.workspace), workTree, dir };
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
  }

  /** Paths that differ from the index, and untracked ones (a nested repository ends in "/"). Submodules are left alone: git would run in them. */
  private async changed(run: Git): Promise<string[]> {
    // Without this every file counts as changed: a new index has no file times. It exits 1 when some are.
    await run(["update-index", "-q", "--ignore-submodules", "--refresh"]).catch(() => {});
    const tracked = await run(["diff-files", "--name-only", "--ignore-submodules=all", "-z"]);
    const untracked = await run(["ls-files", "--others", "--exclude-standard", "-z"]);
    return [...new Set([...names(tracked), ...names(untracked)])];
  }
}
