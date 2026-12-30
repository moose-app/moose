import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { Logger } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryArtifactStore } from "../src/artifacts/memory.js";
import { createPortServer, type PortServer } from "../src/entries/http.js";
import { createPeerRelay, type PeerRelayOptions } from "../src/entries/peer-relay.js";
import { MAX_EVENTS, MemoryPeerTaskStore, PeerStoreUnavailable } from "../src/peers/store.js";
import type { Jwk } from "../src/jwt.js";
import type { PeerEvent, PeerTaskStore, TaskEnvelope } from "../src/peers/types.js";

const NET_KEY = "n".repeat(36);
const NET_NEXT_KEY = "m".repeat(36);
const OTHER_KEY = "o".repeat(36);
const POD = "pod-a";
const NET_AUTH = { authorization: `Bearer ${NET_KEY}` };
const OTHER_AUTH = { authorization: `Bearer ${OTHER_KEY}` };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([1, 2, 3])]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from([4, 5, 6])]);
const JWK: Jwk = { kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo", kid: "k1", alg: "EdDSA", use: "sig" };

const log = { info: () => {}, warn: () => {}, error: () => {} } as unknown as Pick<Logger, "info" | "warn" | "error">;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

interface Served {
  url: string;
  store: PeerTaskStore;
  files: MemoryArtifactStore | undefined;
  setDraining: (v: boolean) => void;
  server: PortServer;
}

let servers: PortServer[] = [];
afterEach(async () => {
  for (const s of servers) s.stopAccepting();
  await Promise.all(servers.map((s) => s.close(0)));
  servers = [];
});

async function serve(
  o: {
    files?: boolean;
    pullWaitSec?: number;
    sleep?: (ms: number) => Promise<void>;
    storeWrap?: (s: PeerTaskStore) => PeerTaskStore;
  } = {},
): Promise<Served> {
  const base = new MemoryPeerTaskStore();
  const store = o.storeWrap ? o.storeWrap(base) : base;
  const files = o.files ? new MemoryArtifactStore() : undefined;
  let draining = false;
  const opts: PeerRelayOptions = {
    peers: {
      net: { keys: [NET_KEY, NET_NEXT_KEY], skills: ["qa", "path", "topology", "versions"] },
      other: { keys: [OTHER_KEY], skills: ["qa"] },
    },
    store,
    ...(files && { files }),
    jwks: () => ({ keys: [JWK] }),
    issuer: "moose",
    pullWaitSec: o.pullWaitSec ?? 1,
    isDraining: () => draining,
    pod: POD,
    log,
    ...(o.sleep && { sleep: o.sleep }),
  };
  const relay = createPeerRelay(opts);
  const server = createPortServer({ routes: { "/peers/v1/": relay.route }, log, name: "peer relay", drainAnswers503: false });
  servers.push(server);
  await server.listen(0, "127.0.0.1");
  const url = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
  return { url, store, files, setDraining: (v) => (draining = v), server };
}

interface Res {
  status: number;
  headers: Headers;
  body: unknown;
  text: string;
}

async function readRes(r: Response): Promise<Res> {
  const text = await r.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: r.status, headers: r.headers, body, text };
}

function gateSleep() {
  let auto = false;
  const waiters: (() => void)[] = [];
  const waits: number[] = [];
  const arrivals: (() => void)[] = [];
  let waiting = 0;
  const sleep = (ms: number): Promise<void> => {
    waits.push(ms);
    waiting++;
    for (const resolve of arrivals.splice(0)) resolve();
    if (auto) {
      waiting--;
      return Promise.resolve();
    }
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    waiters.push(() => {
      waiting--;
      resolve();
    });
    return promise;
  };
  return {
    sleep,
    waits,
    pending: () => waiting,
    /** Resolves once at least `n` pulls are parked on a poll tick. */
    parked: async (n = 1) => {
      while (waiting < n) {
        let resolve!: () => void;
        const promise = new Promise<void>((r) => (resolve = r));
        arrivals.push(resolve);
        await promise;
      }
    },
    releaseOne: () => waiters.shift()?.(),
    releaseAll: () => {
      auto = true;
      for (const release of waiters.splice(0)) release();
    },
  };
}

const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

interface Detail {
  code: string;
  message: string;
  lastSeq?: number;
}

function detail(r: Res): Detail {
  const d = obj(obj(r.body).detail);
  return { code: typeof d.code === "string" ? d.code : "", message: typeof d.message === "string" ? d.message : "", ...(typeof d.lastSeq === "number" && { lastSeq: d.lastSeq }) };
}

const post = async (url: string, path: string, body: unknown, headers: Record<string, string> = NET_AUTH): Promise<Res> =>
  readRes(await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));

const get = async (url: string, path: string, headers: Record<string, string> = {}): Promise<Res> => readRes(await fetch(`${url}${path}`, { headers }));

const skill = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  kind: name === "qa" ? "ask" : "path",
  readOnly: true,
  deadlineSec: 120,
  ...extra,
});

function helloBody(overrides: Record<string, unknown> = {}) {
  return {
    agent: { name: "team-agent", version: "1.2.3" },
    card: {
      name: "net",
      version: "1.2.3",
      description: "Network helper",
      skills: [skill("qa"), skill("path"), skill("extra")],
    },
    slots: { path: 2, ask: 1 },
    ...overrides,
  };
}

const task = (peer: string, taskId: string, kind = "path") => ({
  taskId,
  peer,
  kind,
  skill: kind === "ask" ? "qa" : "path",
  contextId: `ctx-${taskId}`,
  message: {
    kind: "message" as const,
    role: "user" as const,
    messageId: `m-${taskId}`,
    contextId: `ctx-${taskId}`,
    taskId,
    parts: [{ kind: "text" as const, text: "why is it down?" }],
  },
  requester: { source: "triage" as const, lang: "en" as const, token: "requester-jwt" },
  deadlineMs: 60_000,
  queueWaitMs: 10_000,
  mode: "wait" as const,
});

