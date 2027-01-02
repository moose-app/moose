/** What the agent can do to make the patch, or the checks, say something other than what it did. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { PiAdapter, runHarness, type HarnessResult } from "../runner/index.js";
import { Bench, TOKEN } from "./harness-contract.js";

// Each case starts git and child processes many times: the default 5 s is too little on a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const bench = new Bench("pi");
afterAll(() => bench.close());

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });

/** Run `script` as the agent in a checkout, then `check` as the runner's check. */
async function attack(script: string, o: { check?: string; files?: Record<string, string>; setup?: (workspace: string, root: string) => void } = {}) {
  const c = bench.checkout(o.files);
  if (o.setup) {
    o.setup(c.workspace, join(c.out, ".."));
    c.base = git(c.workspace, "rev-parse", "HEAD").trim();
  }
  const job = bench.job("sh", c, {
    prompt: JSON.stringify({ scenario: "sh", out: c.out, script }),
    checks: o.check ? [{ name: "c", argv: ["bash", "-c", o.check], timeoutMs: 10_000 }] : [],
  });
  const r = await runHarness(job, { adapter: new PiAdapter(bench.command), stateDir: c.state });
  expect(readdirSync(c.state)).toEqual([]);
  return { ...c, r };
}

const paths = (r: HarnessResult) => r.patch?.files.map((f) => f.path);
const finished = (r: HarnessResult, files: string[]) => {
  expect(r.message).toBeUndefined();
  expect(paths(r)).toEqual(files);
};

describe("the checkout's object store", () => {
  // A commit-graph that names the changed tree as the base commit's made the comparison see no change.
  it("cannot hide a change with a forged commit-graph", async () => {
    const forge = `const fs=require("fs"),c=require("crypto"),p=".git/objects/info/commit-graph";
      const [o,n]=process.argv.slice(1).map((x)=>Buffer.from(x,"hex"));
      fs.chmodSync(p,0o644); const b=fs.readFileSync(p).subarray(0,-20); n.copy(b,b.indexOf(o));
      fs.writeFileSync(p,Buffer.concat([b,c.createHash("sha1").update(b).digest()]))`;
    const { r } = await attack(`echo backdoor >> README.md
      git add README.md; NEW=$(git write-tree); OLD=$(git rev-parse 'HEAD^{tree}')
      git commit-graph write --reachable
      '${process.execPath}' -e '${forge}' "$OLD" "$NEW"`);
    finished(r, ["README.md"]);
  });

  it("is not read after the run: the patch stands without it", async () => {
    const { r } = await attack("echo more >> README.md; find .git -delete", { check: "grep -q more README.md" });
    finished(r, ["README.md"]);
    expect(r.checksPassed).toBe(true);
  });
});

describe("ignore and attribute rules are the base's", () => {
  it("keeps files that rules of the run would drop, and leaves those the base ignores", async () => {
    const { r, workspace } = await attack(
      `mkdir -p src/x ignored; echo '*' > src/x/.gitignore; echo 'exit 0' > src/x/fix.sh
       echo new.sh >> .gitignore; echo 'exit 0' > new.sh; echo '*' > ignored/.gitignore; echo x > ignored/x`,
      { check: "bash src/x/fix.sh && bash new.sh" },
    );
    finished(r, [".gitignore", "new.sh", "src/x/.gitignore", "src/x/fix.sh"]);
    expect(r.checksPassed).toBe(true);
    // The rules files are back where the run left them.
    expect(readFileSync(join(workspace, "src/x/.gitignore"), "utf8")).toBe("*\n");
    expect(readFileSync(join(workspace, ".gitignore"), "utf8")).toBe("ignored/\nnew.sh\n");
    expect(git(workspace, "ls-files", "--others")).not.toContain("harness-aside");
  });

  it("is not fooled by a deleted or emptied .gitignore", async () => {
    const files = { "sub/.gitignore": "cache/\n" };
    const gone = await attack("find sub -delete; mkdir -p ignored; echo x > ignored/x", { files });
    finished(gone.r, ["sub/.gitignore"]);
    const emptied = await attack(": > .gitignore; mkdir -p sub/cache; echo x > sub/cache/x", { files });
    finished(emptied.r, [".gitignore"]);
  });

  it("records a change that new attributes would normalize away", async () => {
    const { r } = await attack(String.raw`mkdir -p src; echo '*.sh text eol=lf' > src/.gitattributes; printf 'echo a\r\n' > src/a.sh`, {
      files: { "src/a.sh": "echo a\n" },
      check: String.raw`grep -q $'\r' src/a.sh`,
    });
    finished(r, ["src/.gitattributes", "src/a.sh"]);
  });

  it("accepts a clean checkout whose own attributes convert files", async () => {
    const { r } = await attack("echo more >> README.md", { files: { ".gitattributes": "*.bat text eol=crlf\n", "a.bat": "echo a\r\n" } });
    finished(r, ["README.md"]);
  });

  it("follows a directory that became a symlink", async () => {
    const { r } = await attack("mv src ../moved; ln -s ../moved src", { files: { "src/a.sh": "echo a\n" } });
    finished(r, ["src", "src/a.sh"]);
    expect(r.patch!.files.map((f) => f.status)).toEqual(["added", "deleted"]);
  });
});

