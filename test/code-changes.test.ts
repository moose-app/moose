import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyHunks, checkPatch, DENIED_PATHS, parsePatch, pathMatches, secretsIn } from "../src/guardrails/patch.js";
import { createPublisher, type PublishApi } from "../src/code-changes/publisher.js";
import type { CodeChange } from "../src/code-changes/store.js";
import { GitlabApi } from "../src/integrations/gitlab.js";
import { codeChangesSchema } from "../src/config/code-changes.js";
import { loadConfig } from "../src/config/index.js";
import { parseMention } from "../src/entries/gitlab-mention.js";
import { buildRoutes } from "../src/router/registry.js";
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

  it.each([
    ["a GitLab token", `t: ${"glpat"}-abcdefghij1234567890\n`],
    ["a random key under no telling name", `x = "${"q7Rk2mZp9LwX4tVb8NcJ"}${"6yHd3sFg5aQe1uOi0PzY"}"\n`],
    ["a password in a reference-like key", `password_file: ${"Sup3rS3cret"}Value\n`],
    ["a numeric password", `password: ${"12345678"}\n`],
    ["a token after a harmless line", `secretName: app-tls\napi_key: "${"abc123def456"}"\n`],
    ["a token named like a reference", `secretName: ${"xoxb"}-1234567890-abcdefghij\n`],
    ["a passphrase as a file", `secret_file: ${"correcthorse"}battery\n`],
    ["URL credentials", `u: postgres://app:${"s3cretpw"}@db/x\n`],
  ])("may not add %s", (_, content) => {
    expect(() => check({}, { "conf.yaml": content })).toThrow(/secret in conf\.yaml \(/);
  });

  it.each([
    ["an interpolated quoted string", "a.ts", 'const password = "${secret}";\nconst token = `Bearer ${value}`;\n'],
    ["a comparison with a variable", "a.ts", "if (token !== expected) return;\n"],
    ["a camelCase token limit", "conf.yaml", "maxTokens: 100000\n"],
    ["a secret's name", "conf.yaml", "tls:\n  - secretName: my-app-tls\n  - secretName: grafana\n  - secretName: app-tls-v2\n"],
    ["a token limit", "conf.yaml", "max_tokens: 100000\ntoken_ttl_seconds: 3600\n"],
    ["a nested YAML key", "conf.yaml", "secret:\n  secretName: app-tls\n"],
    ["a variable and a lookup", "app.py", 'token = os.environ["TOKEN"]\npassword = $DB_PASSWORD\n'],
    ["a token file", "conf.yaml", "tokenFile: /var/run/secrets/token\n"],
    ["a go.sum", "go.sum", "golang.org/x/net v0.1.0 h1:hFmQ3nwq5ZmsmyUlKYAlKmnJXcPJkOxTr8Qo0yqVeCE=\n"],
    ["a lockfile", "package-lock.json", `  "integrity": "sha512-${"9Zr3bQk1XyTmP7aLcVd2".repeat(4)}abcdef=="\n`],
  ])("may add %s", (_, path, content) => {
    expect(() => check({}, { [path]: content })).not.toThrow();
  });

  it.each([
    ["a fallback after a lookup", "app.js", `password = process.env.DB_PASSWORD || "${"Super"}Secret123"\n`],
    ["a lookup's default", "app.py", `password = os.getenv("DB_PASSWORD", "${"Super"}Secret123")\n`],
    ["a default of a secret setting under another name", "app.py", `x = os.environ.get("API_TOKEN", "${"Super"}Secret123")\n`],
    ["a shell default", "run.sh", `PASSWORD=\${DB_PASSWORD:-${"Super"}Secret123}\n`],
    ["a quoted literal in code", "a.ts", `const apiToken: string = "${"abc123"}def456";\n`],
    ["a compared literal", "a.go", `if token == "${"abc123"}def456" {\n`],
    ["a bare word in a config file", ".env", `DB_PASSWORD=${"Super"}Secret\n`],
    ["a password in a URL in code", "a.py", `u = "redis://app:${"s3cret"}pw@cache:6379"\n`],
    ["a token in the file's name", `keys/${"AKIA"}ABCDEFGHIJKLMNOP.txt`, "x\n"],
    ["a base64 value with padding", "secret.yaml", `  password: ${"c3VwZXJzZWNy"}ZXQxMjM=\n`],
    ["a config password with a brace", ".env", `DB_PASSWORD=${"P@ss{w0"}rd}123\n`],
    ["a config password with a bracket", "conf.yaml", `password: ${"x9Kd(2m"}QpL7\n`],
    ["a key's body lines alone", "key.pem", `${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj"}AgEAAoIBAQC7VJTUt9Us8cKj\n`],
    ["a key alone on a line", "key.txt", `${"q7Rk2mZp9LwX4tVb8NcJ"}6yHd3sFg5aQe1uOi0PzY\n`],
    ["a random list item", "conf.yaml", `keys:\n  - ${"q7Rk2mZp9LwX4tVb8NcJ"}6yHd3sFg5aQe1uOi0PzY\n`],
    ["a random token in an argument", "conf.yaml", `args: ["X-Key: ${"q7Rk2mZp9LwX4tVb8NcJ"}6yHd3sFg5aQe1uOi0PzY"]\n`],
    ["a fallback on the next line", "app.js", `password = process.env.DB_PASSWORD\n  || "${"Super"}Secret123";\n`],
    ["a camelCase key in a config file", "values.yaml", `adminPassword: ${"Super"}Secret123\n`],
    ["a camelCase key in an env file", ".env", `dbApiKey=${"abc123"}def456\n`],
    ["a URL password without a user", "conf.yaml", `u: redis://:${"s3cret"}pw@cache:6379\n`],
    ["a quoted secret with spaces", ".env", `DB_PASSWORD="${"open sesame"} 2024"\n`],
    ["a quoted secret with the other quote in it", "a.py", `password = "it's ${"a secret"}"\n`],
    ["a triple-quoted secret", "a.py", `password = """${"open sesame"}"""\n`],
    ["a quoted secret beside an interpolation", "a.ts", "const apiToken = `${user} " + `${"open"}sesame\`;\n`],
    ["a := assignment", "Makefile", `DB_PASSWORD := ${"Secret"}123\n`],
    ["a => assignment", "a.php", `'password' => ${"Secret"}123,\n`],
    ["an optional field's value", "a.yaml", `password?: "${"open sesame"} 2024"\n`],
    ["a bare value under an indexed name", "a.sh", `env["API_TOKEN"] = ${"Secret"}123\n`],
    ["a compared bare value", "a.sh", `[ $token == ${"Secret"}123 ]\n`],
    ["a fallback after a type annotation", "a.ts", `secretName: string = x || "${"Super"}Secret123";\n`],
  ])("may not add %s", (_, path, content) => {
    expect(() => check({}, { [path]: content })).toThrow("secret");
  });

  it.each([
    ["a lookup without a default", "a.py", 'password = os.getenv("DB_PASSWORD")\ntoken: str = settings.api_token\n'],
    ["an interpolated header", "a.ts", "const authToken = `Bearer ${token}`;\n"],
    ["a CI-style reference", "action.yaml", "password: ${{ secrets.DB_PASSWORD }}\n"],
  ])("may add %s", (_, path, content) => {
    expect(() => check({}, { [path]: content })).not.toThrow();
  });

  it("reads a hostile patch quickly", () => {
    const started = Date.now();
    secretsIn("a.yaml", `${"=".repeat(200_000)}!\n`);
    secretsIn("a.yaml", "token:".repeat(30_000));
    secretsIn("a.yaml", `token${"\n".repeat(100_000)}`);
    secretsIn("a.yaml", "Token".repeat(40_000));
    secretsIn("a.yaml", "-token".repeat(30_000));
    secretsIn("a.yaml", "token=".repeat(30_000));
    secretsIn("a.yaml", `token: "${"a ".repeat(100_000)}`);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  // The check fails closed (docs/code-changes.md): these hold no secret and are refused all the same.
  it.each([
    ["a type annotation", "a.ts", "interface O {\n  token: string;\n  password?: string;\n}\n"],
    ["a property read", "a.ts", "this.token = o.token;\nthis.secret = process.env.APP_SECRET!;\n"],
    ["a call", "a.ts", 'const token = header(req, "x");\nconst password = z.string().min(8);\n'],
    ["a URL setting", "conf.yaml", "tokenUrl: https://auth.example.com/oauth/token\n"],
    ["a URL with a variable password", "compose.yaml", "u: postgres://app:${DB_PASSWORD}@db/x\n"],
    ["a long path in the content", "conf.yaml", 'path: deploy/k8s/overlays/Production/quickwit-jobs\nr: "deploy/k8s/overlays/Production/quickwit-jobs"\n'],
    ["a type under a camelCase key", "a.ts", "interface O { authToken: string; }\n"],
    ["a property read under a camelCase key", "a.ts", "this.apiToken = options.apiToken;\n"],
    ["a camelCase Helm reference", "values.yaml", "existingSecret: my-app-secret\n"],
    ["a := call", "a.go", 'token := r.Header.Get("Authorization")\n'],
    ["a => function", "a.ts", "const getToken = () => 1;\nconst apiToken => fetchIt();\n"],
    ["a fetch credential mode", "a.ts", 'fetch(url, { credentials: "include" });\n'],
  ])("known false refusal: %s", (_, path, content) => {
    expect(() => check({}, { [path]: content })).toThrow("secret");
  });

  it("does not judge a file by the randomness of its path", () => {
    const path = "deploy/k8s/overlays/Production/quickwit-jobs.yaml";
    expect(() => check({ [path]: "replicas: 1\n" }, { [path]: "replicas: 2\n" })).not.toThrow();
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
  const run = (path: string, o: { visibility?: string; level?: number; ci?: Record<string, string>; bot?: number; ciConfig?: string; instruction?: string; claim?: string } = {}) => {
    const written: unknown[] = [];
    const api = {
      me: async () => ({ id: 1, username: "bot" }),
      member: async () => ({ state: "active", access_level: o.level ?? 30 }),
      project: async () => ({ default_branch: "main", visibility: o.visibility ?? "private", ci_config_path: o.ciConfig }),
      branch: async () => undefined,
      file: async (_p: string, file: string) => (o.ci?.[file] === undefined ? undefined : { content: Buffer.from(o.ci[file]).toString("base64"), last_commit_id: base }),
      commit: async (_p: string, c: unknown) => (written.push(c), { id: "b".repeat(40) }),
      mergeRequest: async () => undefined,
      mergeRequestFrom: async () => undefined,
      createMergeRequest: async (_p: string, m: unknown) => (written.push(m), { iid: 1, web_url: "u", state: "opened" }),
      describeMergeRequest: async () => {},
    } as unknown as PublishApi;
    const patch = { base, diff: diffOf({}, { [path]: "x\n" }).toString("base64") };
    const publisher = createPublisher({ cfg, api, commentBot: async () => ({ id: o.bot ?? 2 }) });
    const hooks = { gate: async () => undefined, committed: async () => {} };
    return {
      written,
      done: publisher.publish(
        { ...change, ...(o.instruction && { instruction: o.instruction }) },
        { id: "j1", base },
        { status: "finished", checks: [], patch, claim: o.claim ?? "/merge\n@all ![](https://x.example/?d=1) ``` done" },
        hooks,
      ),
    };
  };

  it("keeps a secret of the request and of the agent's summary out of the merge request", async () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    const { written, done } = run("values.yaml", { instruction: `use ${canary}`, claim: `used ${canary}` });
    await done;
    const mr = written[1] as { title: string; description: string };
    expect(mr.title).toBe("Draft: use [REDACTED]");
    expect(mr.description).toContain("> use [REDACTED]");
    expect(mr.description).toContain("used [REDACTED]");
    expect(JSON.stringify(mr)).not.toContain(canary);
  });

  it("commits to the change's branch and opens a draft that says no check ran", async () => {
    const { written, done } = run("values.yaml");
    await done;
    expect(written[0]).toMatchObject({ branch: "moose/c1", start_sha: base });
    const mr = written[1] as { title: string; description: string };
    expect(mr.title).toBe("Draft: raise it");
    expect(mr.description).toContain("No checks were run");
    // The agent's words are one code block: nothing in them is live. Its `/merge` starts no line.
    expect(mr.description).toContain("````text\n\u200B/merge\n@all ![](https://x.example/?d=1) ``` done\n````");
  });

  it.each([
    ["a public project", "a", { visibility: "public" }, "public"],
    ["an account above Developer", "a", { level: 40 }, "Developer"],
    ["a denied path of the repository", "terraform/main.tf", {}, "CI or protected"],
    ["a file the CI includes", "build/steps.yml", { ci: { ".gitlab-ci.yml": "include:\n  - local: /build/steps.yml\n" } }, "CI or protected"],
    ["a file an included file includes", "x/y.yml", { ci: { ".gitlab-ci.yml": "include: a.yml\n", "a.yml": "job:\n  trigger:\n    include:\n      - local: x/y.yml\n" } }, "CI or protected"],
    ["the comment account as publisher", "a", { bot: 1 }, "second one"],
    ["a glob include", "a", { ci: { ".gitlab-ci.yml": "include:\n  - local: ci-config/*.yml\n" } }, "cannot resolve"],
    ["an include with a variable", "a", { ci: { ".gitlab-ci.yml": "include: /jobs/$STAGE.yml\n" } }, "cannot resolve"],
    ["a file included through this project's name", "jobs/d.yml", { ci: { ".gitlab-ci.yml": "include:\n  - project: Group/App\n    file: [/jobs/d.yml]\n" } }, "CI or protected"],
    ["a file included after a spec header", "jobs/d.yml", { ci: { ".gitlab-ci.yml": "spec:\n  inputs: {}\n---\ninclude: jobs/d.yml\n" } }, "CI or protected"],
    ["a CI file kept in another project", "a", { ciConfig: "ci.yml@group/pipelines" }, "outside this repository"],
    ["this project named by a component", "a", { ci: { ".gitlab-ci.yml": "include:\n  - component: gitlab.example.com/group/app/build@1.0\n" } }, "cannot resolve"],
    ["this project named by a raw URL", "a", { ci: { ".gitlab-ci.yml": "include:\n  - remote: https://gitlab.example.com/group/app/-/raw/main/x.yml\n" } }, "cannot resolve"],
  ])("refuses %s", async (_, path, o, why) => {
    const { written, done } = run(path, o);
    await expect(done).rejects.toThrow(why);
    expect(written).toEqual([]);
  });

  it("publishes where a component's project only starts with this one's name", async () => {
    const { written, done } = run("values.yaml", { ci: { ".gitlab-ci.yml": "include:\n  - component: gitlab.example.com/group/app-templates/build@1.0\n" } });
    await done;
    expect(written).toHaveLength(2);
  });
});

// GitLab's update keeps the mode, so new content for a link is a new target. The files API hides the mode.
describe("publishing over an existing link", () => {
  const cfg = codeChangesSchema.parse({ repos: { app: { project: "group/app" } } });
  const change = { id: "c1", repo: "app", project: "group/app", branch: "moose/c1", targetBranch: "main", requester: "sre", instruction: "x", headSha: null } as CodeChange;

  /** A repository with `conf/link` -> `a`, and the diff git makes when it points elsewhere. */
  function repository() {
    const dir = mkdtempSync(join(tmpdir(), "code-changes-link-"));
    dirs.push(dir);
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
    const point = (to: string) => {
      rmSync(join(dir, "conf/link"), { force: true });
      symlinkSync(to, join(dir, "conf/link"));
      git("add", "-A");
    };
    git("init", "-q");
    execFileSync("mkdir", [join(dir, "conf")]);
    point("a");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD").trim();
    point("/etc/passwd");
    const diff = git("diff-index", "--cached", "--no-renames", "--patch", "--full-index", "--src-prefix=a/", "--dst-prefix=b/", base);
    return { git, base, diff };
  }

  const index = /^index .*\n/m;
  it.each([
    ["as git writes it", (d: string) => d, "links"],
    ["without the index line", (d: string) => d.replace(index, ""), "regular files"],
    ["with a regular file's mode", (d: string) => d.replace(/ 120000$/m, " 100644"), "regular files"],
    [
      "as a deletion of a regular file",
      (d: string) =>
        d
          .replace(index, "deleted file mode 100644\n")
          .replace(/^\+(?!\+).*\n\\.*\n/m, "")
          .replace("+1 @@", "+0,0 @@"),
      "regular files",
    ],
  ])("is refused %s", async (_, forge, why) => {
    const { git, base, diff } = repository();
    const written: unknown[] = [];
    const api = {
      me: async () => ({ id: 1, username: "bot" }),
      member: async () => ({ state: "active", access_level: 30 }),
      project: async () => ({ default_branch: "main", visibility: "private" }),
      branch: async () => undefined,
      // As GitLab: a link's content is its target.
      file: async (_p: string, file: string) => (file === "conf/link" ? { content: Buffer.from(git("cat-file", "blob", `${base}:${file}`)).toString("base64"), last_commit_id: base } : undefined),
      fileMode: async (_p: string, file: string) => git("ls-tree", base, "--", file).split(" ")[0],
      commit: async (_p: string, c: unknown) => (written.push(c), { id: "b".repeat(40) }),
    } as unknown as PublishApi;
    const publisher = createPublisher({ cfg, api, commentBot: async () => ({ id: 2 }) });
    const patch = { base, diff: Buffer.from(forge(diff)).toString("base64") };
    await expect(publisher.publish(change, { id: "j1", base }, { status: "finished", checks: [], patch }, { gate: async () => undefined, committed: async () => {} })).rejects.toThrow(why);
    expect(written).toEqual([]);
  });

  /** Publishes an update or deletion of `values.yaml`, whose mode GitLab reports as `mode`. */
  async function publish(mode: string | undefined, diff: string) {
    const written: { actions: { action: string }[] }[] = [];
    const api = {
      me: async () => ({ id: 1, username: "bot" }),
      member: async () => ({ state: "active", access_level: 30 }),
      project: async () => ({ default_branch: "main", visibility: "private" }),
      branch: async () => undefined,
      file: async () => ({ content: Buffer.from("a: 1\n").toString("base64"), last_commit_id: "c" }),
      fileMode: async () => mode,
      commit: async (_p: string, c: { actions: { action: string }[] }) => (written.push(c), { id: "b".repeat(40) }),
      createMergeRequest: async () => ({ iid: 1, web_url: "https://gitlab.example.com/group/app/-/merge_requests/1" }),
      mergeRequestFrom: async () => undefined,
    } as unknown as PublishApi;
    const publisher = createPublisher({ cfg, api, commentBot: async () => ({ id: 2 }) });
    const base = "a".repeat(40);
    const done = publisher.publish(
      change,
      { id: "j1", base },
      { status: "finished", checks: [], patch: { base, diff: Buffer.from(diff).toString("base64") } },
      { gate: async () => undefined, committed: async () => {} },
    );
    return { written, done };
  }
  const update = "diff --git a/values.yaml b/values.yaml\n--- a/values.yaml\n+++ b/values.yaml\n@@ -1 +1 @@\n-a: 1\n+a: 2\n";
  const remove = "diff --git a/values.yaml b/values.yaml\ndeleted file mode 100644\n--- a/values.yaml\n+++ /dev/null\n@@ -1 +0,0 @@\n-a: 1\n";

  it.each([
    ["update", "100644", update],
    ["update", "100755", update],
    ["delete", "100644", remove],
  ])("publishes the %s of a file of mode %s", async (action, mode, diff) => {
    const { written, done } = await publish(mode, diff);
    await done;
    expect(written[0]?.actions.map((a) => a.action)).toEqual([action]);
  });

  it("publishes nothing when the file's mode cannot be read", async () => {
    const { written, done } = await publish(undefined, update);
    await expect(done).rejects.toThrow("cannot read its type");
    expect(written).toEqual([]);
  });

  it("reads a file's mode from its directory's tree", async () => {
    const urls: string[] = [];
    const api = new GitlabApi({
      baseUrl: "https://gitlab.example.com",
      token: "t",
      fetch: async (url) => {
        urls.push(String(url));
        const second = String(url).endsWith("&page=2");
        return new Response(JSON.stringify([second ? { name: "link", mode: "120000" } : { name: "a", mode: "100644" }]), { headers: { "x-next-page": second ? "" : "2" } });
      },
    });
    expect(await api.fileMode("group/app", "conf/link", "abc")).toBe("120000");
    expect(urls[0]).toBe("https://gitlab.example.com/api/v4/projects/group%2Fapp/repository/tree?ref=abc&path=conf&per_page=100&page=1");
    expect(await api.fileMode("group/app", "gone", "abc")).toBeUndefined();
    expect(urls[2]).toContain("/repository/tree?ref=abc&per_page=");
  });

  it("finds the merge request of its own branch, not of a fork's branch of that name", async () => {
    const own = { iid: 8, source_project_id: 1, target_project_id: 1 };
    const fork = { iid: 9, source_project_id: 2, target_project_id: 1 };
    const listing = (mrs: object[]) => new GitlabApi({ baseUrl: "https://gitlab.example.com", token: "t", fetch: async () => Response.json(mrs) }).mergeRequestFrom("group/app", "moose/x");
    expect(await listing([fork, own])).toEqual(own);
    expect(await listing([fork])).toBeUndefined();
  });
});

it("does not take a question about a change as a request", () => {
  for (const text of ["修改了哪些文件？", "修复了吗", "修改了什么"]) {
    expect(parseMention(`@moose ${text}`, "moose"), text).toBe("question");
    expect(
      CHANGE_TRIGGERS.map(trigger).some((t) => t.test(text)),
      text,
    ).toBe(false);
  }
  for (const text of ["请帮忙修改副本数", "修改一下阈值"]) expect(parseMention(`@moose ${text}`, "moose"), text).toBe("fix");
});

it("leaves a non-SRE's `fix` to the other routes", () => {
  const notifier = { reply: async () => {}, react: async () => {} };
  const hooks = { mayAsk: (u: string) => u === "U1", request: async () => "" };
  const routes = buildRoutes({ cfg: { routes: {} }, skills: [], context: () => undefined, notifier, log: {} as never, codeChanges: () => hooks });
  const route = routes.find((r) => r.name === "code-change")!;
  expect(route.available({ user: "U1" } as never)).toBe(true);
  expect(route.available({ user: "U9" } as never)).toBe(false);
});

it("takes `@bot fix` as a request to change the code", () => {
  expect(parseMention("@moose fix the threshold", "moose")).toBe("fix");
  expect(parseMention("@moose: please fix this", "moose")).toBe("fix");
  expect(parseMention("@moose 修一下阈值", "moose")).toBe("fix");
  expect(parseMention("> @moose fix\n\nwhy?", "moose")).toBeUndefined();
  expect(parseMention("@moose why is the prefix wrong?", "moose")).toBe("question");
  const triggers = CHANGE_TRIGGERS.map(trigger);
  for (const text of ["fix the threshold", "修一下这个阈值", "帮忙修改一下 app 的副本数"])
    expect(
      triggers.some((t) => t.test(text)),
      text,
    ).toBe(true);
  for (const text of ["fixtures are broken?", "what is the fix?"])
    expect(
      triggers.some((t) => t.test(text)),
      text,
    ).toBe(false);
});

it("is off without its block, and refuses to start half configured", () => {
  const env = { SLACK_BOT_TOKEN: "xoxb-x", SLACK_SIGNING_SECRET: "s" };
  expect(loadConfig(env).codeChanges).toBeUndefined();
  const dir = mkdtempSync(join(tmpdir(), "code-changes-cfg-"));
  dirs.push(dir);
  const path = join(dir, "c.yaml");
  writeFileSync(path, "codeChanges:\n  repos:\n    app: { project: group/app }\n");
  expect(() => loadConfig({ ...env, MOOSE_CONFIG: path })).toThrow(/database[\s\S]*gitlab[\s\S]*runner[\s\S]*sre/);
});