async function queueTask(store: PeerTaskStore, peer: string, taskId: string, kind = "path") {
  await store.seen(peer, "seed-pod");
  const r = await store.submit(task(peer, taskId, kind), { maxQueued: 20 });
  expect(r.ok).toBe(true);
}

async function leasedTask(store: PeerTaskStore, peer: string, taskId: string, kind = "path"): Promise<TaskEnvelope> {
  await queueTask(store, peer, taskId, kind);
  const tasks = await store.lease(peer, { [kind]: 1 });
  expect(tasks).toHaveLength(1);
  return tasks[0]!;
}

describe("peer relay: auth and JWKS", () => {
  it("rejects a missing or wrong key on every endpoint except JWKS, with the relay error shape", async () => {
    const { url } = await serve();
    const badAuth: Record<string, string>[] = [{}, { authorization: "Bearer wrong" }, { authorization: NET_KEY }, { authorization: `Basic ${NET_KEY}` }];
    for (const headers of badAuth) {
      for (const [method, path, body] of [
        ["POST", "/peers/v1/hello", helloBody()],
        ["POST", "/peers/v1/pull", { slots: {} }],
        ["POST", "/peers/v1/tasks/t-1/events", { seq: 1, leaseId: "l", kind: "accepted", payload: { queuePosition: 0 } }],
        ["POST", "/peers/v1/tasks/t-1/heartbeat", { leaseId: "l" }],
        ["POST", "/peers/v1/tasks/t-1/files", undefined],
      ] as const) {
        const r =
          path.endsWith("/files")
            ? await readRes(await fetch(`${url}${path}`, { method, headers }))
            : await post(url, path, body, headers as Record<string, string>);
        expect(r.status, `${method} ${path} ${JSON.stringify(headers)}`).toBe(401);
        expect(r.body).toEqual({ detail: { code: "unauthorized", message: expect.any(String) } });
        expect(detail(r).code).toBe("unauthorized");
      }
    }
  });

  it("accepts the current and next key and treats Bearer case-insensitively", async () => {
    const { url } = await serve();
    expect((await post(url, "/peers/v1/hello", helloBody(), NET_AUTH)).status).toBe(200);
    expect((await post(url, "/peers/v1/hello", helloBody(), { authorization: `bearer  ${NET_NEXT_KEY}` })).status).toBe(200);
    expect((await post(url, "/peers/v1/hello", helloBody(), OTHER_AUTH)).status).toBe(200);
  });

  it("serves JWKS without auth, with a 5 minute cache header", async () => {
    const { url } = await serve();
    const r = await get(url, "/peers/v1/jwks.json");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ keys: [JWK] });
    expect(r.headers.get("cache-control")).toBe("max-age=300");
    const wrongMethod = await post(url, "/peers/v1/jwks.json", {});
    expect(wrongMethod.status).toBe(405);
    expect(detail(wrongMethod).code).toBe("method_not_allowed");
  });

  it("closes the connection on an error sent before the request body is read", async () => {
    const { url } = await serve();
    const r = await readRes(
      await fetch(`${url}/peers/v1/hello`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(helloBody()) }),
    );
    expect(r.status).toBe(401);
    expect(r.headers.get("connection")).toBe("close");
  });

  it("answers unknown paths and wrong methods in the relay shape", async () => {
    const { url } = await serve();
    const missing = await get(url, "/peers/v1/nope", NET_AUTH);
    expect(missing.status).toBe(404);
    expect(detail(missing).code).toBe("not_found");
    const method = await get(url, "/peers/v1/hello", NET_AUTH);
    expect(method.status).toBe(405);
    expect(detail(method).code).toBe("method_not_allowed");
  });
});

