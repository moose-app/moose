import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createOps } from "../runner/workspace/client.js";
import { CallFailed, type Hit, type Ops, type RepoState, type Unsearched, type WorkspaceConfig, type WorkspaceOps } from "../runner/workspace/contract.js";
import { createSync } from "../runner/workspace/sync.js";
import { createWorkspace } from "../runner/workspace/workspace.js";

// The workspace program against real git and rg: a remote, mirrored by the real sync, asked over the real socket.

const has = (program: string): boolean => {
  try {
    execFileSync(program, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const lines: unknown[] = [];
const keep = (...a: unknown[]) => void lines.push(a);
const log = { info: keep, warn: keep, error: keep };
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1" };
const DAY = 86_400_000;
const T0 = Date.parse("2026-03-01T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

describe.skipIf(!process.env.CI && !(has("git") && has("rg")))("the workspace", { timeout: 30_000 }, () => {
  const root = realpathSync(mkdtempSync("/tmp/ws-ops-"));
  const work = join(root, "work");
  const stop = new AbortController();
  const signal = AbortSignal.timeout(60_000);
  const ids: Record<string, string> = {};
  const cfg: WorkspaceConfig = {
    moose: { url: "https://moose.example.com", allowHttp: false },
    gitUrl: `file://${root}/remotes`,
    repos: { api: "payments/api", empty: "payments/missing" },
    mirrors: join(root, "mirrors"),
    scratch: join(root, "scratch"),
    sockets: { workspace: join(root, "w.sock"), sync: join(root, "s.sock") },
    syncEverySec: 300,
    secretFiles: [],
  };
  let clock = T0 + 10 * DAY;
  let ops: Ops;
  let running: Promise<void>;

  const git = (...args: string[]) =>
    execFileSync("git", ["-C", work, "-c", "user.name=a", "-c", "user.email=a@example.com", "-c", "protocol.file.allow=always", ...args], {
      env: { ...env, GIT_AUTHOR_DATE: iso(at), GIT_COMMITTER_DATE: iso(at) },
      encoding: "utf8",
    }).trim();
  let at = T0;
  const write = (path: string, text: string | Buffer) => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  };
  const commit = (title: string) => {
    at += 3_600_000;
    git("add", "-A", "-f");
    git("commit", "-q", "--allow-empty", "-m", `${title}\n\nbody`);
    return git("rev-parse", "HEAD");
  };
  /** Mirrors what was pushed as a sync that began and fetched at these times would. */
  const sync = async (began: number, fetched: number) => {
    const times = [began, fetched];
    git("push", "-q", "--all", "origin");
    git("push", "-q", "-f", "--tags", "origin");
    expect(await createSync({ cfg, log, signal: stop.signal, now: () => new Date(times.length > 1 ? times.shift()! : times[0]!) }).sync("api")).toMatchObject({ ok: true });
  };

  beforeAll(async () => {
    const remote = join(root, "remotes/payments/api.git");
    mkdirSync(remote, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote], { env });
    execFileSync("git", ["init", "-q", "-b", "main", work], { env });
    git("remote", "add", "origin", remote);

    write("svc/pay.go", "package svc\n\nfunc Pay() error {\n\treturn retry(3)\n}\n");
    write("svc/refund.go", "package svc\r\n\r\nfunc Refund() { retry(5) }\r\n");
    write(".github/ci.yml", "retry: 1\n");
    write(".gitignore", "generated/\n");
    write(".gitattributes", "*.go filter=evil ident\n*.utf working-tree-encoding=UTF-16\n");
    write("generated/a.go", "retry\n");
    write("-rf", "retry\n");
    write("docs/注意.md", "重试 三次\n");
    write("odd/a\nb.txt", "retry\n");
    write("bin/early", Buffer.from("retry\0\n"));
    write("bin/late", Buffer.concat([Buffer.from("retry\n".repeat(40_000)), Buffer.from([0, 10])]));
    write("big.txt", "retry\n".repeat(200_000));
    write("min.js", `${"retry;".repeat(100_000)}\nretry\n`);
    symlinkSync("/etc", join(work, "etc"));
    symlinkSync("svc", join(work, "alias"));
    symlinkSync("svc/pay.go", join(work, "one.go"));
    git("add", "-A", "-f");
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/lib`);
    mkdirSync(join(work, "vendor/lib"), { recursive: true });
    at += 3_600_000;
    git("commit", "-q", "-m", "first");
    ids.first = git("rev-parse", "HEAD");
    git("tag", "v1.0.0");
    git("tag", "-a", "1.1.0", "-m", "annotated");

    git("switch", "-q", "-c", "side");
    write("svc/side.go", "package svc\n");
    ids.side = commit("side work");
    git("switch", "-q", "main");
    write("svc/pay.go", "package svc\n\nfunc Pay() error {\n\treturn retry(4)\n}\n");
    ids.second = commit("raise the limit");
    at += 3_600_000;
    git("merge", "-q", "--no-ff", "-m", "merge side", "side");
    ids.merge = git("rev-parse", "HEAD");
    // A branch whose name reads as the start of another commit's id.
    git("branch", ids.first.slice(0, 9), ids.second);
    // One whose short id is digits alone, as about one in forty is.
    for (let i = 0; !/^\d{8}/.test((ids.digits = git("commit-tree", "-m", `digits ${i}`, "HEAD^{tree}"))); i++);
    git("branch", "digits", ids.digits);
    await sync(T0 + 2 * DAY, T0 + 2 * DAY + 60_000);

    // Nothing new: the next move is known to be later than this.
    await sync(T0 + 3 * DAY - 300_000, T0 + 3 * DAY - 299_000);
    at = T0 + 3 * DAY;
    write("deploy/prod/values.yaml", "retries: 9\n");
    ids.prod = commit("prod values");
    await sync(T0 + 3 * DAY, T0 + 3 * DAY + 60_000);
    await sync(T0 + 4 * DAY - 300_000, T0 + 4 * DAY - 299_000);
    at = T0 + 4 * DAY;
    write("deploy/production/values.yaml", "retries: 1\n");
    rmSync(join(work, "svc/refund.go"));
    git("rm", "-q", "--cached", "svc/refund.go");
    ids.last = commit("elsewhere");
    git("tag", "v2.0.0");
    await sync(T0 + 4 * DAY, T0 + 4 * DAY + 60_000);

    mkdirSync(join(cfg.scratch, "left-behind"), { recursive: true });
    running = createWorkspace({ cfg, log, signal: stop.signal, now: () => clock }).run();
    await vi.waitUntil(() => existsSync(cfg.sockets.workspace) && !existsSync(join(cfg.scratch, "left-behind")));
    ops = createOps(cfg.sockets);
  }, 60_000);

  afterAll(async () => {
    stop.abort();
    await running;
    expect(readdirSync(cfg.scratch)).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  const ask = <K extends Exclude<keyof WorkspaceOps, "/search">>(op: K, req: WorkspaceOps[K]["req"]) => ops.workspace(op, req, signal);
  const code = (p: Promise<unknown>): Promise<string> =>
    p.then(
      () => "ok",
      (err: unknown) => (err instanceof CallFailed ? err.code : String(err)),
    );
  const all = async (q: Partial<WorkspaceOps["/search"]["req"]>, from = ops): Promise<(Hit | Unsearched)[]> => {
    const found: (Hit | Unsearched)[] = [];
    for await (const h of from.search({ workspace: "t1", repos: [{ repo: "api", commit: ids.merge! }], pattern: "retry", waitMs: 10_000, ...q }, signal)) found.push(h);
    return found;
  };
  const find = async (q: Partial<WorkspaceOps["/search"]["req"]> = {}, from = ops): Promise<Hit[]> =>
    (await all(q, from)).map((h) => {
      if ("why" in h) throw new Error(h.why);
      return h;
    });
  const where = (hits: Hit[]) => hits.map((h) => `${h.path}:${h.line}`);

  describe("versions", () => {
    const version = (v: string) => ask("/resolve", { repo: { name: "api", versions: [] }, version: v });

    it("takes the tag of that name, then with or without a v, without a digest, and follows an annotated one", async () => {
      for (const v of ["v1.0.0", "1.0.0", "1.1.0", "v1.1.0", `1.0.0@sha256:${"a".repeat(64)}`]) expect(await version(v), v).toEqual({ commit: ids.first, version: v });
      expect(await version("2.0.0")).toMatchObject({ commit: ids.last });
    });

    it("takes hex digits as a commit, also where a branch has that name", async () => {
      expect(await version(ids.first!.slice(0, 9))).toMatchObject({ commit: ids.first });
      expect(await version(ids.side!)).toMatchObject({ commit: ids.side });
      expect(await code(version("0000000"))).toBe("no_version");
    });

    it("finds the commit in the name of an image that was built from it, and a tag before that", async () => {
      const short = ids.second!.slice(0, 8);
      for (const v of [`main-${short}`, `${short}-12345`, `test-${short}-12345`, `v1.2.0-4-g${short}`, `V9.9.9_${short.toUpperCase()}`, `v9.9.9-${String(ids.second)}@sha256:${"a".repeat(64)}`])
        expect(await version(v), v).toEqual({ commit: ids.second, version: v });
      await expect(version(`${ids.first!.slice(0, 8)}-${short}`)).rejects.toThrow(/may mean 2 commits/);
      // A branch that reverts or picks a commit, one that is not mirrored yet, changes that no commit has, dates.
      for (const v of [
        `revert-${short}`,
        `cherry-pick-${short}`,
        `revert-${short}-abcdef01-12345`,
        `abcdef01-${short}`,
        `v1.2.0-4-g${short}-dirty`,
        `${short}-dirty-12345`,
        `backport-${short}-12345`,
        `cherrypick_${short}`,
        "main-20270101",
        "main-12345",
      ])
        expect(await code(version(v)), v).toBe("no_version");
      expect(await version(`revert-${ids.first!.slice(0, 8)}-${short}-12345`)).toMatchObject({ commit: ids.second });
      expect(await version("1.0.0")).toMatchObject({ commit: ids.first });
      const digits = ids.digits!.slice(0, 8);
      for (const v of [digits, `main-${digits}`, `${digits}-12345`, `v1.2.0-4-g${digits}-20270101`]) expect(await version(v), v).toMatchObject({ commit: ids.digits });
      // Beside an id with a letter they are a number, unless Git's own `g` stands before them.
      expect(await version(`main-${short}-${digits}`)).toMatchObject({ commit: ids.second });
      await expect(version(`build-${short}-4-g${digits}`)).rejects.toThrow(/may mean 2 commits/);
      expect(await version(`fix-dirty-read-${short}-12345`)).toMatchObject({ commit: ids.second });
    });

    it("names the newest tags for one that it lacks, and takes nothing that is an expression", async () => {
      await expect(version("9.9.9")).rejects.toThrow(/no tag or commit 9\.9\.9 as of 2026-03-05.*v2\.0\.0/);
      for (const v of ["main", "side", "HEAD"]) expect(await code(version(v)), v).toBe("no_version");
      for (const v of ["v1^{/first}", "--all", "HEAD~1", "v1..v2"]) expect(await code(version(v)), v).toBe("bad_request");
    });

    it("takes the one that ran, and asks which of several or none", async () => {
      expect(await ask("/resolve", { repo: { name: "api", versions: ["1.0.0"] } })).toMatchObject({ commit: ids.first });
      await expect(ask("/resolve", { repo: { name: "api", versions: ["1.0.0", "2.0.0"] } })).rejects.toThrow("1.0.0, 2.0.0");
      expect(await code(ask("/resolve", { repo: { name: "api", versions: [] } }))).toBe("pick_version");
      expect(await version("default")).toEqual({ commit: ids.last, version: "default", asOf: iso(T0 + 4 * DAY) });
    });

    it("finds where the default branch stood at a time, and says what is not sure", async () => {
      const then = (ms: number) => ask("/resolve", { repo: { name: "api", versions: [], at: iso(ms) } });
      expect(await then(T0 + 2.5 * DAY)).toEqual({ commit: ids.merge, asOf: iso(T0 + 2.5 * DAY) });
      expect(await then(T0 + 3.5 * DAY)).toEqual({ commit: ids.prod, asOf: iso(T0 + 3.5 * DAY) });
      // Between the start of the sync before and the end of the fetch that brought the next one.
      expect((await then(T0 + 3 * DAY + 30_000)).uncertain).toContain(ids.prod!.slice(0, 12));
      expect(await then(T0 + 3 * DAY + 30_000)).toMatchObject({ commit: ids.merge });
      expect(await then(T0 + 5 * DAY)).toMatchObject({ commit: ids.last, uncertain: `known up to ${iso(T0 + 4 * DAY)}` });
      // Before the record: the branch's own commits by date, not those of a branch that was merged later.
      expect(await then(Date.parse(git("show", "-s", "--format=%cI", ids.side!)) + 1_000)).toMatchObject({ commit: ids.first, uncertain: expect.stringContaining("by commit date") });
      expect(await code(then(T0 - DAY))).toBe("no_version");
    });

    it("knows its own repositories and what is not mirrored", async () => {
      expect(await code(ask("/resolve", { repo: { name: "other", versions: ["1"] } }))).toBe("refused");
      expect(await code(ask("/resolve", { repo: { name: "empty", versions: ["1"] } }))).toBe("not_mirrored");
      expect(await code(ask("/file", { repo: "other", commit: ids.first!, path: "a" }))).toBe("refused");
    });
  });

  describe("reading", () => {
    const read = (path: string, commitId = ids.merge!) => ask("/file", { repo: "api", commit: commitId, path });

    it("gives a file as it was at the commit", async () => {
      expect((await read("svc/pay.go", ids.first)).text).toContain("retry(3)");
      expect((await read("svc/pay.go")).text).toContain("retry(4)");
      expect((await read("-rf")).text).toBe("retry\n");
    });

    it("gives no link, nothing behind one, no submodule, directory, binary or large file", async () => {
      for (const path of ["etc", "one.go", "vendor/lib", "bin/early", "bin/late", "big.txt"]) expect(await code(read(path)), path).toBe("refused");
      for (const path of ["etc/passwd", "alias/pay.go", "svc/none.go", ":(icase)SVC/pay.go", "svc/*.go"]) expect(await code(read(path)), path).toBe("not_found");
      expect(await code(read("svc"))).toBe("bad_request");
      for (const path of ["../x", "/etc/passwd", ".git/config"]) expect(await code(read(path)), path).toBe("bad_request");
    });

    it("takes only a full commit id", async () => {
      for (const c of ["main", "HEAD", ids.first!.slice(0, 12), "--all"]) expect(await code(read("svc/pay.go", c)), c).toBe("bad_request");
    });

    it("lists a directory without its links and submodules", async () => {
      const names = async (path?: string) => (await ask("/list", { repo: "api", commit: ids.merge!, ...(path && { path }) })).names;
      expect(await names("svc")).toEqual(["pay.go", "refund.go", "side.go"]);
      const top = await names();
      expect(top).toEqual(expect.arrayContaining(["svc/", "-rf", ".github/", "big.txt"]));
      for (const link of ["etc", "alias", "one.go"]) expect(top).not.toContain(link);
      expect(await names("vendor")).toEqual([]);
      expect(await code(names("alias"))).toBe("bad_request");
      expect(await code(names("none"))).toBe("not_found");
    });
  });

  describe("history", () => {
    const log_ = async (req: Partial<WorkspaceOps["/log"]["req"]>) => (await ask("/log", { repo: "api", commit: ids.merge!, limit: 10, ...req })).commits;

    it("lists commits with their files, a merge with what it brought, and one more than asked for", async () => {
      const all = await log_({});
      expect(all.map((c) => c.title).sort()).toEqual(["first", "merge side", "raise the limit", "side work"]);
      expect(all.find((c) => c.id === ids.merge)).toMatchObject({ files: ["svc/side.go"] });
      expect(all.find((c) => c.id === ids.second)).toMatchObject({ files: ["svc/pay.go"], title: "raise the limit" });
      expect(all.find((c) => c.id === ids.first)!.files).toContain("odd/a\nb.txt");
      expect(await log_({ limit: 2 })).toHaveLength(3);
    });

    it("keeps to a path, to lines, and to what an older version lacks", async () => {
      expect((await log_({ path: "svc/side.go" })).map((c) => c.id)).toEqual([ids.side]);
      expect((await log_({ path: "svc/pay.go", lines: [4, 4] })).map((c) => c.id)).toEqual([ids.second, ids.first]);
      expect((await log_({ path: "svc/pay.go", lines: [1, 1] })).map((c) => c.id)).toEqual([ids.first]);
      expect((await log_({ path: "svc/pay.go", lines: [5, 900] })).map((c) => c.id)).toEqual([ids.first]);
      expect((await log_({ since: ids.first })).map((c) => c.id).sort()).toEqual([ids.merge, ids.second, ids.side].sort());
      expect(await code(log_({ path: "svc/pay.go", lines: [6, 9] }))).toBe("not_found");
      expect(await code(log_({ path: "svc/pay.go", lines: [4, 2] }))).toBe("bad_request");
      expect(await code(log_({ path: "etc", lines: [1, 1] }))).toBe("refused");
    });

    it("names the files that differ", async () => {
      expect((await ask("/names", { repo: "api", from: ids.merge!, to: ids.last! })).files).toEqual([
        { path: "deploy/prod/values.yaml", change: "added" },
        { path: "deploy/production/values.yaml", change: "added" },
        { path: "svc/refund.go", change: "removed" },
      ]);
      expect((await ask("/names", { repo: "api", from: ids.first!, to: ids.second! })).files).toEqual([{ path: "svc/pay.go", change: "changed" }]);
    });

    it("lists the moves of the default branch that touch a directory", async () => {
      const moved = (since: number, until: number, dirs: string[]) => ask("/changes", { repo: "api", since: iso(since), until: iso(until), dirs });
      const prod = { commit: ids.prod, after: iso(T0 + 3 * DAY - 300_000), by: iso(T0 + 3 * DAY + 60_000), dirs: ["deploy/prod"] };
      expect(await moved(T0, T0 + 9 * DAY, ["deploy/prod", "nowhere"])).toEqual({ moves: [prod], syncedAt: iso(T0 + 4 * DAY) });
      expect((await moved(T0, T0 + 9 * DAY, ["deploy"])).moves.map((m) => m.commit)).toEqual([ids.last, ids.prod]);
      expect((await moved(T0 + 3 * DAY + 60_000, T0 + 9 * DAY, ["deploy"])).moves.map((m) => m.commit)).toEqual([ids.last]);
      expect((await moved(T0, T0 + 3 * DAY, ["deploy"])).moves.map((m) => m.commit)).toEqual([ids.prod]);
    });
  });

  describe("searching", () => {
    it("finds lines in every file that can be read, hidden and ignored too; no link, binary or large file, none with a very long line", async () => {
      expect(where(await find()).sort()).toEqual([".github/ci.yml:1", "-rf:1", "generated/a.go:1", "svc/pay.go:4", "svc/refund.go:3"].sort());
      expect(where(await find({ pattern: "\\}$", under: "svc" }))).toEqual(["svc/pay.go:5", "svc/refund.go:3"]);
    });

    it("keeps to a directory, a file and a glob, and finds nothing behind a link", async () => {
      expect(where(await find({ under: "svc" }))).toEqual(["svc/pay.go:4", "svc/refund.go:3"]);
      expect(where(await find({ under: "svc/refund.go" }))).toEqual(["svc/refund.go:3"]);
      expect(where(await find({ glob: "*.yml" }))).toEqual([".github/ci.yml:1"]);
      for (const under of ["alias", "etc", "etc/passwd", "one.go", "big.txt", "bin", "bin/late", "min.js", "none", "vendor", "vendor/lib"]) expect(await find({ under }), under).toEqual([]);
    });

    it("takes a pattern and a glob as values, never as options", async () => {
      const mark = join(root, "ran");
      expect(await find({ pattern: `--pre=touch ${mark}` })).toEqual([]);
      expect(await find({ glob: `--pre=touch ${mark}` })).toEqual([]);
      expect(where(await find({ pattern: "-f", glob: "-rf" }))).toEqual([]);
      expect(existsSync(mark)).toBe(false);
      await expect(find({ pattern: "retry(" })).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("regex parse error") });
      expect(await code(find({ glob: "{a" }))).toBe("bad_request");
      expect(await code(find({ pattern: "(?=x)" }))).toBe("bad_request");
      expect(await code(find({ under: "../.." }))).toBe("bad_request");
    });

    it("refuses a pattern that would take long, whatever it matches", async () => {
      // Over a megabyte once compiled. What it begins with matches in the one case only.
      for (const start of ["retry", "nothing"]) expect(await code(find({ pattern: `${start}[;(]?(?:(?:(?-u:.)?){1000}){1000}\\x01` })), start).toBe("bad_request");
      for (const pattern of ["\\w{3,40}\\(\\d\\)", "(?i)RETRY\\b", "[a-zA-Z0-9_.-]{1,64}\\(\\d", ".{0,200}retry"])
        expect(where(await find({ pattern, under: "svc" })), pattern).toEqual(["svc/pay.go:4", "svc/refund.go:3"]);
      for (const pattern of ["重试", "[重三]试", "\\p{Han}+", "\\w+试", "重. 三"]) expect(where(await find({ pattern })), pattern).toEqual(["docs/注意.md:1"]);
    });

    it("goes on without a repository that it cannot check out", async () => {
      const found = await all({
        workspace: "t3",
        repos: [
          { repo: "api", commit: "0".repeat(40) },
          { repo: "api", commit: ids.merge! },
        ],
        glob: "pay.go",
      });
      expect(found).toEqual([
        { repo: "api", why: "its checkout failed" },
        { repo: "api", path: "svc/pay.go", line: 4 },
      ]);
    });

    it("gives each triage its own checkouts, each repository at its commit", async () => {
      expect(where(await find({ workspace: "a", repos: [{ repo: "api", commit: ids.last! }], under: "svc" }))).toEqual(["svc/pay.go:4"]);
      const before = readdirSync(cfg.scratch).length;
      await find({ workspace: "b", repos: [{ repo: "api", commit: ids.last! }] });
      await find({ workspace: "b", repos: [{ repo: "api", commit: ids.last! }] });
      expect(readdirSync(cfg.scratch)).toHaveLength(before + 1);
      // Nothing but regular files and directories.
      const kinds = execFileSync("find", [cfg.scratch, "!", "-type", "f", "!", "-type", "d"], { encoding: "utf8" });
      expect(kinds).toBe("");
    });

    it("removes the one unused for longest for a ninth, and those that are idle or old", async () => {
      for (let i = 0; i < 9; i++) {
        clock += 1_000;
        await find({ workspace: `n${i}`, under: "svc" });
      }
      await expect.poll(() => readdirSync(cfg.scratch).length).toBe(8);
      clock += 29 * 60_000;
      await find({ workspace: "n8", under: "svc" });
      clock += 2 * 60_000;
      await find({ workspace: "n8", under: "svc" });
      await expect.poll(() => readdirSync(cfg.scratch).length).toBe(1);
      const [was] = readdirSync(cfg.scratch);
      for (let i = 0; i < 7; i++) {
        clock += 29 * 60_000;
        await find({ workspace: "n8", under: "svc" });
      }
      await expect.poll(() => readdirSync(cfg.scratch).length).toBe(1);
      expect(readdirSync(cfg.scratch)).not.toEqual([was]);
    });

    it("stops when the caller has enough", async () => {
      const seen: unknown[] = [];
      for await (const h of ops.search({ workspace: "t2", repos: [{ repo: "api", commit: ids.merge! }], pattern: ".", waitMs: 10_000 }, signal)) {
        seen.push(h);
        if (seen.length === 3) break;
      }
      expect(seen).toHaveLength(3);
      expect(await find({ workspace: "t2", under: "svc" })).toHaveLength(2);
      expect(JSON.stringify(lines)).not.toContain("operation failed");
    });
  });

  it("says that a checkout is still being made, and has it for the next call", async () => {
    const end = new AbortController();
    const other = { ...cfg, scratch: join(root, "scratch2"), sockets: { ...cfg.sockets, workspace: join(root, "w2.sock") } };
    const done = createWorkspace({ cfg: other, log, signal: end.signal }).run();
    await expect.poll(() => existsSync(other.sockets.workspace)).toBe(true);
    const once = () => find({ workspace: "t", glob: "pay.go", waitMs: 0 }, createOps(other.sockets));
    expect(await code(once())).toBe("preparing");
    await expect.poll(once, { interval: 50, timeout: 5_000 }).toEqual([{ repo: "api", path: "svc/pay.go", line: 4 }]);
    end.abort();
    await done;
  });

  it("leaves the mirrors as they were", () => {
    const state = JSON.parse(readFileSync(join(cfg.mirrors, "api.json"), "utf8")) as RepoState;
    expect(state.moves.map((m) => m.commit)).toEqual([ids.merge, ids.prod, ids.last]);
    expect(existsSync(join(cfg.mirrors, "api.git/index"))).toBe(false);
  });
});
