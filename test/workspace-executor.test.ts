import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer as createNetServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CALLS_PATH, MAX_RESULT_BYTES, MAX_SLOTS, PROTOCOL_VERSION, TOOLS, type AllowedRepo, type CodeResult, type DataOf } from "../src/investigate/protocol.js";
import { createOps } from "../runner/workspace/client.js";
import { CallFailed, type Hit, type Ops, type Unsearched, type RawCommit, type WorkspaceConfig, type WorkspaceOps } from "../runner/workspace/contract.js";
import { diffLines } from "../runner/workspace/diff.js";
import { createExecutor, executorMain, runExecutor } from "../runner/workspace/executor.js";

const word = (...parts: string[]) => parts.join("");
/** Built from parts, so the repository's secret scanner does not take the test for a leak. */
const PASSWORD = word("hunter2-", "hunter2");
const PASSWORD_B = word("otherpass-", "12345678");
const TOKEN = word("ghp_", "q7".repeat(15));
const GL_TOKEN = word("glpat-", "A1b2C3d4E5f6G7h8I9j0");
const KEY = [word("-----BEGIN RSA ", "PRIVATE KEY-----"), "MIIEpAIBAAKCAQEA1", "abcdefgh", "ijklmnop", word("-----END RSA ", "PRIVATE KEY-----")];
const WITHHELD = "[withheld]";
const R1 = "1".repeat(40);
const R2 = "2".repeat(40);
const R3 = "3".repeat(40);
const AT = "2027-01-01T10:00:00Z";

const tempDirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = (): string => {
  const d = realpathSync(mkdtempSync(join("/tmp", "ws-exec-")));
  tempDirs.push(d);
  return d;
};

function cfg(over: Partial<WorkspaceConfig> = {}): WorkspaceConfig {
  return {
    moose: { url: "https://moose.example.com", allowHttp: false },
    gitUrl: "https://git.example.com",
    repos: { "payment-api": "payments/payment-api", "cluster-config": "infra/cluster-config" },
    mirrors: "/tmp/mirrors",
    scratch: "/tmp/scratch",
    sockets: { workspace: "/tmp/workspace.sock", sync: "/tmp/sync.sock" },
    syncEverySec: 300,
    secretFiles: [],
    ...over,
  };
}

const allowed = (name: string, extra: Partial<AllowedRepo> = {}): AllowedRepo => ({ name, versions: ["v1"], ...extra });
const ask = (tool: string, args: Record<string, unknown>, allow: AllowedRepo[] = [allowed("payment-api")], workspace = "ws-1") => ({ workspace, tool, args, allowed: allow });

function captureLog() {
  const lines: { level: "info" | "warn" | "error"; obj: Record<string, unknown>; msg: string }[] = [];
  const push = (level: "info" | "warn" | "error") => (obj: unknown, msg?: string) => {
    lines.push({ level, obj: (obj ?? {}) as Record<string, unknown>, msg: msg ?? "" });
  };
  return { log: { info: push("info"), warn: push("warn"), error: push("error") }, lines };
}

interface Handlers {
  workspace?: Partial<{ [K in Exclude<keyof WorkspaceOps, "/search">]: (req: WorkspaceOps[K]["req"], signal: AbortSignal) => unknown }>;
  search?: (req: WorkspaceOps["/search"]["req"], signal: AbortSignal) => AsyncIterable<Hit | Unsearched>;
  sync?: (repo: string, signal: AbortSignal) => Promise<{ ok: boolean; syncedAt?: string }>;
}

function makeOps(h: Handlers = {}) {
  const calls: { op: string; req: unknown }[] = [];
  const fns = (h.workspace ?? {}) as Record<string, ((req: unknown, signal: AbortSignal) => unknown) | undefined>;
  const ops = {
    async workspace(op: string, req: unknown, signal: AbortSignal): Promise<unknown> {
      calls.push({ op, req });
      const fn = fns[op];
      if (!fn) throw new CallFailed("unavailable", `fake: no handler for ${op}`);
      const out = await fn(req, signal);
      if (out && typeof out === "object" && "error" in out) {
        const e = (out as { error: { code: string; message: string } }).error;
        throw new CallFailed(e.code as CallFailed["code"], e.message);
      }
      return out;
    },
    search(req: WorkspaceOps["/search"]["req"], signal: AbortSignal): AsyncIterable<Hit | Unsearched> {
      calls.push({ op: "search", req });
      return h.search ? h.search(req, signal) : (async function* () {})();
    },
    sync(repo: string, signal: AbortSignal) {
      calls.push({ op: "sync", req: { repo } });
      if (!h.sync) return Promise.resolve({ ok: true });
      return h.sync(repo, signal);
    },
  } as unknown as Ops;
  return { ops, calls };
}

