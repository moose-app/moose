import { obj, str } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createLlmModels } from "../src/llm/models.js";
import { loadConfig } from "../src/config/index.js";
import { PiAgentRunner, type PiRunnerOptions } from "../src/runs/pi-runner.js";
import type { RunContext, RunInput, RunObserver } from "../src/runs/types.js";
import { SkillPackIndex } from "../src/skillpacks/index.js";
import { callTool, say, scripted, transcriptText, type Reply } from "./fake-stream.js";

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y" };
const cfgFor = (yaml: string) => loadConfig({ ...base, NEOTAGS_CONFIG: "f" }, () => yaml);
const cfg = cfgFor(`llm:
  baseUrl: http://gw.test/v1
  models:
    flash: { id: flash-model, reasoning: true, thinkingLevelMap: { max: max } }
  chains:
    agent: [{ model: flash, effort: high }]
    job: [{ model: flash, effort: high }]
    gate: [{ model: flash, effort: none }]
    summary: [{ model: flash, effort: low }]
`);

const index = new SkillPackIndex(new Map());
const input: RunInput = { source: "slack", sessionId: "s1", question: "why?" };

const tool = (name: string, out = "ok"): AgentTool<any> => ({
  name,
  label: name,
  description: name,
  parameters: obj({ q: str() }),
  execute: async () => ({ content: [{ type: "text" as const, text: out }], details: undefined }),
});

function setup(replies: Reply[], opts: Partial<PiRunnerOptions> = {}) {
  const llmModels = createLlmModels(cfg);
  const stream = scripted(replies);
  const runner = new PiAgentRunner({
    jobOnly: [],
    llmModels,
    index,
    botName: "moose",
    entries: { slack: [] },
    firstTokenTimeoutMs: 1000,
    maxRetries: 1,
    charsPerToken: 4,
    streamFn: stream,
    sleep: async () => {},
    ...opts,
  });
  return { runner, stream };
}

function ctxFor(softDeadline = 123_456) {
  const events: string[] = [];
  const observer: RunObserver = {
    toolStart: (c) => events.push(`start:${c.name}`),
    toolEnd: (c) => events.push(`end:${c.name}:${c.isError ? "error" : "ok"}`),
  };
  const ctx: RunContext = {
    runId: "r1",
    signal: new AbortController().signal,
    budget: { maxSteps: 30, softDeadline, maxInputTokens: 100_000 },
    observer,
  };
  return { ctx, events };
}

/** Tool names the transcript declares available via `toolsAdded` system messages. */
function offered(context: TranscriptContext): string[] {
  const names: string[] = [];
  for (const m of context.messages) {
    if (m.role !== "system" || !("toolsAdded" in m) || !Array.isArray(m.toolsAdded)) continue;
    for (const t of m.toolsAdded) if (typeof t === "object" && t !== null && "name" in t && typeof t.name === "string") names.push(t.name);
  }
  return names;
}

describe("RunInput.runTools", () => {
  it("builds tools from the run's softDeadline and offers them to the model", async () => {
    const { runner, stream } = setup([callTool("ask_peer", { q: "ping" }), say("done"), say("final")]);
    const seen: number[] = [];
    const { ctx, events } = ctxFor(987_654);
    await runner.run(
      {
        ...input,
        runTools: (run) => {
          seen.push(run.softDeadline);
          return [tool("ask_peer", "peer answer")];
        },
      },
      ctx,
    );
    expect(seen).toEqual([987_654]);
    expect(offered(stream.calls[0]!.context)).toContain("ask_peer");
    expect(events).toEqual(["start:ask_peer", "end:ask_peer:ok"]);
    expect(transcriptText(stream.calls[1]!.context)).toContain("peer answer");
  });

  it("merges runTools with tools and drops names already taken by shared tools or earlier run tools", async () => {
    const logs: unknown[][] = [];
    const { runner, stream } = setup([callTool("dup", { q: "x" }), say("done")], {
      tools: [tool("shared")],
      log: { warn: (...a: unknown[]) => void logs.push(a) } as never,
    });
    await runner.run(
      {
        ...input,
        tools: [tool("dup", "from tools"), tool("shared", "shadowed by shared")],
        // A shared tool name cannot be shadowed; an earlier run tool keeps its name against a later one.
        runTools: () => [tool("read_skill", "HIJACK"), tool("dup", "from runTools"), tool("extra")],
      },
      ctxFor().ctx,
    );
    const names = offered(stream.calls[0]!.context);
    expect(names).toContain("extra");
    expect(names).toContain("dup");
    expect(names.filter((n) => n === "read_skill")).toHaveLength(1);
    expect(transcriptText(stream.calls[1]!.context)).toContain("from tools");
    expect(transcriptText(stream.calls[1]!.context)).not.toContain("from runTools");
    expect(transcriptText(stream.calls[1]!.context)).not.toContain("HIJACK");
    expect(logs.length).toBeGreaterThanOrEqual(2);
  });

  it("does not offer or call runTools when it is absent", async () => {
    const { runner, stream } = setup([say("done")]);
    await runner.run(input, ctxFor().ctx);
    expect(offered(stream.calls[0]!.context)).not.toContain("ask_peer");
  });
});
