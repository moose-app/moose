import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { refusal } from "../src/action-executor/checks.js";
import { executorEnv, runExecutor } from "../src/action-executor/executor.js";
import { createKube } from "../src/action-executor/kube.js";
import { CHANGED, NO_VERSION, paramsHash, UNRECORDED, type ClaimedAction } from "../src/action-executor/protocol.js";
import { RESTARTED_AT, templateVersion } from "../src/action-executor/restart.js";
import { createActionQueue } from "../src/entries/action-queue.js";
import { createPortServer } from "../src/entries/http.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const allow = { cluster: "a", actions: ["restart_deployment"], namespaces: ["pay", "moose", "neotags", "ingress-nginx"], protectedNamespaces: ["chat"] };

function action(over: Partial<ClaimedAction> = {}): ClaimedAction {
  const a = {
    id: "11111111-1111-4111-8111-111111111111",
    type: "restart_deployment",
    cluster: "a",
    namespace: "pay",
    name: "api",
    approver: "U1",
    approvedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...over,
  };
  return { ...a, paramsHash: over.paramsHash ?? paramsHash(a) };
}

describe("what the executor refuses", () => {
  it.each([
    ["another cluster's action", action({ cluster: "b" }), "not this one"],
    ["changed parameters", action({ paramsHash: action().paramsHash, name: "other" }), "not the ones approved"],
    ["an action it does not list", action({ type: "delete_namespace" }), "not allowed"],
    ["a namespace it does not list", action({ namespace: "web" }), "namespace is not allowed"],
    ["Moose, even if listed", action({ namespace: "moose" }), "protected"],
    ["the old namespace name, even if listed", action({ namespace: "neotags" }), "protected"],
    ["an ingress gateway, even if listed", action({ namespace: "ingress-nginx" }), "protected"],
    ["OpenObserve by name", action({ name: "openobserve-router" }), "protected"],
    ["a gateway by name", action({ name: "traefik" }), "protected"],
    ["an expired approval", action({ expiresAt: new Date(0).toISOString() }), "expired"],
    ["a path in a name", action({ name: "a/../b" }), "not a namespace and Deployment name"],
  ])("%s", (_what, a, why) => {
    expect(refusal(a, allow)).toContain(why);
  });

  it("lets the approved one through", () => expect(refusal(action(), allow)).toBeUndefined());

  it("reads its environment strictly", () => {
    const env = { MOOSE_URL: "https://m.example.com", MOOSE_EXECUTOR_KEY: "k", EXECUTOR_CLUSTER: "a", EXECUTOR_ACTIONS: "restart_deployment", EXECUTOR_NAMESPACES: "pay", POD_NAMESPACE: "ops" };
    expect(executorEnv(env)).toMatchObject({ namespaces: ["pay"], protectedNamespaces: ["ops"], rolloutMs: 300_000 });
    for (const bad of [{ MOOSE_URL: "http://m.example.com" }, { EXECUTOR_ACTIONS: "exec" }, { EXECUTOR_NAMESPACES: "*" }, { EXECUTOR_NAMESPACES: "" }, { EXECUTOR_ROLLOUT_SECONDS: "601" }]) {
      expect(executorEnv({ ...env, ...bad }), JSON.stringify(bad)).toEqual(expect.any(String));
    }
  });
});

it("loads nothing of the bot: no model, no config, no child process", () => {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, spec] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+"([^"]+)"/gm)) {
      if (spec!.startsWith(".")) walk(join(file, "..", spec!.replace(/\.js$/, ".ts")));
      else seen.add(spec!);
    }
  };
  walk("src/action-executor/executor.ts");
  expect([...seen].filter((s) => !s.startsWith("src/action-executor/")).sort()).toEqual([
    "node:crypto",
    "node:fs/promises",
    "node:http",
    "node:https",
    "node:timers/promises",
    "pino",
    "src/cluster-reader/kube.ts",
    "zod",
  ]);
});

type Handler = (req: IncomingMessage, body: any, res: ServerResponse) => void;
const servers: { close(): void }[] = [];
afterEach(() => servers.splice(0).forEach((s) => s.close()));

