import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runHarness, type HarnessAdapter, type HarnessEvent, type HarnessJob, type HarnessResult, type RunOptions } from "../runner/index.js";
import type { Executor } from "../runner/process.js";

// Each case starts git and child processes many times: the default 5 s is too little on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const FAKE = fileURLToPath(new URL("./fixtures/fake-harness.mjs", import.meta.url));
export const TOKEN = "run-token-0123456789abcdef";
const PARENT_SECRET = "parent-secret-value-42";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();

const alive = (pid: number) => {
  try {
    // A zombie waits for its parent, which may be this container's init; it runs nothing.
    if (process.platform === "linux") return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A checkout, a place for evidence, and a harness command that runs the fake in `dialect`. */
export class Bench {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "harness-test-")));
  readonly command = join(this.root, "bin", "harness");
  private n = 0;

  constructor(dialect: string) {
    mkdirSync(join(this.root, "bin"));
    writeFileSync(this.command, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" ${dialect} "$@"\n`, { mode: 0o755 });
  }

  close(): void {
    rmSync(this.root, { recursive: true, force: true });
  }

  checkout(extra: Record<string, string> = {}): { workspace: string; base: string; out: string; state: string } {
    const dir = join(this.root, String(++this.n));
    const [workspace, out, state] = ["checkout", "out", "state"].map((d) => join(dir, d)) as [string, string, string];
    for (const d of [workspace, out, state]) mkdirSync(d, { recursive: true });
    git(workspace, "init", "-q");
    const files = { "README.md": "hello\n", "old.txt": "old\n", ".gitignore": "ignored/\n", ...extra };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(workspace, path)), { recursive: true });
      writeFileSync(join(workspace, path), text);
    }
    git(workspace, "add", "-A");
    git(workspace, "commit", "-q", "-m", "base");
    return { workspace, base: git(workspace, "rev-parse", "HEAD"), out, state };
  }

  job(scenario: string, c: ReturnType<Bench["checkout"]>, over: Partial<HarnessJob> = {}): HarnessJob {
    return {
      runId: `run-${this.n}`,
      workspace: c.workspace,
      baseCommit: c.base,
      prompt: JSON.stringify({ scenario, out: c.out }),
      model: { id: "model-a" },
      proxy: { baseUrl: "http://127.0.0.1:4000/v1", token: TOKEN },
      ...over,
      limits: { wallClockMs: 30_000, maxTurns: 20, maxTokens: 500_000, commandTimeoutMs: 20_000, maxPatchBytes: 1_000_000, killGraceMs: 200, ...over.limits },
    };
  }
}

/** The base plus the patch, as `path -> bytes`, for comparison with the checkout. */
function applied(c: { workspace: string; base: string; out: string }, diff: Buffer): Record<string, string> {
  const dir = join(c.out, "applied");
  git(c.out, "clone", "-q", c.workspace, dir);
  git(dir, "checkout", "-q", c.base);
  execFileSync("git", ["apply", "--index", "-"], { cwd: dir, input: diff });
  return tree(dir);
}

function tree(dir: string): Record<string, string> {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  return Object.fromEntries(
    files
      .map((f) => join(f.parentPath, f.name))
      .filter((p) => !p.startsWith(join(dir, ".git/")))
      .sort()
      .map((p) => [p.slice(dir.length + 1), readFileSync(p).toString("hex")]),
  );
}

/**
 * What every adapter must pass, run against a fake that speaks the harness's output format (test/fixtures/
 * fake-harness.mjs). It checks the adapter and the runner together; it says nothing about the real binary.
 */
