import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { repoStateSchema, type RepoState, type WorkspaceConfig } from "../runner/workspace/contract.js";
import { git as run } from "../runner/workspace/git.js";
import { createSync, syncMain } from "../runner/workspace/sync.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const dirs: string[] = [];
const cleanup = () => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
};
afterEach(cleanup);

const temp = (name: string): string => {
  const d = realpathSync(mkdtempSync(join("/tmp", name)));
  dirs.push(d);
  return d;
};

const git = (cwd: string, env: Record<string, string>, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/nonexistent", ...env },
    encoding: "utf8",
  }).trim();

const cleanEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/nonexistent" };

/** A bare remote in the remotes directory plus a working clone that pushes to it. */
function remoteAt(root: string, project: string) {
  const bare = join(root, "remotes", ...project.split("/")) + ".git";
  mkdirSync(join(bare, ".."), { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", "-b", "main", bare], { env: cleanEnv });
  const work = temp("ws-work-");
  execFileSync("git", ["clone", "-q", bare, work], { env: cleanEnv });
  git(work, {}, "checkout", "-q", "-B", "main");
  const commit = (msg: string, date: string, ...files: [string, string][]) => {
    for (const [name, text] of files) writeFileSync(join(work, name), text);
    const env = { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
    git(work, env, "add", "-A");
    git(work, env, "commit", "-q", "--allow-empty", "-m", msg);
    return git(work, {}, "rev-parse", "HEAD");
  };
  const push = (...args: string[]) => git(work, {}, "push", "-q", ...args);
  return { bare, work, commit, push };
}

function config(root: string, gitUrl: string, repos: Record<string, string>): WorkspaceConfig {
  return {
    moose: { url: "https://moose.example.com", allowHttp: false },
    gitUrl,
    repos,
    mirrors: join(root, "mirrors"),
    scratch: join(root, "scratch"),
    sockets: { workspace: join(root, "workspace.sock"), sync: join(root, "sync.sock") },
    syncEverySec: 30,
    secretFiles: [],
  };
}

// The run loop touches files on its own; poll for them.
const waitFor = async (what: () => boolean | Promise<boolean>, ms = 8000): Promise<void> => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await what()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out waiting");
};

/** A log whose lines are kept for assertions. */
function capturedLog() {
  const lines: string[] = [];
  const add = (o: Record<string, unknown>, m?: string) => void lines.push(JSON.stringify([o, m]));
  return { lines, log: { info: add, warn: add, error: add } };
}

/** Puts a git wrapper on PATH that runs `script` before the real git; returns the shim directory and a restore. */
function gitShim(script: string): { shim: string; restore: () => void } {
  const real = execFileSync("which", ["git"], { encoding: "utf8", env: process.env }).trim();
  const shim = temp("ws-shim-");
  writeFileSync(join(shim, "git"), `#!/bin/sh\nSHIM="${shim}"\n${script}\nexec "${real}" "$@"\n`);
  chmodSync(join(shim, "git"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim}:${oldPath ?? "/usr/bin:/bin"}`;
  return { shim, restore: () => void (process.env.PATH = oldPath) };
}

/** Appends $1 to $SHIM/calls: one line per git call with its first argument (the subcommand). */
const countCalls = `printf '%s\\n' "$1" >> "$SHIM/calls"`;

const readState = (root: string, name: string): RepoState => repoStateSchema.parse(JSON.parse(readFileSync(join(root, "mirrors", `${name}.json`), "utf8")));

function setup(repos = ["payments/payment-api"]) {
  const root = temp("ws-sync-");
  const project = repos[0]!;
  const remote = remoteAt(root, project);
  const url = pathToFileURL(join(root, "remotes")).toString();
  const cfg = config(root, url, { "payment-api": project });
  return { root, cfg, remote, bare: remote.bare };
}

const showRefs = (bare: string): Record<string, string> =>
  Object.fromEntries(
    git(bare, {}, "show-ref")
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [sha, ref] = l.split(" ");
        return [ref!, sha!];
      }),
  );

describe("git", () => {
  it("ends with its helpers when the other side goes silent, by time and by signal", async () => {
    const sockets = new Set<Socket>();
    const silent = createServer((s) => void sockets.add(s.on("error", () => {}).resume()));
    await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(silent.address() as AddressInfo).port}/a.git`;
    const started = Date.now();
    await expect(run(["ls-remote", "--", url], { protocols: ["http"], timeoutMs: 700 })).rejects.toThrow("git ls-remote timed out after 700 ms");
    await expect(run(["ls-remote", "--", url], { protocols: ["http"], signal: AbortSignal.timeout(700) })).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - started).toBeLessThan(5_000);
    // Neither git's helper nor its connection is left.
    await waitFor(() => [...sockets].every((s) => s.destroyed));
    expect(sockets.size).toBe(2);
    await new Promise((done) => silent.close(done));
  });
});