async function listen(handler: Handler): Promise<string> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => handler(req, body ? JSON.parse(body) : undefined, res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push({ close: () => (server.closeAllConnections(), server.close()) });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const json = (res: ServerResponse, body: unknown, status = 200) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

const noVersions = (req: IncomingMessage, res: ServerResponse) => req.url!.startsWith("/executors/v1/versions") && (json(res, {}, 404), true);

const done = (generation: number) => ({ observedGeneration: generation, replicas: 2, updatedReplicas: 2, availableReplicas: 2 });

/** Runs the executor on one claimed action against a fake API server; `patch` and `get` override its answers. */
async function execute(o: { action?: ClaimedAction; deployment?: object; patch?: Handler; get?: Handler; after?: object; results?: number[] } = {}) {
  const calls: { method: string; path: string; type: string | undefined; body: any }[] = [];
  let patched = false;
  const kube = await listen((req, body, res) => {
    calls.push({ method: req.method!, path: req.url!, type: req.headers["content-type"], body });
    if (req.method === "PATCH") {
      patched = true;
      return o.patch ? o.patch(req, body, res) : json(res, { metadata: { generation: 2 }, spec: { replicas: 2 }, status: done(1) });
    }
    if (o.get) return o.get(req, body, res);
    json(
      res,
      patched ? (o.after ?? { metadata: { generation: 2 }, spec: { replicas: 2 }, status: done(2) }) : (o.deployment ?? { metadata: { generation: 1 }, spec: { replicas: 2 }, status: done(1) }),
    );
  });
  const reports: { outcome: string; detail?: string }[] = [];
  let claims = 0;
  const stop = new AbortController();
  const answers = [...(o.results ?? [])];
  const moose = await listen((req, body, res) => {
    if (noVersions(req, res)) return;
    // Handed out twice: the executor must not run it twice.
    if (req.url === "/executors/v1/claim") return json(res, { action: ++claims <= 2 ? (o.action ?? action()) : null });
    const status = answers.shift();
    if (status) return void res.writeHead(status, { "retry-after": "1" }).end();
    reports.push(body);
    if (reports.length === 2) stop.abort();
    json(res, {});
  });
  const tokenFile = join(await mkdtemp(join(tmpdir(), "exec-")), "token");
  await writeFile(tokenFile, "sa-token\n");
  const run = runExecutor({ ...allow, url: moose, key: "k", kube: createKube({ server: kube, tokenFile }), rolloutMs: 300, rolloutPollMs: 20, pollMs: 20, log: quiet, signal: stop.signal });
  await vi.waitFor(() => expect(reports).toHaveLength(2), { timeout: 8000 });
  await run;
  // Run or refused, the second time never reaches the cluster.
  expect(reports[1]!.outcome).toBe("failed");
  return { result: reports[0]!, calls, writes: calls.filter((c) => c.method !== "GET") };
}

describe("the executor against a fake API server", () => {
  it("restarts once, as rollout restart does, and waits for the rollout", async () => {
    const { result, calls, writes } = await execute();
    expect(result).toEqual({ outcome: "succeeded", detail: "rollout complete" });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ method: "PATCH", path: "/apis/apps/v1/namespaces/pay/deployments/api", type: "application/merge-patch+json" });
    expect(Object.keys(writes[0]!.body.spec.template.metadata.annotations)).toEqual([RESTARTED_AT]);
    expect(calls.every((c) => c.path === "/apis/apps/v1/namespaces/pay/deployments/api")).toBe(true);
  });

  it.each([
    ["paused", { spec: { paused: true } }],
    ["scaled to zero", { spec: { replicas: 0 } }],
    ["being deleted", { metadata: { deletionTimestamp: "2026-01-01T00:00:00Z" } }],
    ["restarted after this was approved", { spec: { template: { metadata: { annotations: { [RESTARTED_AT]: new Date(Date.now() + 1000).toISOString() } } } } }],
    ["protected", { metadata: { labels: { "app.kubernetes.io/name": "moose" } } }],
  ])("changes nothing on a Deployment that is %s", async (why, deployment) => {
    const { result, writes } = await execute({ deployment });
    expect(result).toMatchObject({ outcome: "failed", detail: expect.stringContaining(why) });
    expect(writes).toEqual([]);
  });

  const template = (image: string, annotations?: Record<string, string>) => ({
    metadata: { labels: { app: "api" }, ...(annotations && { annotations }) },
    spec: { containers: [{ name: "api", image }] },
  });

  it("tells a version from a scale and a restart", () => {
    const at = (spec: object, generation = 1) => templateVersion({ metadata: { generation }, spec });
    const one = at({ replicas: 2, template: template("api:1") });
    expect(at({ replicas: 5, template: template("api:1", { [RESTARTED_AT]: "2026-01-01T00:00:00Z" }) }, 9)).toBe(one);
    expect(at({ template: { spec: template("api:1").spec, metadata: template("api:1", {}).metadata } })).toBe(one);
    expect(at({ template: template("api:2") })).not.toBe(one);
    expect(at({ template: template("api:1", { config: "2" }) })).not.toBe(one);
  });

  it("restarts the proposed version, and changes nothing on another", async () => {
    const deployment = { metadata: { generation: 1 }, spec: { replicas: 2, template: template("api:2") }, status: done(1) };
    const same = await execute({ action: action({ version: templateVersion(deployment) }), deployment });
    expect(same.writes).toHaveLength(1);
    const other = await execute({ action: action({ version: templateVersion({ spec: { template: template("api:1") } }) }), deployment });
    expect(other.result).toEqual({ outcome: "failed", detail: expect.stringContaining(CHANGED) });
    expect(other.writes).toEqual([]);
  });

  it("names the real reason for an action without a version, and restarts nothing", async () => {
    const unrecorded = (over: Partial<ClaimedAction> = {}) => action({ version: NO_VERSION, ...over });
    const refused = await execute({ action: unrecorded({ namespace: "web" }) });
    expect(refused.result).toEqual({ outcome: "failed", detail: "refused by the executor: that namespace is not allowed here" });
    expect(refused.calls).toEqual([]);
    const missing = await execute({ action: unrecorded(), get: (_r, _b, res) => json(res, { message: 'deployments.apps "api" not found' }, 404) });
    expect(missing.result).toMatchObject({ outcome: "failed", detail: expect.stringContaining("not found") });
    const fine = await execute({ action: unrecorded() });
    expect(fine.result).toEqual({ outcome: "failed", detail: expect.stringContaining(UNRECORDED) });
    expect([...missing.writes, ...fine.writes]).toEqual([]);
  });

  it("warns of a version Moose does not take, and once of a target it will not read", async () => {
    const warned: [Record<string, unknown>, string][] = [];
    const kube = await listen((_req, _body, res) => json(res, {}));
    const id = (n: number) => `22222222-2222-4222-8222-22222222222${n}`;
    let asks = 0;
    const stop = new AbortController();
    const moose = await listen((req, _body, res) => {
      if (req.url === "/executors/v1/claim") return json(res, { action: null });
      if (req.url === "/executors/v1/versions") {
        if (++asks === 3) stop.abort();
        return json(res, {
          inspect: [
            { id: id(1), namespace: "web", name: "a" },
            { id: id(2), namespace: "pay", name: "b" },
            { id: id(3), namespace: "pay", name: "c" },
          ],
        });
      }
      json(res, {}, req.url!.endsWith("2") ? 400 : 404);
    });
    const tokenFile = join(await mkdtemp(join(tmpdir(), "exec-")), "token");
    await writeFile(tokenFile, "sa-token");
    const log = { ...quiet, warn: (o: unknown, m?: string) => void warned.push([o as Record<string, unknown>, m!]) };
    await runExecutor({ ...allow, url: moose, key: "k", kube: createKube({ server: kube, tokenFile }), rolloutMs: 300, pollMs: 20, log: log as never, signal: stop.signal });
    expect(warned.filter(([, m]) => m.includes("refused"))).toEqual([[expect.objectContaining({ id: id(1), reason: "that namespace is not allowed here" }), expect.any(String)]]);
    const untaken = warned.filter(([, m]) => m.includes("not taken"));
    expect(untaken.length).toBeGreaterThan(0);
    expect(untaken.every(([o]) => o.id === id(2) && o.status === 400)).toBe(true);
  });

  it("records a proposal's version while a rollout is under watch, and reads nothing it would not restart", async () => {
    const deployment = { spec: { replicas: 2, template: template("api:1") } };
    const read: string[] = [];
    // The claimed action's rollout never finishes.
    const kube = await listen((req, _body, res) => {
      read.push(req.url!);
      json(res, { ...deployment, metadata: { generation: 2 }, status: { observedGeneration: 1 } });
    });
    const recorded: [string, unknown][] = [];
    const claims: unknown[] = [];
    let asked = false;
    const stop = new AbortController();
    const moose = await listen((req, body, res) => {
      if (req.url === "/executors/v1/claim") {
        claims.push(body);
        return json(res, { action: claims.length === 1 ? action() : null });
      }
      if (req.url === "/executors/v1/versions") {
        // Asked once the rollout is under watch.
        const due = !asked && read.length >= 3;
        asked ||= due;
        const t = { id: "22222222-2222-4222-8222-222222222222", namespace: "pay", name: "worker" };
        return json(res, { inspect: due ? [{ ...t, namespace: "web" }, t] : [] });
      }
      if (req.url!.startsWith("/executors/v1/versions/")) recorded.push([req.url!, body]);
      json(res, {});
    });
    const tokenFile = join(await mkdtemp(join(tmpdir(), "exec-")), "token");
    await writeFile(tokenFile, "sa-token");
    const run = runExecutor({ ...allow, url: moose, key: "k", kube: createKube({ server: kube, tokenFile }), rolloutMs: 60_000, rolloutPollMs: 20, pollMs: 20, log: quiet, signal: stop.signal });
    await vi.waitFor(() => expect(recorded).toHaveLength(1), { timeout: 5000 });
    stop.abort();
    await run;
    expect(recorded).toEqual([["/executors/v1/versions/22222222-2222-4222-8222-222222222222", { version: templateVersion(deployment) }]]);
    expect(claims).toEqual([{ checksVersion: true }]);
    expect(read.filter((u) => u.includes("/web/"))).toEqual([]);
  });

  it("sends nothing to the cluster for an action it refuses", async () => {
    const { result, calls } = await execute({ action: action({ cluster: "b" }) });
    expect(result).toMatchObject({ outcome: "failed" });
    expect(calls).toEqual([]);
  });

  it("reports unknown when the connection is lost mid-write, and does not write again", async () => {
    const { result, writes } = await execute({ patch: (req) => void req.socket.destroy() });
    expect(result).toMatchObject({ outcome: "unknown", detail: expect.stringContaining("may or may not") });
    expect(writes).toHaveLength(1);
  });

  it("reports failed for a refusal and an unfinished rollout, unknown for a server error", async () => {
    expect((await execute({ patch: (_r, _b, res) => json(res, { message: "forbidden" }, 403) })).result).toMatchObject({ outcome: "failed", detail: expect.stringContaining("forbidden") });
    expect((await execute({ patch: (_r, _b, res) => json(res, {}, 500) })).result.outcome).toBe("unknown");
    // Seen unfinished when the time is up.
    expect((await execute({ after: { spec: { replicas: 2 }, status: { observedGeneration: 2, replicas: 3, updatedReplicas: 1 } } })).result).toMatchObject({
      outcome: "failed",
      detail: expect.stringMatching(/^restarted, but the rollout did not finish/),
    });
    const stuck = { status: { observedGeneration: 2, conditions: [{ type: "Progressing", status: "False", reason: "ProgressDeadlineExceeded" }] } };
    expect((await execute({ after: stuck })).result.outcome).toBe("failed");
  });

  it("sends a result again until Moose takes it, without running again", async () => {
    const { result, writes } = await execute({ results: [503, 429, 401] });
    expect(result.outcome).toBe("succeeded");
    expect(writes).toHaveLength(1);
  }, 15_000);

  it.each([400, 404])("gives a result up on %s", async (status) => {
    let claims = 0;
    let posts = 0;
    const stop = new AbortController();
    const moose = await listen((req, _body, res) => {
      if (noVersions(req, res)) return;
      if (req.url === "/executors/v1/claim") {
        if (++claims > 1) stop.abort();
        return json(res, { action: claims === 1 ? action({ cluster: "b" }) : null });
      }
      posts++;
      json(res, {}, status);
    });
    await runExecutor({ ...allow, url: moose, key: "k", kube: createKube({ server: moose, tokenFile: "unused" }), rolloutMs: 300, pollMs: 20, log: quiet, signal: stop.signal });
    expect(posts).toBe(1);
  });

  it("changes nothing for an action claimed while it was stopping", async () => {
    const stop = new AbortController();
    const reports: unknown[] = [];
    const calls: string[] = [];
    const moose = await listen((req, body, res) => {
      if (noVersions(req, res)) return;
      if (req.url === "/executors/v1/claim") {
        stop.abort();
        return json(res, { action: action() });
      }
      if (!req.url!.startsWith("/executors/")) calls.push(req.url!);
      else reports.push(body);
      json(res, {});
    });
    await runExecutor({ ...allow, url: moose, key: "k", kube: createKube({ server: moose, tokenFile: "unused" }), rolloutMs: 300, log: quiet, signal: stop.signal });
    expect(reports).toEqual([{ outcome: "failed", detail: "nothing was changed: the executor is stopping" }]);
    expect(calls).toEqual([]);
  });
});