export function harnessContract(name: string, o: { dialect: string; adapter: (command: string) => HarnessAdapter; repoCode: string[]; executor?: (root: string) => Executor }): void {
  describe(`${name} harness contract (fake harness)`, () => {
    let bench: Bench;
    let adapter: HarnessAdapter;
    beforeAll(() => {
      process.env.CONTRACT_API_KEY = PARENT_SECRET;
      bench = new Bench(o.dialect);
      adapter = o.adapter(bench.command);
    });
    afterAll(() => {
      delete process.env.CONTRACT_API_KEY;
      bench.close();
    });

    async function run(scenario: string, over: Partial<HarnessJob> = {}, opts: Partial<RunOptions> = {}, extra: Record<string, string> = {}) {
      const c = bench.checkout(extra);
      const r = await runHarness(bench.job(scenario, c, over), { adapter, stateDir: c.state, ...(o.executor && { executor: o.executor(bench.root) }), ...opts });
      // Whatever happened: no private files are left behind, and what the harness was given is gone with them.
      expect(readdirSync(c.state)).toEqual([]);
      const pids = existsSync(join(c.out, "pids")) ? readFileSync(join(c.out, "pids"), "utf8").trim().split("\n").map(Number) : [];
      expect(pids.filter(alive)).toEqual([]);
      return { ...c, r, pids };
    }
    const outcome = (r: HarnessResult) => ({ status: r.status, reason: r.reason });
    const limits = (over: Partial<HarnessJob["limits"]>) => ({ limits: over as HarnessJob["limits"] });

    it("finishes: the patch is git's, with new, binary and deleted files", async () => {
      const seen: HarnessEvent[] = [];
      const { r, workspace, base, out } = await run("ok", {}, { onEvent: (e) => seen.push(e) });
      expect(r.message).toBeUndefined();
      expect(r).toMatchObject({ status: "finished", turns: 2, toolCalls: 1, usage: { input: 200, output: 20 }, exit: { code: 0 }, checks: [], droppedPaths: [] });
      expect(r.harness.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(r.checksPassed).toBeUndefined();
      expect(r.patch!.files.map((f) => [f.path, f.status])).toEqual([
        ["README.md", "modified"],
        ["latin1.txt", "added"],
        ["logo.bin", "added"],
        ["old.txt", "deleted"],
        ["src/new file.ts", "added"],
      ]);
      expect(applied({ workspace, base, out }, r.patch!.diff)).toEqual(tree(workspace));
      expect(seen).toEqual(r.events);
      expect(seen.map((e) => e.type)).toEqual(["progress", "progress", "usage", "tool_call", "tool_call", "progress", "usage", "end"]);
    });

    it("runs the checks itself, whatever the harness claims", async () => {
      const { r } = await run("ok", {
        checks: [
          { name: "unit", argv: ["sh", "-c", 'basename "$HOME" | cut -d- -f1; test -f logo.bin'], timeoutMs: 5000 },
          { name: "lint", argv: ["sh", "-c", "echo bad style >&2; exit 4"], timeoutMs: 5000 },
          { name: "slow", argv: ["sleep", "60"], timeoutMs: 200 },
          { name: "missing", argv: ["no-such-tool"], timeoutMs: 5000 },
        ],
      });
      expect(r.claim).toBe("Done. All checks pass.");
      expect(r.status).toBe("finished");
      expect(r.checksPassed).toBe(false);
      expect(r.checks.map((c) => [c.name, c.status, c.exitCode])).toEqual([
        ["unit", "passed", 0],
        ["lint", "failed", 4],
        ["slow", "timed_out", undefined],
        ["missing", "failed", undefined],
      ]);
      expect(r.checks[0]!.output).toBe("checks\n");
      expect(r.checks[1]!.output).toContain("bad style");
    });

    it("stops at the time limit, also one that ignores SIGTERM, and keeps the patch so far", async () => {
      const checks = [{ name: "unit", argv: ["true"], timeoutMs: 5000 }];
      expect(outcome((await run("hang", { ...limits({ wallClockMs: 700 }), checks })).r)).toEqual({ status: "timed_out", reason: "wall_clock" });
      const { r } = await run("stubborn", { ...limits({ wallClockMs: 700 }), checks });
      expect(outcome(r)).toEqual({ status: "timed_out", reason: "wall_clock" });
      expect(r.exit).toEqual({ code: null, signal: "SIGKILL" });
      expect(r.patch!.files).toHaveLength(5);
      expect(r.checks).toEqual([]);
      expect(r.durationMs).toBeLessThan(8000);
    }, 60_000);

    it("stops on cancel: before the start, and while running", async () => {
      const early = await run("ok", {}, { signal: AbortSignal.abort() });
      expect(outcome(early.r)).toEqual({ status: "cancelled", reason: "cancelled" });
      expect(early.r.events).toEqual([]);
      const cancel = new AbortController();
      const { r } = await run("hang", {}, { signal: cancel.signal, onEvent: (e) => e.type === "progress" && e.phase === "turn" && cancel.abort() });
      expect(outcome(r)).toEqual({ status: "cancelled", reason: "cancelled" });
    });

    it("stops over the turn, token and cost limits", async () => {
      const turns = (await run("turns", limits({ maxTurns: 3 }))).r;
      expect(outcome(turns)).toEqual({ status: "over_limit", reason: "max_turns" });
      expect(turns.turns).toBe(3);
      expect(outcome((await run("turns", limits({ maxTokens: 400 }))).r)).toEqual({ status: "over_limit", reason: "max_tokens" });
      expect(outcome((await run("compaction")).r)).toEqual({ status: "over_limit", reason: "max_tokens" });
      // Reported as finished by the harness, but past the limit.
      expect(outcome((await run("tokens")).r)).toEqual({ status: "over_limit", reason: "max_tokens" });
      const cost = (await run("turns", { ...limits({ maxCostUsd: 0.001 }), model: { id: "model-a", price: { input: 2, output: 10 } } })).r;
      expect(outcome(cost)).toEqual({ status: "over_limit", reason: "max_cost" });
      // Usage that arrives while the harness is being stopped counts too: it was spent.
      expect(cost.costUsd).toBeGreaterThan(0.001);
    }, 60_000);

    it("tolerates a stray line and stops on output that is not the format", async () => {
      const stray = (await run("stray-line")).r;
      expect(stray.status).toBe("finished");
      expect(stray.events.filter((e) => e.type === "error")).toHaveLength(1);
      expect(outcome((await run("garbage")).r)).toEqual({ status: "failed", reason: "bad_output" });
    });

    it("tells a crash before any change, a missing end and a model failure apart", async () => {
      const crash = (await run("crash")).r;
      expect(outcome(crash)).toEqual({ status: "failed", reason: "harness_crash" });
      expect(crash.exit).toEqual({ code: 3, signal: null });
      expect(crash.stderr).toContain("boom");
      expect(crash.patch).toMatchObject({ files: [], diff: Buffer.alloc(0) });
      expect(outcome((await run("no-end")).r)).toEqual({ status: "failed", reason: "harness_crash" });
      const model = (await run("model-error")).r;
      expect(outcome(model)).toEqual({ status: "failed", reason: "model_error" });
      expect(model.message).toBe("503 upstream");
      expect((await run("retry")).r.status).toBe("finished");
    }, 60_000);

    it("kills a hanging command at its own limit, and the run goes on", async () => {
      const { r, pids, out } = await run("hanging-command", limits({ commandTimeoutMs: 1500 }));
      expect(pids).toHaveLength(1);
      expect(readFileSync(join(out, "ended"), "utf8")).toBe("SIGKILL");
      expect(r.status).toBe("finished");
      expect(r.commandsKilled).toBeGreaterThan(0);
      expect(r.patch!.files).toHaveLength(5);
      expect(r.events).toContainEqual({ type: "error", message: expect.stringContaining("did not end within 1500 ms; its processes were killed") });
      expect(r.durationMs).toBeLessThan(10_000);
    }, 60_000);

    it("ends the run when a call hangs inside the harness", async () => {
      const { r } = await run("hanging-tool", limits({ commandTimeoutMs: 300 }));
      expect(outcome(r)).toEqual({ status: "failed", reason: "command_timeout" });
      expect(r.message).toContain("did not end within 300 ms");
    }, 60_000);

    // Elsewhere a process in its own session whose parent is gone cannot be told from any other (docs/design/021 §4).
    it.skipIf(process.platform !== "linux")("kills a process left in its own session, which carries the run's variable", async () => {
      const { r, pids } = await run("leftover");
      expect(pids).toHaveLength(1);
      expect(r.status).toBe("finished");
    });

    it("runs no code of the repository, and leaves those files as they were", async () => {
      const c = bench.checkout();
      const extra = Object.fromEntries(o.repoCode.map((p) => [p, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(c.out, "ran"))}, "");\n`]));
      // The fake does load such files when they are there, or this test would prove nothing.
      await run(
        "none",
        {},
        { adapter: Object.assign(Object.create(adapter) as HarnessAdapter, { launch: (q: Parameters<HarnessAdapter["launch"]>[0]) => ({ ...adapter.launch(q), hide: [] }) }) },
        extra,
      );
      expect(existsSync(join(c.out, "ran"))).toBe(true);
      rmSync(join(c.out, "ran"));

      const { r, workspace } = await run("none", {}, {}, extra);
      expect(existsSync(join(c.out, "ran"))).toBe(false);
      expect(r).toMatchObject({ status: "finished", droppedPaths: [], patch: { files: [] } });
      expect(git(workspace, "status", "--porcelain")).toBe("");
    });

    it("gives the harness the proxy token only, and records neither it nor this process's secrets", async () => {
      const seen: HarnessEvent[] = [];
      const { r, out } = await run("leak", { env: { LANGUAGE: "en" } }, { onEvent: (e) => seen.push(e) });
      // The harness did have the token, in its configuration and not in its environment.
      expect(readFileSync(join(out, "token"), "utf8")).toBe(TOKEN);
      const env = JSON.parse(readFileSync(join(out, "env.json"), "utf8")) as Record<string, string>;
      expect(JSON.stringify(env)).not.toContain(TOKEN);
      expect(JSON.stringify(env)).not.toContain(PARENT_SECRET);
      const known = ["HOME", "LANG", "LANGUAGE", "MOOSE_HARNESS_RUN", "PATH", "TMPDIR", "PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"];
      const allowed = [
        ...known,
        ...Object.keys(adapter.launch({ prompt: "x", home: "/h", model: { id: "m" }, proxy: { baseUrl: "http://127.0.0.1", token: TOKEN }, skills: [], commandTimeoutMs: 1000 }).env),
      ];
      expect(Object.keys(env).filter((k) => !allowed.includes(k))).toEqual([]);
      expect(r.status).toBe("finished");
      for (const text of [JSON.stringify(r), JSON.stringify(seen)]) {
        expect(text).toContain("[REDACTED]");
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain(PARENT_SECRET);
      }
    });

    it("refuses a patch with the token in it", async () => {
      const { r } = await run("leak-in-patch");
      expect(outcome(r)).toEqual({ status: "failed", reason: "patch" });
      expect(r.patch).toBeUndefined();
    });

    it("refuses a version outside the supported range before the harness runs", async () => {
      for (const [v, why] of [
        [adapter.supported.below, "found"],
        ["0.0.1", "found"],
        ["dev", "could not be read"],
      ] as const) {
        const { r } = await run("ok", { env: { FAKE_VERSION: v } });
        expect(outcome(r)).toEqual({ status: "failed", reason: "unsupported_version" });
        expect(r.message).toContain(`>=${adapter.supported.min} <${adapter.supported.below}`);
        expect(r.message).toContain(why);
        expect(r.events).toEqual([]);
      }
    });
  });
}