describe("peer relay: hello", () => {
  it("stores the card and answers the hello response with the registry intersection", async () => {
    const { url, store } = await serve();
    const r = await post(url, "/peers/v1/hello", helloBody());
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      peer: "net",
      issuer: "moose",
      skills: ["qa", "path"],
      pullWaitSec: 1,
      leaseSec: 30,
      runningLeaseSec: 90,
      heartbeatSec: 15,
      maxEventBytes: 262144,
      maxFileBytes: 5242880,
      jwksPath: "/peers/v1/jwks.json",
    });
    const stored = await store.card("net");
    expect(stored?.agent).toEqual({ name: "team-agent", version: "1.2.3" });
    expect(stored?.slots).toEqual({ path: 2, ask: 1 });
    expect(stored?.card.skills.map((s) => s.name)).toEqual(["qa", "path", "extra"]);
    expect(stored?.at).toEqual(expect.any(Number));
  });

  it("rejects a non read-only skill, bad names and a schema ajv cannot compile with 400 bad_card", async () => {
    const { url } = await serve();
    const cases: [string, unknown][] = [
      ["readOnly false", helloBody({ card: { name: "net", version: "1", skills: [skill("qa", { readOnly: false })] } })],
      ["readOnly missing", helloBody({ card: { name: "net", version: "1", skills: [skill("qa", { readOnly: undefined })] } })],
      ["skill name", helloBody({ card: { name: "net", version: "1", skills: [skill("BadName")] } })],
      ["skill kind", helloBody({ card: { name: "net", version: "1", skills: [skill("qa", { kind: "Bad Kind" })] } })],
      ["card name", helloBody({ card: { name: "BadNet", version: "1", skills: [skill("qa")] } })],
      ["duplicate skills", helloBody({ card: { name: "net", version: "1", skills: [skill("qa"), skill("qa")] } })],
      ["uncompilable schema", helloBody({ card: { name: "net", version: "1", skills: [skill("qa", { params: { type: 123 } })] } })],
      ["params not object", helloBody({ card: { name: "net", version: "1", skills: [skill("qa", { params: "x" })] } })],
      ["bad artifact kind", helloBody({ card: { name: "net", version: "1", skills: [skill("qa", { artifacts: ["video"] })] } })],
      ["non-integer deadlineSec", helloBody({ card: { name: "net", version: "1", skills: [skill("qa", { deadlineSec: 1.5 })] } })],
      ["slots over 16", helloBody({ slots: { path: 17 } })],
      ["missing agent", helloBody({ agent: undefined })],
      ["non-object body", []],
    ];
    for (const [label, body] of cases) {
      const r = await post(url, "/peers/v1/hello", body);
      expect(r.status, label).toBe(400);
      expect(detail(r).code, label).toBe("bad_card");
    }
  });

  it("answers malformed JSON with 400 bad_card", async () => {
    const { url } = await serve();
    const r = await readRes(await fetch(`${url}/peers/v1/hello`, { method: "POST", headers: { "content-type": "application/json", ...NET_AUTH }, body: "{" }));
    expect(r.status).toBe(400);
    expect(detail(r).code).toBe("bad_card");
  });

  it("accepts a documented params schema and rejects a hello over 256 KiB", async () => {
    const { url } = await serve();
    const ok = await post(
      url,
      "/peers/v1/hello",
      helloBody({
        card: {
          name: "net",
          version: "1",
          skills: [
            skill("path", {
              params: {
                type: "object",
                additionalProperties: false,
                required: ["env", "src", "dst"],
                properties: {
                  env: { enum: ["prod"] },
                  src: { type: "string", format: "ipv4" },
                  dst: { type: "string", format: "ipv4" },
                  port: { type: "integer", minimum: 1, maximum: 65535 },
                },
              },
            }),
          ],
        },
      }),
    );
    expect(ok.status).toBe(200);
    const huge = await post(url, "/peers/v1/hello", helloBody({ card: { name: "net", version: "1", description: "x".repeat(300 * 1024), skills: [skill("qa")] } }));
    expect(huge.status).toBe(413);
    expect(detail(huge).code).toBe("too_large");
  });
});

