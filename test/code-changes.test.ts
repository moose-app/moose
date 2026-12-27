import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyHunks, checkPatch, DENIED_PATHS, parsePatch, pathMatches } from "../src/code-changes/patch.js";
import { createPublisher, type PublishApi } from "../src/code-changes/publisher.js";
import type { CodeChange } from "../src/code-changes/store.js";
import { codeChangesSchema } from "../src/config/code-changes.js";
import { loadConfig } from "../src/config/index.js";
import { parseMention } from "../src/entries/gitlab-mention.js";
import { trigger } from "../src/router/routes.js";
import { CHANGE_TRIGGERS } from "../src/code-changes/index.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

type Files = Record<string, string | Buffer | null>;

/** The diff git makes between two trees, with the runner's flags (runner/patch.ts). */
function diffOf(before: Files, after: Files): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "code-changes-"));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  const write = (files: Files) => {
    for (const [name, content] of Object.entries(files)) {
      if (content === null) rmSync(join(dir, name));
      else {
        execFileSync("mkdir", ["-p", join(dir, name, "..")]);
        writeFileSync(join(dir, name), content);
      }
    }
    git("add", "-A");
  };
  git("init", "-q");
  write(before);
  git("commit", "-q", "--allow-empty", "-m", "base");
  write(after);
  return git("diff-index", "--cached", "--no-renames", "--patch", "--binary", "--full-index", "--src-prefix=a/", "--dst-prefix=b/", "HEAD");
}

const limits = { maxBytes: 100_000, maxFiles: 10, denied: DENIED_PATHS };
const check = (before: Files, after: Files, o: Partial<typeof limits> = {}) => {
  const diff = diffOf(before, after);
  const files = parsePatch(diff);
  checkPatch(files, { ...limits, ...o, bytes: diff.length });
  return files;
};

describe("a patch", () => {
  it("applies to what git made it from", () => {
    const long = Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join("");
    const before = { "a.txt": long, "no newline.txt": "one\ntwo", "crlf.txt": "a\r\nb\r\n", "gone.txt": "bye\n", "-- x.sql": "-- a\nb\n" };
    const after = {
      "a.txt": `first\n${long.replace("line 5\n", "").replace("line 30\n", "thirty\nand more\n")}last\n`,
      "no newline.txt": "one\ntwo\nthree",
      "crlf.txt": "a\r\nc\r\n",
      "gone.txt": null,
      "-- x.sql": "-- c\nb\n",
      "sub/new.txt": "hello\n",
      "empty.txt": "",
    };
    const files = check(before, after);
    for (const f of files) {
      const old = (before as Record<string, string>)[f.path] ?? "";
      const next = (after as Record<string, string | null>)[f.path];
      expect(f.action).toBe(next === null ? "delete" : f.path in before ? "update" : "create");
      if (next !== null) expect(applyHunks(f, old), f.path).toBe(next);
    }
    expect(files).toHaveLength(7);
  });

  it("does not apply to another content", () => {
    const [f] = parsePatch(diffOf({ "a.txt": "one\ntwo\n" }, { "a.txt": "one\n2\n" }));
    expect(() => applyHunks(f!, "one\nchanged\n")).toThrow("does not apply");
  });

  it.each([".gitlab-ci.yml", "deploy/x.gitlab-ci.yml", ".GitLab/ci/build.yml", "ci/test.sh", "Jenkinsfile", "docs/CODEOWNERS"])("may not change %s", (path) => {
    expect(() => check({}, { [path]: "x: 1\n" })).toThrow("CI or protected");
  });

  it.each([
    ["an AWS key", `key = "${"AKIA"}ABCDEFGHIJKLMNOP"\n`],
    ["a private key", `-----BEGIN ${"PRIVATE"} KEY-----\nabc\n-----END ${"PRIVATE"} KEY-----\n`],
    ["a password", `password: ${["hunter2", "hunter2"].join("")}\n`],
  ])("may not add %s", (_, content) => {
    expect(() => check({}, { "conf.yaml": content })).toThrow("secret");
  });

  it("may not be binary, a link, too big, or name an unsafe path", () => {
    expect(() => check({}, { "a.bin": Buffer.from([0, 1, 2]) })).toThrow("binary");
    expect(() => check({}, { a: "1\n", b: "2\n" }, { maxFiles: 1 })).toThrow("at most 1");
    expect(() => check({}, { a: "1\n" }, { maxBytes: 10 })).toThrow("bytes");
    const forged = (path: string, mode = "100644") => Buffer.from(`diff --git a/${path} b/${path}\nnew file mode ${mode}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`);
    for (const path of ["../x", "/etc/x", "a/.git/config", "a//b"]) expect(() => parsePatch(forged(path)), path).toThrow("unsafe");
    expect(() => parsePatch(forged("link", "120000"))).toThrow("links");
    expect(() => parsePatch(forged("run.sh", "100755"))).toThrow("executables");
    expect(() => parsePatch(Buffer.from("diff --git a/x b/y\n"))).toThrow("header");
  });

  it("matches globs", () => {
    expect(pathMatches("charts/**", "charts/a/b.yaml")).toBe(true);
    expect(pathMatches("*.tf", "a/b.tf")).toBe(false);
    expect(pathMatches("**/*.tf", "b.tf")).toBe(true);
  });
});

