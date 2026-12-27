import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { MemoryClusterStore } from "../src/cluster-reader/store.js";
import { type ClusterReader, createClusterReader, K8S_TOOL } from "../src/cluster-reader/tool.js";
import { PiAgentRunner } from "../src/runs/pi-runner.js";
import { callTool, say, scripted } from "./fake-stream.js";
import { loadConfig } from "../src/config/index.js";
import type { RunHandle, SubmitResult } from "../src/runs/manager.js";
import { createRunManager, type RunInput, type RunObserver, type RunResult } from "../src/runs/index.js";
import { SkillPackIndex } from "../src/skillpacks/index.js";
import { createLlmModels } from "../src/llm/models.js";
import { parseAlertEvent } from "../src/triage/event.js";
import { Ledger } from "../src/triage/ledger.js";
import type { TriageOutput } from "../src/triage/output.js";
import { renderFollowUp, type Rendered } from "../src/triage/render.js";
import { TriageService, type TriageSlack } from "../src/triage/service.js";
import { MemoryTriageState } from "../src/triage/state.js";
import { MemoryArtifactStore } from "../src/artifacts/index.js";

// A triage whose cluster could not be read says so in its reply, by code, whatever the model wrote.

const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", O2_AGENT_API_KEY: "k", NEOTAGS_CONFIG: "f" };
const cfg = loadConfig(env, () => `
mcp: { servers: [{ name: o2, url: http://o2.test/mcp, allowTools: [SearchSQL] }] }
o2Gateway: { enabled: true }
skillPacks: { packs: [p] }
agent: { entries: { triage: [p] } }
triage: { enabled: true, channels: [C1], platforms: [{ baseUrl: https://o2.example.com/, orgs: { default: o2 } }], burst: { quietSec: 0 } }
llm: { baseUrl: http://gw.test/v1, model: m }
`);
const log = pino({ level: "silent" });
const alert = parseAlertEvent({
  type: "message_metadata_posted",
  channel_id: "C1",
  message_ts: "1796549775.173209",
  metadata: { event_type: "o2_alert", event_payload: { v: 1, org: "default", alert_id: "3N41mN98noPaX3Ie15ZkXSLujKB", alert_name: "PodRestarts", group_key: "cluster=a", group_labels: { cluster: "a" }, firing_started_at: 1796549774980630, status: "firing", priority: 3, refire_count: 0, base_url: "https://o2.example.com/" } },
})!;
const out: TriageOutput = { verdict: "false_positive", confidence: "high", urgency: "no_action", state: "ok", summary: "All fine [E1]", problem: "p", cause: "c", impact: "i", actions: [], evidence: [{ id: "E1", label: "pods" }] };

const readerCfg = loadConfig({ ...env, A_KEY: "a".repeat(40) }, () => `
clusterReaders: { clusters: { cluster-a: { keyFromEnv: A_KEY } } }
llm: { baseUrl: http://gw.test/v1, model: m }
`);

/** `noData(phase)`: whether that run's one k8s_read failed; undefined: the run made no call. */
async function triage(noData?: (phase: string | undefined) => boolean | undefined, clusters?: Pick<ClusterReader, "offline">, queryOf: (phase: string | undefined) => string = () => "pods") {
  const shown: Rendered[] = [];
  const slack = { reply: async () => "1.1", update: async (_c: string, _t: string, m: Rendered) => void shown.push(m), message: async (_c: string, ts: string) => ({ ts, text: "x" }), thread: async () => [], replies: async () => [], permalink: async () => undefined, notice: async () => {} } as unknown as TriageSlack;
  const runs = {
    submit(input: RunInput, observer: RunObserver = {}): SubmitResult {
      const isError = noData?.(input.phase);
      if (isError !== undefined) {
        input.annotateTool?.({ id: "k", name: K8S_TOOL, args: { cluster: "cluster-a", query: queryOf(input.phase) }, isError });
        observer.toolEnd?.({ id: "k", name: K8S_TOOL, isError, output: "…", data: { cluster: "cluster-a", query: queryOf(input.phase), ...(isError && { noData: "unavailable" }) } });
      }
      const result: RunResult = { id: "r", sessionId: "s", state: "done", answer: "", output: out, steps: 1, toolCalls: 1, usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 };
      return { ok: true, run: { id: "r", result: Promise.resolve(result) } as unknown as RunHandle };
    },
  };
  const store = new MemoryArtifactStore();
  const t = new TriageService({ cfg, runs, slack, state: new MemoryTriageState(), store, log, ...(clusters && { clusters }) });
  await t.onAlert(alert);
  expect(await t.drain(1000)).toBe(true);
  const key = (await store.list("triage/")).keys.find((k) => k.endsWith("run.json"))!;
  return { shown: shown.map((m) => JSON.stringify(m.blocks)), record: JSON.stringify((await store.get(key))!.body) };
}

