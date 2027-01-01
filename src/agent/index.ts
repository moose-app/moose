export { codeResult, EXECUTED_ARGS, executedArgs, RESULT_DATA, resultData, SPAN_ATTRIBUTES, spanAttributes } from "./executed.js";
import { Agent, type AgentEvent, type AgentTool, type BeforeToolCallResult, type StreamFn, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Config, Effort } from "../config/index.js";
import type { Decision } from "../guardrails/policy.js";
import { endChatSpan, startChatSpan, ToolSpans, type ChatRequest } from "../telemetry/spans.js";
import { executedArgs, spanAttributes } from "./executed.js";
import { promptMessages } from "./message.js";
import { createLlmModels, isPriced, type LlmModels } from "../llm/models.js";
import { resilientStream } from "../runs/stream.js";

/** The configured effort as a pi thinking level; unset leaves the gateway's default. */
export const thinkingLevel = (e: Effort | undefined): ThinkingLevel | undefined => (e === undefined ? undefined : e === "none" ? "off" : e);

/** Decides, in code, whether a tool call may run. The model cannot bypass or override it. */
/** `packs`: the skill packs of the run making the call (agent runs only), for checks scoped to them. */
export type ToolGuard = (call: { id?: string; name: string; args: unknown; packs?: readonly string[] }) => Decision | Promise<Decision>;

/** Adapt a guardrail decision to pi's `beforeToolCall` hook; a denial is reported back to the model. */
export function toBeforeToolCall(guard: ToolGuard, onDenied?: (toolCallId: string, reason: string) => void) {
  return async ({ toolCall, args }: { toolCall: { id: string; name: string }; args: unknown }): Promise<BeforeToolCallResult | undefined> => {
    const d = await guard({ id: toolCall.id, name: toolCall.name, args });
    if (d.ok) return undefined;
    onDenied?.(toolCall.id, d.reason);
    return { block: true, reason: `Not allowed: ${d.reason}` };
  };
}

/** Text of a tool result as the model sees it; images and other parts as `[type]`. */
export function toolOutput(result: unknown): string {
  const content = ((result as { content?: unknown })?.content ?? []) as { type: string; text?: string }[];
  return content.map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type}]`)).join("\n");
}

/** One `execute_tool` span per tool call of `agent`; denials are reported through the returned spans' `denied`. */
export function traceToolCalls(agent: { subscribe(listener: (ev: AgentEvent) => void): unknown }, spans: ToolSpans): void {
  agent.subscribe((ev) => {
    if (ev.type === "tool_execution_start") spans.start({ id: ev.toolCallId, name: ev.toolName, args: ev.args });
    else if (ev.type === "tool_execution_end") {
      const args = executedArgs(ev.result);
      const attributes = spanAttributes(ev.result);
      spans.end({ id: ev.toolCallId, isError: ev.isError, output: toolOutput(ev.result), ...(args !== undefined && { args }), ...(attributes && { attributes }) });
    }
    else if (ev.type === "agent_end") spans.closeAll("the agent stopped before the tool finished");
  });
}

export interface AgentSpec {
  systemPrompt: string;
  tools: AgentTool<any>[];
  guard: ToolGuard;
}

/** The chat span request of one agent model turn: the createAgent loop and the RunManager's runner build it alike. */
export function agentChatRequest(
  model: { id: string },
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  o: { captureContent: boolean; chain?: string; gateway?: string; effort?: string; phase?: string; attempt?: number; images?: number },
): ChatRequest {
  return {
    model: model.id,
    chain: o.chain ?? "agent",
    ...(o.gateway && { gateway: o.gateway }),
    ...(o.effort && { effort: o.effort }),
    purpose: "agent",
    ...(o.images && { images: o.images }),
    ...(o.phase && { phase: o.phase }),
    ...(o.attempt !== undefined && { attempt: o.attempt }),
    ...(options?.maxTokens !== undefined && { maxTokens: options.maxTokens }),
    ...(options?.temperature !== undefined && { temperature: options.temperature }),
    // The system prompt is the transcript's first message. Walked only when recorded: it grows every turn.
    messages: () => promptMessages(context.messages),
    captureContent: o.captureContent,
  };
}

/** A tool-using agent on the configured gateway. Every tool call passes `guard` first. */
export function createAgent(cfg: Config, spec: AgentSpec, llmModels: LlmModels = createLlmModels(cfg)): Agent {
  const step = llmModels.policy.steps("agent")[0];
  const effort = step?.effort;
  const level = thinkingLevel(effort);
  const tools = new ToolSpans({ captureContent: cfg.telemetry.captureContent });
  const agent = new Agent({
    initialState: {
      systemPrompt: spec.systemPrompt,
      model: llmModels.model,
      tools: spec.tools,
      ...(level && { thinkingLevel: level }),
    },
    // Same stream wrapper as the RunManager's runner: thinking-block capture/replay (a thinking model fails its
    // second tool-loop request without it), transient retries, and the request-body fields a one-shot call adds.
    streamFn: resilientStream(llmModels.models.streamSimple.bind(llmModels.models), {
      firstTokenMs: cfg.llm.failover.firstTokenTimeoutSec * 1000,
      idleMs: cfg.llm.timeoutMs,
      maxRetries: cfg.llm.maxRetries,
      ...(cfg.llm.extraBody && { extraBody: cfg.llm.extraBody }),
      ...(step?.effortBody && { effortBody: step.effortBody }),
      // Unconditional like the runner's (pi-runner.ts): an unset chain effort sends no reasoning setting at all,
      // not the "none" effortBody, leaving the gateway's default.
      effort: () => effort,
      // Resolved sampling temperature: a number sends it, null sends none.
      ...(typeof step?.temperature === "number" && { temperature: step.temperature }),
      // One chat span per gateway request, retries included; `priced` records the model's cost.
      onAttempt: (attempt, request, options) => {
        const span = startChatSpan({
          ...agentChatRequest(llmModels.model, request, options, {
            captureContent: cfg.telemetry.captureContent,
            ...(step?.gateway && { gateway: step.gateway }),
            ...(effort && { effort }),
            attempt,
          }),
          priced: isPriced(llmModels.model),
        });
        return (msg) => endChatSpan(span, { msg, captureContent: cfg.telemetry.captureContent });
      },
    }),
    beforeToolCall: toBeforeToolCall(spec.guard, (id, reason) => tools.denied(id, reason)),
  });
  traceToolCalls(agent, tools);
  return agent;
}
