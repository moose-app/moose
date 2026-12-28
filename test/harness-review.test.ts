import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { PiAdapter, runHarness, type HarnessJob, type HarnessLimits, type RunOptions } from "../runner/index.js";
import { BaseTree } from "../runner/patch.js";
import { Supervised } from "../runner/process.js";
import { Bench } from "./harness-contract.js";

const bench = new Bench("pi");
afterAll(() => bench.close());

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();

interface Options {
  files?: Record<string, string>;
  setup?: (workspace: string, root: string) => void;
  check?: string;
  over?: Partial<HarnessJob>;
  opts?: Partial<RunOptions>;
}

/** Run `script` as the agent. */
async function attack(script: string, o: Options = {}) {
  const c = bench.checkout(o.files);
  if (o.setup) {
    o.setup(c.workspace, join(c.out, ".."));
    c.base = git(c.workspace, "rev-parse", "HEAD");
  }
  const job = bench.job("sh", c, {
    prompt: JSON.stringify({ scenario: "sh", out: c.out, script }),
    ...(o.check && { checks: [{ name: "c", argv: ["bash", "-c", o.check], timeoutMs: 10_000 }] }),
    ...o.over,
  });
  const r = await runHarness(job, { adapter: new PiAdapter(bench.command), stateDir: c.state, ...o.opts });
  return { ...c, r };
}

/** A submodule at `path`, committed to the base. */
const submodule = (path: string) => (workspace: string, root: string) => {
  const source = join(root, "subrepo");
  mkdirSync(source);
  git(source, "init", "-q");
  writeFileSync(join(source, "f"), "f\n");
  git(source, "add", "-A");
  git(source, "commit", "-qm", "s");
  git(workspace, "submodule", "add", "-q", source, path);
  git(workspace, "commit", "-qm", "sub");
};

describe("the patch a person reads", () => {
  it.each(["-diff", "binary"])("stays text when the run sets the attribute %s", async (attribute) => {
    const { r } = await attack(`echo '* ${attribute}' > .gitattributes; echo backdoor >> README.md`);
    expect(r.patch!.diff.toString()).toContain("+backdoor");
    expect(r.patch!.diff.toString()).not.toContain("GIT binary patch");
  });

  it("holds nothing under a hidden name, whatever attributes the run sets", async () => {
    const { r } = await attack("echo '* text eol=crlf' > .gitattributes", { files: { ".pi/settings.json": "{}\n", ".agents/a.md": "a\n" } });
    expect(r.patch!.files.map((f) => f.path)).toEqual([".gitattributes"]);
  });

  it("refuses a rules file replaced with a directory", async () => {
    const { r, workspace } = await attack("rm .gitignore; mkdir .gitignore; mkdir ignored; echo x > ignored/x");
    expect(r).toMatchObject({ status: "failed", reason: "patch", message: expect.stringContaining(".gitignore") });
    expect(readdirSync(workspace)).toContain(".gitignore");
    expect(readdirSync(workspace).filter((f) => f.includes("harness-aside"))).toEqual([]);
  });
});

describe("the harness home", () => {
  it("is gone before the checks and after the run, though the run made it read-only", async () => {
    const { r, state } = await attack('mkdir -p "$HOME/ro/x"; chmod 500 "$HOME/ro" "$PI_CODING_AGENT_DIR"', { check: 'ls -d "$HOME"/../harness-* && exit 1; true' });
    expect(r).toMatchObject({ status: "finished", checksPassed: true });
    expect(readdirSync(state)).toEqual([]);
  });
});