describe("publishing", () => {
  const cfg = codeChangesSchema.parse({ repos: { app: { project: "group/app", denyPaths: ["terraform/**"] } } });
  const change = { id: "c1", repo: "app", project: "group/app", branch: "moose/c1", targetBranch: "main", requester: "sre", instruction: "raise it", headSha: null } as CodeChange;
  const base = "a".repeat(40);
  const run = (path: string, o: { visibility?: string; level?: number; ci?: Record<string, string> } = {}) => {
    const written: unknown[] = [];
    const api = {
      me: async () => ({ id: 1, username: "bot" }),
      member: async () => ({ state: "active", access_level: o.level ?? 30 }),
      project: async () => ({ default_branch: "main", visibility: o.visibility ?? "private" }),
      branch: async () => undefined,
      file: async (_p: string, file: string) => (o.ci?.[file] === undefined ? undefined : { content: Buffer.from(o.ci[file]).toString("base64"), last_commit_id: base }),
      commit: async (_p: string, c: unknown) => (written.push(c), { id: "b".repeat(40) }),
      mergeRequestFrom: async () => undefined,
      createMergeRequest: async (_p: string, m: unknown) => (written.push(m), { iid: 1, web_url: "u", state: "opened" }),
      describeMergeRequest: async () => {},
    } as PublishApi;
    const patch = { base, diff: diffOf({}, { [path]: "x\n" }).toString("base64") };
    return { written, done: createPublisher({ cfg, api }).publish(change, { id: "j1", base }, { status: "finished", checks: [], patch, claim: "/merge\n@all done" }) };
  };

  it("commits to the change's branch and opens a draft that says no check ran", async () => {
    const { written, done } = run("values.yaml");
    await done;
    expect(written[0]).toMatchObject({ branch: "moose/c1", start_sha: base });
    const mr = written[1] as { title: string; description: string };
    expect(mr.title).toBe("Draft: raise it");
    expect(mr.description).toContain("No checks were run");
    expect(mr.description).toContain("> \\/merge");
    expect(mr.description).not.toContain("@all");
  });

  it.each([
    ["a public project", "a", { visibility: "public" }, "public"],
    ["an account above Developer", "a", { level: 40 }, "Developer"],
    ["a denied path of the repository", "terraform/main.tf", {}, "CI or protected"],
    ["a file the CI includes", "build/steps.yml", { ci: { ".gitlab-ci.yml": "include:\n  - local: /build/*.yml\n" } }, "CI or protected"],
    ["a file an included file includes", "x/y.yml", { ci: { ".gitlab-ci.yml": "include: a.yml\n", "a.yml": "job:\n  trigger:\n    include:\n      - local: x/y.yml\n" } }, "CI or protected"],
  ])("refuses %s", async (_, path, o, why) => {
    const { written, done } = run(path, o);
    await expect(done).rejects.toThrow(why);
    expect(written).toEqual([]);
  });
});

it("takes `@bot fix` as a request to change the code", () => {
  expect(parseMention("@moose fix the threshold", "moose")).toBe("fix");
  expect(parseMention("@moose: please fix this", "moose")).toBe("fix");
  expect(parseMention("@moose 修一下阈值", "moose")).toBe("fix");
  expect(parseMention("> @moose fix\n\nwhy?", "moose")).toBeUndefined();
  expect(parseMention("@moose why is the prefix wrong?", "moose")).toBe("question");
  const triggers = CHANGE_TRIGGERS.map(trigger);
  for (const text of ["fix the threshold", "修一下这个阈值", "帮忙修改一下 app 的副本数"]) expect(triggers.some((t) => t.test(text)), text).toBe(true);
  for (const text of ["fixtures are broken?", "what is the fix?"]) expect(triggers.some((t) => t.test(text)), text).toBe(false);
});

it("is off without its block, and refuses to start half configured", () => {
  const env = { SLACK_BOT_TOKEN: "xoxb-x", SLACK_SIGNING_SECRET: "s" };
  expect(loadConfig(env).codeChanges).toBeUndefined();
  const dir = mkdtempSync(join(tmpdir(), "code-changes-cfg-"));
  dirs.push(dir);
  const path = join(dir, "c.yaml");
  writeFileSync(path, "codeChanges:\n  repos:\n    app: { project: group/app }\n");
  expect(() => loadConfig({ ...env, NEOTAGS_CONFIG: path })).toThrow(/database[\s\S]*gitlab[\s\S]*runner[\s\S]*sre/);
});