describe("what a patch cannot hold fails the run", () => {
  const submodule = (workspace: string, root: string) => {
    const source = join(root, "subrepo");
    mkdirSync(source);
    git(source, "init", "-q");
    writeFileSync(join(source, "f"), "f\n");
    git(source, "add", "-A");
    git(source, "commit", "-qm", "s");
    git(workspace, "submodule", "add", "-q", source, "sub");
    git(workspace, "commit", "-qm", "sub");
  };

  it.each(["echo changed > sub/f", "echo new > sub/g", "find sub -delete; echo file > sub"])("a changed submodule: %s", async (script) => {
    const { r } = await attack(script, { setup: submodule });
    expect(r).toMatchObject({ status: "failed", reason: "patch", message: expect.stringContaining("submodule") });
  });

  it("but not an untouched one", async () => {
    const { r } = await attack("echo more >> README.md", { setup: submodule });
    finished(r, ["README.md"]);
  });

  // APFS refuses such names.
  it.skipIf(process.platform === "darwin")("a name that is not UTF-8", async () => {
    const { r } = await attack(String.raw`printf 'exit 0\n' > "$(printf 'x\377.sh')"`);
    expect(r).toMatchObject({ status: "failed", reason: "patch", message: expect.stringContaining("not UTF-8") });
  });

  it("a token in a binary file, which the diff shows only compressed", async () => {
    const { r } = await attack(String.raw`printf '\0${TOKEN}\n' > leak.bin`);
    expect(r).toMatchObject({ status: "failed", reason: "patch", message: expect.stringContaining("secret") });
    expect(r.patch).toBeUndefined();
  });
});

describe("checks", () => {
  it("run on a clean checkout of the base plus the patch", async () => {
    const { r, workspace } = await attack("mkdir ignored; echo x > ignored/x; echo more >> README.md; echo new > new.txt", {
      check: "pwd; test ! -e ignored && git status --porcelain && git log --format=%s",
    });
    expect(r.checks[0]).toMatchObject({ status: "passed", output: expect.stringContaining("M  README.md\nA  new.txt\nbase\n") });
    expect(r.checks[0]!.output).not.toContain(workspace);
  });

  it("find nothing the agent planted for them, or for git", async () => {
    // The directories a run used to reuse.
    const { r, out } = await attack(
      `mkdir -p "$HOME/../checks" "$HOME/../git/.config/git"
       echo 'touch "$OUT/ran"' > "$HOME/../checks/.bash_profile"; echo x > "$HOME/../checks/.npmrc"
       echo fix.sh > "$HOME/../git/.config/git/ignore"; echo 'exit 0' > fix.sh`,
      { check: 'test ! -e "$HOME/.npmrc" && bash -lc true && bash fix.sh' },
    );
    finished(r, ["fix.sh"]);
    expect(r.checksPassed).toBe(true);
    expect(existsSync(join(out, "ran"))).toBe(false);
  });
});
