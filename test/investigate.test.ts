import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfig } from "../src/config/index.js";
import { createPortServer, type Route } from "../src/entries/http.js";
import { createCodeCalls } from "../src/investigate/calls.js";
import { type CodeQuery, type CodeResult, MAX_RESULT_BYTES, PROTOCOL_VERSION, pollReplySchema, querySchema, TOOLS } from "../src/investigate/protocol.js";
import { MemoryQueryStore } from "../src/query-store.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const KEY_A = "k".repeat(40);
const KEY_B = "j".repeat(40);
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
/** Taken whole, it reads as a random token. */
const LONG_PATH = "vendor/github.com/example/sdk-go-v2/service/s3/internal/customizations/presigned_expires.go";
const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f", WS_KEY: KEY_A };
const YAML = `
peerRelay: { pullWaitSec: 1 }
triage: { channels: [C0000000A] }
investigate:
  keyFromEnv: WS_KEY
  repos:
    payment-api:
      description: Payments API
      link: https://gitlab.example.com/payments/payment-api
      channels: [C0000000A]
      images: [registry.example.com/payments/payment-api]
      tag: "release-{version}"
    cluster-config:
      description: Per-cluster config
      link: https://gitlab.example.com/payments/cluster-config
      channels: [C0000000A]
      at: alert
      paths: { payments-prod: [clusters/payments-prod, monitoring] }
`;
const load = (yaml = YAML, extra: Record<string, string> = {}) => loadConfig({ ...env, ...extra }, () => yaml);
const cfg = load();

const stops: (() => unknown)[] = [];
afterEach(async () => {
  while (stops.length) await stops.pop()!();
});

const TOOLS_POLL = [...TOOLS, "changes"];
const ALLOWED = [{ name: "payment-api", versions: ["1.2.3"] }];
const searchQuery = (pattern = "retry"): CodeQuery => querySchema.parse({ tool: "code_search", workspace: "workspace", allowed: ALLOWED, args: { pattern } });
const T0 = "2027-01-01T00:00:00.000Z";
const source = { repo: "payment-api", commit: COMMIT, version: "1.2.3" };

async function relay(o: { store?: MemoryQueryStore<CodeQuery, CodeResult>; timeoutMs?: number; drainAnswers503?: boolean; jobRoute?: Parameters<typeof createPortServer>[0]["routes"][string] } = {}) {
  const store = o.store ?? new MemoryQueryStore<CodeQuery, CodeResult>();
  const calls = createCodeCalls({ cfg, isDraining: () => false, log: quiet, store, ...(o.timeoutMs !== undefined && { timeoutMs: o.timeoutMs }) });
  if (!calls) throw new Error("no workspace");
  const routes = { "/runners/v1/calls/": calls.route, ...(o.jobRoute && { "/runners/v1/": o.jobRoute }) };
  const server = createPortServer({ routes, log: quiet, name: "relay", drainAnswers503: o.drainAnswers503 ?? false });
  await server.listen(0, "127.0.0.1");
  const url = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
  stops.push(() => (calls.stop(), server.close(0)));
  return { calls, store, url };
}

