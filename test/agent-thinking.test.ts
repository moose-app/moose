import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { obj, str } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { createAgent } from "../src/agent/index.js";
import { loadConfig } from "../src/config/index.js";
import { createLlmModels } from "../src/llm/models.js";

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y" };

type Chunk = Record<string, unknown>;
type AssistantMsg = { role?: string; content?: unknown; tool_calls?: { id?: string }[]; thinking_blocks?: unknown; [key: string]: unknown };

const chunk = (delta: Record<string, unknown>, finish?: string, usage?: { prompt_tokens: number; completion_tokens: number }): Chunk => ({
  id: "c",
  object: "chat.completion.chunk",
  model: "flash-model",
  choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  ...(usage && { usage }),
});

/** First assistant turn: reasoning, a signed thinking block, and a tool call. */
const thinkingToolTurn = () => [
  chunk({ role: "assistant" }),
  chunk({ reasoning_content: "Let me ", thinking_blocks: [{ type: "thinking", thinking: "Let me ", index: 0 }] }),
  chunk({ reasoning_content: "check.", thinking_blocks: [{ type: "thinking", thinking: "check.", index: 0 }] }),
  chunk({ thinking_blocks: [{ type: "thinking", thinking: "", signature: "sig-1", index: 0 }] }),
  chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "look", arguments: "{}" } }] }),
  chunk({}, "tool_calls", { prompt_tokens: 1, completion_tokens: 1 }),
];

const finalTurn = () => [chunk({ role: "assistant", content: "final answer" }), chunk({}, "stop", { prompt_tokens: 1, completion_tokens: 1 })];

describe("thinking_blocks replay in createAgent tool loops", () => {
  let server: Server | undefined;
  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  async function gateway(turns: Chunk[][], o: { maxRetries?: number; models?: string; agentChain?: string } = {}) {
    const seen: Record<string, unknown>[] = [];
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const b = JSON.parse(body) as Record<string, unknown>;
        seen.push(b);
        const chunks = turns[seen.length - 1] ?? turns[turns.length - 1] ?? [];
        res.writeHead(200, { "content-type": "text/event-stream" }).end(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const cfg = loadConfig(
      { ...base, MOOSE_CONFIG: "f" },
      () =>
        `llm:
  baseUrl: ${url}
  maxRetries: ${o.maxRetries ?? 0}
  models:
    ${o.models ?? "flash: { id: flash-model, reasoning: true }"}
  chains:
    agent: [${o.agentChain ?? "{ model: flash }"}]
    job: [{ model: flash }]
    gate: [{ model: flash }]
    summary: [{ model: flash }]
`,
    );
    const look: AgentTool<any> = {
      name: "look",
      label: "Look",
      description: "look at something",
      parameters: obj({ ok: str({ description: "what to look at" }) }),
      execute: async () => ({ content: [{ type: "text", text: "seen" }], details: undefined }),
    };
    const agent = createAgent(cfg, { systemPrompt: "You look at things.", tools: [look], guard: () => ({ ok: true }) });
    return { agent, seen };
  }

  const assistantOf = (request: Record<string, unknown>) => (request.messages as AssistantMsg[]).find((m) => m.role === "assistant" && m.tool_calls?.length);

  it("replays the streamed thinking blocks with the assistant message that made the tool call", async () => {
    const gw = await gateway([thinkingToolTurn(), finalTurn()]);
    await gw.agent.prompt("look at it");
    const last = gw.agent.state.messages.at(-1) as { role: string; content: { type: string; text?: string }[]; stopReason?: string };
    expect(last).toMatchObject({ role: "assistant", stopReason: "stop" });
    expect(last.content).toEqual([{ type: "text", text: "final answer" }]);

    expect(gw.seen).toHaveLength(2);
    const assistant = assistantOf(gw.seen[1]!);
    expect(assistant?.tool_calls?.map((c) => c.id)).toEqual(["call_1"]);
    expect(assistant?.thinking_blocks).toEqual([{ type: "thinking", thinking: "Let me check.", signature: "sig-1" }]);
  });

  it("retries a transient failure and replays the successful attempt's thinking blocks", async () => {
    const failed = [chunk({ role: "assistant" }, "502")];
    const gw = await gateway([failed, thinkingToolTurn(), finalTurn()], { maxRetries: 1 });
    await gw.agent.prompt("look at it");

    expect(gw.seen).toHaveLength(3);
    expect(assistantOf(gw.seen[2]!)?.thinking_blocks).toEqual([{ type: "thinking", thinking: "Let me check.", signature: "sig-1" }]);
  });

  it("sends no reasoning setting when the chain sets no effort, not even effortBody.none", async () => {
    const gw = await gateway([thinkingToolTurn(), finalTurn()], {
      models: "flash: { id: flash-model, reasoning: true, effortBody: { none: { chat_template_kwargs: { enable_thinking: false } } } }",
    });
    await gw.agent.prompt("look at it");

    // The chain's unset effort must send no reasoning field at all: the gateway's default applies.
    expect(gw.seen[0]).not.toHaveProperty("reasoning");
    expect(gw.seen[0]).not.toHaveProperty("chat_template_kwargs");
    expect(gw.seen[0]).not.toHaveProperty("thinking");
  });
});
