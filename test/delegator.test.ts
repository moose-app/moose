import { generateKeyPairSync } from "node:crypto";
import type { Logger } from "pino";
import { stringify } from "yaml";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, type Config } from "../src/config/index.js";
import { Delegator, type PeerCall, type PeerPlace } from "../src/peers/delegator.js";
import type { RequesterSigner } from "../src/peers/jwt.js";
import { PeerMetrics } from "../src/peers/metrics.js";
import { MemoryPeerTaskStore, PeerStoreUnavailable } from "../src/peers/store.js";
import type { AgentCard, StoredCard, TaskEnvelope } from "../src/peers/types.js";
import { startTelemetry } from "../src/telemetry/index.js";

// The global tracer provider can be set once per process; vitest runs each test file in its own.
const exporter = new InMemorySpanExporter();
const telemetry = startTelemetry({ exporter })!;
const flushed = async (): Promise<ReadableSpan[]> => {
  await telemetry.flush();
  return exporter.getFinishedSpans();
};

const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const peerYaml = (over: Record<string, unknown> = {}) => ({
  net: {
    displayName: "Networking agent",
    owner: { team: "networking", slack: "C-NET" },
    keyFromEnv: "PEER_NET_KEY",
    description: "Network reachability and topology",
    notFor: "Kubernetes DNS",
    skills: ["qa", "path"],
    state: "on",
    mode: ["consult"],
    timeoutSec: 1200,
    queueWaitSec: { default: 60, qa: 300 },
    ...over,
  },
});
const makeCfg = (over: Record<string, unknown> = {}, peersOver: Record<string, unknown> = {}): Config =>
  loadConfig(
    {
      SLACK_BOT_TOKEN: "x",
      SLACK_SIGNING_SECRET: "y",
      NEOTAGS_CONFIG: "f",
      PEER_NET_KEY: "n".repeat(32),
      PEER_A_KEY: "a".repeat(32),
      PEER_B_KEY: "b".repeat(32),
      PEER_C_KEY: "c".repeat(32),
      PEER_D_KEY: "d".repeat(32),
      PEER_RELAY_SIGNING_KEY: pem,
    },
    () => stringify({ peers: { ...peerYaml(over), ...peersOver } }),
  );

const skills: AgentCard["skills"] = [
  {
    name: "qa",
    description: "Answers networking and code questions from the team's docs and repositories.",
    kind: "ask",
    readOnly: true,
    deadlineSec: 240,
    params: { type: "object", properties: { q: { type: "string" } } },
  },
  { name: "path", kind: "path", readOnly: true, deadlineSec: 90, params: { type: "object", properties: { src: { type: "string" } } } },
];
const storedCard = (card: AgentCard = { name: "net-agent", version: "1.2.3", skills }): StoredCard => ({
  card,
  agent: { name: card.name, version: card.version },
  slots: { ask: 2, path: 1 },
  at: 0,
});

const signer = () => {
  const sign = vi.fn((o: { peer: string; skill: string; taskId: string; contextId: string; deadlineSec: number; requester: unknown }) => `tok-${o.taskId}`);
  const impl = { sign, jwks: () => ({ keys: [] }) };
  return { sign, signer: impl as unknown as RequesterSigner };
};
const up = async (store: MemoryPeerTaskStore, peer = "net"): Promise<void> => {
  await store.seen(peer, "pod-1");
};

type Line = [Record<string, unknown>, string];
function makeLog(): { log: Pick<Logger, "info" | "warn">; lines: Line[] } {
  const lines: Line[] = [];
  const log: Pick<Logger, "info" | "warn"> = {
    info: (o: unknown, m?: string) => lines.push([o as Record<string, unknown>, m ?? ""]),
    warn: (o: unknown, m?: string) => lines.push([o as Record<string, unknown>, m ?? ""]),
  };
  return { log, lines };
}

const baseCall = (over: Partial<PeerCall> = {}): PeerCall => ({
  peer: "net",
  skill: "qa",
  question: "why does the counter fire?",
  contextId: "0190f0f0-0000-7000-8000-000000000001",
  requester: { source: "triage", channel: "C1", lang: "en" },
  deadlineMs: 60_000,
  ...over,
});

