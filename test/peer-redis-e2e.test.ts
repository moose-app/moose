// The peer relay and the delegator end to end over a real Redis store (015 §2b, §5.2, §8): the delegator submits a
// task, a fake peer polls it over HTTP, streams events with a table (rows: []) and a data artifact (a large integer
// and an empty array), then a final, and the delegator maps the completed outcome. Skipped without
// NEOTAGS_TEST_REDIS_URL.

import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Logger } from "pino";
import { stringify } from "yaml";
import { Redis } from "ioredis";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { createPortServer, type PortServer } from "../src/entries/http.js";
import { createPeerRelay } from "../src/entries/peer-relay.js";
import { Delegator } from "../src/peers/delegator.js";
import { createRequesterSigner } from "../src/peers/jwt.js";
import { PeerMetrics } from "../src/peers/metrics.js";
import { RedisPeerTaskStore } from "../src/peers/redis-store.js";
import type { PeerTaskStore, TaskEnvelope } from "../src/peers/types.js";

const url = process.env.NEOTAGS_TEST_REDIS_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} } as unknown as Pick<Logger, "info" | "warn" | "error">;
const NET_KEY = "net-key-0123456789-abcdefghijklmnop";
const NET_HEADERS = { authorization: `Bearer ${NET_KEY}` };
const POD = "pod-e2e";
const WIDE = 1234567890123456;
const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();

// Real Redis and an HTTP server need real polling until they are ready (the store suite's `until`).
const until = async (cond: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> => {
  const end = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function connect(prefix: string): Promise<Redis> {
  const c = new Redis(url!, {
    keyPrefix: `${prefix}:`,
    connectTimeout: 2000,
    commandTimeout: 5000,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
  });
  c.on("error", () => {});
  await until(() => c.status === "ready");
  return c;
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function postJson(
  base: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = NET_HEADERS,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    const v: unknown = JSON.parse(text);
    if (isPlain(v)) parsed = v;
  } catch {
    // leave {}
  }
  return { status: res.status, body: parsed };
}

function firstTask(body: Record<string, unknown>): TaskEnvelope | undefined {
  const tasks = body.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) return undefined;
  const t: unknown = tasks[0];
  if (!isPlain(t) || typeof t.taskId !== "string" || typeof t.leaseId !== "string") return undefined;
  return t as unknown as TaskEnvelope;
}

describe.runIf(url)("peer relay with Redis and the delegator (e2e)", () => {
  let client: Redis;
  let server: PortServer;
  let store: PeerTaskStore;
  let base: string;

  beforeEach(async () => {
    client = await connect(`e2e${randomUUID().slice(0, 8)}`);
    store = new RedisPeerTaskStore(client, { warn: quiet.warn });
    const signer = createRequesterSigner({ issuer: "neotags", actor: "neotags", key: pem });
    const relay = createPeerRelay({
      peers: { net: { keys: [NET_KEY], skills: ["qa", "path"] } },
      store,
      jwks: () => signer.jwks(),
      issuer: "neotags",
      pullWaitSec: 5,
      isDraining: () => false,
      pod: POD,
      log: quiet,
    });
    server = createPortServer({ routes: { "/peers/v1/": relay.route }, log: quiet, name: "peer relay", drainAnswers503: false });
    await server.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.stopAccepting();
    await server.close(0);
    client.disconnect();
  });

  it("submits through the delegator, leases over HTTP, and returns the table and data artifacts verbatim", { timeout: 15_000 }, async () => {
    const cfg = loadConfig(
      {
        SLACK_BOT_TOKEN: "x",
        SLACK_SIGNING_SECRET: "y",
        NEOTAGS_CONFIG: "f",
        PEER_NET_KEY: "n".repeat(32),
        PEER_RELAY_SIGNING_KEY: pem,
      },
      () =>
        stringify({
          peers: {
            net: {
              displayName: "Networking agent",
              owner: { team: "networking", slack: "C-NET" },
              keyFromEnv: "PEER_NET_KEY",
              description: "Network reachability and topology",
              skills: ["qa", "path"],
              state: "on",
              mode: ["consult"],
              timeoutSec: 1200,
              queueWaitSec: { default: 60, qa: 300 },
            },
          },
        }),
    );
    const signer = createRequesterSigner({ issuer: "neotags", actor: "neotags", key: pem });
    const delegator = new Delegator({
      cfg,
      store,
      signer,
      metrics: new PeerMetrics(),
      captureContent: false,
      log: quiet,
      pollMs: 50,
    });

    // The fake peer says hello so the relay knows its card.
    const hello = await postJson(base, "/peers/v1/hello", {
      agent: { name: "team-agent", version: "1.2.3" },
      card: { name: "net", version: "1.2.3", skills: [{ name: "qa", kind: "ask", readOnly: true, deadlineSec: 120 }] },
      slots: { ask: 1 },
    });
    expect(hello.status).toBe(200);

    // Hold a pull open before submitting: submit needs `seen`; the open pull leases the task once it is queued.
    const pull = postJson(base, "/peers/v1/pull", { slots: { ask: 1 } });
    await until(() => store.isUp("net"));

    const call = delegator.call({
      peer: "net",
      skill: "qa",
      question: "why is pod e2e unreachable?",
      contextId: `ctx-${randomUUID()}`,
      requester: { source: "triage", lang: "en" },
      deadlineMs: 30_000,
    });

    const first = await pull;
    expect(first.status).toBe(200);
    let env = firstTask(first.body);
    for (let i = 0; i < 10 && !env; i++) {
      const res = await postJson(base, "/peers/v1/pull", { slots: { ask: 1 } });
      expect(res.status).toBe(200);
      env = firstTask(res.body);
    }
    expect(env).toBeDefined();
    const taskId = env!.taskId;
    const leaseId = env!.leaseId;

    const send = async (seq: number, kind: string, payload: unknown) => {
      const r = await postJson(base, `/peers/v1/tasks/${taskId}/events`, { seq, leaseId, kind, payload });
      expect(r.status).toBe(200);
      return r.body;
    };
    await send(1, "accepted", { queuePosition: 0 });
    const table = { artifactId: "t1", name: "table", parts: [{ kind: "data", data: { columns: ["pod", "n"], rows: [] } }] };
    const data = { artifactId: "d1", name: "data", parts: [{ kind: "data", data: { updatedAt: WIDE, vpcs: [], note: "ok" } }] };
    await send(2, "artifact", { artifact: table });
    await send(3, "artifact", { artifact: data });
    await send(4, "final", { state: "COMPLETED" });

    const out = await call;
    expect(out.state).toBe("completed");
    if (out.state !== "completed") return;
    expect(out.table).toEqual({ columns: ["pod", "n"], rows: [] });
    expect(Array.isArray(out.table?.rows)).toBe(true);
    expect(out.data).toEqual({ updatedAt: WIDE, vpcs: [], note: "ok" });
    expect(isPlain(out.data) && out.data.updatedAt).toBe(WIDE);
    expect(isPlain(out.data) && Array.isArray(out.data.vpcs)).toBe(true);
  });
});