describe("peer relay: pull", () => {
  it("requires hello and validates slots", async () => {
    const { url } = await serve();
    const before = await post(url, "/peers/v1/pull", { slots: { path: 1 } });
    expect(before.status).toBe(409);
    expect(detail(before).code).toBe("hello_required");
    await post(url, "/peers/v1/hello", helloBody());
    for (const body of [{}, { slots: null }, { slots: { path: 17 } }, { slots: { path: -1 } }, { slots: { path: 1.5 } }, { slots: { path: "1" } }]) {
      const r = await post(url, "/peers/v1/pull", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(detail(r).code).toBe("bad_request");
    }
  });

  it("polls every 500 ms and answers an empty list after pullWaitSec", async () => {
    const gate = gateSleep();
    gate.releaseAll();
    const { url, store } = await serve({ pullWaitSec: 1, sleep: gate.sleep });
    await post(url, "/peers/v1/hello", helloBody());
    const r = await post(url, "/peers/v1/pull", { slots: { path: 1 } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ tasks: [] });
    // Two checks (t = 0 and t = 500 ms) with one sleep between them for a 1 s hold.
    expect(gate.waits).toEqual([500]);
    expect(await store.isUp("net")).toBe(true);
  });

  it("returns as soon as a task is leased during the hold", async () => {
    const gate = gateSleep();
    const { url, store } = await serve({ pullWaitSec: 10, sleep: gate.sleep });
    await post(url, "/peers/v1/hello", helloBody());
    const pending = post(url, "/peers/v1/pull", { slots: { path: 1 } });
    await gate.parked(1);
    await queueTask(store, "net", "t-1");
    gate.releaseOne();
    const r = await pending;
    expect(r.status).toBe(200);
    const tasks = obj(r.body).tasks;
    expect(Array.isArray(tasks)).toBe(true);
    const env = (tasks as TaskEnvelope[])[0]!;
    expect(env.taskId).toBe("t-1");
    expect(env.leaseId).toEqual(expect.any(String));
    expect(env.hops).toBe(1);
  });

  it("answers at most two concurrent pulls per peer with 429 too_many_pulls", async () => {
    const gate = gateSleep();
    const { url } = await serve({ pullWaitSec: 10, sleep: gate.sleep });
    await post(url, "/peers/v1/hello", helloBody());
    const a = post(url, "/peers/v1/pull", { slots: {} });
    const b = post(url, "/peers/v1/pull", { slots: {} });
    await gate.parked(2);
    const third = await post(url, "/peers/v1/pull", { slots: {} });
    expect(third.status).toBe(429);
    expect(detail(third).code).toBe("too_many_pulls");
    // Another peer's pulls are counted separately.
    await post(url, "/peers/v1/hello", helloBody(), OTHER_AUTH);
    const other = post(url, "/peers/v1/pull", { slots: {} }, OTHER_AUTH);
    await gate.parked(3);
    gate.releaseAll();
    await Promise.all([a, b, other]);
  });

  it("draining the port 503s only pulls, not events, heartbeats or files", async () => {
    const gate = gateSleep();
    const { url, store, server, setDraining } = await serve({ files: true, pullWaitSec: 10, sleep: gate.sleep });
    const lease = await leasedTask(store, "net", "t-1");
    // Drain before the first request so no pooled keep-alive socket is closed under a fetch (ECONNRESET).
    server.drain();
    setDraining(true);
    const pull = await post(url, "/peers/v1/pull", { slots: {} });
    expect(pull.status).toBe(503);
    expect(detail(pull).code).toBe("shutting_down");
    const acc = await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    expect(acc.status).toBe(200);
    const ev = await post(url, "/peers/v1/tasks/t-1/events", statusEv(lease.leaseId, 2, "working"));
    expect(ev.status).toBe(200);
    const hb = await post(url, "/peers/v1/tasks/t-1/heartbeat", { leaseId: lease.leaseId });
    expect(hb.status).toBe(200);
    const up = await readRes(
      await fetch(filesUrl(url, "t-1"), {
        method: "POST",
        headers: { ...NET_AUTH, "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "d.png" },
        body: new Uint8Array(PNG),
      }),
    );
    expect(up.status).toBe(201);
  });

  it("rejects a pull at once while draining, and ends a held pull on its next tick with Retry-After: 5", async () => {
    const gate = gateSleep();
    const { url, setDraining } = await serve({ pullWaitSec: 10, sleep: gate.sleep });
    await post(url, "/peers/v1/hello", helloBody());
    setDraining(true);
    const immediate = await post(url, "/peers/v1/pull", { slots: {} });
    expect(immediate.status).toBe(503);
    expect(detail(immediate).code).toBe("shutting_down");
    expect(immediate.headers.get("retry-after")).toBe("5");
    setDraining(false);
    const held = post(url, "/peers/v1/pull", { slots: {} });
    await gate.parked(1);
    setDraining(true);
    gate.releaseOne();
    const ended = await held;
    expect(ended.status).toBe(503);
    expect(detail(ended).code).toBe("shutting_down");
    expect(ended.headers.get("retry-after")).toBe("5");
  });

  it("answers 503 store_unavailable with Retry-After: 5 when the store throws PeerStoreUnavailable", async () => {
    const { url } = await serve({
      storeWrap: (s) =>
        new Proxy(s, {
          get(target, prop) {
            if (prop === "lease") return async () => Promise.reject(new PeerStoreUnavailable());
            const value: unknown = Reflect.get(target, prop);
            return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        }),
    });
    await post(url, "/peers/v1/hello", helloBody());
    const r = await post(url, "/peers/v1/pull", { slots: {} });
    expect(r.status).toBe(503);
    expect(detail(r).code).toBe("store_unavailable");
    expect(r.headers.get("retry-after")).toBe("5");
  });
});

const accepted = (leaseId: string, seq = 1) => ({ seq, leaseId, kind: "accepted", payload: { queuePosition: 0 } });
const statusEv = (leaseId: string, seq = 2, message?: string) => ({
  seq,
  leaseId,
  kind: "status",
  payload: { state: "WORKING", ...(message !== undefined && { message }) },
});
const artifactEv = (leaseId: string, seq: number, artifact: unknown) => ({ seq, leaseId, kind: "artifact", payload: { artifact } });
const finalEv = (leaseId: string, seq: number, payload: unknown) => ({ seq, leaseId, kind: "final", payload });

describe("peer relay: events", () => {
  const evUrl = (url: string, taskId: string) => `${url}/peers/v1/tasks/${encodeURIComponent(taskId)}/events`;

  it("accepts events in order, answers duplicates 200 and maps a seq gap to 409 with lastSeq", async () => {
    const { url, store } = await serve();
    const lease = await leasedTask(store, "net", "t-1");
    const r1 = await post(evUrl(url, "t-1"), "", accepted(lease.leaseId, 1));
    expect(r1.status).toBe(200);
    expect(r1.body).toEqual({ lastSeq: 1 });
    const dup = await post(evUrl(url, "t-1"), "", accepted(lease.leaseId, 1));
    expect(dup.status).toBe(200);
    expect(dup.body).toEqual({ lastSeq: 1 });
    const gap = await post(evUrl(url, "t-1"), "", statusEv(lease.leaseId, 3));
    expect(gap.status).toBe(409);
    expect(detail(gap)).toMatchObject({ code: "seq_gap", lastSeq: 1 });
    const ok = await post(evUrl(url, "t-1"), "", statusEv(lease.leaseId, 2, "working"));
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ lastSeq: 2 });
  });

  it("maps lease_superseded 409, task_ended 410 and unknown_task 404", async () => {
    const { url, store } = await serve();
    const lease = await leasedTask(store, "net", "t-1");
    await post(evUrl(url, "t-1"), "", accepted(lease.leaseId, 1));
    const superseded = await post(evUrl(url, "t-1"), "", statusEv("wrong-lease", 2));
    expect(superseded.status).toBe(409);
    expect(detail(superseded).code).toBe("lease_superseded");
    const ended = await post(evUrl(url, "t-1"), "", finalEv(lease.leaseId, 2, { state: "COMPLETED" }));
    expect(ended.status).toBe(200);
    expect(ended.body).toEqual({ lastSeq: 2 });
    const after = await post(evUrl(url, "t-1"), "", finalEv(lease.leaseId, 3, { state: "COMPLETED" }));
    expect(after.status).toBe(410);
    expect(detail(after).code).toBe("task_ended");
    // A duplicate in a terminal state still answers 200: the peer outbox can drain.
    const dupAfterEnd = await post(evUrl(url, "t-1"), "", finalEv(lease.leaseId, 2, { state: "COMPLETED" }));
    expect(dupAfterEnd.status).toBe(200);
    const unknown = await post(evUrl(url, "never"), "", accepted(lease.leaseId, 1));
    expect(unknown.status).toBe(404);
    expect(detail(unknown).code).toBe("unknown_task");
  });

  it("answers 404 for another peer's task and never lets a key touch it", async () => {
    const { url, store } = await serve();
    const lease = await leasedTask(store, "net", "t-net");
    const otherRead = await post(evUrl(url, "t-net"), "", accepted(lease.leaseId, 1), OTHER_AUTH);
    expect(otherRead.status).toBe(404);
    expect(detail(otherRead).code).toBe("unknown_task");
    const otherHb = await post(url, "/peers/v1/tasks/t-net/heartbeat", { leaseId: lease.leaseId }, OTHER_AUTH);
    expect(otherHb.status).toBe(404);
    expect(detail(otherHb).code).toBe("unknown_task");
    const stillLeased = await store.get("net", "t-net");
    expect(stillLeased?.state).toBe("leased");
  });

  it("validates the event shape and caps with 400 bad_event and 413 too_large", async () => {
    const { url, store } = await serve();
    const lease = await leasedTask(store, "net", "t-1");
    await post(evUrl(url, "t-1"), "", accepted(lease.leaseId, 1));
    const bad: unknown[] = [
      [],
      { seq: 0, leaseId: lease.leaseId, kind: "status", payload: { state: "WORKING" } },
      { seq: 2, leaseId: lease.leaseId, kind: "bogus", payload: {} },
      { seq: 2, leaseId: lease.leaseId, kind: "status", payload: { state: "IDLE" } },
      artifactEv(lease.leaseId, 2, { artifactId: "a", name: "video", parts: [{ kind: "text", text: "x" }] }),
      artifactEv(lease.leaseId, 2, { artifactId: "a", name: "image", parts: [{ kind: "file", file: { fileId: "nothex", name: "x.png", mimeType: "image/png" } }] }),
      finalEv(lease.leaseId, 2, { state: "FAILED" }),
      finalEv(lease.leaseId, 2, { state: "FAILED", reason: "x".repeat(501) }),
    ];
    for (const body of bad) {
      const r = await post(evUrl(url, "t-1"), "", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(detail(r).code, JSON.stringify(body)).toBe("bad_event");
    }
    const bigDetail = await post(
      evUrl(url, "t-1"),
      "",
      artifactEv(lease.leaseId, 2, { artifactId: "a", name: "detail", parts: [{ kind: "text", text: "x".repeat(64 * 1024 + 1) }] }),
    );
    expect(bigDetail.status).toBe(413);
    expect(detail(bigDetail).code).toBe("too_large");
    const bigAnswer = await post(
      evUrl(url, "t-1"),
      "",
      artifactEv(lease.leaseId, 2, { artifactId: "a", name: "answer", parts: [{ kind: "text", text: "x".repeat(4001) }] }),
    );
    expect(bigAnswer.status).toBe(413);
    expect(detail(bigAnswer).code).toBe("too_large");
    const badTable = await post(
      evUrl(url, "t-1"),
      "",
      artifactEv(lease.leaseId, 2, { artifactId: "a", name: "table", parts: [{ kind: "data", data: { columns: ["a", "b"], rows: [["a"]] } }] }),
    );
    expect(badTable.status).toBe(400);
    const manyCols = await post(
      evUrl(url, "t-1"),
      "",
      artifactEv(lease.leaseId, 2, {
        artifactId: "a",
        name: "table",
        parts: [{ kind: "data", data: { columns: Array.from({ length: 21 }, (_, i) => `c${i}`), rows: [] } }],
      }),
    );
    expect(manyCols.status).toBe(400);
    const okTable = await post(
      evUrl(url, "t-1"),
      "",
      artifactEv(lease.leaseId, 2, { artifactId: "a", name: "table", parts: [{ kind: "data", data: { columns: ["a"], rows: [["x"]] } }] }),
    );
    expect(okTable.status).toBe(200);
  });

  it("maps the per-task event cap to 413 too_many_events without recording the rejected event", async () => {
    const { url, store } = await serve();
    const lease = await leasedTask(store, "net", "t-1");
    // Fill to the cap through the store, then check the relay's mapping and that seq did not advance.
    for (let seq = 1; seq <= MAX_EVENTS; seq++) {
      const ev: PeerEvent =
        seq === 1
          ? { seq, leaseId: lease.leaseId, kind: "accepted", payload: { queuePosition: 0 } }
          : { seq, leaseId: lease.leaseId, kind: "status", payload: { state: "WORKING" } };
      expect(await store.event("net", "t-1", ev, 0)).toMatchObject({ ok: true, lastSeq: seq });
    }
    const over = await post(evUrl(url, "t-1"), "", statusEv(lease.leaseId, MAX_EVENTS + 1));
    expect(over.status).toBe(413);
    expect(detail(over).code).toBe("too_many_events");
    expect((await store.get("net", "t-1"))?.seq).toBe(MAX_EVENTS);
  });

  it("enforces the 128 KiB total text artifacts cap through the store with 413 too_large", async () => {
    const { url, store } = await serve();
    const lease = await leasedTask(store, "net", "t-1");
    await post(evUrl(url, "t-1"), "", accepted(lease.leaseId, 1));
    let seq = 2;
    for (let i = 0; i < 2; i++) {
      const r = await post(
        evUrl(url, "t-1"),
        "",
        artifactEv(lease.leaseId, seq++, { artifactId: `d${i}`, name: "detail", parts: [{ kind: "text", text: "x".repeat(60 * 1024) }] }),
      );
      expect(r.status).toBe(200);
    }
    const over = await post(
      evUrl(url, "t-1"),
      "",
      artifactEv(lease.leaseId, seq++, { artifactId: "d2", name: "detail", parts: [{ kind: "text", text: "x".repeat(10 * 1024) }] }),
    );
    expect(over.status).toBe(413);
    expect(detail(over).code).toBe("too_large");
  });

  it("refuses an image artifact naming an unknown fileId with 400 bad_event", async () => {
    const { url, store } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(evUrl(url, "t-1"), "", accepted(lease.leaseId, 1));
    const missing = await post(
      evUrl(url, "t-1"),
      "",
      artifactEv(lease.leaseId, 2, {
        artifactId: "img",
        name: "image",
        parts: [{ kind: "file", file: { fileId: "a".repeat(64), name: "x.png", mimeType: "image/png" } }],
      }),
    );
    expect(missing.status).toBe(400);
    expect(detail(missing).code).toBe("bad_event");
  });

  it("refuses an image artifact whose file name has unsafe characters with 400 bad_event", async () => {
    const { url, store } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(evUrl(url, "t-1"), "", accepted(lease.leaseId, 1));
    const bad = await post(
      evUrl(url, "t-1"),
      "",
      artifactEv(lease.leaseId, 2, {
        artifactId: "img",
        name: "image",
        parts: [{ kind: "file", file: { fileId: "a".repeat(64), name: "my diagram.png", mimeType: "image/png" } }],
      }),
    );
    expect(bad.status).toBe(400);
    expect(detail(bad).code).toBe("bad_event");
  });

  it("refuses malformed JSON with bad_event and the body over 256 KiB with 413", async () => {
    const { url, store } = await serve();
    const lease = await leasedTask(store, "net", "t-1");
    await post(evUrl(url, "t-1"), "", accepted(lease.leaseId, 1));
    const broken = await readRes(await fetch(evUrl(url, "t-1"), { method: "POST", headers: { "content-type": "application/json", ...NET_AUTH }, body: "{" }));
    expect(broken.status).toBe(400);
    expect(detail(broken).code).toBe("bad_event");
    const huge = await post(
      evUrl(url, "t-1"),
      "",
      artifactEv(lease.leaseId, 2, { artifactId: "a", name: "detail", parts: [{ kind: "text", text: "x".repeat(260 * 1024) }] }),
    );
    expect(huge.status).toBe(413);
    expect(detail(huge).code).toBe("too_large");
  });
});

const hbPath = (taskId: string) => `/peers/v1/tasks/${encodeURIComponent(taskId)}/heartbeat`;
const filesUrl = (url: string, taskId: string) => `${url}/peers/v1/tasks/${encodeURIComponent(taskId)}/files`;

describe("peer relay: heartbeat", () => {
  it("extends a running lease and reports cancel and deadlineSec", async () => {
    const { url, store } = await serve();
    const lease = await leasedTask(store, "net", "t-1");
    const before = await post(url, hbPath("t-1"), { leaseId: lease.leaseId });
    expect(before.status).toBe(409);
    expect(detail(before).code).toBe("bad_state");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const ok = await post(url, hbPath("t-1"), { leaseId: lease.leaseId });
    expect(ok.status).toBe(200);
    expect(obj(ok.body)).toEqual({ cancel: false, deadlineSec: expect.any(Number) });
    const left = obj(ok.body).deadlineSec as number;
    expect(left >= 59 && left <= 60).toBe(true);
    await store.cancel("net", "t-1", "user asked");
    const canceling = await post(url, hbPath("t-1"), { leaseId: lease.leaseId });
    expect(canceling.status).toBe(200);
    expect(obj(canceling.body).cancel).toBe(true);
  });

  it("maps superseded 409, ended 410, unknown 404 and a bad body 400", async () => {
    const { url, store } = await serve();
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const superseded = await post(url, hbPath("t-1"), { leaseId: "other" });
    expect(superseded.status).toBe(409);
    expect(detail(superseded).code).toBe("lease_superseded");
    const badBody = await post(url, hbPath("t-1"), {});
    expect(badBody.status).toBe(400);
    expect(detail(badBody).code).toBe("bad_request");
    await post(url, "/peers/v1/tasks/t-1/events", finalEv(lease.leaseId, 2, { state: "COMPLETED" }));
    const ended = await post(url, hbPath("t-1"), { leaseId: lease.leaseId });
    expect(ended.status).toBe(410);
    expect(detail(ended).code).toBe("task_ended");
    const unknown = await post(url, hbPath("never"), { leaseId: lease.leaseId });
    expect(unknown.status).toBe(404);
    expect(detail(unknown).code).toBe("unknown_task");
  });
});

describe("peer relay: files", () => {
  const upload = async (
    url: string,
    taskId: string,
    bytes: Buffer,
    headers: Record<string, string> = { "content-type": "image/png", "x-lease-id": "lease", "x-file-name": "diagram.png" },
  ) => readRes(await fetch(filesUrl(url, taskId), { method: "POST", headers: { ...NET_AUTH, ...headers } as Record<string, string>, body: new Uint8Array(bytes) }));

  it("answers 501 files_unavailable without a file store", async () => {
    const { url, store } = await serve();
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const r = await upload(url, "t-1", PNG, { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "a.png" });
    expect(r.status).toBe(501);
    expect(detail(r).code).toBe("files_unavailable");
  });

  it("stores a PNG at its content-addressed key and is idempotent per sha", async () => {
    const { url, store, files } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const headers = { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "diagram.png" };
    const first = await upload(url, "t-1", PNG, headers);
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ fileId: sha(PNG), bytes: PNG.length });
    const key = `peers/net/t-1/${sha(PNG)}.png`;
    expect(files!.objects.has(key)).toBe(true);
    // A second upload of the same bytes answers the same fileId without consuming another file slot.
    const again = await upload(url, "t-1", PNG, headers);
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    // The image event checks the task's uploaded fileIds without downloading the image.
    const get = vi.spyOn(files!, "get");
    const img = await post(
      `${url}/peers/v1/tasks/t-1/events`,
      "",
      artifactEv(lease.leaseId, 2, {
        artifactId: "img",
        name: "image",
        parts: [{ kind: "file", file: { fileId: sha(PNG), name: "diagram.png", mimeType: "image/png" } }],
      }),
    );
    expect(img.status).toBe(200);
    expect(get).not.toHaveBeenCalled();
  });

  it("does not count a file whose put failed, and counts concurrent duplicates once", async () => {
    const { url, store, files } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const headers = { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "a.png" };
    files!.failNext("put", `peers/net/t-1/${sha(PNG)}.png`, () => new Error("s3 down"));
    const failed = await upload(url, "t-1", PNG, headers);
    expect(failed.status).toBe(500);
    const retried = await upload(url, "t-1", PNG, headers);
    expect(retried.status).toBe(201);
    // Three more concurrent uploads of the same bytes must not consume another file slot.
    const dup = await Promise.all([upload(url, "t-1", PNG, headers), upload(url, "t-1", PNG, headers), upload(url, "t-1", PNG, headers)]);
    for (const r of dup) expect(r.status).toBe(201);
    for (let i = 0; i < 3; i++) {
      const r = await upload(url, "t-1", Buffer.concat([PNG, Buffer.from([i])]), headers);
      expect(r.status).toBe(201);
    }
    // A duplicate of an already-uploaded file is still accepted at the count cap.
    expect((await upload(url, "t-1", PNG, headers)).status).toBe(201);
    const fifth = await upload(url, "t-1", Buffer.concat([PNG, Buffer.from([9])]), headers);
    expect(fifth.status).toBe(409);
    expect(detail(fifth).code).toBe("too_many");
  });

  it("keeps the rejection when deleting a rejected upload fails, logging the failure", async () => {
    const { url, store, files } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const headers = { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "a.png" };
    for (let i = 0; i < 4; i++) {
      expect((await upload(url, "t-1", Buffer.concat([PNG, Buffer.from([i])]), headers)).status).toBe(201);
    }
    const warn = vi.spyOn(log, "warn");
    try {
      // A deterministic rejection (too_many) gets cleaned up; the cleanup's failure is logged, not thrown.
      const rejectedBytes = Buffer.concat([PNG, Buffer.from([9])]);
      const key = `peers/net/t-1/${sha(rejectedBytes)}.png`;
      files!.failNext("delete", key, () => new Error("s3 down"));
      const rejected = await upload(url, "t-1", rejectedBytes, headers);
      expect(rejected.status).toBe(409);
      expect(detail(rejected).code).toBe("too_many");
      expect(warn).toHaveBeenCalledWith({ err: expect.any(Error), key }, "peer relay: could not delete a rejected upload");
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves the object in the store when an upload is rejected as lease_superseded", async () => {
    const { url, store, files } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const stale = await upload(url, "t-1", PNG, { "content-type": "image/png", "x-lease-id": "wrong", "x-file-name": "a.png" });
    expect(stale.status).toBe(409);
    expect(detail(stale).code).toBe("lease_superseded");
    // No cleanup on the racy rejection: a concurrent upload of the same sha may be about to accept the object.
    expect(files!.objects.has(`peers/net/t-1/${sha(PNG)}.png`)).toBe(true);
  });

  it("does not delete a stored object when a rejected upload shares its sha with an accepted file", async () => {
    const { url, store, files } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const headers = { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "a.png" };
    expect((await upload(url, "t-1", PNG, headers)).status).toBe(201);
    // A stale lease replaying the same bytes is rejected, but the object belongs to the accepted upload.
    const stale = await upload(url, "t-1", PNG, { ...headers, "x-lease-id": "wrong" });
    expect(stale.status).toBe(409);
    expect(detail(stale).code).toBe("lease_superseded");
    expect(files!.objects.has(`peers/net/t-1/${sha(PNG)}.png`)).toBe(true);
  });

  it("stores no object for an upload to an ended or unknown task", async () => {
    const { url, store, files } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const headers = { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "a.png" };
    await post(url, "/peers/v1/tasks/t-1/events", finalEv(lease.leaseId, 2, { state: "COMPLETED" }));
    const ended = await upload(url, "t-1", PNG, headers);
    expect(ended.status).toBe(410);
    expect(detail(ended).code).toBe("task_ended");
    const unknown = await upload(url, "never", PNG, headers);
    expect(unknown.status).toBe(404);
    expect(detail(unknown).code).toBe("unknown_task");
    expect(files!.objects.size).toBe(0);
  });

  it("answers 410 when an ended task re-uploads an existing file", async () => {
    const { url, store } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const headers = { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "a.png" };
    expect((await upload(url, "t-1", PNG, headers)).status).toBe(201);
    await post(url, "/peers/v1/tasks/t-1/events", finalEv(lease.leaseId, 2, { state: "COMPLETED" }));
    const again = await upload(url, "t-1", PNG, headers);
    expect(again.status).toBe(410);
    expect(detail(again).code).toBe("task_ended");
  });

  it("stores a JPEG at a .jpg key", async () => {
    const { url, store, files } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const r = await upload(url, "t-1", JPEG, { "content-type": "image/jpeg; charset=binary", "x-lease-id": lease.leaseId, "x-file-name": "photo.jpg" });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ fileId: sha(JPEG), bytes: JPEG.length });
    expect(files!.objects.has(`peers/net/t-1/${sha(JPEG)}.jpg`)).toBe(true);
  });

  it("refuses a wrong content type or mismatched magic bytes with 415 unsupported_media", async () => {
    const { url, store } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const leaseHdr = { "x-lease-id": lease.leaseId, "x-file-name": "x.png" };
    const gif = await upload(url, "t-1", PNG, { ...leaseHdr, "content-type": "image/gif" });
    expect(gif.status).toBe(415);
    expect(detail(gif).code).toBe("unsupported_media");
    const pngAsJpeg = await upload(url, "t-1", PNG, { ...leaseHdr, "content-type": "image/jpeg" });
    expect(pngAsJpeg.status).toBe(415);
    expect(detail(pngAsJpeg).code).toBe("unsupported_media");
    const jpegAsPng = await upload(url, "t-1", JPEG, { ...leaseHdr, "content-type": "image/png" });
    expect(jpegAsPng.status).toBe(415);
    const notImage = await upload(url, "t-1", Buffer.from("hello world"), { ...leaseHdr, "content-type": "image/png" });
    expect(notImage.status).toBe(415);
  });

  it("validates X-Lease-Id and X-File-Name with 400 bad_request", async () => {
    const { url, store } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    for (const headers of <Record<string, string>[]>[
      { "content-type": "image/png", "x-file-name": "x.png" },
      { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "bad name.png" },
      { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "a/b.png" },
      { "content-type": "image/png", "x-lease-id": lease.leaseId },
    ]) {
      const r = await upload(url, "t-1", PNG, headers);
      expect(r.status, JSON.stringify(headers)).toBe(400);
      expect(detail(r).code).toBe("bad_request");
    }
  });

  it("refuses a declared Content-Length over 5 MiB with 413", async () => {
    const { url, store } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const headers = { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "big.png" };
    // A declared Content-Length over the cap is refused before reading the body.
    const declared: string = await new Promise<string>((resolve, reject) => {
      const req = httpRequest(
        `${url}/peers/v1/tasks/t-1/files`,
        { method: "POST", headers: { ...NET_AUTH, ...headers, "content-length": String(5 * 1024 * 1024 + 1) } },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve(`${res.statusCode}:${text}`));
        },
      );
      req.on("error", reject);
      req.flushHeaders();
      // The server answers 413 and closes; no need to finish the body.
    });
    expect(declared).toContain("413:");
    expect(declared).toContain("too_large");
  });

  it("refuses an actual body over 5 MiB with 413", async () => {
    const { url, store, files } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const addFile = vi.spyOn(store, "addFile");
    const headers = { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "big.png" };
    const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
    // The relay answers 413 when the body crosses the cap and closes without draining it, so the client either reads
    // the answer or sees its still-sending request reset. Either way the file must not be stored.
    const outcome: string = await new Promise<string>((resolve, reject) => {
      const req = httpRequest(
        `${url}/peers/v1/tasks/t-1/files`,
        { method: "POST", headers: { ...NET_AUTH, ...headers } },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve(`${res.statusCode}:${text}`));
          res.on("error", () => resolve("reset"));
          res.on("close", () => {
            if (!res.complete) resolve("reset");
          });
        },
      );
      req.on("error", (e) => {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "ECONNRESET" || code === "EPIPE") resolve("reset");
        else reject(e);
      });
      req.end(big);
    });
    if (outcome !== "reset") {
      expect(outcome).toContain("413:");
      expect(outcome).toContain("too_large");
    }
    expect(addFile).not.toHaveBeenCalled();
    expect(files!.objects.size).toBe(0);
  });

  it("maps task errors and the per-task caps to 404, 410, 409 and 413", async () => {
    const { url, store, files } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    const beforeAccept = await upload(url, "t-1", PNG, { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "a.png" });
    expect(beforeAccept.status).toBe(409);
    expect(detail(beforeAccept).code).toBe("bad_state");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const superseded = await upload(url, "t-1", PNG, { "content-type": "image/png", "x-lease-id": "wrong", "x-file-name": "a.png" });
    expect(superseded.status).toBe(409);
    expect(detail(superseded).code).toBe("lease_superseded");
    // The racy rejection left its object behind (no cleanup), unlike the deterministic too_many below.
    expect(files!.objects.has(`peers/net/t-1/${sha(PNG)}.png`)).toBe(true);
    const unknown = await upload(url, "never", PNG, { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "a.png" });
    expect(unknown.status).toBe(404);
    expect(detail(unknown).code).toBe("unknown_task");
    // Four distinct files fit; the fifth hits the per-task count cap.
    const distinct = (i: number) => Buffer.concat([PNG, Buffer.from([i])]);
    for (let i = 0; i < 4; i++) {
      const r = await upload(url, "t-1", distinct(i), { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": `f${i}.png` });
      expect(r.status).toBe(201);
    }
    const fifth = await upload(url, "t-1", distinct(5), { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "f5.png" });
    expect(fifth.status).toBe(409);
    expect(detail(fifth).code).toBe("too_many");
    // The rejected upload leaves no orphan object behind; only the superseded PNG and the four accepted files remain.
    expect(files!.objects.has(`peers/net/t-1/${sha(distinct(5))}.png`)).toBe(false);
    expect(files!.objects.size).toBe(5);
    await post(url, "/peers/v1/tasks/t-1/events", finalEv(lease.leaseId, 2, { state: "COMPLETED" }));
    const ended = await upload(url, "t-1", PNG, { "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "a.png" });
    expect(ended.status).toBe(410);
    expect(detail(ended).code).toBe("task_ended");
  });

  it("answers a different peer's key with 404 unknown_task, not 403", async () => {
    const { url, store } = await serve({ files: true });
    const lease = await leasedTask(store, "net", "t-1");
    await post(url, "/peers/v1/tasks/t-1/events", accepted(lease.leaseId, 1));
    const r = await readRes(
      await fetch(filesUrl(url, "t-1"), {
        method: "POST",
        headers: { ...OTHER_AUTH, "content-type": "image/png", "x-lease-id": lease.leaseId, "x-file-name": "a.png" },
        body: PNG,
      }),
    );
    expect(r.status).toBe(404);
    expect(detail(r).code).toBe("unknown_task");
  });
});