/** A clock and a sleep that both advance it, with a hook run after each sleep. */
function harness(o: { cfg?: Config; captureContent?: boolean } = {}) {
  const clock = { t: 1_000_000 };
  const store = new MemoryPeerTaskStore({ now: () => clock.t });
  const metrics = new PeerMetrics();
  const { log, lines } = makeLog();
  const { sign, signer: reqSigner } = signer();
  const rawSubmit = store.submit.bind(store);
  const submitSpy = vi.spyOn(store, "submit");
  let afterSleep: (() => Promise<void> | void) | undefined;
  const sleep = vi.fn(async (ms: number, signal?: AbortSignal) => {
    if (signal?.aborted) return;
    clock.t += ms;
    await afterSleep?.();
  });
  const delegator = new Delegator({
    cfg: o.cfg ?? makeCfg(),
    store,
    signer: reqSigner,
    metrics,
    captureContent: o.captureContent ?? false,
    log,
    now: () => clock.t,
    sleep,
    pollMs: 500,
  });
  return { clock, store, metrics, log, lines, sign, submitSpy, rawSubmit, sleep, delegator, onSleep: (fn: () => Promise<void> | void) => (afterSleep = fn) };
}

/** Drives a leased task to a final for the task id in `env`, posting the given artifacts first. */
async function finishTask(
  store: MemoryPeerTaskStore,
  peer: string,
  env: TaskEnvelope,
  kind: "COMPLETED" | "INPUT_REQUIRED" | "FAILED" | "REJECTED" | "CANCELED",
  o: { artifacts?: Record<string, unknown>[]; payload?: Record<string, unknown> } = {},
): Promise<void> {
  let seq = 0;
  const send = (kind: string, payload: unknown, textBytes = 0) =>
    store.event(peer, env.taskId, { seq: ++seq, leaseId: env.leaseId, kind, payload } as never, textBytes);
  await send("accepted", { queuePosition: 0 });
  for (const a of o.artifacts ?? []) await send("artifact", { artifact: a }, JSON.stringify(a).length);
  const finalPayload =
    kind === "FAILED" || kind === "REJECTED" || kind === "CANCELED"
      ? { state: kind, reason: (o.payload?.reason as string) ?? "nope" }
      : kind === "INPUT_REQUIRED"
        ? { state: kind, question: (o.payload?.question as string) ?? "which tenant?", ...(o.payload?.choices ? { choices: o.payload.choices } : {}) }
        : { state: kind };
  const r = await send("final", finalPayload);
  expect(r).toMatchObject({ ok: true });
}

const triagePlace = (channel = "C1"): PeerPlace => ({ source: "triage", channel, lang: "en" });

