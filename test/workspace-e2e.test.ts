import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type WorkspaceConfig, workspaceConfigSchema } from "../runner/workspace/contract.js";
import { executorMain } from "../runner/workspace/executor.js";
import { syncMain } from "../runner/workspace/sync.js";
import { workspaceMain } from "../runner/workspace/workspace.js";
import { loadConfig } from "../src/config/index.js";
import { createPortServer } from "../src/entries/http.js";
import { type CodeCalls, createCodeCalls } from "../src/investigate/calls.js";
import { type AllowedRepo, type CodeQuery, type CodeResult, type DataOf, querySchema } from "../src/investigate/protocol.js";
import { MemoryQueryStore } from "../src/query-store.js";

// All of it at once: a Git remote, the three programs, and Moose's end of the relay that they dial. Nothing is faked.

const has = (program: string): boolean => {
  try {
    execFileSync(program, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const word = (...parts: string[]) => parts.join("");
const KEY = "k".repeat(40);
/** In the repository, and never in an answer. In parts, so that a secret scanner does not take the test for a leak. */
const SECRET = word("zq8", "Vt4Lm", "9Xw2Rb7", "Kp5");
const YAML = `
peerRelay: { pullWaitSec: 1 }
triage: { channels: [C0000000A] }
investigate:
  keyFromEnv: WS_KEY
  repos:
    api: { description: API, link: https://gitlab.example.com/payments/api, channels: [C0000000A], images: [registry.example.com/payments/api] }
    config: { description: Config, link: https://gitlab.example.com/infra/config, channels: [C0000000A], at: alert }
`;

describe.skipIf(!process.env.CI && !(has("git") && has("rg")))("Moose and an investigation workspace", { timeout: 30_000 }, () => {
  const root = realpathSync(mkdtempSync("/tmp/ws-e2e-"));
  const lines: string[] = [];
  const keep = (...a: unknown[]) => void lines.push(JSON.stringify(a));
  const log = { info: keep, warn: keep, error: keep };
  const inner = new AbortController();
  const signal = AbortSignal.timeout(90_000);
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1" };
  const programs: Promise<unknown>[] = [];
  let closeMoose: () => Promise<unknown>;
  let calls: CodeCalls;
  let cfg: WorkspaceConfig;

  const git = (repo: string, ...args: string[]) =>
    execFileSync("git", ["-C", join(root, "work", repo), "-c", "user.name=a", "-c", "user.email=a@example.com", ...args], { env, encoding: "utf8" }).trim();
  const create = (repo: string, project: string) => {
    for (const [dir, bare] of [
      [join(root, "remotes", `${project}.git`), ["--bare"]],
      [join(root, "work", repo), []],
    ] as const) {
      mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-q", ...bare, "-b", "main", dir], { env });
    }
    git(repo, "remote", "add", "origin", join(root, "remotes", `${project}.git`));
  };
  const commit = (repo: string, title: string, files: Record<string, string>, tag?: string) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, "work", repo, path)), { recursive: true });
      writeFileSync(join(root, "work", repo, path), text);
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", title);
    if (tag) git(repo, "tag", tag);
    git(repo, "push", "-q", "origin", "main", "--tags");
    return git(repo, "rev-parse", "HEAD");
  };

  const api = (...versions: string[]): AllowedRepo => ({ name: "api", versions });
  const config = (at: string): AllowedRepo => ({ name: "config", versions: [], at });
  const call = (tool: string, args: unknown, allowed: AllowedRepo[] = [api("1.0.0")]): Promise<CodeResult> => calls.call(querySchema.parse({ workspace: "t1", tool, args, allowed }), signal);
  const ok = async <T extends CodeQuery["tool"]>(tool: T, args: unknown, allowed?: AllowedRepo[]): Promise<DataOf<T>> => {
    const r = await call(tool, args, allowed);
    if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
    expect(r.tool).toBe(tool);
    return r.data as DataOf<T>;
  };
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    create("api", "payments/api");
    create("config", "infra/config");
    ids.v1 = commit(
      "api",
      "first",
      {
        "svc/pay.go": `package svc\n\nfunc Pay() error {\n\treturn retry(3)\n}\n`,
        "svc/client.go": `package svc\n\nvar password = "${SECRET}"\n\nfunc client() { retry(1) }\n`,
        "svc/many.go": "// zq8 again\n\n\n\n\n\n".repeat(30),
        ".env": `PASSWORD=${SECRET}\n`,
      },
      "v1.0.0",
    );
    ids.v2 = commit(
      "api",
      "raise the limit",
      { "svc/pay.go": "package svc\n\nfunc Pay() error {\n\treturn retry(4)\n}\n", "svc/client.go": `package svc\n\nvar password = "${SECRET}x"\n\nfunc client() { retry(1) }\n` },
      "v2.0.0",
    );
    ids.config = commit("config", "limits", { "prod/values.yaml": "retries: 9\n" });

    const loaded = loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f", WS_KEY: KEY }, () => YAML);
    calls = createCodeCalls({ cfg: loaded, isDraining: () => false, log, store: new MemoryQueryStore<CodeQuery, CodeResult>() })!;
    const server = createPortServer({ routes: { "/runners/v1/calls/": calls.route }, log, name: "relay", drainAnswers503: false });
    await server.listen(0, "127.0.0.1");
    closeMoose = () => (calls.stop(), server.close(0));

    cfg = workspaceConfigSchema.parse({
      moose: { url: `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`, allowHttp: true },
      gitUrl: `file://${root}/remotes`,
      repos: { api: "payments/api", config: "infra/config" },
      mirrors: join(root, "mirrors"),
      scratch: join(root, "scratch"),
      sockets: { workspace: join(root, "w.sock"), sync: join(root, "s.sock") },
    });
    programs.push(syncMain(cfg, {}, log, inner.signal), workspaceMain(cfg, log, inner.signal), executorMain(cfg, { MOOSE_INVESTIGATE_KEY: KEY }, log, inner.signal));
    await vi.waitUntil(async () => (await calls.up()) && existsSync(join(cfg.mirrors, ".synced")) && existsSync(cfg.sockets.workspace), { timeout: 20_000 });
  }, 40_000);

  afterAll(async () => {
    inner.abort();
    await Promise.all(programs);
    await closeMoose();
    rmSync(root, { recursive: true, force: true });
    // Neither end logs a key, a secret of a repository, or what was asked and found.
    expect(lines.join("\n")).not.toMatch(new RegExp([KEY, SECRET, "retry\\("].join("|")));
  }, 30_000);

  it("reads and searches the code of the version that ran", async () => {
    const found = await ok("code_search", { pattern: "retry\\(", glob: "pay.go" });
    expect(found).toMatchObject({ sources: [{ repo: "api", commit: ids.v1, version: "1.0.0" }], more: false, skipped: [] });
    expect(found.places).toEqual([{ repo: "api", path: "svc/pay.go", from: 3, line: 4, lines: ["func Pay() error {", "\treturn retry(3)", "}"] }]);
    expect(await ok("code_read", { repo: "api", path: "svc/pay.go", line: 4, lines: 1 })).toEqual({
      source: { repo: "api", commit: ids.v1, version: "1.0.0" },
      path: "svc/pay.go",
      from: 4,
      lines: ["\treturn retry(3)"],
      total: 5,
    });
    expect((await ok("code_list", { repo: "api", path: "svc" })).names).toEqual(["client.go", "many.go", "pay.go"]);
    expect((await ok("code_history", { repo: "api", version: "v2.0.0", path: "svc/pay.go", lines: "4-4" })).commits.map((c) => c.title)).toEqual(["raise the limit", "first"]);
    const diff = await ok("code_diff", { repo: "api", from: "1.0.0", version: "2.0.0", path: "svc/pay.go" });
    expect(diff.changed.flatMap((h) => h.lines).filter((l) => /^[-+]/.test(l))).toEqual(["-\treturn retry(3)", "+\treturn retry(4)"]);
  });

  it("has a version that was released a moment ago", async () => {
    // The sync that the executor asks for brings it; afterwards it knows that the mirror is recent.
    ids.v3 = commit("api", "third", { "svc/pay.go": "package svc\n" }, "v3.0.0");
    expect(await ok("code_read", { repo: "api", path: "svc/pay.go" }, [api("3.0.0")])).toMatchObject({ source: { commit: ids.v3 }, lines: ["package svc"] });
  });

  it("asks which version when several ran, and refuses what this run or this workspace does not have", async () => {
    expect(await call("code_read", { repo: "api", path: "svc/pay.go" }, [api("1.0.0", "2.0.0")])).toMatchObject({ ok: false, code: "pick_version", message: expect.stringContaining("1.0.0, 2.0.0") });
    expect(await call("code_read", { repo: "api", path: "svc/pay.go", version: "9.0.0" })).toMatchObject({ ok: false, code: "no_version", message: expect.stringContaining("v2.0.0") });
    expect(await call("code_read", { repo: "other", path: "a" }, [{ name: "other", versions: ["1"] }])).toMatchObject({ ok: false, code: "refused" });
  });

  it("lets no secret out, by any tool, and does not say that a pattern matched one", async () => {
    const all = [
      await call("code_read", { repo: "api", path: "svc/client.go" }),
      await call("code_read", { repo: "api", path: ".env" }),
      await call("code_list", { repo: "api" }),
      await call("code_search", { pattern: "password|func client" }),
      await call("code_history", { repo: "api", version: "2.0.0" }),
      await call("code_diff", { repo: "api", from: "1.0.0", version: "2.0.0" }),
      await call("code_diff", { repo: "api", from: "1.0.0", version: "2.0.0", path: "svc/client.go" }),
    ];
    expect(JSON.stringify(all)).not.toContain(SECRET.slice(0, 8));
    expect(all[1]).toMatchObject({ ok: false, code: "refused" });
    expect(JSON.stringify([all[2], all[4], all[5]])).not.toContain(".env");
    expect(JSON.stringify(all[3])).toContain("func client() { retry(1) }");
    // The start of the secret and another that is as long: the same answer. So too beside more than 20 other places.
    const right = SECRET.slice(0, 5);
    const wrong = `${right.slice(0, 4)}_`;
    for (const q of [(s: string) => s, (s: string) => `^var.*${s}`, (s: string) => `${s}|zq8 again`]) {
      const [a, b] = [await ok("code_search", { pattern: q(right) }), await ok("code_search", { pattern: q(wrong) })];
      expect(a).toEqual(b);
    }
    expect((await ok("code_search", { pattern: "zq8 again" })).more).toBe(true);
  });

  it("has a merge of a moment ago, and lists it among the changes", async () => {
    const since = new Date(Date.now() - 86_400_000).toISOString();
    ids.merge = commit("config", "raise the retries", { "prod/values.yaml": "retries: 90\n", "test/values.yaml": "retries: 1\n" });
    // The alert of after the merge. Its time is between the sync before and this one's fetch, so which of the two
    // commits it saw is said to be open; a sync later it is not.
    const at = new Date().toISOString();
    const read = await ok("code_read", { repo: "config", path: "prod/values.yaml" }, [config(at)]);
    expect(read).toMatchObject({ source: { repo: "config", commit: ids.config, asOf: at, uncertain: expect.stringContaining(ids.merge.slice(0, 12)) }, lines: ["retries: 9"] });
    await delay(50);
    const later = new Date().toISOString();
    expect(await ok("code_read", { repo: "config", path: "prod/values.yaml" }, [config(later)])).toMatchObject({ source: { commit: ids.merge, asOf: later }, lines: ["retries: 90"] });
    const changes = await ok("changes", { since, until: at, dirs: { config: ["prod", "stage"] } }, [config(at)]);
    expect(changes).toMatchObject({ commits: [{ repo: "config", id: ids.merge, dirs: ["prod"] }], more: false, skipped: [] });
  });

  it("says up to when the configuration is known while the Git host is away", async () => {
    renameSync(join(root, "remotes"), join(root, "away"));
    await delay(50);
    const at = new Date().toISOString();
    const read = await ok("code_read", { repo: "config", path: "prod/values.yaml" }, [config(at)]);
    expect(read).toMatchObject({ source: { commit: ids.merge, uncertain: expect.stringContaining("known up to") }, lines: ["retries: 90"] });
    expect(await ok("code_read", { repo: "api", path: "svc/pay.go", line: 4, lines: 1 })).toMatchObject({ lines: ["\treturn retry(3)"] });
  });
});