const dataOf = <T extends "code_search" | "code_read" | "code_list" | "code_history" | "code_diff" | "changes">(r: CodeResult, tool: T): DataOf<T> => {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}: ${r.message}`);
  expect(r.tool).toBe(tool);
  if (r.tool !== tool) throw new Error("tool mismatch");
  return r.data as DataOf<T>;
};
const errCode = (r: CodeResult): string => (r.ok ? "ok" : r.code);
const errMsg = (r: CodeResult): string => (r.ok ? "" : r.message);

const fileHandler = (files: Record<string, string>) => (req: { repo: string; commit: string; path: string }) => {
  const text = files[`${req.repo}@${req.commit}:${req.path}`];
  if (text === undefined) throw new CallFailed("not_found", `no such file: ${req.path}`);
  return { text };
};

const hitsFrom = (hits: readonly Hit[], onClose?: () => void) =>
  async function* (): AsyncIterable<Hit> {
    try {
      for (const h of hits) yield h;
    } finally {
      onClose?.();
    }
  };

describe("code_search", () => {
  it("merges hits within two lines into one place with one line before and two after", async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    const { ops } = makeOps({
      workspace: {
        "/resolve": () => ({ commit: R1, version: "v1" }),
        "/file": fileHandler({ [`payment-api@${R1}:src/pay.ts`]: lines.join("\n") }),
      },
      search: (() =>
        hitsFrom([
          { repo: "payment-api", path: "src/pay.ts", line: 4 },
          { repo: "payment-api", path: "src/pay.ts", line: 5 },
          { repo: "payment-api", path: "src/pay.ts", line: 9 },
        ]))(),
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_search", { pattern: "needle" }), 20_000);
    const d = dataOf(r, "code_search");
    expect(d.sources).toEqual([{ repo: "payment-api", commit: R1, version: "v1" }]);
    expect(d.places).toHaveLength(2);
    expect(d.places[0]).toEqual({ repo: "payment-api", path: "src/pay.ts", line: 4, from: 3, lines: ["line 3", "line 4", "line 5", "line 6", "line 7"] });
    expect(d.places[1]).toEqual({ repo: "payment-api", path: "src/pay.ts", line: 9, from: 8, lines: ["line 8", "line 9", "line 10", "line 11"] });
    expect(d.more).toBe(false);
    expect(d.skipped).toEqual([]);
  });

  it("starts a new place when a merged one would show more than 40 lines", async () => {
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`);
    const hits: Hit[] = Array.from({ length: 300 }, (_, i) => ({ repo: "payment-api", path: "src/big.ts", line: i + 1 }));
    const { ops } = makeOps({
      workspace: { "/resolve": () => ({ commit: R1, version: "v1" }), "/file": fileHandler({ [`payment-api@${R1}:src/big.ts`]: lines.join("\n") }) },
      search: (() => hitsFrom(hits))(),
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_search", { pattern: "line" }), 20_000);
    const d = dataOf(r, "code_search");
    expect(d.places.length).toBeGreaterThan(1);
    for (const p of d.places) {
      expect(p.lines.length).toBeLessThanOrEqual(40);
      expect(p.from).toBeGreaterThanOrEqual(1);
      // `line` is the hit, `from` the first line shown.
      expect(p.lines[p.line - p.from]).toBe(`line ${p.line}`);
    }
    // The first place still shows the line before its first hit.
    expect(d.places[0]!.from).toBe(1);
  });

  it("stops the workspace after the 21st remaining place and sets more", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 25; i++) lines.push(`const needle${i} = 1;`, "", "", "");
    const hits: Hit[] = Array.from({ length: 25 }, (_, i) => ({ repo: "payment-api", path: "src/plain.ts", line: i * 4 + 1 }));
    let closed = false;
    const { ops } = makeOps({
      workspace: { "/resolve": () => ({ commit: R1, version: "v1" }), "/file": fileHandler({ [`payment-api@${R1}:src/plain.ts`]: lines.join("\n") }) },
      search: () => hitsFrom(hits, () => (closed = true))(),
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_search", { pattern: "needle" }), 20_000);
    const d = dataOf(r, "code_search");
    expect(d.places).toHaveLength(20);
    expect(d.more).toBe(true);
    expect(closed).toBe(true);
  });

  it("drops a hit on a line the filter changed and a path it would change, like no match", async () => {
    const normalLines = ["const a = 1;", "const hunter = 2;", "const z = 3;"];
    const bruteLines = ["const a = 1;", `const password = "${PASSWORD}";`, "const hunter = 2;", "const z = 3;"];
    const files: Record<string, string> = {
      [`payment-api@${R1}:src/brute.ts`]: bruteLines.join("\n"),
      [`payment-api@${R1}:src/normal.ts`]: normalLines.join("\n"),
      [`payment-api@${R1}:.env`]: `NEEDLE=${TOKEN}\n`,
      [`payment-api@${R1}:src/${TOKEN}.ts`]: "const needle = 1;\n",
    };
    const hiddenHit: Hit = { repo: "payment-api", path: "src/brute.ts", line: 2 };
    let currentHits: Hit[] = [];
    const { ops } = makeOps({
      workspace: {
        "/resolve": () => ({ commit: R1, version: "v1" }),
        "/file": fileHandler(files),
      },
      search: () =>
        (async function* () {
          for (const h of currentHits) yield h;
        })(),
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });

    currentHits = [];
    const none = await ex.answer(ask("code_search", { pattern: "zzzz" }), 20_000);
    expect(dataOf(none, "code_search").places).toEqual([]);

    // Every prefix of the secret in a withheld line changes nothing.
    for (let n = 1; n <= PASSWORD.length; n++) {
      const prefix = PASSWORD.slice(0, n);
      const normalHits: Hit[] = bruteLines
        .map((l, i) => ({ path: "src/brute.ts", line: i + 1, l }))
        .filter((h) => h.line !== 2 && h.l.includes(prefix))
        .map((h) => ({ repo: "payment-api", path: "src/brute.ts", line: h.line }));
      currentHits = [hiddenHit, ...normalHits];
      const withSecret = await ex.answer(ask("code_search", { pattern: prefix }), 20_000);
      currentHits = normalHits;
      const withoutSecret = await ex.answer(ask("code_search", { pattern: prefix }), 20_000);
      expect(withSecret).toEqual(withoutSecret);
    }

    // Hits in a secret-named file and in a file whose name the filter changes are left out too.
    currentHits = [hiddenHit, { repo: "payment-api", path: ".env", line: 1 }, { repo: "payment-api", path: `src/${TOKEN}.ts`, line: 1 }];
    const onlyHidden = await ex.answer(ask("code_search", { pattern: "needle" }), 20_000);
    currentHits = [];
    const noHits = await ex.answer(ask("code_search", { pattern: "needle" }), 20_000);
    expect(onlyHidden).toEqual(noHits);
  });

  it("counts places, more and nothing-found after dropping secret lines, with a 25-place and a 3000-place word", async () => {
    const needleLines: string[] = [];
    for (let i = 0; i < 25; i++) needleLines.push(`const needle${i} = 1;`, "", "", "");
    const fillerLines: string[] = [];
    for (let i = 0; i < 3000; i++) fillerLines.push(`const filler${i} = 1;`, "", "", "");
    const secretLines = Array.from({ length: 300 }, (_, i) => `const password${i} = "${PASSWORD}";`);
    const files: Record<string, string> = {
      [`payment-api@${R1}:src/needle.ts`]: needleLines.join("\n"),
      [`payment-api@${R1}:src/filler.ts`]: fillerLines.join("\n"),
      [`payment-api@${R1}:src/secrets.ts`]: secretLines.join("\n"),
    };
    const needleHits: Hit[] = Array.from({ length: 25 }, (_, i) => ({ repo: "payment-api", path: "src/needle.ts", line: i * 4 + 1 }));
    const fillerHits: Hit[] = Array.from({ length: 3000 }, (_, i) => ({ repo: "payment-api", path: "src/filler.ts", line: i * 4 + 1 }));
    const secretHits: Hit[] = Array.from({ length: 300 }, (_, i) => ({ repo: "payment-api", path: "src/secrets.ts", line: i + 1 }));
    const byPattern: Record<string, Hit[]> = {
      "needle|filler|hunter": [...secretHits, ...needleHits.slice(0, 10), ...fillerHits],
      "needle|filler": [...needleHits.slice(0, 10), ...fillerHits],
    };
    const { ops } = makeOps({
      workspace: { "/resolve": () => ({ commit: R1, version: "v1" }), "/file": fileHandler(files) },
      search: (req) => hitsFrom(byPattern[req.pattern] ?? [])(),
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const withSecret = await ex.answer(ask("code_search", { pattern: "needle|filler|hunter" }), 20_000);
    const withoutSecret = await ex.answer(ask("code_search", { pattern: "needle|filler" }), 20_000);
    expect(withSecret).toEqual(withoutSecret);
    const d = dataOf(withSecret, "code_search");
    expect(d.places).toHaveLength(20);
    expect(d.more).toBe(true);
  });

  it("names an allowed repository the executor does not have in skipped, and does not search it", async () => {
    const { ops, calls } = makeOps({
      workspace: { "/resolve": () => ({ commit: R1, version: "v1" }) },
      search: (() => hitsFrom([]))(),
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_search", { pattern: "x" }, [allowed("payment-api"), allowed("ghost-app")]), 20_000);
    const d = dataOf(r, "code_search");
    expect(d.skipped).toEqual([{ repo: "ghost-app", why: "this workspace has no repository ghost-app" }]);
    expect(d.sources.map((s) => s.repo)).toEqual(["payment-api"]);
    const searched = calls.find((c) => c.op === "search")!.req as WorkspaceOps["/search"]["req"];
    expect(searched.repos).toEqual([{ repo: "payment-api", commit: R1 }]);
  });

  it("passes a preparing error from the workspace through", async () => {
    const { ops } = makeOps({
      workspace: { "/resolve": () => ({ commit: R1, version: "v1" }) },
      search: () =>
        (async function* () {
          throw new CallFailed("preparing", "checkout is still being made");
        })(),
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_search", { pattern: "x" }), 20_000);
    expect(errCode(r)).toBe("preparing");
    expect(errMsg(r)).toBe("checkout is still being made");
  });

  it("treats a missing file as no hits but passes preparing through", async () => {
    const hits: Hit[] = [
      { repo: "payment-api", path: "src/gone.ts", line: 1 },
      { repo: "payment-api", path: "src/slow.ts", line: 1 },
    ];
    const { ops } = makeOps({
      workspace: {
        "/resolve": () => ({ commit: R1, version: "v1" }),
        "/file": (req) => {
          if ((req as { path: string }).path === "src/slow.ts") throw new CallFailed("preparing", "checkout is still being made");
          throw new CallFailed("not_found", "no such file: src/gone.ts");
        },
      },
      search: () => hitsFrom(hits)(),
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_search", { pattern: "x" }), 20_000);
    expect(errCode(r)).toBe("preparing");
    expect(errMsg(r)).toBe("checkout is still being made");
  });

  it("passes preparing from /resolve through instead of skipping the repository", async () => {
    const { ops } = makeOps({
      workspace: {
        "/resolve": () => {
          throw new CallFailed("preparing", "checkout is still being made");
        },
      },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_search", { pattern: "x" }), 20_000);
    expect(errCode(r)).toBe("preparing");
  });

  it("passes preparing from /changes through instead of skipping the repository", async () => {
    const { ops } = makeOps({
      workspace: {
        "/changes": () => {
          throw new CallFailed("preparing", "checkout is still being made");
        },
      },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("changes", { since: "2027-01-01T00:00:00Z", until: "2027-01-01T01:00:00Z", dirs: { "payment-api": ["src"] } }), 20_000);
    expect(errCode(r)).toBe("preparing");
  });

  it("leaves out a file whose name the protocol cannot say, and keeps the rest", async () => {
    const odd = "a\tb.ts";
    const { ops } = makeOps({
      workspace: { "/resolve": () => ({ commit: R1, version: "v1" }), "/file": fileHandler({ [`payment-api@${R1}:${odd}`]: "x\n", [`payment-api@${R1}:b.ts`]: "x\n" }) },
      search: hitsFrom([
        { repo: "payment-api", path: odd, line: 1 },
        { repo: "payment-api", path: "b.ts", line: 1 },
      ]),
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    expect(dataOf(await ex.answer(ask("code_search", { pattern: "x" }), 20_000), "code_search").places.map((p) => p.path)).toEqual(["b.ts"]);
  });

  it("names a repository that could not be searched, and keeps the hits of the others", async () => {
    const { ops, calls } = makeOps({
      workspace: { "/resolve": () => ({ commit: R1, version: "v1" }), "/file": fileHandler({ [`payment-api@${R1}:b.ts`]: "x\n" }) },
      search: () =>
        (async function* () {
          yield { repo: "cluster-config", why: `too large near ${TOKEN}` };
          yield { repo: "payment-api", path: "b.ts", line: 1 };
        })(),
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const d = dataOf(await ex.answer(ask("code_search", { pattern: "x" }, [allowed("cluster-config"), allowed("payment-api")]), 20_000), "code_search");
    expect(d).toMatchObject({ sources: [{ repo: "payment-api" }], places: [{ path: "b.ts" }], skipped: [{ repo: "cluster-config", why: "too large near [REDACTED]" }] });
    // What is left of the call's time, without what the search itself needs.
    const { waitMs } = calls.find((c) => c.op === "search")!.req as WorkspaceOps["/search"]["req"];
    expect(waitMs).toBeGreaterThan(12_000);
    expect(waitMs).toBeLessThan(15_000);
  });

  it("passes too_broad on, its text filtered", async () => {
    const { ops } = makeOps({
      workspace: { "/resolve": () => ({ commit: R1, version: "v1" }) },
      search: () =>
        (async function* () {
          throw new CallFailed("too_broad", `took too long near ${TOKEN}`);
        })(),
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_search", { pattern: "x" }), 20_000);
    expect(errCode(r)).toBe("too_broad");
    expect(errMsg(r)).toBe("took too long near [REDACTED]");
  });
});

describe("versions and repositories", () => {
  it("refreshes the mirror first for a repository read as of a time, and keeps uncertain", async () => {
    let clock = 1_000_000;
    const order: string[] = [];
    const { ops, calls } = makeOps({
      workspace: {
        "/resolve": (req) => {
          order.push("resolve");
          expect(req.version).toBeUndefined();
          return { commit: R2, asOf: AT, uncertain: "the branch moved between two syncs", version: undefined };
        },
        "/list": () => ({ names: ["a.ts"] }),
      },
      sync: (repo) => {
        order.push(`sync:${repo}`);
        return Promise.resolve({ ok: true, syncedAt: "2027-01-01T10:05:00Z" });
      },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log, now: () => clock });
    const r = await ex.answer(ask("code_list", { repo: "cluster-config" }, [allowed("cluster-config", { versions: [], at: AT })]), 20_000);
    const d = dataOf(r, "code_list");
    expect(d.source).toEqual({ repo: "cluster-config", commit: R2, asOf: "2027-01-01T10:00:00.000Z", uncertain: "the branch moved between two syncs" });
    expect(d.names).toEqual(["a.ts"]);
    expect(order).toEqual(["sync:cluster-config", "resolve"]);
    // The mirror is now known to be as new as `at`: a second call does not sync again.
    clock += 1_000;
    await ex.answer(ask("code_list", { repo: "cluster-config" }, [allowed("cluster-config", { versions: [], at: AT })]), 20_000);
    expect(calls.filter((c) => c.op === "sync")).toHaveLength(1);
  });

  it("asks the sync once when the workspace lacks a version, resolves again, and keeps the no_version if it is still lacking", async () => {
    let clock = 1_000_000;
    let present = false;
    let syncs = 0;
    const { ops } = makeOps({
      workspace: {
        "/resolve": (req) => {
          if (!present) throw new CallFailed("no_version", "no such version v3.0.0; newest is v2.0.0");
          return { commit: R3, version: req.version };
        },
        "/file": fileHandler({ [`payment-api@${R3}:a.ts`]: "one\n" }),
      },
      sync: () => {
        syncs++;
        present = true;
        return Promise.resolve({ ok: true, syncedAt: new Date(clock).toISOString() });
      },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log, now: () => clock });
    const r = await ex.answer(ask("code_read", { repo: "payment-api", path: "a.ts", version: "v3.0.0" }, [allowed("payment-api", { versions: ["v2.0.0", "v3.0.0"] })]), 20_000);
    expect(dataOf(r, "code_read")).toMatchObject({ source: { repo: "payment-api", commit: R3, version: "v3.0.0" }, lines: ["one"] });
    expect(syncs).toBe(1);

    // Still lacking: one sync ask, then no_version. The same version within the hold does not sync again.
    present = false;
    syncs = 0;
    const lacking = createExecutor({
      cfg: cfg(),
      ops: makeOps({
        workspace: {
          "/list": () => ({ names: [] }),
          "/resolve": () => {
            throw new CallFailed("no_version", "no such version v9.0.0");
          },
        },
        sync: () => {
          syncs++;
          return Promise.resolve({ ok: true, syncedAt: new Date(clock).toISOString() });
        },
      }).ops,
      log: captureLog().log,
      now: () => clock,
    });
    const first = await lacking.answer(ask("code_list", { repo: "payment-api", version: "v9.0.0" }, [allowed("payment-api", { versions: ["v9.0.0"] })]), 20_000);
    expect(errCode(first)).toBe("no_version");
    expect(syncs).toBe(1);
    clock += 5_000;
    const second = await lacking.answer(ask("code_list", { repo: "payment-api", version: "v9.0.0" }, [allowed("payment-api", { versions: ["v9.0.0"] })]), 20_000);
    expect(errCode(second)).toBe("no_version");
    expect(syncs).toBe(1);
    clock += 70_000;
    await lacking.answer(ask("code_list", { repo: "payment-api", version: "v9.0.0" }, [allowed("payment-api", { versions: ["v9.0.0"] })]), 20_000);
    expect(syncs).toBe(2);
  });

  it("does not wait for a sync again within a minute of one that failed", async () => {
    let clock = 1_000_000;
    let syncs = 0;
    const { ops } = makeOps({
      workspace: {
        "/resolve": () => {
          throw new CallFailed("no_version", "no such version");
        },
      },
      sync: () => {
        syncs++;
        return Promise.resolve({ ok: false });
      },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log, now: () => clock });
    for (const version of ["v7", "v8", "v9"]) {
      expect(errCode(await ex.answer(ask("code_list", { repo: "payment-api", version }), 20_000))).toBe("no_version");
      clock += 5_000;
    }
    expect(syncs).toBe(1);
    clock += 60_000;
    await ex.answer(ask("code_list", { repo: "payment-api", version: "v7" }), 20_000);
    expect(syncs).toBe(2);
  });

  it("a repository the executor does not have is refused without asking the workspace", async () => {
    const { ops, calls } = makeOps({});
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_read", { repo: "ghost-app", path: "a.ts" }, [allowed("ghost-app")]), 20_000);
    expect(errCode(r)).toBe("refused");
    expect(calls).toEqual([]);
  });

  it("refuses a repository that is not offered, before parsing anything else", async () => {
    const { ops, calls } = makeOps({});
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer({ workspace: "ws-1", tool: "code_read", args: { repo: "ghost-app", path: "a.ts" }, allowed: [allowed("payment-api")] }, 20_000);
    expect(errCode(r)).toBe("bad_request");
    expect(calls).toEqual([]);
  });

  it("answers a document that is not a query with bad_request", async () => {
    const { ops } = makeOps({});
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer({ tool: "code_read" }, 20_000);
    expect(errCode(r)).toBe("bad_request");
  });
});

describe("code_read", () => {
  it("withholds a private key's lines and keeps the line numbers after it", async () => {
    const text = ["package a", "const k = `", ...KEY, "`", "func After() {}", ""].join("\n");
    const { ops } = makeOps({
      workspace: { "/resolve": () => ({ commit: R1, version: "v1" }), "/file": fileHandler({ [`payment-api@${R1}:a/tls.go`]: text }) },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const all = dataOf(await ex.answer(ask("code_read", { repo: "payment-api", path: "a/tls.go" }), 20_000), "code_read");
    expect(all.total).toBe(9);
    expect(all.from).toBe(1);
    expect(all.lines[2]).toBe(WITHHELD);
    expect(all.lines.slice(2, 7)).toEqual([WITHHELD, WITHHELD, WITHHELD, WITHHELD, WITHHELD]);
    expect(all.lines[8]).toBe("func After() {}");
    expect(all.lines.join("\n")).not.toContain("MIIEpAIBAAKCAQEA1");

    const end = dataOf(await ex.answer(ask("code_read", { repo: "payment-api", path: "a/tls.go", line: 9 }), 20_000), "code_read");
    expect(end.from).toBe(9);
    expect(end.lines).toEqual(["func After() {}"]);
  });

  it("refuses a path it would have to change, and a secret-named path, without asking the workspace", async () => {
    const files = { [`payment-api@${R1}:deploy/private/app.txt`]: "ok\n" };
    const { ops, calls } = makeOps({
      workspace: { "/resolve": () => ({ commit: R1, version: "v1" }), "/file": fileHandler(files) },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const named = await ex.answer(ask("code_read", { repo: "payment-api", path: `src/${TOKEN}.ts` }), 20_000);
    expect(errCode(named)).toBe("refused");
    expect(errMsg(named)).toBe("refused by its name: src/[REDACTED].ts");
    expect(calls).toEqual([]);
    // Without a `secretFiles` rule for it, this directory is not refused and the workspace answers.
    expect(dataOf(await ex.answer(ask("code_read", { repo: "payment-api", path: "deploy/private/app.txt" }), 20_000), "code_read").lines).toEqual(["ok"]);
    const secretCfg = createExecutor({ cfg: cfg({ secretFiles: ["deploy/private/**"] }), ops, log: captureLog().log });
    const before = calls.length;
    const refused = await secretCfg.answer(ask("code_read", { repo: "payment-api", path: "deploy/private/app.txt" }), 20_000);
    expect(errCode(refused)).toBe("refused");
    expect(errMsg(refused)).toBe("refused by its name: deploy/private/app.txt");
    expect(calls.length).toBe(before);
  });

  it("answers not_found for a line past the end and passes a workspace not_found through", async () => {
    const { ops } = makeOps({
      workspace: { "/resolve": () => ({ commit: R1, version: "v1" }), "/file": fileHandler({ [`payment-api@${R1}:a.ts`]: "one\ntwo\n" }) },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const past = await ex.answer(ask("code_read", { repo: "payment-api", path: "a.ts", line: 3 }), 20_000);
    expect(errCode(past)).toBe("not_found");
    const missing = await ex.answer(ask("code_read", { repo: "payment-api", path: "gone.ts" }), 20_000);
    expect(errCode(missing)).toBe("not_found");
    expect(errMsg(missing)).toBe("no such file: gone.ts");
  });
});

describe("code_list", () => {
  it("leaves out names the filter would change or refuse, and does not count them", async () => {
    const visible = Array.from({ length: 499 }, (_, i) => `file-${String(i).padStart(3, "0")}.ts`);
    const names = [".env", `src/${TOKEN}.ts`, "src/", ...visible];
    const { ops } = makeOps({
      workspace: { "/resolve": () => ({ commit: R1, version: "v1" }), "/list": () => ({ names }) },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_list", { repo: "payment-api" }), 20_000);
    const d = dataOf(r, "code_list");
    expect(d.names).toEqual(["src/", ...visible]);
    expect(d.more).toBe(false);
  });

  it("sets more once 500 visible names and says which were cut", async () => {
    const names = Array.from({ length: 501 }, (_, i) => `file-${String(i).padStart(3, "0")}.ts`);
    names.splice(1, 0, ".env");
    const { ops } = makeOps({ workspace: { "/resolve": () => ({ commit: R1, version: "v1" }), "/list": () => ({ names }) } });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const d = dataOf(await ex.answer(ask("code_list", { repo: "payment-api" }), 20_000), "code_list");
    expect(d.names).toHaveLength(500);
    expect(d.more).toBe(true);
    expect(d.names).not.toContain(".env");
  });

  it("refuses a path it would have to change", async () => {
    const { ops, calls } = makeOps({});
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_list", { repo: "payment-api", path: `src/${TOKEN}` }), 20_000);
    expect(errCode(r)).toBe("refused");
    expect(calls).toEqual([]);
  });
});

describe("code_history", () => {
  it("filters commit titles and file names, drops hidden names, and cuts to the limit with more", async () => {
    const raw: RawCommit[] = [
      { id: R3, date: "2027-01-01T10:00:00+02:00", title: `fix ${TOKEN} leak`, files: [".env", `src/${TOKEN}.ts`, "src/app.ts"] },
      { id: R2, date: "2027-01-01T09:00:00Z", title: `rotate ${GL_TOKEN}`, files: ["src/other.ts"] },
      { id: R1, date: "2027-01-01T08:00:00Z", title: "one more", files: ["src/third.ts"] },
    ];
    const { ops, calls } = makeOps({
      workspace: {
        "/resolve": (req) => ({ commit: req.version === "v1" ? R1 : R2, version: req.version }),
        "/log": () => ({ commits: raw }),
      },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(
      ask("code_history", { repo: "payment-api", version: "v2", since: "v1", path: "src/app.ts", lines: "2-4", limit: 2 }, [allowed("payment-api", { versions: ["v1", "v2"] })]),
      20_000,
    );
    const d = dataOf(r, "code_history");
    expect(d.more).toBe(true);
    expect(d.commits).toHaveLength(2);
    expect(d.commits[0]).toEqual({ id: R3, date: "2027-01-01T08:00:00.000Z", title: "fix [REDACTED] leak", files: ["src/app.ts"] });
    expect(JSON.stringify(d)).not.toContain(TOKEN);
    expect(JSON.stringify(d)).not.toContain(GL_TOKEN);
    const log = calls.find((c) => c.op === "/log")!.req as WorkspaceOps["/log"]["req"];
    expect(log).toEqual({ repo: "payment-api", commit: R2, since: R1, path: "src/app.ts", lines: [2, 4], limit: 2 });
  });

  it("refuses a hidden path", async () => {
    const { ops, calls } = makeOps({ workspace: { "/resolve": () => ({ commit: R1, version: "v1" }) } });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const hidden = await ex.answer(ask("code_history", { repo: "payment-api", path: `src/${TOKEN}.ts` }), 20_000);
    expect(errCode(hidden)).toBe("refused");
    expect(errMsg(hidden)).toBe("refused by its name: src/[REDACTED].ts");
    expect(calls.filter((c) => c.op === "/log")).toHaveLength(0);
  });
});

describe("code_diff", () => {
  const twoVersions = (files: Record<string, string>, extra: Partial<Handlers["workspace"]> = {}) => {
    const [from, to] = [R1, R2];
    return makeOps({
      workspace: {
        "/resolve": (req) => ({ commit: req.version === "v1" ? from : to, version: req.version }),
        "/file": fileHandler(files),
        ...extra,
      },
    });
  };
  const askDiff = (args: Record<string, unknown>) => ask("code_diff", { repo: "payment-api", from: "v1", ...args }, [allowed("payment-api", { versions: ["v1", "v2"] })]);

  it("shows no change when only the secret inside a line differs", async () => {
    const before = ["a = 1", `const password = "${PASSWORD}";`, "b = 2", ""].join("\n");
    const after = ["a = 1", `const password = "${PASSWORD_B}";`, "b = 2", ""].join("\n");
    const { ops, calls } = twoVersions({ [`payment-api@${R1}:src/conf.ts`]: before, [`payment-api@${R2}:src/conf.ts`]: after });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(askDiff({ version: "v2", path: "src/conf.ts" }), 20_000);
    const d = dataOf(r, "code_diff");
    expect(d.changed).toEqual([]);
    expect(d.more).toBe(false);
    expect(d.files).toEqual([]);
    expect(calls.filter((c) => c.op === "/names")).toHaveLength(0);
  });

  it("shows an added file as added lines and a removed file as removed lines", async () => {
    const files = { [`payment-api@${R1}:src/gone.ts`]: "one\ntwo\n", [`payment-api@${R2}:src/new.ts`]: "one\ntwo\n" };
    const { ops } = twoVersions(files);
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const added = dataOf(await ex.answer(askDiff({ version: "v2", path: "src/new.ts" }), 20_000), "code_diff");
    expect(added.changed).toEqual([{ from: 0, to: 1, lines: ["+one", "+two"] }]);
    const removed = dataOf(await ex.answer(askDiff({ version: "v2", path: "src/gone.ts" }), 20_000), "code_diff");
    expect(removed.changed).toEqual([{ from: 1, to: 0, lines: ["-one", "-two"] }]);
  });

  it("answers not_found for a path that exists on neither side", async () => {
    const { ops } = twoVersions({});
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(askDiff({ version: "v2", path: "src/nope.ts" }), 20_000);
    expect(errCode(r)).toBe("not_found");
    expect(errMsg(r)).toBe("no file src/nope.ts in either version");
  });

  it("refuses a file that cannot be read on one side, and does not show it as removed", async () => {
    const { ops } = twoVersions(
      {},
      {
        "/file": (req) => {
          if (req.commit === R2) throw new CallFailed("refused", "src/grown.json is over 1048576 bytes");
          return { text: "one\n" };
        },
      },
    );
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(askDiff({ version: "v2", path: "src/grown.json" }), 20_000);
    expect(r).toEqual({ ok: false, code: "refused", message: "src/grown.json is over 1048576 bytes" });
  });

  it("answers in time for two large files that have nothing in common, with what fits", async () => {
    const text = (word: string) => Array.from({ length: 60_000 }, (_, i) => `${word} ${i}`).join("\n");
    const { ops } = twoVersions({ [`payment-api@${R1}:a.json`]: text("old"), [`payment-api@${R2}:a.json`]: text("new") });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const started = Date.now();
    const r = await ex.answer(askDiff({ version: "v2", path: "a.json" }), 20_000);
    expect(Date.now() - started).toBeLessThan(5_000);
    const d = dataOf(r, "code_diff");
    expect(d.more).toBe(true);
    expect(d.changed[0]).toMatchObject({ from: 1, to: 0 });
    expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThan(MAX_RESULT_BYTES);
  });

  it("gives the hunks that lead from the one file to the other", () => {
    // A small generator of its own: the same files on every run.
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    for (let round = 0; round < 300; round++) {
      const a = Array.from({ length: next(40) }, () => `l${next(6)}`);
      const b = a.flatMap((l) => (next(5) === 0 ? [] : next(6) === 0 ? [l, `n${next(6)}`] : [l]));
      const { hunks, more } = diffLines(a, b);
      expect(more).toBe(false);
      const out: string[] = [];
      let at = 0;
      for (const h of hunks) {
        // Without a line of the old file, its place follows from the new one.
        const start = h.from ? h.from - 1 : at + (h.to - 1 - out.length);
        while (at < start) out.push(a[at++]!);
        expect(h.to ? h.to - 1 : out.length).toBe(out.length);
        for (const l of h.lines) {
          if (l[0] !== "+") expect(a[at++]).toBe(l.slice(1));
          if (l[0] !== "-") out.push(l.slice(1));
        }
      }
      expect([...out, ...a.slice(at)]).toEqual(b);
    }
  });

  it("cuts a diff of more than 4000 differing lines and sets more", async () => {
    const before = Array.from({ length: 5000 }, (_, i) => `old ${i}`).join("\n");
    const after = Array.from({ length: 5000 }, (_, i) => `new ${i}`).join("\n");
    const { ops } = twoVersions({ [`payment-api@${R1}:src/big.ts`]: before, [`payment-api@${R2}:src/big.ts`]: after });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const d = dataOf(await ex.answer(askDiff({ version: "v2", path: "src/big.ts" }), 20_000), "code_diff");
    expect(d.more).toBe(true);
    expect(d.changed.length).toBeLessThanOrEqual(100);
    for (const h of d.changed) expect(h.lines.length).toBeLessThanOrEqual(400);
    expect(d.changed.reduce((n, h) => n + h.lines.length, 0)).toBe(10_000);
  });

  it("without a path lists filtered files and commits, dropping hidden names", async () => {
    const raw: RawCommit[] = [{ id: R2, date: "2027-01-01T09:00:00Z", title: `fix ${TOKEN}`, files: [".env", "src/app.ts"] }];
    const { ops, calls } = twoVersions(
      {},
      {
        "/names": () => ({
          files: [
            { path: ".env", change: "changed" },
            { path: `src/${TOKEN}.ts`, change: "added" },
            { path: "src/app.ts", change: "changed" },
          ],
        }),
        "/log": () => ({ commits: raw }),
      },
    );
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const d = dataOf(await ex.answer(askDiff({ version: "v2" }), 20_000), "code_diff");
    expect(d.files).toEqual([{ path: "src/app.ts", change: "changed" }]);
    expect(d.commits).toEqual([{ id: R2, date: "2027-01-01T09:00:00.000Z", title: "fix [REDACTED]", files: ["src/app.ts"] }]);
    expect(d.more).toBe(false);
    expect(d.changed).toEqual([]);
    expect((calls.find((c) => c.op === "/log")!.req as { since?: string }).since).toBe(R1);
  });

  it("refuses a hidden path before asking anything", async () => {
    const { ops, calls } = twoVersions({});
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(askDiff({ version: "v2", path: `.env` }), 20_000);
    expect(errCode(r)).toBe("refused");
    expect(errMsg(r)).toBe("refused by its name: .env");
    expect(calls).toEqual([]);
  });
});

describe("changes", () => {
  it("sorts moves newest first, normalizes times, keeps known and skipped, and syncs first", async () => {
    const c1 = "a".repeat(40);
    const c2 = "b".repeat(40);
    const { ops, calls } = makeOps({
      workspace: {
        "/changes": (req) => ({
          syncedAt: "2027-01-01T12:00:00Z",
          moves:
            req.repo === "payment-api"
              ? [
                  { commit: c1, after: "2027-01-01T09:00:00Z", by: "2027-01-01T12:00:00+02:00", dirs: ["src"] },
                  { commit: c2, by: "2027-01-01T11:00:00Z", dirs: ["src"] },
                ]
              : [],
        }),
      },
      sync: () => Promise.resolve({ ok: true, syncedAt: "2027-01-01T12:00:00Z" }),
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const allow = [allowed("payment-api"), allowed("cluster-config"), allowed("ghost-app")];
    const until = "2027-01-01T11:30:00Z";
    const r = await ex.answer(ask("changes", { since: "2027-01-01T00:00:00Z", until, dirs: { "payment-api": ["src"], "cluster-config": ["clusters"], "ghost-app": ["x"] } }, allow), 20_000);
    const d = dataOf(r, "changes");
    expect(d.commits).toEqual([
      { repo: "payment-api", id: c2, by: "2027-01-01T11:00:00.000Z", dirs: ["src"] },
      { repo: "payment-api", id: c1, after: "2027-01-01T09:00:00.000Z", by: "2027-01-01T10:00:00.000Z", dirs: ["src"] },
    ]);
    expect(d.known).toEqual({ "payment-api": "2027-01-01T12:00:00.000Z", "cluster-config": "2027-01-01T12:00:00.000Z" });
    expect(d.skipped).toEqual([{ repo: "ghost-app", why: "this workspace has no repository ghost-app" }]);
    expect(d.more).toBe(false);
    expect(calls.filter((c) => c.op === "/changes").map((c) => (c.req as { repo: string }).repo)).toEqual(["payment-api", "cluster-config"]);

    // Already known up to after `until`: no second sync.
    const before = calls.filter((c) => c.op === "sync").length;
    await ex.answer(ask("changes", { since: "2027-01-01T00:00:00Z", until, dirs: { "payment-api": ["src"] } }, allow), 20_000);
    expect(calls.filter((c) => c.op === "sync").length).toBe(before);
  });
});

describe("timeouts, failures and the sync", () => {
  it("answers timeout when a call runs past its time", async () => {
    const { ops } = makeOps({
      workspace: {
        "/resolve": (_req, signal) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_read", { repo: "payment-api", path: "a.ts" }), 1);
    expect(errCode(r)).toBe("timeout");
    expect(errMsg(r)).toBe("code_read did not finish in 1 ms");
  });

  it("answers timeout when the deadline passes while a search is read", async () => {
    const { ops } = makeOps({
      workspace: { "/resolve": () => ({ commit: R1, version: "v1" }), "/file": fileHandler({ [`payment-api@${R1}:a.ts`]: "one\ntwo\nthree\n" }) },
      search: () =>
        (async function* () {
          yield { repo: "payment-api", path: "a.ts", line: 1 };
          await delay(60);
          yield { repo: "payment-api", path: "a.ts", line: 2 };
        })(),
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_search", { pattern: "o" }), 420);
    expect(errCode(r)).toBe("timeout");
    expect(errMsg(r)).toBe("code_search did not finish in 420 ms");
  });

  it("hides the detail of an unexpected error and says unavailable", async () => {
    const { log, lines } = captureLog();
    const { ops } = makeOps({
      workspace: {
        "/resolve": () => {
          throw new Error("socket broke: worker xyz");
        },
      },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log });
    const r = await ex.answer(ask("code_read", { repo: "payment-api", path: "a.ts" }), 20_000);
    expect(r).toEqual({ ok: false, code: "unavailable", message: "the executor failed" });
    expect(lines.some((l) => l.level === "error" && l.msg === "call failed")).toBe(true);
  });

  it("passes a preparing error through from a file read", async () => {
    const { ops } = makeOps({
      workspace: {
        "/resolve": () => ({ commit: R1, version: "v1" }),
        "/file": () => {
          throw new CallFailed("preparing", "checkout is still being made");
        },
      },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log: captureLog().log });
    const r = await ex.answer(ask("code_read", { repo: "payment-api", path: "a.ts" }), 20_000);
    expect(errCode(r)).toBe("preparing");
    expect(errMsg(r)).toBe("checkout is still being made");
  });

  it("answers unavailable, never a result that fails the schema", async () => {
    const { log, lines } = captureLog();
    const { ops } = makeOps({
      workspace: { "/resolve": () => ({ commit: "not-a-commit", version: "v1" }), "/list": () => ({ names: [] }) },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log });
    const r = await ex.answer(ask("code_list", { repo: "payment-api" }), 20_000);
    expect(r).toEqual({ ok: false, code: "unavailable", message: "the executor failed" });
    expect(lines.some((l) => l.msg === "answer not sent")).toBe(true);
  });

  it("waits at most syncWaitMs for a sync and warns once per repository without the error's text", async () => {
    let clock = 1_000_000;
    let syncCalls = 0;
    const { log, lines } = captureLog();
    const { ops } = makeOps({
      workspace: { "/resolve": () => ({ commit: R2, asOf: AT }), "/list": () => ({ names: ["a.ts"] }) },
      sync: (_repo, signal) => {
        syncCalls++;
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error(`slow sync secret ${PASSWORD}`)));
        });
      },
    });
    const ex = createExecutor({ cfg: cfg(), ops, log, now: () => clock, syncWaitMs: 40 });
    const allow = [allowed("cluster-config", { versions: [], at: AT })];
    const started = Date.now();
    const r = await ex.answer(ask("code_list", { repo: "cluster-config" }, allow), 20_000);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(dataOf(r, "code_list").names).toEqual(["a.ts"]);
    expect(syncCalls).toBe(1);

    // Same `at` within the hold: no second sync.
    clock += 5_000;
    await ex.answer(ask("code_list", { repo: "cluster-config" }, allow), 20_000);
    expect(syncCalls).toBe(1);

    // After the hold: sync again, and the warning is not repeated for the same repository.
    clock += 70_000;
    await ex.answer(ask("code_list", { repo: "cluster-config" }, allow), 20_000);
    expect(syncCalls).toBe(2);
    const warns = lines.filter((l) => l.level === "warn" && l.msg === "sync failed or took too long");
    expect(warns).toEqual([{ level: "warn", obj: { repo: "cluster-config" }, msg: "sync failed or took too long" }]);
    expect(JSON.stringify(warns)).not.toContain("secret");
  });
});

describe("workspace client over unix sockets", () => {
  const serve = (socketPath: string, handler: (req: IncomingMessage, res: ServerResponse, body: unknown) => void): Promise<Server> => {
    const server = createNetServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          body = undefined;
        }
        handler(req, res, body);
      });
    });
    return new Promise((resolve) => {
      server.listen(socketPath, () => {
        servers.push(server);
        resolve(server);
      });
    });
  };

  it("posts JSON over the workspace socket and turns an OpError into CallFailed with its code", async () => {
    const dir = tempDir();
    const wsSock = join(dir, "w.sock");
    const syncSock = join(dir, "s.sock");
    const seen: { path: string; body: unknown }[] = [];
    await serve(wsSock, (req, res, body) => {
      seen.push({ path: req.url ?? "", body });
      if (req.url === "/file") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body && (body as { path: string }).path === "ok.ts" ? { text: "hello\n" } : { error: { code: "not_found", message: "no such file" } }));
      } else if (req.url === "/list") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("boom");
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await serve(syncSock, (req, res, body) => {
      seen.push({ path: req.url ?? "", body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, syncedAt: "2027-01-01T12:00:00Z" }));
    });
    const ops = createOps({ workspace: wsSock, sync: syncSock });
    const sig = AbortSignal.timeout(5_000);
    expect(await ops.workspace("/file", { repo: "payment-api", commit: R1, path: "ok.ts" }, sig)).toEqual({ text: "hello\n" });
    await expect(ops.workspace("/file", { repo: "payment-api", commit: R1, path: "gone.ts" }, sig)).rejects.toMatchObject({ name: "CallFailed", code: "not_found", message: "no such file" });
    await expect(ops.workspace("/list", { repo: "payment-api", commit: R1 }, sig)).rejects.toMatchObject({ name: "CallFailed", code: "unavailable" });
    expect(await ops.sync("payment-api", sig)).toEqual({ ok: true, syncedAt: "2027-01-01T12:00:00Z" });
    expect(seen.map((s) => s.path)).toEqual(["/file", "/file", "/list", "/sync"]);
    expect(seen[0]!.body).toEqual({ repo: "payment-api", commit: R1, path: "ok.ts" });
  });

  it("answers unavailable when the socket is missing", async () => {
    const dir = tempDir();
    const ops = createOps({ workspace: join(dir, "none.sock"), sync: join(dir, "none2.sock") });
    await expect(ops.workspace("/list", { repo: "payment-api", commit: R1 }, AbortSignal.timeout(5_000))).rejects.toMatchObject({ name: "CallFailed", code: "unavailable" });
    await expect(ops.sync("payment-api", AbortSignal.timeout(5_000))).rejects.toMatchObject({ name: "CallFailed", code: "unavailable" });
  });

  it("reads search NDJSON across chunks and stops at {end: true}", async () => {
    const dir = tempDir();
    const wsSock = join(dir, "w.sock");
    const hits: Hit[] = [
      { repo: "payment-api", path: "a.ts", line: 1 },
      { repo: "payment-api", path: "b.ts", line: 7 },
    ];
    await serve(wsSock, (req, res, body) => {
      expect(req.url).toBe("/search");
      expect((body as { pattern: string }).pattern).toBe("needle");
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      const all = `${JSON.stringify(hits[0])}\n${JSON.stringify(hits[1])}\n${JSON.stringify({ end: true })}\n`;
      // Split in the middle of a hit line, so the client has to buffer.
      res.write(all.slice(0, 20));
      void delay(10).then(() => res.end(all.slice(20)));
    });
    const ops = createOps({ workspace: wsSock, sync: join(dir, "s.sock") });
    const got: unknown[] = [];
    for await (const h of ops.search({ workspace: "ws-1", repos: [{ repo: "payment-api", commit: R1 }], pattern: "needle", waitMs: 1_000 }, AbortSignal.timeout(5_000))) got.push(h);
    expect(got).toEqual(hits);
  });

  it("turns an error line of a search into CallFailed with its code", async () => {
    const dir = tempDir();
    const wsSock = join(dir, "w.sock");
    await serve(wsSock, (_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(`${JSON.stringify({ repo: "payment-api", path: "a.ts", line: 1 })}\n`);
      res.end(`${JSON.stringify({ error: { code: "preparing", message: "checkout is still being made" } })}\n`);
    });
    const ops = createOps({ workspace: wsSock, sync: join(dir, "s.sock") });
    const got: unknown[] = [];
    await expect(
      (async () => {
        for await (const h of ops.search({ workspace: "ws-1", repos: [{ repo: "payment-api", commit: R1 }], pattern: "x", waitMs: 1_000 }, AbortSignal.timeout(5_000))) got.push(h);
      })(),
    ).rejects.toMatchObject({ name: "CallFailed", code: "preparing", message: "checkout is still being made" });
    expect(got).toHaveLength(1);
  });

  it("turns a search stream that ends without {end: true} into unavailable", async () => {
    const dir = tempDir();
    const wsSock = join(dir, "w.sock");
    await serve(wsSock, (_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ repo: "payment-api", path: "a.ts", line: 1 })}\n`);
    });
    const ops = createOps({ workspace: wsSock, sync: join(dir, "s.sock") });
    await expect(
      (async () => {
        for await (const _h of ops.search({ workspace: "ws-1", repos: [{ repo: "payment-api", commit: R1 }], pattern: "x", waitMs: 1_000 }, AbortSignal.timeout(5_000))) {
          // consume
        }
      })(),
    ).rejects.toMatchObject({ name: "CallFailed", code: "unavailable" });
  });

  it("destroys the connection when the consumer stops early", async () => {
    const dir = tempDir();
    const wsSock = join(dir, "w.sock");
    let onClosed!: () => void;
    const closed = new Promise<string>((resolve) => {
      onClosed = () => resolve("closed");
    });
    await serve(wsSock, (_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(`${JSON.stringify({ repo: "payment-api", path: "a.ts", line: 1 })}\n`);
      res.on("close", () => {
        if (!res.writableEnded) onClosed();
      });
    });
    const ops = createOps({ workspace: wsSock, sync: join(dir, "s.sock") });
    const got: unknown[] = [];
    for await (const h of ops.search({ workspace: "ws-1", repos: [{ repo: "payment-api", commit: R1 }], pattern: "x", waitMs: 1_000 }, AbortSignal.timeout(5_000))) {
      got.push(h);
      break;
    }
    expect(got).toHaveLength(1);
    const timeout = delay(2_000).then(() => "open");
    expect(await Promise.race([closed, timeout])).toBe("closed");
  });
});

describe("runExecutor", () => {
  const QID = "11111111-1111-4111-8111-111111111111";
  const KEY32 = "k".repeat(40);

  it("polls with protocol and tools, logs a repeated refusal once, answers a call and posts its result", async () => {
    const { log, lines } = captureLog();
    const ctrl = new AbortController();
    const seen: { url: string; auth: string | undefined; body: unknown }[] = [];
    const results: unknown[] = [];
    let polls = 0;
    const query = ask("code_read", { repo: "payment-api", path: ".env" });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      seen.push({ url, auth: new Headers(init?.headers).get("authorization") ?? undefined, body });
      if (url.endsWith("/poll")) {
        polls++;
        if (polls <= 2) return new Response(JSON.stringify({ detail: { message: "this Moose speaks protocol 1, the executor 2" } }), { status: 409 });
        if (polls === 3) return new Response(JSON.stringify({ queries: [{ id: QID, query, timeoutMs: 5_000 }] }), { status: 200 });
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      if (url.endsWith(`/results/${QID}`)) {
        results.push(body);
        ctrl.abort();
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const { ops } = makeOps({});
    await runExecutor({ cfg: cfg(), key: KEY32, log, signal: ctrl.signal, fetch: fetchImpl, ops, sleep: async () => {} });

    const pollBodies = seen.filter((s) => s.url.endsWith("/poll")).map((s) => s.body);
    expect(pollBodies[0]).toEqual({ slots: MAX_SLOTS, protocol: PROTOCOL_VERSION, tools: [...TOOLS, "changes"] });
    expect(seen.every((s) => s.url.startsWith("https://moose.example.com/runners/v1/calls"))).toBe(true);
    expect(seen.every((s) => s.auth === `Bearer ${KEY32}`)).toBe(true);
    expect(results).toEqual([{ ok: false, code: "refused", message: "refused by its name: .env" }]);
    // The same refusal twice is one warning.
    const warns = lines.filter((l) => l.level === "warn" && l.msg === "poll failed");
    expect(warns).toHaveLength(1);
    expect(JSON.stringify(warns[0]!.obj)).toContain("this Moose speaks protocol 1, the executor 2");
    const answered = lines.find((l) => l.level === "info" && l.msg === "call answered");
    expect(answered && { tool: answered.obj.tool, outcome: answered.obj.outcome }).toEqual({ tool: "code_read", outcome: "refused" });
  });

  it("executorMain refuses a missing key and a plain http URL, and stops cleanly when aborted", async () => {
    const { log } = captureLog();
    const stop = new AbortController();
    stop.abort();
    await expect(executorMain(cfg(), {}, log, stop.signal)).rejects.toThrow("MOOSE_INVESTIGATE_KEY must be set to at least 32 characters");
    await expect(executorMain(cfg({ moose: { url: "http://moose.example.com", allowHttp: false } }), { MOOSE_INVESTIGATE_KEY: KEY32 }, log, stop.signal)).rejects.toThrow(
      "moose.url must be an https URL",
    );
    await expect(executorMain(cfg(), { MOOSE_INVESTIGATE_KEY: KEY32 }, log, stop.signal)).resolves.toBeUndefined();
    expect(CALLS_PATH).toBe("/runners/v1/calls");
  });
});