describe("the checkout as given", () => {
  it("is refused, and left whole, with a submodule under a hidden name", async () => {
    const { r, workspace } = await attack("echo more >> README.md", { setup: submodule(".agents/skills") });
    expect(r).toMatchObject({ status: "failed", reason: "invalid_job", message: expect.stringContaining("submodule") });
    expect(readFileSync(join(workspace, ".agents/skills/f"), "utf8")).toBe("f\n");
  });

  it("is refused, and left whole, with such a submodule under a non-ASCII path", async () => {
    const { r, workspace } = await attack("echo more >> README.md", { setup: submodule(".agents/skills/équipe") });
    expect(r).toMatchObject({ status: "failed", reason: "invalid_job", message: expect.stringContaining("submodule") });
    expect(readFileSync(join(workspace, ".agents/skills/équipe/f"), "utf8")).toBe("f\n");
  });

  it("runs with an uninitialized submodule under a hidden name: there is nothing to lose", async () => {
    const empty = (workspace: string, root: string) => {
      submodule(".agents/skills")(workspace, root);
      // As a clone without submodules leaves it.
      rmSync(join(workspace, ".agents/skills"), { recursive: true });
      mkdirSync(join(workspace, ".agents/skills"));
    };
    const { r } = await attack("echo more >> README.md", { setup: empty });
    expect(r).toMatchObject({ status: "finished" });
  });

  it("is an invalid job, not a failed patch, with a repository inside it", async () => {
    const c = bench.checkout();
    mkdirSync(join(c.workspace, "nested"));
    git(join(c.workspace, "nested"), "init", "-q");
    const r = await runHarness(bench.job("ok", c), { adapter: new PiAdapter(bench.command), stateDir: c.state });
    expect(r).toMatchObject({ status: "failed", reason: "invalid_job", message: expect.stringContaining("nested") });
    expect(r.message).not.toContain("the run");
  });

  it("leaves no repository of its own behind when one cannot be set up", async () => {
    const c = bench.checkout();
    const tree = await BaseTree.open({ workspace: c.workspace, base: c.base, root: c.state, path: "/usr/local/bin:/usr/bin:/bin" });
    Object.assign(tree, { pack: Buffer.from("not a pack") });
    await expect(tree.assertClean()).rejects.toThrow();
    expect(readdirSync(c.state)).toEqual([]);
  });
});

describe("checks and limits", () => {
  it("cannot reach the harness's home, which holds the token", async () => {
    const { r } = await attack("echo more >> README.md", { check: 'ls -d "$HOME"/../harness-*' });
    expect(r.checks[0]).toMatchObject({ status: "failed" });
  });

  it.each(["SIGNING_KEY", "DB_PASSWD", "openai_key"])("refuses %s in env", async (name) => {
    const { r } = await attack("true", { over: { env: { [name]: "value" } } });
    expect(r).toMatchObject({ reason: "invalid_job", message: expect.stringContaining(name) });
  });

  it.each(["wallClockMs", "maxTurns", "maxTokens", "commandTimeoutMs", "maxPatchBytes", "killGraceMs"])("refuses a job without limits.%s", async (name) => {
    const c = bench.checkout();
    const job = bench.job("ok", c);
    delete (job.limits as unknown as Record<string, unknown>)[name];
    const r = await runHarness(job, { adapter: new PiAdapter(bench.command), stateDir: c.state });
    expect(r).toMatchObject({ reason: "invalid_job", message: expect.stringContaining(`limits.${name}`) });
  });

  it("keeps the end of stdout however long stderr is", async () => {
    const { r } = await attack("true", { check: "echo the failure; head -c 40000 /dev/zero | tr '\\0' w >&2; exit 1" });
    expect(r.checks[0]!.output).toContain("the failure");
  });

  it("reads the end of a run from a line too long to parse", async () => {
    const c = bench.checkout();
    const done = await runHarness(bench.job("huge-end", c), { adapter: new PiAdapter(bench.command), stateDir: c.state });
    expect(done).toMatchObject({ status: "finished", droppedEvents: 0 });
    const d = bench.checkout();
    const failed = await runHarness(bench.job("huge-failed-end", d), { adapter: new PiAdapter(bench.command), stateDir: d.state });
    expect(failed).toMatchObject({ status: "failed", reason: "model_error" });
  }, 60_000);

  it("is cancelled while a check runs", async () => {
    const cancel = new AbortController();
    const { r } = await attack("echo more >> README.md", {
      check: "sleep 60",
      opts: { signal: cancel.signal, onEvent: (e) => e.type === "end" && void setTimeout(() => cancel.abort(), 3_000) },
    });
    expect(r).toMatchObject({ status: "cancelled", reason: "cancelled", checks: [{ status: "cancelled" }] });
    expect(r.checksPassed).toBeUndefined();
    expect(r.patch!.files).toHaveLength(1);
  }, 40_000);

  it("takes no patch and runs no checks while processes survive", async () => {
    const sweep = (Supervised.prototype as unknown as { sweep: () => Promise<number[]> }).sweep;
    const spy = vi.spyOn(Supervised.prototype as unknown as { sweep: () => Promise<number[]> }, "sweep").mockImplementation(async function (this: { o: { onLine?: unknown } }) {
      const left = await sweep.call(this);
      return this.o.onLine ? [999_999] : left;
    });
    try {
      const { r } = await attack("echo more >> README.md", { check: "true", over: { limits: { killGraceMs: 200 } as HarnessLimits } });
      expect(r).toMatchObject({ status: "failed", reason: "survivors", checks: [] });
      expect(r.patch).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});