describe("triage without cluster data", () => {
  it("names the cluster in the reply and in the record, though the answer says all is fine", async () => {
    const { shown, record } = await triage(() => true);
    expect(shown.at(-1)).toContain("Missing cluster data");
    expect(shown.at(-1)).toContain("cluster-a");
    expect(record).toContain("unreadClusters");
  });

  it("drops a first look's gap that the full run read", async () => {
    const { shown } = await triage((phase) => phase === "first_look");
    expect(shown.some((s) => s.includes("Missing cluster data"))).toBe(true);
    expect(shown.at(-1)).not.toContain("Missing cluster data");
  });

  it("keeps a gap that the full run covered with another query only", async () => {
    const { shown } = await triage((phase) => phase === "first_look", undefined, (phase) => (phase === "first_look" ? "logs" : "pods"));
    expect(shown.at(-1)).toContain("Missing cluster data");
  });

  it("says it in the reply to a follow-up whose own read failed", async () => {
    const shown: Rendered[] = [];
    let posted: unknown;
    const slack = { reply: async (_c: string, _t: string, _m: Rendered, metadata: unknown) => ((posted ??= metadata), "1.1"), update: async (_c: string, _t: string, m: Rendered) => void shown.push(m), message: async (_c: string, ts: string) => ({ ts, text: "x" }), thread: async () => [{ ts: alert.ts, text: "alert" }, { ts: "1.1", text: "triage", user: "UBOT", metadata: posted }], replies: async () => [], permalink: async () => undefined, notice: async () => {} } as unknown as TriageSlack;
    const runs = {
      submit(input: RunInput, observer: RunObserver = {}): SubmitResult {
        const followup = input.phase === "followup";
        if (followup) observer.toolEnd?.({ id: "k", name: K8S_TOOL, isError: true, output: "…", data: { cluster: "cluster-a", query: "pods", noData: "timeout" } });
        const result: RunResult = { id: "r", sessionId: "s", state: "done", answer: followup ? "Fine." : "", output: out, steps: 1, toolCalls: 1, usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1 };
        return { ok: true, run: { id: "r", result: Promise.resolve(result) } as unknown as RunHandle };
      },
    };
    const t = new TriageService({ cfg, runs, slack, state: new MemoryTriageState(), store: new MemoryArtifactStore(), log });
    await t.onAlert(alert);
    expect(await t.drain(1000)).toBe(true);
    expect(JSON.stringify(shown.at(-1)!.blocks)).not.toContain("Missing cluster data");
    expect(await t.onFollowUp({ channel: "C1", ts: "1796549900.000100", threadTs: alert.ts, user: "U1", text: "and the pods?", botUserId: "UBOT" })).toBe(true);
    expect(await t.drain(1000)).toBe(true);
    expect(JSON.stringify(shown.at(-1)!.blocks)).toContain("Missing cluster data");
  });

  it("says it in follow-ups and in Chinese", () => {
    const m = renderFollowUp({ answer: "ok", refs: new Map(), labels: new Map(), lang: "zh", footer: { queries: 1, seconds: 1 }, unreadClusters: ["cluster-a"] });
    expect(JSON.stringify(m.blocks)).toContain("缺少集群数据");
  });

  it("numbers a cluster read as evidence, and not a failed one", () => {
    const l = new Ledger(() => undefined);
    const args = { cluster: "cluster-a", query: "pods" };
    expect(l.annotate({ id: "1", name: K8S_TOOL, args, isError: true })).toBeUndefined();
    expect(l.annotate({ id: "2", name: K8S_TOOL, args, isError: false })).toContain("[E1]");
    expect(l.get("E1")).toMatchObject({ server: "cluster:cluster-a", tool: K8S_TOOL, args });
    l.record({ id: "1", name: K8S_TOOL, output: "", data: { cluster: "cluster-a", query: "pods", noData: "timeout" } });
    expect(l.unreadClusters()).toEqual(["cluster-a"]);
  });
});

