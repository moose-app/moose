import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const ugly = "export const a  =  1\n";
const clean = "export const a = 1;\n";

// Each commit runs git, the hook and oxfmt: slow on a loaded machine.
describe(".githooks/pre-commit", { timeout: 60_000 }, () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
  const commit = (...args: string[]) => spawnSync("git", ["commit", "-qm", "c", ...args], { cwd: dir, env, encoding: "utf8" });
  const write = (name: string, text: string) => writeFileSync(join(dir, name), text);
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  const scanned = () => read("scanned").length > 0;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "moose-hook-"));
    // A stand-in gitleaks records that it ran.
    mkdirSync(join(dir, "bin"));
    write("bin/gitleaks", '#!/bin/sh\necho ran >> "$SCANNED"\nexit "${GITLEAKS_STATUS:-0}"\n');
    chmodSync(join(dir, "bin/gitleaks"), 0o755);
    write("scanned", "");
    env = {
      // Without GIT_*: run from a git hook, they would point these commands at the real repository.
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
      PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH ?? ""}`,
      SCANNED: join(dir, "scanned"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    };
    git("init", "-q");
    mkdirSync(join(dir, ".githooks"));
    copyFileSync(join(root, ".githooks/pre-commit"), join(dir, ".githooks/pre-commit"));
    chmodSync(join(dir, ".githooks/pre-commit"), 0o755);
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
    write(".gitignore", "node_modules\nbin\nscanned\n");
    write("a.ts", clean);
    git("add", "-A");
    git("commit", "-qm", "base");
    git("config", "core.hooksPath", ".githooks");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("formats a staged file and commits it, also with commit -a", () => {
    write("b.ts", ugly);
    git("add", "b.ts");
    expect(commit().status).toBe(0);
    expect(git("show", "HEAD:b.ts")).toBe(clean);
    write("a.ts", "export const a  =  2\n");
    expect(commit("-a").status).toBe(0);
    expect(git("show", "HEAD:a.ts")).toBe("export const a = 2;\n");
    expect(git("status", "--porcelain")).toBe("");
  });

  it.each([
    [
      "a partially staged file",
      () => {
        write("a.ts", ugly);
        git("add", "a.ts");
        write("a.ts", `${ugly}// unstaged\n`);
      },
      [],
    ],
    [
      "commit <path>",
      () => {
        write("a.ts", ugly);
      },
      ["a.ts"],
    ],
  ])("only checks %s, and still scans", (_, prepare, args) => {
    prepare();
    const before = read("a.ts");
    const { status, stderr } = commit(...args);
    expect(status).toBe(1);
    expect(stderr).toContain("a.ts is not formatted");
    expect(read("a.ts")).toBe(before);
    expect(scanned()).toBe(true);
  });

  it("stages what it formatted when another file does not parse", () => {
    write("b.ts", ugly);
    write("c.ts", "export const c = (\n");
    git("add", "b.ts", "c.ts");
    expect(commit().status).toBe(1);
    expect(git("show", ":b.ts")).toBe(clean);
    expect(read("b.ts")).toBe(clean);
    expect(scanned()).toBe(true);
  });

  it.each([
    ["formatted", clean],
    ["unformatted", "export const b = (\n"],
  ])("blocks the commit when gitleaks fails, staged file %s", (_, text) => {
    env.GITLEAKS_STATUS = "1";
    write("b.ts", text);
    git("add", "b.ts");
    expect(commit().status).toBe(1);
    expect(git("log", "--format=%s")).toBe("base\n");
  });

  it("leaves a symlink alone", () => {
    symlinkSync("a.ts", join(dir, "link.ts"));
    git("add", "link.ts");
    // `commit <path>` checks the staged blob, which for a link is its target path.
    expect(commit("link.ts").status).toBe(0);
    expect(git("ls-files", "-s", "link.ts")).toMatch(/^120000 /);
  });

  it("skips formatting when oxfmt cannot run", () => {
    rmSync(join(dir, "node_modules"));
    mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
    write("node_modules/.bin/oxfmt", "#!/bin/sh\nexit 127\n");
    chmodSync(join(dir, "node_modules/.bin/oxfmt"), 0o755);
    write("b.ts", ugly);
    git("add", "b.ts");
    const { status, stderr } = commit();
    expect(status).toBe(0);
    expect(stderr).toContain("oxfmt cannot run");
    expect(scanned()).toBe(true);
  });
});