describe("the sync's mirror and state", () => {
  it("makes the mirror on the first sync and records the next commit's move with the sync's times", async () => {
    const { root, cfg, remote } = setup();
    const c1 = remote.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    remote.push("origin", "main");
    // A merge request ref must not be mirrored.
    remote.push("origin", "HEAD:refs/merge-requests/1/head");
    let now = new Date("2027-01-01T00:00:00.000Z");
    const sync = createSync({ cfg, token: undefined, log: quiet, signal: new AbortController().signal, now: () => now });
    expect(await sync.sync("payment-api")).toEqual({ ok: true, syncedAt: "2027-01-01T00:00:00.000Z" });
    expect(showRefs(join(cfg.mirrors, "payment-api.git"))).toMatchObject({ "refs/heads/main": c1 });
    expect(Object.keys(showRefs(join(cfg.mirrors, "payment-api.git")))).not.toContain("refs/merge-requests/1/head");
    expect(git(join(cfg.mirrors, "payment-api.git"), {}, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    const first = readState(root, "payment-api");
    expect(first).toEqual({ syncedAt: "2027-01-01T00:00:00.000Z", defaultBranch: "main", moves: [{ commit: c1, by: "2027-01-01T00:00:00.000Z" }] });

    const c2 = remote.commit("two", "2026-12-25T10:00:00Z", ["a.txt", "two\n"]);
    remote.push("origin", "main");
    now = new Date("2027-01-01T00:05:00.000Z");
    expect(await sync.sync("payment-api")).toEqual({ ok: true, syncedAt: "2027-01-01T00:05:00.000Z" });
    const second = readState(root, "payment-api");
    expect(second.moves).toEqual([
      { commit: c1, by: "2027-01-01T00:00:00.000Z" },
      { commit: c2, after: "2027-01-01T00:00:00.000Z", by: "2027-01-01T00:05:00.000Z" },
    ]);
    expect(second.syncedAt).toBe("2027-01-01T00:05:00.000Z");
  });

  it("records a fast-forward merge of an old commit at the time of the syncs, not the commit's date", async () => {
    const { root, cfg, remote } = setup();
    const base = remote.commit("base", "2026-12-01T10:00:00Z", ["a.txt", "one\n"]);
    remote.push("origin", "main");
    let now = new Date("2027-01-01T00:00:00.000Z");
    const sync = createSync({ cfg, log: quiet, signal: new AbortController().signal, now: () => now });
    await sync.sync("payment-api");
    git(remote.work, {}, "checkout", "-q", "-b", "feature");
    const old = remote.commit("old work", "2026-12-27T09:00:00Z", ["b.txt", "old\n"]);
    expect(old).not.toBe(base);
    git(remote.work, {}, "checkout", "-q", "main");
    git(remote.work, { GIT_COMMITTER_DATE: "2026-12-27T09:00:00Z" }, "merge", "-q", "--ff-only", "feature");
    expect(git(remote.work, {}, "rev-parse", "HEAD")).toBe(old);
    remote.push("origin", "main");
    now = new Date("2027-01-01T00:03:00.000Z");
    await sync.sync("payment-api");
    const state = readState(root, "payment-api");
    expect(state.moves).toEqual([
      { commit: base, by: "2027-01-01T00:00:00.000Z" },
      { commit: old, after: "2027-01-01T00:00:00.000Z", by: "2027-01-01T00:03:00.000Z" },
    ]);
  });

  it("follows a moved tag and a deleted branch", async () => {
    const { cfg, remote } = setup();
    const c1 = remote.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    git(remote.work, {}, "tag", "v1");
    git(remote.work, {}, "branch", "feature");
    remote.push("origin", "main", "feature", "v1");
    const sync = createSync({ cfg, log: quiet, signal: new AbortController().signal });
    await sync.sync("payment-api");
    const mirror = join(cfg.mirrors, "payment-api.git");
    expect(showRefs(mirror)).toMatchObject({ "refs/tags/v1": c1, "refs/heads/feature": c1 });

    const c2 = remote.commit("two", "2026-12-21T10:00:00Z", ["a.txt", "two\n"]);
    git(remote.work, {}, "tag", "-f", "v1", c2);
    remote.push("origin", "main", "refs/tags/v1", "--force");
    remote.push("origin", "--delete", "feature");
    expect(await sync.sync("payment-api")).toMatchObject({ ok: true });
    const refs = showRefs(mirror);
    expect(refs["refs/tags/v1"]).toBe(c2);
    expect(refs["refs/heads/feature"]).toBeUndefined();
    expect(refs["refs/heads/main"]).toBe(c2);
  });

  it("records a force-pushed default branch as a move", async () => {
    const { root, cfg, remote } = setup();
    const c1 = remote.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    remote.push("origin", "main");
    let now = new Date("2027-01-01T00:00:00.000Z");
    const sync = createSync({ cfg, log: quiet, signal: new AbortController().signal, now: () => now });
    await sync.sync("payment-api");
    // Rewrite history on main: a commit with no relation to the first.
    git(remote.work, {}, "checkout", "-q", "--orphan", "rewritten");
    git(remote.work, {}, "rm", "-rf", "-q", ".");
    const c2 = remote.commit("rewritten", "2026-12-22T10:00:00Z", ["b.txt", "rewritten\n"]);
    remote.push("origin", "rewritten:main", "--force");
    now = new Date("2027-01-01T00:02:00.000Z");
    expect(await sync.sync("payment-api")).toEqual({ ok: true, syncedAt: "2027-01-01T00:02:00.000Z" });
    expect(git(join(cfg.mirrors, "payment-api.git"), {}, "rev-parse", "refs/heads/main")).toBe(c2);
    const state = readState(root, "payment-api");
    expect(state.moves).toEqual([
      { commit: c1, by: "2027-01-01T00:00:00.000Z" },
      { commit: c2, after: "2027-01-01T00:00:00.000Z", by: "2027-01-01T00:02:00.000Z" },
    ]);
  });

  it("leaves the mirror and the state untouched when the remote fails", async () => {
    const root = temp("ws-sync-");
    const projects = { "payment-api": "payments/payment-api", "broken-api": "payments/broken-api" };
    const good = remoteAt(root, projects["payment-api"]);
    const gitUrl = pathToFileURL(join(root, "remotes")).toString();
    const cfg = config(root, gitUrl, projects);
    const c1 = good.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    good.push("origin", "main");
    const sync = createSync({ cfg, log: quiet, signal: new AbortController().signal });
    expect(await sync.sync("payment-api")).toMatchObject({ ok: true });
    const stateBefore = readFileSync(join(cfg.mirrors, "payment-api.json"));
    const refsBefore = showRefs(join(cfg.mirrors, "payment-api.git"));

    // The remote of good-api goes away: the next sync fails and changes nothing.
    renameSync(join(root, "remotes", ...projects["payment-api"].split("/")) + ".git", join(root, "gone.git"));
    const failed = await sync.sync("payment-api");
    expect(failed).toEqual({ ok: false, syncedAt: readState(root, "payment-api").syncedAt });
    expect(readFileSync(join(cfg.mirrors, "payment-api.json"))).toEqual(stateBefore);
    expect(showRefs(join(cfg.mirrors, "payment-api.git"))).toEqual(refsBefore);

    // A repository whose remote never existed leaves no mirror and no state.
    expect(await sync.sync("broken-api")).toEqual({ ok: false });
    expect(existsSync(join(cfg.mirrors, "broken-api.git"))).toBe(false);
    expect(existsSync(join(cfg.mirrors, "broken-api.json"))).toBe(false);
    expect(showRefs(join(cfg.mirrors, "payment-api.git"))).toEqual(refsBefore);
    expect(git(join(cfg.mirrors, "payment-api.git"), {}, "rev-parse", "refs/heads/main")).toBe(c1);
  });

  it("records a change of the default branch's name with the same commit as no move", async () => {
    const { root, cfg, remote } = setup();
    const c1 = remote.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    remote.push("origin", "main");
    const sync = createSync({ cfg, log: quiet, signal: new AbortController().signal });
    await sync.sync("payment-api");
    git(remote.bare, {}, "branch", "-m", "main", "trunk");
    git(remote.bare, {}, "symbolic-ref", "HEAD", "refs/heads/trunk");
    expect(await sync.sync("payment-api")).toMatchObject({ ok: true });
    const state = readState(root, "payment-api");
    expect(state.defaultBranch).toBe("trunk");
    expect(state.moves).toHaveLength(1);
    expect(state.moves[0]!.commit).toBe(c1);
    expect(git(join(cfg.mirrors, "payment-api.git"), {}, "symbolic-ref", "HEAD")).toBe("refs/heads/trunk");
  });

  it("keeps at most 1,000 moves", async () => {
    const { root, cfg, remote } = setup();
    const c1 = remote.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    remote.push("origin", "main");
    let now = new Date("2027-01-01T00:00:00.000Z");
    const sync = createSync({ cfg, log: quiet, signal: new AbortController().signal, now: () => now });
    await sync.sync("payment-api");
    // A long record, 999 moves ending at what the mirror has.
    const seeded = Array.from({ length: 999 }, (_, i) => ({
      commit: c1,
      ...(i > 0 && { after: new Date(Date.parse("2026-01-01T00:00:00.000Z") + (i - 1) * 1000).toISOString() }),
      by: new Date(Date.parse("2026-01-01T00:00:00.000Z") + i * 1000).toISOString(),
    }));
    writeFileSync(join(cfg.mirrors, "payment-api.json"), JSON.stringify({ syncedAt: "2026-12-31T00:00:00.000Z", defaultBranch: "main", moves: seeded }));
    const c2 = remote.commit("two", "2026-12-22T10:00:00Z", ["a.txt", "two\n"]);
    remote.push("origin", "main");
    await sync.sync("payment-api");
    expect(readState(root, "payment-api").moves).toHaveLength(1_000);
    expect(readState(root, "payment-api").moves.at(-1)).toEqual({ commit: c2, after: "2026-12-31T00:00:00.000Z", by: now.toISOString() });
    const c3 = remote.commit("three", "2026-12-23T10:00:00Z", ["a.txt", "three\n"]);
    remote.push("origin", "main");
    now = new Date("2027-01-01T00:01:00.000Z");
    await sync.sync("payment-api");
    const state = readState(root, "payment-api");
    expect(state.moves).toHaveLength(1_000);
    expect(state.moves.at(-1)!.commit).toBe(c3);
    expect(state.moves[0]!.by).not.toBe(seeded[0]!.by);
  });
});

describe("the sync's ordering and concurrency", () => {
  /** A shim whose calls are counted and whose clock ticks once per git call, independent of how often the clock is read. */
  function countedShim(hook = ""): { shim: string; now: () => Date; restore: () => void } {
    const script = `${countCalls}\necho $(( $(cat "$SHIM/tick" 2>/dev/null || echo 0) + 1 )) > "$SHIM/tick"\n${hook}`;
    const { shim, restore } = gitShim(script);
    writeFileSync(join(shim, "tick"), "0");
    const base = Date.parse("2027-01-01T00:00:00.000Z");
    return { shim, restore, now: () => new Date(base + Number(readFileSync(join(shim, "tick"), "utf8").trim()) * 1000) };
  }
  const count = (shim: string, sub: string): number =>
    existsSync(join(shim, "calls"))
      ? readFileSync(join(shim, "calls"), "utf8")
          .split("\n")
          .filter((c) => c === sub).length
      : 0;

  it("a request during a running sync gets a later one, and two waiting requests share that one", async () => {
    const { root, cfg, remote } = setup();
    const c1 = remote.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    remote.push("origin", "main");
    // Delay the first sync's rev-parse, after its fetch, so the test can push and make requests while it runs.
    const { shim, now, restore } = countedShim(`if [ ! -f "$SHIM/delayed" ]; then case " $* " in *" --verify "*) touch "$SHIM/delayed"; touch "$SHIM/ran"; sleep 0.4 ;; esac; fi`);
    try {
      const sync = createSync({ cfg, log: quiet, signal: new AbortController().signal, now });
      const first = sync.sync("payment-api");
      await waitFor(() => existsSync(join(shim, "ran"))); // the first sync is now inside its slow rev-parse
      expect(count(shim, "ls-remote")).toBe(1);
      const c2 = remote.commit("two", "2026-12-25T10:00:00Z", ["a.txt", "two\n"]);
      remote.push("origin", "main");
      // Two requests while the first sync runs wait for one follow-up sync that begins after them.
      const a = sync.sync("payment-api");
      const b = sync.sync("payment-api");
      // A third request made while the follow-up runs waits for yet another sync, which begins after it.
      await waitFor(() => count(shim, "ls-remote") >= 2);
      const c = sync.sync("payment-api");
      const [r1, r2, r3, r4] = await Promise.all([first, a, b, c]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r2).toEqual(r3);
      expect(r4.ok).toBe(true);
      // Three syncs ran: the first, the shared follow-up, and the one asked for during the follow-up.
      expect(count(shim, "ls-remote")).toBe(3);
      expect(Date.parse(r1.syncedAt!)).toBeLessThan(Date.parse(r2.syncedAt!));
      expect(Date.parse(r2.syncedAt!)).toBeLessThan(Date.parse(r4.syncedAt!));
      const state = readState(root, "payment-api");
      expect(state.moves.map((m) => m.commit)).toEqual([c1, c2]);
      expect(state.moves[1]!.after).toBe(r1.syncedAt);
      expect(Date.parse(state.moves[1]!.by)).toBeGreaterThanOrEqual(Date.parse(r2.syncedAt!));
      expect(Date.parse(state.moves[1]!.by)).toBeLessThanOrEqual(Date.parse(r4.syncedAt!));
      expect(state.syncedAt).toBe(r4.syncedAt);
    } finally {
      restore();
    }
  });

  it("shares one follow-up sync between two requests waiting on the same run, and starts a new one after", async () => {
    const { root, cfg, remote } = setup();
    remote.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    remote.push("origin", "main");
    // Delay the first sync's rev-parse so both requests arrive while that sync runs.
    const { shim, now, restore } = countedShim(`if [ ! -f "$SHIM/delayed" ]; then case " $* " in *" --verify "*) touch "$SHIM/delayed"; touch "$SHIM/ran"; sleep 0.3 ;; esac; fi`);
    try {
      const sync = createSync({ cfg, log: quiet, signal: new AbortController().signal, now });
      const first = sync.sync("payment-api");
      await waitFor(() => existsSync(join(shim, "ran")));
      const a = sync.sync("payment-api");
      const b = sync.sync("payment-api");
      const [r1, r2, r3] = await Promise.all([first, a, b]);
      expect(r1.ok).toBe(true);
      expect(r2).toEqual(r3);
      expect(count(shim, "ls-remote")).toBe(2);
      // A request after everything settled is a new sync.
      const c = await sync.sync("payment-api");
      expect(c.ok).toBe(true);
      expect(count(shim, "ls-remote")).toBe(3);
      expect(readState(root, "payment-api").moves).toHaveLength(1);
    } finally {
      restore();
    }
  });
});

describe("a change that lands while a sync runs", () => {
  it("records the move with by after the sync's syncedAt, because the fetch brought it", async () => {
    const { root, cfg, remote } = setup();
    const c1 = remote.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    remote.push("origin", "main");
    // A clock that steps a minute on each read, so a value read later is visibly later.
    let clock = Date.parse("2027-01-01T00:00:00.000Z");
    const now = () => new Date((clock += 60_000));
    const sync = createSync({ cfg, log: quiet, signal: new AbortController().signal, now });
    expect(await sync.sync("payment-api")).toMatchObject({ ok: true });
    // The next commit is pushed to the remote by the git wrapper just before its fetch runs, so the sync has begun
    // before the commit exists and the fetch brings it.
    const c2 = remote.commit("two", "2026-12-21T10:00:00Z", ["a.txt", "two\n"]);
    const shim = temp("ws-shim-");
    const realGit = execFileSync("which", ["git"], { encoding: "utf8", env: process.env }).trim();
    // The wrapper's git runs with protocol.file blocked, so the push names the transport.
    writeFileSync(
      join(shim, "git"),
      `#!/bin/sh\ncase " $* " in\n  *" fetch "*) if [ ! -f "${shim}/ran" ]; then touch "${shim}/ran"; "${realGit}" -c protocol.file.allow=always -C "${remote.work}" push -q origin main; fi ;;\nesac\nexec "${realGit}" "$@"\n`,
    );
    chmodSync(join(shim, "git"), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${shim}:${oldPath ?? "/usr/bin:/bin"}`;
    try {
      expect(await sync.sync("payment-api")).toMatchObject({ ok: true });
    } finally {
      process.env.PATH = oldPath;
    }
    const state = readState(root, "payment-api");
    expect(state.moves.map((m) => m.commit)).toEqual([c1, c2]);
    expect(Date.parse(state.moves[1]!.by)).toBeGreaterThan(Date.parse(state.moves[1]!.after!));
    expect(Date.parse(state.moves[1]!.by)).toBeGreaterThan(Date.parse(state.moves[1]!.after!) + 60_000);
    // Read after the fetch, not at the sync's start: a later read is strictly later on this clock.
    expect(Date.parse(state.moves[1]!.by)).toBeGreaterThan(Date.parse(state.syncedAt));
    expect(git(join(cfg.mirrors, "payment-api.git"), {}, "rev-parse", "refs/heads/main")).toBe(c2);
  });
});

describe("the sync's socket and run loop", () => {
  const post = (socketPath: string, path: string, body: string, method = "POST"): Promise<{ status: number; body: unknown; text: string }> =>
    new Promise((resolve, reject) => {
      const req = request({ socketPath, path, method, agent: false, headers: { "content-type": "application/json" } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = undefined;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, text });
        });
      });
      req.on("error", reject);
      req.end(body);
    });

  it("serves /sync on a 0660 socket, keeps the synced marker and removes leftovers at start", async () => {
    const { root, cfg, remote } = setup();
    const c1 = remote.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    remote.push("origin", "main");
    const stop = new AbortController();
    const sync = createSync({ cfg, log: quiet, signal: stop.signal });
    const running = sync.run();
    await waitFor(() => existsSync(cfg.sockets.sync));
    expect(statSync(cfg.sockets.sync).mode & 0o777).toBe(0o660);
    expect(await post(cfg.sockets.sync, "/sync", JSON.stringify({ repo: "payment-api" }))).toMatchObject({
      status: 200,
      body: { ok: true },
    });
    const answered = (await post(cfg.sockets.sync, "/sync", JSON.stringify({ repo: "payment-api" }))).body as { ok: boolean; syncedAt: string };
    expect(answered.ok).toBe(true);
    expect(answered.syncedAt).toBe(readState(root, "payment-api").syncedAt);
    expect(readState(root, "payment-api").moves[0]!.commit).toBe(c1);
    expect(existsSync(join(cfg.mirrors, ".synced"))).toBe(true);

    // Unknown repository, bad bodies, a body over 1 KB, and the wrong method.
    expect(await post(cfg.sockets.sync, "/sync", JSON.stringify({ repo: "no-such-repo" }))).toMatchObject({ status: 200, body: { ok: false } });
    expect((await post(cfg.sockets.sync, "/sync", JSON.stringify({ repo: "payment-api", extra: 1 }))).body).toMatchObject({ error: { code: "bad_request" } });
    expect((await post(cfg.sockets.sync, "/sync", "not json")).body).toMatchObject({ error: { code: "bad_request" } });
    expect((await post(cfg.sockets.sync, "/sync", "x".repeat(2000))).body).toMatchObject({ error: { code: "bad_request" } });
    expect((await post(cfg.sockets.sync, "/sync", JSON.stringify({ repo: "payment-api" }), "GET")).status).toBe(405);
    expect((await post(cfg.sockets.sync, "/other", "{}")).status).toBe(404);

    stop.abort(new Error("done"));
    await running;
    expect(existsSync(cfg.sockets.sync)).toBe(false);
  });

  it("removes leftover lock files and temp packs at start", async () => {
    const { cfg, remote } = setup();
    remote.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    remote.push("origin", "main");
    const mirror = join(cfg.mirrors, "payment-api.git");
    mkdirSync(join(mirror, "refs", "heads"), { recursive: true });
    mkdirSync(join(mirror, "objects", "pack"), { recursive: true });
    writeFileSync(join(mirror, "refs", "heads", "main.lock"), "");
    writeFileSync(join(mirror, "objects", "pack", "tmp_pack_abc"), "");
    writeFileSync(join(mirror, "packed-refs.lock"), "");
    const stop = new AbortController();
    const sync = createSync({ cfg, log: quiet, signal: stop.signal });
    const running = sync.run();
    await waitFor(() => existsSync(cfg.sockets.sync));
    expect(existsSync(join(mirror, "refs", "heads", "main.lock"))).toBe(false);
    expect(existsSync(join(mirror, "objects", "pack", "tmp_pack_abc"))).toBe(false);
    expect(existsSync(join(mirror, "packed-refs.lock"))).toBe(false);
    stop.abort(new Error("done"));
    await running;
  });

  it("removes the lock that a killed git left, so that the sync after it works", async () => {
    const { root, cfg, remote } = setup();
    remote.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    remote.push("origin", "main");
    const sync = createSync({ cfg, log: quiet, signal: new AbortController().signal });
    expect(await sync.sync("payment-api")).toMatchObject({ ok: true });
    const c2 = remote.commit("two", "2026-12-25T10:00:00Z", ["a.txt", "two\n"]);
    remote.push("origin", "main");
    writeFileSync(join(cfg.mirrors, "payment-api.git/refs/heads/main.lock"), "");
    expect(await sync.sync("payment-api")).toMatchObject({ ok: false });
    expect(await sync.sync("payment-api")).toMatchObject({ ok: true });
    expect(readState(root, "payment-api").moves.at(-1)).toMatchObject({ commit: c2 });
  });

  it("does not touch .synced when one repository fails, and syncs the others", async () => {
    const root = temp("ws-sync-");
    const projects = { "payment-api": "payments/payment-api", "broken-api": "payments/broken-api" };
    const good = remoteAt(root, projects["payment-api"]);
    const gitUrl = pathToFileURL(join(root, "remotes")).toString();
    good.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    good.push("origin", "main");
    const cfg = config(root, gitUrl, projects);
    // From a run before this one, when the list was another.
    mkdirSync(cfg.mirrors, { recursive: true });
    writeFileSync(join(cfg.mirrors, ".synced"), "");
    const failures: string[] = [];
    const log = { ...quiet, error: (o: Record<string, unknown>, msg?: string) => void failures.push(`${String(o.repo)}: ${String(msg)}: ${String(o.error)}`) };
    const stop = new AbortController();
    const sync = createSync({ cfg, log, signal: stop.signal });
    const running = sync.run();
    await waitFor(() => existsSync(join(cfg.mirrors, "payment-api.json")));
    expect(existsSync(join(cfg.mirrors, "broken-api.git"))).toBe(false);
    expect(existsSync(join(cfg.mirrors, ".synced"))).toBe(false);
    expect(failures.some((l) => l.startsWith("broken-api: "))).toBe(true);
    stop.abort(new Error("done"));
    await running;
  });
});

describe("the token", () => {
  it("goes only into git's environment, never argv, a URL, a log line or an error", async () => {
    const root = temp("ws-token-");
    const shim = temp("ws-shim-");
    const record = join(shim, "record.txt");
    const token = ["hunter2", "secret-token"].join("-");
    writeFileSync(
      join(shim, "git"),
      `#!/bin/sh\n{\n  printf 'ARGV\\n'\n  for a in "$@"; do printf '%s\\n' "$a"; done\n  printf 'ENVNAMES\\n'\n  env | sed 's/=.*//' | sort\n  printf 'CONFIG\\n'\n  env | grep '^GIT_CONFIG_' | sort\n} > "${record}"\nexit 1\n`,
    );
    chmodSync(join(shim, "git"), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${shim}:${oldPath ?? "/usr/bin:/bin"}`;
    try {
      const cfg = config(root, "https://git.example.com", { "payment-api": "payments/payment-api" });
      const { lines, log } = capturedLog();
      const sync = createSync({ cfg, token, log, signal: new AbortController().signal });
      const res = await sync.sync("payment-api");
      expect(res).toEqual({ ok: false });
      const text = readFileSync(record, "utf8");
      const [argvPart = "", rest = ""] = text.split("ENVNAMES\n");
      const [envNames = "", configPart = ""] = rest.split("CONFIG\n");
      expect(argvPart).not.toContain(token);
      expect(configPart).not.toContain(token);
      const header = `Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString("base64")}`;
      expect(configPart).toContain("http.https://git.example.com/payments/payment-api.git.extraHeader");
      expect(configPart).toContain(header);
      expect(envNames.split("\n")).toEqual(
        expect.arrayContaining(["HOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "GIT_NO_LAZY_FETCH", "GIT_LITERAL_PATHSPECS", "GIT_OPTIONAL_LOCKS", "GIT_CONFIG_COUNT"]),
      );
      expect(envNames).not.toContain("MOOSE_GIT_TOKEN");
      expect(lines.length).toBeGreaterThan(0);
      for (const l of lines) expect(l).not.toContain(token);
      expect(lines.join("\n")).not.toContain(Buffer.from(`oauth2:${token}`).toString("base64"));
      expect(res).not.toHaveProperty("token");
      // No temporary files left behind.
      expect(existsSync(join(cfg.mirrors, "payment-api.git"))).toBe(false);
      expect(existsSync(join(cfg.mirrors, "payment-api.json"))).toBe(false);
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it("does not send a token to a non-https URL, and syncMain refuses an https gitUrl without MOOSE_GIT_TOKEN", async () => {
    const { root, cfg, remote } = setup();
    remote.commit("one", "2026-12-20T10:00:00Z", ["a.txt", "one\n"]);
    remote.push("origin", "main");
    const stop = new AbortController();
    const running = syncMain(cfg, {}, quiet, stop.signal);
    await waitFor(() => existsSync(join(cfg.mirrors, ".synced")));
    stop.abort(new Error("done"));
    await expect(running).resolves.toBeUndefined();
    expect(readState(root, "payment-api").defaultBranch).toBe("main");
    const https = config(temp("ws-https-"), "https://git.example.com", { "payment-api": "payments/payment-api" });
    await expect(syncMain(https, {}, quiet, new AbortController().signal)).rejects.toThrow("MOOSE_GIT_TOKEN");
  });
});

describe("sync of a repository with no default branch name", () => {
  it("fails without making a mirror", async () => {
    const root = temp("ws-empty-");
    const bare = join(root, "remotes", "payments", "empty-api.git");
    mkdirSync(join(bare, ".."), { recursive: true });
    execFileSync("git", ["init", "--bare", "-q", "-b", "main", bare], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/nonexistent" } });
    const cfg = config(root, pathToFileURL(join(root, "remotes")).toString(), { "empty-api": "payments/empty-api" });
    const sync = createSync({ cfg, log: quiet, signal: new AbortController().signal });
    expect(await sync.sync("empty-api")).toEqual({ ok: false });
    expect(existsSync(join(cfg.mirrors, "empty-api.git"))).toBe(false);
    expect(existsSync(join(cfg.mirrors, "empty-api.json"))).toBe(false);
  });
});