it("gives a run the tools its entry gets", async () => {
  const seen: string[] = [];
  const runs = createRunManager(cfg, { llmModels: createLlmModels(cfg), index: new SkillPackIndex(), log, tools: (i) => (seen.push(i.source), []) });
  // The model call itself fails (no gateway): what matters is which run the tools were asked for.
  const s = runs.submit({ source: "triage", sessionId: "s", question: "q" });
  if (!s.ok) throw new Error(s.message);
  s.run.cancel("done");
  await s.run.result;
  expect(seen).toEqual(["triage"]);
});

// Through the real runner: a failed read's data must survive pi's error path to reach the ledger.
it("records a gap from a real k8s_read call of an agent run", async () => {
  const reader = createClusterReader({ cfg: readerCfg, isDraining: () => false, log })!;
  const runner = new PiAgentRunner({
    jobOnly: [],
    llmModels: createLlmModels(readerCfg),
    index: new SkillPackIndex(),
    botName: "moose",
    entries: {},
    tools: reader.tools({ source: "triage" }),
    guard: reader.guard,
    firstTokenTimeoutMs: 1000,
    maxRetries: 0,
    charsPerToken: 4,
    streamFn: scripted([callTool(K8S_TOOL, { cluster: "cluster-a", query: "pods" }), say("All healthy.")]),
  });
  const ledger = new Ledger(() => undefined);
  await runner.run(
    { source: "triage", sessionId: "s", question: "q", annotateTool: ledger.annotate },
    { runId: "r", signal: new AbortController().signal, budget: { maxSteps: 5, softDeadline: Number.MAX_SAFE_INTEGER, maxInputTokens: 100_000 }, observer: { toolEnd: (c) => ledger.record(c) } },
  );
  expect(ledger.unreadClusters()).toEqual(["cluster-a"]);
  expect(ledger.entries()).toEqual([]);
});

it("counts not found and a refused query as neither a gap nor a read", async () => {
  const store = new MemoryClusterStore();
  await store.seen("cluster-a");
  const reader = createClusterReader({ cfg: readerCfg, store, isDraining: () => false, log })!;
  const tool = reader.tools({ source: "triage" })[0]!;
  for (const code of ["not_found", "bad_request"] as const) {
    const answered = tool.execute("c", { cluster: "cluster-a", query: "nodes" });
    let taken;
    while (!(taken = await store.take("cluster-a"))) await new Promise((r) => setTimeout(r, 5));
    await store.complete("cluster-a", taken.id, { ok: false, code, message: "no" });
    expect((await answered).details).toBeUndefined();
  }
});

describe("an alert naming a cluster whose reader is down", () => {
  it("counts only configured clusters that are not up", async () => {
    const store = new MemoryClusterStore();
    const reader = createClusterReader({ cfg: readerCfg, store, isDraining: () => false, log })!;
    expect(await reader.offline(["cluster-a", "cluster-a", "elsewhere", "toString", undefined])).toEqual(["cluster-a"]);
    await store.seen("cluster-a");
    expect(await reader.offline(["cluster-a"])).toEqual([]);
  });

  it("is named in the reply though no run asked", async () => {
    const { shown } = await triage(undefined, { offline: async (names) => names.filter((n): n is string => n === "a") });
    expect(shown.at(-1)).toContain("Missing cluster data");
  });

  it("stays named when only the first look failed and the full run read nothing", async () => {
    const { shown } = await triage((phase) => (phase === "first_look" ? true : undefined));
    expect(shown.at(-1)).toContain("Missing cluster data");
  });
});