describe("Delegator.consultable", () => {
  beforeEach(async () => {
    await telemetry.flush();
    exporter.reset();
  });

  it("offers only peers with state on, mode consult, the channel allowed and readOnly card skills in the registry", async () => {
    const h = harness({
      cfg: makeCfg(
        {},
        {
          shadow: { ...peerYaml().net, state: "shadow", keyFromEnv: "PEER_A_KEY" },
          "delegate-only": { ...peerYaml().net, mode: ["delegate"], keyFromEnv: "PEER_B_KEY" },
          "other-channel": { ...peerYaml().net, allowedChannels: ["C2"], keyFromEnv: "PEER_C_KEY" },
          "no-card": { ...peerYaml().net, state: "on", keyFromEnv: "PEER_D_KEY" },
        },
      ),
    });
    await h.store.hello("net", storedCard());
    await h.store.hello("shadow", storedCard());
    await h.store.hello("other-channel", storedCard());
    await h.store.hello(
      "net",
      storedCard({
        name: "net-agent",
        version: "1.2.3",
        skills: [
          skills[0]!,
          { name: "path", kind: "path", readOnly: true, deadlineSec: 90 },
          { name: "write", kind: "write", readOnly: true, deadlineSec: 90 },
          { name: "unlisted", kind: "path", readOnly: true, deadlineSec: 90 },
        ],
      }),
    );
    const { peers: list, unreachable } = await h.delegator.consultable(triagePlace("C1"));
    expect(unreachable).toEqual([]);
    expect(list).toEqual([
      {
        name: "net",
        displayName: "Networking agent",
        description: "Network reachability and topology",
        notFor: "Kubernetes DNS",
        skills: [
          {
            name: "qa",
            kind: "ask",
            deadlineSec: 240,
            params: { type: "object", properties: { q: { type: "string" } } },
            cardText: "Answers networking and code questions from the team's docs and repositories.",
          },
          { name: "path", kind: "path", deadlineSec: 90 },
        ],
      },
    ]);

    // The card is cached 30 s.
    const spy = vi.spyOn(h.store, "card");
    expect((await h.delegator.consultable(triagePlace("C1"))).peers).toHaveLength(1);
    expect(spy.mock.calls.filter(([p]) => p === "net")).toHaveLength(0);
    h.clock.t += 30_001;
    expect((await h.delegator.consultable(triagePlace("C1"))).peers).toHaveLength(1);
    expect(spy.mock.calls.filter(([p]) => p === "net")).toHaveLength(1);
  });

  it("respects allowedChannels and drops skills from the card that are not readOnly", async () => {
    const h = harness({ cfg: makeCfg({ allowedChannels: ["C2"] }) });
    await h.store.hello("net", storedCard());
    expect(await h.delegator.consultable(triagePlace("C1"))).toEqual({ peers: [], unreachable: [] });
    expect((await h.delegator.consultable(triagePlace("C2"))).peers).toHaveLength(1);
    await h.store.hello(
      "net",
      storedCard({
        name: "net-agent",
        version: "1",
        skills: [{ name: "qa", kind: "ask", readOnly: false as unknown as true, deadlineSec: 60 }],
      }),
    );
    // Cached card still readOnly; after the TTL the non-readOnly card leaves no skills and the peer is not listed.
    h.clock.t += 30_001;
    expect(await h.delegator.consultable(triagePlace("C2"))).toEqual({ peers: [], unreachable: [] });
  });

  it("reports a store outage while reading the card as unreachable, not absence, and does not cache the failure", async () => {
    const h = harness();
    const cardSpy = vi.spyOn(h.store, "card").mockRejectedValueOnce(new PeerStoreUnavailable("down"));
    // Unreachable is distinguishable from no peers: the peer is named and offered to nobody, but it is not absence.
    expect(await h.delegator.consultable(triagePlace("C1"))).toEqual({ peers: [], unreachable: ["net"] });
    // The outage was not cached: the very next call reads the store again, and once the card is there it is offered
    // immediately, without waiting out the 30 s card TTL.
    expect(cardSpy).toHaveBeenCalledTimes(1);
    await h.store.hello("net", storedCard());
    expect((await h.delegator.consultable(triagePlace("C1"))).peers).toHaveLength(1);
    expect(cardSpy).toHaveBeenCalledTimes(2);

    // A card that genuinely does not exist is absence (and is cached): no unreachable entry.
    const other = harness({ cfg: makeCfg({}, { "no-card": { ...peerYaml().net, state: "on", keyFromEnv: "PEER_D_KEY" } }) });
    expect(await other.delegator.consultable(triagePlace("C1"))).toEqual({ peers: [], unreachable: [] });
    // The absence was cached: a card appearing within the TTL is not seen until it expires.
    await other.store.hello("net", storedCard());
    expect(await other.delegator.consultable(triagePlace("C1"))).toEqual({ peers: [], unreachable: [] });
    other.clock.t += 30_001;
    expect((await other.delegator.consultable(triagePlace("C1"))).peers).toHaveLength(1);
  });
});