const errorBody = z.object({ detail: z.object({ code: z.string(), message: z.string() }) });
const post = (url: string, path: string, body: unknown, key = KEY_A) =>
  fetch(url + path, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const poll = (url: string, slots = 1, over: Record<string, unknown> = {}) => post(url, "/runners/v1/calls/poll", { slots, protocol: PROTOCOL_VERSION, tools: TOOLS_POLL, ...over });

/** One call to the executor, which answers with `result`. Returns what `call` gave the triage. */
async function roundTrip(url: string, calls: NonNullable<ReturnType<typeof createCodeCalls>>, result: unknown, query: CodeQuery = searchQuery()): Promise<CodeResult> {
  // One poll first: the workspace counts as up only after it has polled.
  const warm = await poll(url);
  await warm.body?.cancel();
  const answer = calls.call(query);
  let id: string | undefined;
  for (let i = 0; i < 40 && !id; i++) {
    const res = await poll(url);
    if (res.status === 200) {
      const body = pollReplySchema.parse(await res.json());
      id = body.queries[0]?.id;
    }
  }
  expect(id, "the executor got the call").toBeDefined();
  const done = await post(url, `/runners/v1/calls/results/${String(id)}`, result);
  expect(done.status).toBe(200);
  await done.body?.cancel();
  return answer;
}

describe("Moose and an investigation workspace executor", () => {
  it("routes /runners/v1/calls/ separately from job runners' /runners/v1/", async () => {
    const seen: string[] = [];
    const jobRoute: Route = async (req, res) => {
      seen.push(new URL(req.url!, "http://x").pathname);
      res.writeHead(404).end();
    };
    const { url } = await relay({ jobRoute });
    const res = await poll(url, 1, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ queries: [] });
    expect(seen).toEqual([]);
  });

  it("refuses a poll without the executor's key, and one it cannot serve, before counting it up", async () => {
    const { url, calls } = await relay();
    const wrong = await post(url, "/runners/v1/calls/poll", { slots: 1, protocol: PROTOCOL_VERSION, tools: TOOLS_POLL }, KEY_B);
    expect(wrong.status).toBe(401);
    await wrong.body?.cancel();
    const noKey = await fetch(`${url}/runners/v1/calls/poll`, { method: "POST", body: "{}" });
    expect(noKey.status).toBe(401);
    await noKey.body?.cancel();

    const old = await poll(url, 1, { protocol: PROTOCOL_VERSION + 1 });
    expect(old.status).toBe(409);
    expect(errorBody.parse(await old.json()).detail.code).toBe("incompatible");
    const missing = await poll(url, 1, { tools: ["code_search"] });
    expect(missing.status).toBe(409);
    await missing.body?.cancel();
    expect(await calls.up()).toBe(false);

    const ok = await poll(url, 1, {});
    expect(ok.status).toBe(200);
    await ok.body?.cancel();
    // The gauge follows the store's clock, not only the poll hook.
    expect(await calls.up()).toBe(true);
  });

  it("answers a call once, then 404 for the same id", async () => {
    const { url, calls } = await relay();
    const result: CodeResult = {
      ok: true,
      tool: "code_search",
      data: { sources: [source], places: [{ repo: "payment-api", path: "src/payments/api.ts", from: 1, line: 1, lines: ["retry"] }], more: false, skipped: [] },
    };
    const warm = await poll(url);
    await warm.body?.cancel();
    const answer = calls.call(searchQuery());
    const first = await poll(url);
    const { queries } = pollReplySchema.parse(await first.json());
    expect(queries).toHaveLength(1);
    const id = queries[0]!.id;
    // The executor's poll again finds nothing: the call is taken.
    const again = await poll(url);
    expect(await again.json()).toEqual({ queries: [] });
    const done = await post(url, `/runners/v1/calls/results/${id}`, result);
    expect(done.status).toBe(200);
    await done.body?.cancel();
    expect(await answer).toEqual(result);
    const twice = await post(url, `/runners/v1/calls/results/${id}`, result);
    expect(twice.status).toBe(404);
    await twice.body?.cancel();
  });

  it("hands one Moose's call to another Moose sharing the store", async () => {
    const store = new MemoryQueryStore<CodeQuery, CodeResult>();
    const a = await relay({ store });
    const b = await relay({ store });
    await poll(b.url, 1, {});
    const answer = a.calls.call(searchQuery());
    const res = await poll(b.url);
    const { queries } = (await res.json()) as { queries: { id: string; query: CodeQuery }[] };
    expect(queries).toHaveLength(1);
    expect(queries[0]!.query).toEqual(searchQuery());
    const result: CodeResult = { ok: true, tool: "code_search", data: { sources: [source], places: [], more: false, skipped: [] } };
    const done = await post(b.url, `/runners/v1/calls/results/${queries[0]!.id}`, result);
    expect(done.status).toBe(200);
    await done.body?.cancel();
    expect(await answer).toEqual(result);
  });

  it("says unavailable when nobody polls, when time is up, and for a result of another tool", async () => {
    const offline = await relay();
    const none = await offline.calls.call(searchQuery());
    expect(none).toMatchObject({ ok: false, code: "unavailable" });
    expect(none.ok ? "" : none.message).toContain("offline");

    // A short timeout, with the executor having polled.
    const quick = await relay({ timeoutMs: 300 });
    const online = await poll(quick.url);
    await online.body?.cancel();
    const timedOut = await quick.calls.call(searchQuery());
    expect(timedOut).toMatchObject({ ok: false, code: "unavailable" });
    expect(timedOut.ok ? "" : timedOut.message).toContain("did not answer within 0.3 s");

    // A result for code_history answering a code_search call.
    const { url, calls } = await relay();
    const wrongTool = await roundTrip(url, calls, { ok: true, tool: "code_history", data: { source, commits: [{ id: COMMIT, date: T0, title: "x", files: [] }], more: false } });
    expect(wrongTool).toMatchObject({ ok: false, code: "unavailable" });
  });

  it("does not take an answer for a repository that the run may not read", async () => {
    const { url, calls } = await relay();
    const other = { ...source, repo: "cluster-config" };
    const place = { repo: "cluster-config", path: "a.yaml", from: 1, line: 1, lines: ["retry"] };
    for (const data of [
      { sources: [other], places: [], more: false, skipped: [] },
      { sources: [source], places: [place], more: false, skipped: [] },
    ]) {
      const r = await roundTrip(url, calls, { ok: true, tool: "code_search", data });
      expect(r).toMatchObject({ ok: false, code: "unavailable" });
      expect(JSON.stringify(r)).not.toContain("cluster-config");
    }
  });

  it("has no version that Git could read as an expression, and takes the paths that a repository can have", () => {
    const ok = (args: unknown) => querySchema.safeParse({ tool: "code_read", workspace: "w", allowed: ALLOWED, args }).success;
    for (const version of ["1.2.3", "v1.2.3-rc.1+b.2", `1.2.3@sha256:${"a".repeat(64)}`, "default"]) expect(ok({ repo: "payment-api", path: "a", version }), version).toBe(true);
    for (const version of ["v1..v2", "v1^{/x}", "HEAD~1", "--all", "a:b", "release/2", "main@{1}", ""]) expect(ok({ repo: "payment-api", path: "a", version }), version).toBe(false);
    for (const path of ["a/b.go", "units/dev\\x2dsda.mount", "-rf", ":(icase)x", "文档/说明.md"]) expect(ok({ repo: "payment-api", path }), path).toBe(true);
    for (const path of ["../x", "a/../../x", "/etc/passwd", "a//b", "./a", "a/.git/config", "a/.GIT/config", "a\nb", ""]) expect(ok({ repo: "payment-api", path }), path).toBe(false);
  });

  it("refuses a query that does not parse before queueing it", async () => {
    const { url, calls } = await relay();
    const bad = await calls.call({ tool: "code_search", workspace: "workspace", allowed: ALLOWED, args: { pattern: "" } } as unknown as CodeQuery);
    expect(bad).toMatchObject({ ok: false, code: "bad_request" });
    expect(calls.render()).toContain('moose_code_calls_total{tool="code_search",outcome="refused"} 1');
    for (const tool of ["code_everything", undefined])
      expect(await calls.call({ tool, workspace: "workspace", allowed: ALLOWED, args: {} } as unknown as CodeQuery)).toMatchObject({ ok: false, code: "bad_request" });
    // Nothing was queued.
    const res = await poll(url);
    expect(await res.json()).toEqual({ queries: [] });
  });

  it("refuses a result over the body limit, and one that is not a result", async () => {
    const { url } = await relay();
    const big = await post(
      url,
      "/runners/v1/calls/results/00000000-0000-4000-8000-000000000000",
      JSON.stringify({ ok: true, tool: "code_search", data: { matches: [], pad: "x".repeat(MAX_RESULT_BYTES) } }),
    );
    expect(big.status).toBe(413);
    await big.body?.cancel();
    const bad = await post(url, "/runners/v1/calls/results/00000000-0000-4000-8000-000000000000", { ok: true, tool: "nope" });
    expect(bad.status).toBe(400);
    expect(errorBody.parse(await bad.json()).detail.code).toBe("bad_result");
  });

  it("masks secrets in a result and keeps commit ids, paths and repository names", async () => {
    const { url, calls } = await relay();
    const leaked = `token ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4".repeat(2)} and Authorization: Bearer ${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const result = await roundTrip(url, calls, {
      ok: true,
      tool: "code_search",
      data: { sources: [source], places: [{ repo: "payment-api", path: LONG_PATH, from: 3, line: 3, lines: [`version 1.2.3 ${leaked}`] }], more: false, skipped: [] },
    });
    if (!result.ok || result.tool !== "code_search") throw new Error("expected an ok code_search result");
    const place = result.data.places[0]!;
    const line = place.lines[0]!;
    expect(place.repo).toBe("payment-api");
    expect(line).toContain("1.2.3");
    expect(line).not.toContain("ghp_");
    expect(line).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    expect(place.path).toBe(LONG_PATH);
    expect(result.data.sources[0]!.commit).toBe(COMMIT);

    const historyQuery = querySchema.parse({ tool: "code_history", workspace: "workspace", allowed: ALLOWED, args: { repo: "payment-api", version: "1.2.3", limit: 5 } });
    const history = await roundTrip(
      url,
      calls,
      { ok: true, tool: "code_history", data: { source, commits: [{ id: COMMIT, date: T0, title: `fix ${leaked}`, files: ["src/payments/api.ts"] }], more: false } },
      historyQuery,
    );
    if (!history.ok || history.tool !== "code_history") throw new Error("expected an ok code_history result");
    const commit = history.data.commits[0]!;
    expect(commit.id).toBe(COMMIT);
    expect(commit.title).not.toContain("ghp_");
    expect(commit.files).toEqual(["src/payments/api.ts"]);
  });

  it("counts calls by tool and outcome, and says whether the workspace is up, with no repository in a label", async () => {
    const { url, calls } = await relay();
    const first = await poll(url);
    await first.body?.cancel();
    await roundTrip(url, calls, { ok: true, tool: "code_search", data: { sources: [], places: [], more: false, skipped: [] } });
    expect(await calls.up()).toBe(true);
    const lines = calls.render();
    expect(lines).toContain("moose_workspace_up 1");
    expect(lines).toContain('moose_code_calls_total{tool="code_search",outcome="ok"} 1');
    expect(lines).toContain('moose_code_calls_total{tool="code_history",outcome="unavailable"} 0');
    expect(lines.join("\n")).not.toContain("payment-api");
    expect(lines).toContain("# TYPE moose_code_calls_total counter");
  });
});

describe("investigate in Moose's configuration", () => {
  it("loads the example, with the workspace's own key", () => {
    const loaded = load();
    expect(loaded.secrets.investigateKeys).toEqual({ workspace: [KEY_A] });
    expect(loaded.investigate!.versions).toEqual({ metric: "kube_pod_container_info", cluster: "cluster", image: "image" });
  });

  it("refuses a missing or short key", () => {
    expect(() => load(YAML, { WS_KEY: "" })).toThrow();
    expect(() => load(YAML, { WS_KEY: "short" })).toThrow("32");
  });

  it("refuses a key that is a cluster reader's or a connector's", () => {
    const readers = `${YAML}\nclusterReaders: { clusters: { cluster-a: { keyFromEnv: WS_KEY } } }`;
    const connectors = `${YAML}\nconnectors: { site1: { keyFromEnv: WS_KEY } }`;
    expect(() => load(readers)).toThrow("also");
    expect(() => load(connectors)).toThrow("also");
  });

  it("keeps the relay port apart from slack and o2 with the workspace alone", () => {
    expect(() => load(YAML.replace("peerRelay: { pullWaitSec: 1 }", "peerRelay: { pullWaitSec: 1, port: 3000 }"), { SLACK_PORT: "3000" })).toThrow("must differ");
    const withSlack = (port: number) => YAML.replace("peerRelay: { pullWaitSec: 1 }", `peerRelay: { pullWaitSec: 1, port: ${port} }`) + `\nslack: { port: ${port} }\n`;
    expect(() => load(withSlack(3002))).toThrow("must differ from slack.port");
  });

  const withRepo = (body: string) => `
peerRelay: { pullWaitSec: 1 }
triage: { channels: [C0000000A] }
investigate:
  keyFromEnv: WS_KEY
  repos:
    payment-api:
      description: Payments API
      link: https://gitlab.example.com/payments/payment-api
      channels: [C0000000A]
      ${body}
`;

  it("refuses a repository pinned by both images and at, or by neither", () => {
    expect(() => load(withRepo("images: [registry.example.com/payment-api]\n      at: alert"))).toThrow();
    expect(() => load(withRepo(""))).toThrow(/neither/);
  });

  it("refuses tag without images, without exactly one {version}, paths without at, and a bad path", () => {
    expect(() => load(withRepo("at: alert\n      tag: release-{version}"))).toThrow(/tag needs images/);
    expect(() => load(withRepo("images: [registry.example.com/payment-api]\n      tag: release"))).toThrow(/\{version\}/);
    expect(() => load(withRepo("images: [registry.example.com/payment-api]\n      tag: '{version}-{version}'"))).toThrow(/\{version\}/);
    expect(() => load(withRepo("images: [registry.example.com/payment-api]\n      paths: { payments-prod: [clusters/x] }"))).toThrow(/paths needs at/);
    expect(() => load(withRepo("at: alert\n      paths: { payments-prod: [/absolute] }"))).toThrow();
  });

  it("refuses an image with a tag or digest, an image in two repositories, a channel outside triage, a non-https link, and the code graph", () => {
    expect(() => load(withRepo("images: [registry.example.com/payment-api:1.2.3]"))).toThrow(/tag/);
    expect(() => load(withRepo("images: [registry.example.com/payment-api@sha256:abc]"))).toThrow(/digest/);
    const two =
      withRepo("images: [registry.example.com/payment-api]") +
      `
    other:
      description: Other
      link: https://gitlab.example.com/payments/other
      channels: [C0000000A]
      images: [registry.example.com/payment-api]
`;
    expect(() => load(two)).toThrow(/also in repository payment-api/);
    expect(() => load(withRepo("images: [registry.example.com/payment-api]").replace("channels: [C0000000A]", "channels: [C0000000B]"))).toThrow(/not one of triage.channels/);
    expect(() => load(withRepo("images: [registry.example.com/payment-api]").replace("https://gitlab.example.com", "http://gitlab.example.com"))).toThrow();
    expect(() => load(YAML.replace("keyFromEnv: WS_KEY", "keyFromEnv: WS_KEY\n  graph: { enabled: true }"))).toThrow();
    expect(() => load(withRepo("at: push"))).toThrow();
  });

  it("refuses a link with a user or a password in it", () => {
    for (const who of ["someone", "someone:word", ":word"])
      expect(() => load(YAML.replace("https://gitlab.example.com/payments/payment-api", `https://${who}@gitlab.example.com/payments/payment-api`)), who).toThrow("no user or password in a link");
  });

  it("takes the next key for rotation", () => {
    const rotated = load(YAML.replace("keyFromEnv: WS_KEY", "keyFromEnv: WS_KEY\n  nextKeyFromEnv: WS_KEY_NEXT"), { WS_KEY_NEXT: KEY_B });
    expect(rotated.secrets.investigateKeys).toEqual({ workspace: [KEY_A, KEY_B] });
  });
});