describe("the action queue", () => {
  const keys = { a: ["a".repeat(32)], b: ["b".repeat(32)] };
  async function queue(over: { claim?: () => Promise<undefined>; draining?: boolean; log?: typeof quiet } = {}) {
    const claim = vi.fn(over.claim ?? (async () => undefined));
    const finish = vi.fn(async (_id: string, executor: string) => executor === "executor:a");
    const inspect = vi.fn(async (_cluster: string) => []);
    const recordVersion = vi.fn(async (_id: string, cluster: string) => cluster === "a");
    const port = createPortServer({
      routes: { "/executors/v1/": createActionQueue({ keys, actions: { claim, finish, inspect, recordVersion }, isDraining: () => !!over.draining, log: over.log ?? quiet }).route },
      log: quiet,
      name: "relay",
    });
    await port.listen(0, "127.0.0.1");
    servers.push({ close: () => void port.close(0) });
    const url = `http://127.0.0.1:${(port.server.address() as AddressInfo).port}/executors/v1`;
    const post = (path: string, key: string | undefined, body: unknown = {}) =>
      fetch(url + path, { method: "POST", headers: { ...(key && { authorization: `Bearer ${key}` }) }, body: JSON.stringify(body) });
    return { claim, finish, inspect, recordVersion, post };
  }
  const result = `/results/${action().id}`;

  it("binds the cluster to the key: no request names one", async () => {
    const { claim, finish, post } = await queue();
    expect((await post("/claim", undefined)).status).toBe(401);
    expect((await post("/claim", "c".repeat(32))).status).toBe(401);
    expect(await (await post("/claim", keys.b[0], { cluster: "a" })).json()).toEqual({ action: null });
    // No body: an executor from before versions.
    expect(claim.mock.calls).toEqual([["b", "executor:b", { checksVersion: false }]]);
    expect((await post(result, keys.b[0], { outcome: "succeeded" })).status).toBe(404);
    expect((await post(result, keys.a[0], { outcome: "succeeded" })).status).toBe(200);
    expect((await post(result, keys.a[0], { outcome: "done" })).status).toBe(400);
    expect(finish).toHaveBeenCalledTimes(2);
  });

  it("takes versions for the key's cluster only, and tells who checks them", async () => {
    const { claim, inspect, recordVersion, post } = await queue();
    await post("/claim", keys.a[0], { checksVersion: true });
    expect(claim.mock.calls).toEqual([["a", "executor:a", { checksVersion: true }]]);
    expect((await post("/versions", undefined)).status).toBe(401);
    expect(await (await post("/versions", keys.b[0])).json()).toEqual({ inspect: [] });
    expect(inspect.mock.calls).toEqual([["b"]]);
    const path = `/versions/${action().id}`;
    expect((await post(path, keys.a[0], { version: "x" })).status).toBe(400);
    expect((await post(path, keys.b[0], { version: "0".repeat(64) })).status).toBe(404);
    expect((await post(path, keys.a[0], { version: "0".repeat(64) })).status).toBe(200);
    expect(recordVersion.mock.calls.at(-1)).toEqual([action().id, "a", "executor:a", "0".repeat(64)]);
  });

  it("hands out nothing when the claim fails or it is shutting down", async () => {
    const failing = await queue({ claim: () => Promise.reject(new Error("write controls unreadable")) });
    const res = await failing.post("/claim", keys.a[0]);
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("unreadable");
    const error = vi.fn();
    const draining = await queue({ draining: true, log: { ...quiet, error } });
    expect((await draining.post("/claim", keys.a[0])).status).toBe(503);
    expect(draining.claim).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});