describe("Delegator.consultable place semantics", () => {
  const slackChannel = (channel: string, user = "U1"): PeerPlace => ({ source: "slack", channel, user, lang: "en" });
  const slackDm = (user: string): PeerPlace => ({ source: "slack", dm: true, user, lang: "en" });
  const o2 = (user: string): PeerPlace => ({ source: "o2", user, lang: "en" });
  const names = (r: { peers: { name: string }[] }) => r.peers.map((p) => p.name).sort();

  it("offers every allowed channel, DM and O2 place when both allowed lists are empty", async () => {
    const h = harness();
    await h.store.hello("net", storedCard());
    for (const place of [slackChannel("C9"), slackDm("U9"), o2("user@example.com"), triagePlace("C9")]) {
      expect(names(await h.delegator.consultable(place))).toEqual(["net"]);
    }
    // One offered run counted per place source; no metric for a place that was not offered.
    const rendered = h.metrics.render();
    expect(rendered).toContain('neotags_peer_offered_runs_total{peer="net",source="slack"} 2');
    expect(rendered).toContain('neotags_peer_offered_runs_total{peer="net",source="o2"} 1');
    expect(rendered).toContain('neotags_peer_offered_runs_total{peer="net",source="triage"} 1');
  });

  it("uses allowedChannels for channels and triage, allowedDmUsers for DMs, and O2 by entries alone", async () => {
    const h = harness({ cfg: makeCfg({ allowedChannels: ["C2"], allowedDmUsers: ["U2"] }) });
    await h.store.hello("net", storedCard());
    expect(names(await h.delegator.consultable(slackChannel("C2")))).toEqual(["net"]);
    expect(names(await h.delegator.consultable(slackChannel("C1")))).toEqual([]);
    expect(names(await h.delegator.consultable(slackDm("U2")))).toEqual(["net"]);
    expect(names(await h.delegator.consultable(slackDm("U1")))).toEqual([]);
    expect(names(await h.delegator.consultable(triagePlace("C2")))).toEqual(["net"]);
    expect(names(await h.delegator.consultable(triagePlace("C1")))).toEqual([]);
    // O2 has no channel: allowed when its entries include o2, whatever the channel lists say.
    expect(names(await h.delegator.consultable(o2("user@example.com")))).toEqual(["net"]);
  });

  it("offers a peer only from the sources in its entries", async () => {
    const h = harness({ cfg: makeCfg({ entries: ["o2"] }) });
    await h.store.hello("net", storedCard());
    expect(names(await h.delegator.consultable(o2("user@example.com")))).toEqual(["net"]);
    expect(names(await h.delegator.consultable(slackChannel("C1")))).toEqual([]);
    expect(names(await h.delegator.consultable(triagePlace("C1")))).toEqual([]);
    const slackOnly = harness({ cfg: makeCfg({ entries: ["slack"] }) });
    await slackOnly.store.hello("net", storedCard());
    expect(names(await slackOnly.delegator.consultable(slackDm("U1")))).toEqual(["net"]);
    expect(names(await slackOnly.delegator.consultable(o2("user@example.com")))).toEqual([]);
    expect(slackOnly.metrics.render()).toContain('neotags_peer_offered_runs_total{peer="net",source="slack"} 1');
    expect(slackOnly.metrics.render()).toContain('neotags_peer_offered_runs_total{peer="net",source="o2"} 0');
  });

  it("restricts to the names in only when given", async () => {
    const h = harness({
      cfg: makeCfg({}, { other: { ...peerYaml().net, mode: ["delegate"], keyFromEnv: "PEER_A_KEY" } }),
    });
    await h.store.hello("net", storedCard());
    await h.store.hello("other", storedCard());
    expect(names(await h.delegator.consultable(triagePlace("C1")))).toEqual(["net"]);
    expect(names(await h.delegator.consultable(triagePlace("C1"), ["other"]))).toEqual(["other"]);
    expect(names(await h.delegator.consultable(triagePlace("C1"), ["net"]))).toEqual([]);
    expect(names(await h.delegator.consultable(triagePlace("C1"), ["missing"]))).toEqual([]);
    expect(h.metrics.render()).toContain('neotags_peer_offered_runs_total{peer="other",source="triage"} 1');
  });

  it("offers a delegate-only peer to its peer route (only set) but not to consult, and an only peer with no card as unreachable", async () => {
    const h = harness({
      cfg: makeCfg({}, { "delegate-only": { ...peerYaml().net, mode: ["delegate"], keyFromEnv: "PEER_A_KEY" } }),
    });
    await h.store.hello("net", storedCard());
    await h.store.hello("delegate-only", storedCard());
    // Without only, delegate-only has no consult mode: not offered.
    expect(names(await h.delegator.consultable(slackChannel("C1")))).toEqual(["net"]);
    // Its peer route names it in only: offered with its readOnly card skills.
    expect(names(await h.delegator.consultable(slackChannel("C1"), ["delegate-only"]))).toEqual(["delegate-only"]);
    // The only peer's card is gone: its route still reports the blind spot instead of dropping it silently.
    const missing = harness({ cfg: makeCfg({}, { "no-card": { ...peerYaml().net, mode: ["delegate"], keyFromEnv: "PEER_A_KEY" } }) });
    expect(await missing.delegator.consultable(slackChannel("C1"), ["no-card"])).toEqual({ peers: [], unreachable: ["no-card"] });
    expect(await missing.delegator.consultable(slackChannel("C1"))).toEqual({ peers: [], unreachable: [] });
    // The only peer's card has no read-only skill in common with the config: also unreachable for its route.
    const noSkill = harness({ cfg: makeCfg({}, { "no-skill": { ...peerYaml().net, mode: ["delegate"], skills: ["versions"], keyFromEnv: "PEER_A_KEY" } }) });
    await noSkill.store.hello("no-skill", storedCard());
    expect(await noSkill.delegator.consultable(slackChannel("C1"), ["no-skill"])).toEqual({ peers: [], unreachable: ["no-skill"] });
    expect(await noSkill.delegator.consultable(slackChannel("C1"))).toEqual({ peers: [], unreachable: [] });
  });
});

