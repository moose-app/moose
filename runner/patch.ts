import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HarnessError, type Patch, type PatchFile } from "./types.js";

const GIT_TIMEOUT_MS = 120_000;
const LIST_BYTES = 64 << 20;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const STATUS: Record<string, PatchFile["status"]> = { A: "added", M: "modified", D: "deleted", T: "type_changed" };
const GITLINK = "160000";

/** Nothing in a checkout's attributes can run a program here: those name drivers, and no configuration defines one. */
const SAFE = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "core.autocrlf=false", "gc.auto=0"].flatMap((c) => ["-c", c]);

type Git = (args: string[], o?: { input?: string; maxBytes?: number }) => Promise<Buffer>;

function git(env: Record<string, string>): Git {
  return (args, o = {}) =>
    new Promise((resolve, reject) => {
      const child = execFile(
        "git",
        [...SAFE, ...args],
        { env, encoding: "buffer", maxBuffer: o.maxBytes ?? LIST_BYTES, timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL" },
        (err, stdout, stderr) => {
          if (!err) return resolve(stdout);
          const why =
            (err as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
              ? `output over ${o.maxBytes ?? LIST_BYTES} bytes`
              : stderr.toString("utf8").trim().slice(0, 500) || err.message;
          reject(new HarnessError("patch", `git ${args[0]}: ${why}`));
        },
      );
      child.stdin!.on("error", () => {}); // git exited early; its exit code says why.
      child.stdin!.end(o.input ?? "");
    });
}

const names = (out: Buffer) => out.toString("utf8").split("\0").filter(Boolean);
const some = (paths: string[]) => paths.slice(0, 5).join(", ") + (paths.length > 5 ? `, and ${paths.length - 5} more` : "");

/**
 * The checkout compared with its base commit. git reads the files and the objects of the checkout, but never its
 * `.git/config`, hooks, index or excludes: the agent can write those, and git would run commands they name. Every
 * comparison starts from a new repository of the runner's own that borrows the checkout's objects.
 */
export class BaseTree {
  private constructor(
    private readonly workspace: string,
    readonly base: string,
    private readonly scratch: string,
    private readonly objects: string,
    private readonly format: string,
    private readonly env: Record<string, string>,
  ) {}

  /** `workspace`: the real path of the checkout's root; `scratch`: a directory only the runner writes to. */
  static async open(o: { workspace: string; base: string; scratch: string; path: string }): Promise<BaseTree> {
    if (!COMMIT.test(o.base)) throw new HarnessError("invalid_job", "baseCommit must be a full commit id");
    const env = {
      PATH: o.path,
      HOME: o.scratch,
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
      const run = git(env);
      const info = await run(["-C", o.workspace, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "objects", "--show-object-format"]);
      const [top, objects, format] = info.toString("utf8").trimEnd().split("\n");
      if (top !== o.workspace) throw new HarnessError("invalid_job", "workspace is not the root of a git checkout");
      await run(["-C", o.workspace, "cat-file", "-e", `${o.base}^{commit}`]);
      return new BaseTree(o.workspace, o.base, o.scratch, objects!, format!, env);
    } catch (err) {
      throw err instanceof HarnessError ? new HarnessError("invalid_job", `not a usable checkout of the base commit: ${err.message}`) : err;
    }
  }

  /** Refuse a checkout that differs from the base: the difference would end up in the patch. */
  async assertClean(): Promise<void> {
    const paths = await this.changed(await this.repo());
    if (paths.length) throw new HarnessError("invalid_job", `the checkout differs from baseCommit: ${some(paths)}`);
  }

  async hide(tops: readonly string[]): Promise<void> {
    for (const name of tops) await rm(join(this.workspace, name), { recursive: true, force: true });
  }

  /** Put hidden names back as they are in the base; returns those the run had written to. */
  async restore(tops: readonly string[]): Promise<string[]> {
    if (tops.length === 0) return [];
    const run = await this.repo();
    const written: string[] = [];
    for (const name of tops) {
      const path = join(this.workspace, name);
      if (await lstat(path).then(() => true, () => false)) {
        written.push(name);
        await rm(path, { recursive: true, force: true });
      }
      const files = await run(["ls-files", "-z", "--", name]);
      if (files.length) await run(["checkout-index", "-f", "-z", "--stdin"], { input: files.toString("utf8") });
    }
    return written;
  }

  /** Everything the checkout differs by, new and binary files included; files its .gitignore names are not. */
  async diff(maxBytes: number): Promise<Patch> {
    const run = await this.repo();
    const paths = await this.changed(run);
    // git lists a repository inside the checkout as one entry and would record a commit id in place of its files.
    const nested = paths.filter((p) => p.endsWith("/"));
    if (nested.length) throw new HarnessError("patch", `the run created a git repository inside the checkout: ${some(nested)}`);
    await run(["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], { input: paths.map((p) => `${p}\0`).join("") });
    const against = ["diff-index", "--cached", "--no-renames", "--no-ext-diff", "--no-textconv"];
    const raw = names(await run([...against, "--raw", "--no-abbrev", "-z", this.base]));
    const files: PatchFile[] = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const [, mode, , , status] = raw[i]!.split(" ");
      files.push({ path: raw[i + 1]!, status: STATUS[status!] ?? "modified", mode: mode! });
    }
    const links = files.filter((f) => f.mode === GITLINK).map((f) => f.path);
    if (links.length) throw new HarnessError("patch", `the run turned a path into a git repository: ${some(links)}`);
    const diff = await run([...against, "--patch", "--binary", "--full-index", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", this.base], { maxBytes });
    return { base: this.base, diff, files };
  }

  /** A new repository with the base as its index and the checkout as its work tree. */
  private async repo(): Promise<Git> {
    const dir = await mkdtemp(join(this.scratch, "git-"));
    const gitDir = join(dir, "repo");
    await git(this.env)(["init", "-q", "--template=", `--object-format=${this.format}`, dir + "/repo", "--bare"]);
    await mkdir(join(gitDir, "objects", "info"), { recursive: true });
    // Quoted like a C string, which git accepts for any path.
    await writeFile(join(gitDir, "objects", "info", "alternates"), `${JSON.stringify(this.objects)}\n`);
    const run = git({ ...this.env, GIT_DIR: gitDir, GIT_WORK_TREE: this.workspace });
    const inTree: Git = (args, o) => run(["-C", this.workspace, ...args], o);
    await inTree(["read-tree", this.base]);
    return inTree;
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