describe("Delegator.call", () => {
  beforeEach(async () => {
    await telemetry.flush();
    exporter.reset();
  });
  afterEach(() => vi.restoreAllMocks());

  it("submits a redacted, signed task, polls, and maps a completed answer with all artifacts", async () => {
    const h = harness();
    await up(h.store);
    await h.store.hello("net", storedCard());
    let taskId = "";
    h.onSleep(async () => {
      const envs = await h.store.lease("net", { ask: 1 });
      if (!envs.length) return;
      taskId = envs[0]!.taskId;
      await finishTask(h.store, "net", envs[0]!, "COMPLETED", {
        artifacts: [
          { artifactId: "a1", name: "answer", parts: [{ kind: "text", text: "its the retry counter" }] },
          { artifactId: "a2", name: "detail", parts: [{ kind: "text", text: "full log excerpt" }] },
          { artifactId: "a3", name: "data", parts: [{ kind: "data", data: { rows: 3 } }] },
          { artifactId: "a4", name: "table", parts: [{ kind: "data", data: { columns: ["pod", "n"], rows: [["p1", "2"]] } }] },
          { artifactId: "a5", name: "image", parts: [{ kind: "file", file: { fileId: "f1", name: "chart.png", mimeType: "image/png" } }] },
        ],
      });
    });

    const out = await h.delegator.call(baseCall({ question: "why? token AKIAIOSFODNN7EXAMPLE", params: { q: "x" }, traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" }));
    expect(out.state).toBe("completed");
    if (out.state !== "completed") throw new Error("not completed");
    expect(out).toMatchObject({
      taskId,
      text: "its the retry counter",
      detail: "full log excerpt",
      data: { rows: 3 },
      table: { columns: ["pod", "n"], rows: [["p1", "2"]] },
      images: [{ key: `peers/net/${taskId}/f1.png`, name: "chart.png", mimeType: "image/png" }],
      attempts: 1,
    });
    expect(out.durationMs).toBe(500);

    const rec = await h.store.get("net", taskId);
    expect(rec!.skill).toBe("qa");
    expect(rec!.kind).toBe("ask");
    expect(rec!.contextId).toBe(baseCall().contextId);
    expect(rec!.final).toEqual({ state: "COMPLETED" });

    const [submitted, opts] = h.submitSpy.mock.calls[0]!;
    expect(opts).toEqual({ maxQueued: 20 });
    expect(submitted).toMatchObject({
      taskId,
      peer: "net",
      kind: "ask",
      skill: "qa",
      contextId: baseCall().contextId,
      deadlineMs: 60_000,
      queueWaitMs: 300_000,
      mode: "wait",
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    });
    expect(submitted.message).toMatchObject({
      kind: "message",
      role: "user",
      contextId: baseCall().contextId,
      taskId,
      parts: [
        { kind: "text", text: "why? token [REDACTED]" },
        { kind: "data", data: { q: "x" } },
      ],
    });
    expect(submitted.message.messageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(submitted.requester).toMatchObject({ source: "triage", channel: "C1", lang: "en", token: `tok-${taskId}` });
    expect(submitted.submitTrace).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);
    expect(h.sign).toHaveBeenCalledWith(
      expect.objectContaining({ peer: "net", skill: "qa", taskId, contextId: baseCall().contextId, deadlineSec: 60 }),
    );
    expect(h.metrics.render()).toContain('neotags_peer_tasks_total{peer="net",outcome="completed"} 1');
    const serialised = JSON.stringify(h.lines);
    expect(serialised).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(serialised).not.toContain("retry counter");
    expect(h.lines.filter(([, m]) => m === "peer task ended")).toHaveLength(1);

    const spans = await flushed();
    const submit = spans.find((s) => s.name === "peer_submit net")!;
    expect(submit.attributes).toMatchObject({ "neotags.peer.task_id": taskId, "gen_ai.conversation.id": baseCall().contextId });
    const task = spans.find((s) => s.name === "invoke_agent net")!;
    expect(task.attributes).toMatchObject({
      "neotags.peer.name": "net",
      "neotags.peer.skill": "qa",
      "neotags.peer.task_id": taskId,
      "neotags.peer.state": "completed",
      "neotags.peer.attempts": 1,
    });
    expect(task.attributes["gen_ai.input.messages"]).toBeUndefined();
    expect(task.attributes["gen_ai.output.messages"]).toBeUndefined();
  });
});

describe("Delegator.call outcomes", () => {
  beforeEach(async () => {
    await telemetry.flush();
    exporter.reset();
  });
  afterEach(() => vi.restoreAllMocks());

  async function runToFinal(
    h: ReturnType<typeof harness>,
    kind: "COMPLETED" | "INPUT_REQUIRED" | "FAILED" | "REJECTED" | "CANCELED",
    o: { artifacts?: Record<string, unknown>[]; payload?: Record<string, unknown> } = {},
    call: Partial<PeerCall> = {},
    slots: Record<string, number> = { ask: 1 },
  ) {
    await up(h.store);
    await h.store.hello("net", storedCard());
    h.onSleep(async () => {
      for (const env of await h.store.lease("net", slots)) await finishTask(h.store, "net", env, kind, o);
    });
    return h.delegator.call(baseCall(call));
  }

  it("maps needs_input with its question and choices", async () => {
    const h = harness();
    const out = await runToFinal(h, "INPUT_REQUIRED", {
      payload: { question: "which tenant?", choices: [{ label: "prod", params: { tenant: "prod" } }] },
    });
    expect(out).toMatchObject({
      state: "needs_input",
      question: "which tenant?",
      choices: [{ label: "prod", params: { tenant: "prod" } }],
      durationMs: 500,
    });
    expect(h.metrics.render()).toContain('neotags_peer_tasks_total{peer="net",outcome="needs_input"} 1');
  });

  it("maps failed, rejected and canceled with their reason", async () => {
    for (const [kind, state] of [
      ["FAILED", "failed"],
      ["REJECTED", "rejected"],
      ["CANCELED", "canceled"],
    ] as const) {
      const h = harness();
      const out = await runToFinal(h, kind, { payload: { reason: "bad token" } });
      expect(out).toMatchObject({ state, reason: "bad token", taskId: expect.any(String), durationMs: 500 });
      expect(h.metrics.render()).toContain(`neotags_peer_tasks_total{peer="net",outcome="${state}"} 1`);
    }
  });

  it("uses the path kind and its default queue wait for a check skill", async () => {
    const h = harness();
    const out = await runToFinal(h, "COMPLETED", { artifacts: [] }, { skill: "path", deadlineMs: 30_000 }, { path: 1 });
    expect(out.state).toBe("completed");
    const [submitted] = h.submitSpy.mock.calls[0]!;
    expect(submitted).toMatchObject({ kind: "path", queueWaitMs: 60_000, deadlineMs: 30_000 });
  });

  it("times out at the task deadline plus 2 s, cancels the task and logs once", async () => {
    const h = harness();
    await up(h.store);
    await h.store.hello("net", storedCard());
    const out = await h.delegator.call(baseCall({ deadlineMs: 1_000 }));
    expect(out).toMatchObject({ state: "timeout", durationMs: 3_000 });
    expect(h.sleep).toHaveBeenCalledWith(500, undefined);
    const taskId = h.submitSpy.mock.calls[0]![0].taskId;
    const rec = await h.store.get("net", taskId);
    expect(rec!.state).toBe("canceled");
    expect(rec!.reason).toBe("timeout");
    expect(h.lines.filter(([, m]) => m === "peer task ended")).toHaveLength(1);
    expect(h.metrics.render()).toContain('neotags_peer_tasks_total{peer="net",outcome="timeout"} 1');
    const task = (await flushed()).find((s) => s.name === "invoke_agent net")!;
    expect(task.attributes["neotags.peer.state"]).toBe("timeout");
  });

  it("reports the real attempt count on timeout even though polling only reads state", async () => {
    const h = harness();
    await up(h.store);
    await h.store.hello("net", storedCard());
    h.onSleep(async () => {
      await h.store.lease("net", { ask: 1 });
    });
    const out = await h.delegator.call(baseCall({ deadlineMs: 1_000 }));
    expect(out).toMatchObject({ state: "timeout", durationMs: 3_000 });
    const [logFields] = h.lines.find(([, m]) => m === "peer task ended")!;
    expect(logFields).toMatchObject({ state: "timeout", attempts: 1 });
    const task = (await flushed()).find((s) => s.name === "invoke_agent net")!;
    expect(task.attributes["neotags.peer.attempts"]).toBe(1);
  });

  it("cancels on abort and reports canceled", async () => {
    const h = harness();
    await up(h.store);
    await h.store.hello("net", storedCard());
    const ac = new AbortController();
    h.onSleep(() => ac.abort());
    const out = await h.delegator.call(baseCall({ signal: ac.signal, deadlineMs: 60_000 }));
    expect(out).toMatchObject({ state: "canceled", reason: "aborted", durationMs: 500 });
    const taskId = h.submitSpy.mock.calls[0]![0].taskId;
    const rec = await h.store.get("net", taskId);
    expect(rec!.state).toBe("canceled");
    expect(rec!.reason).toBe("aborted");
    expect(h.metrics.render()).toContain('neotags_peer_tasks_total{peer="net",outcome="canceled"} 1');
  });

  it("refuses as unavailable when the peer is down, busy when the queue is full, and context_busy on a live context", async () => {
    const down = harness();
    expect(await down.delegator.call(baseCall())).toEqual({ state: "unavailable", reason: expect.stringContaining("C-NET") });
    expect(down.metrics.render()).toContain('neotags_peer_tasks_total{peer="net",outcome="unavailable"} 1');
    expect(down.sleep).not.toHaveBeenCalled();

    const full = harness();
    await up(full.store);
    const cfg = { ...makeCfg(), peerRelay: { ...makeCfg().peerRelay, maxQueued: 0 } };
    const busyDelegator = new Delegator({
      cfg,
      store: full.store,
      signer: { sign: (x: { taskId: string }) => `tok-${x.taskId}`, jwks: () => ({ keys: [] }) } as unknown as RequesterSigner,
      metrics: full.metrics,
      captureContent: false,
      log: full.log,
      now: () => full.clock.t,
      sleep: full.sleep,
    });
    expect(await busyDelegator.call(baseCall({ contextId: "other-ctx" }))).toMatchObject({ state: "busy" });
    expect(full.metrics.render()).toContain('neotags_peer_tasks_total{peer="net",outcome="busy"} 1');

    const ctx = harness();
    await up(ctx.store);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    ctx.onSleep(() => gate);
    let onSubmitted!: () => void;
    const submitted = new Promise<void>((r) => (onSubmitted = r));
    ctx.submitSpy.mockImplementation(async (t, o) => {
      const r = await ctx.rawSubmit(t, o);
      onSubmitted();
      return r;
    });
    const ac = new AbortController();
    const first = ctx.delegator.call(baseCall({ signal: ac.signal, deadlineMs: 60_000 }));
    // Once the first call has submitted and parked in its poll sleep, the store holds its context.
    await submitted;
    // Same store and context, another Delegator: no local chain, so the store refuses as context_busy.
    const other = new Delegator({
      cfg: makeCfg(),
      store: ctx.store,
      signer: { sign: (x: { taskId: string }) => `tok-${x.taskId}`, jwks: () => ({ keys: [] }) } as unknown as RequesterSigner,
      metrics: new PeerMetrics(),
      captureContent: false,
      log: ctx.log,
      now: () => ctx.clock.t,
      sleep: ctx.sleep,
    });
    expect(await other.call(baseCall({ contextId: baseCall().contextId }))).toMatchObject({ state: "context_busy" });
    ac.abort();
    release();
    expect(await first).toMatchObject({ state: "canceled" });
  });

  it("keeps a store outage on the kind lookup from failing the call", async () => {
    const h = harness();
    await up(h.store);
    vi.spyOn(h.store, "card").mockRejectedValueOnce(new PeerStoreUnavailable("redis down"));
    h.onSleep(async () => {
      for (const env of await h.store.lease("net", { ask: 1 })) {
        await finishTask(h.store, "net", env, "COMPLETED", { artifacts: [{ artifactId: "a", name: "answer", parts: [{ kind: "text", text: "ok" }] }] });
      }
    });
    expect((await h.delegator.call(baseCall())).state).toBe("completed");
  });

  it("treats a store outage on submit as unavailable", async () => {
    const h = harness();
    h.submitSpy.mockRejectedValueOnce(new PeerStoreUnavailable("redis down"));
    expect(await h.delegator.call(baseCall())).toEqual({ state: "unavailable", reason: "the peer task store is unavailable" });
    expect(h.metrics.render()).toContain('neotags_peer_tasks_total{peer="net",outcome="unavailable"} 1');
  });

  it("keeps polling through a store outage and reports a timeout at the local deadline", async () => {
    const h = harness();
    await up(h.store);
    vi.spyOn(h.store, "state").mockRejectedValue(new PeerStoreUnavailable());
    const out = await h.delegator.call(baseCall({ deadlineMs: 1_000 }));
    expect(out).toMatchObject({ state: "timeout", durationMs: 3_000 });
  });

  it("serialises two calls on the same context instead of tripping context_busy", async () => {
    const h = harness();
    await up(h.store);
    await h.store.hello("net", storedCard());
    const times: number[] = [];
    h.submitSpy.mockImplementation(async (t, o) => {
      times.push(h.clock.t);
      return h.rawSubmit(t, o);
    });
    h.onSleep(async () => {
      for (const env of await h.store.lease("net", { ask: 1 })) {
        await finishTask(h.store, "net", env, "COMPLETED", { artifacts: [{ artifactId: "a", name: "answer", parts: [{ kind: "text", text: "ok" }] }] });
      }
    });
    const [a, b] = await Promise.all([h.delegator.call(baseCall()), h.delegator.call(baseCall({ question: "second?" }))]);
    expect(a.state).toBe("completed");
    expect(b.state).toBe("completed");
    expect(times).toEqual([1_000_000, 1_000_500]);
  });

  it("records redacted question and answer on the span only with captureContent", async () => {
    const h = harness({ captureContent: true });
    const out = await runToFinal(
      h,
      "COMPLETED",
      { artifacts: [{ artifactId: "a", name: "answer", parts: [{ kind: "text", text: "password=hunter2-very-secret" }] }] },
      { question: "token: AKIAIOSFODNN7EXAMPLE" },
    );
    expect(out.state).toBe("completed");
    const task = (await flushed()).find((s) => s.name === "invoke_agent net")!;
    expect(JSON.parse(String(task.attributes["gen_ai.input.messages"]))).toEqual([{ role: "user", content: "token: [REDACTED]" }]);
    expect(JSON.parse(String(task.attributes["gen_ai.output.messages"]))).toEqual([{ role: "assistant", content: "password=[REDACTED]" }]);
  });
});
