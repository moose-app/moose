import { createRequire } from "node:module";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { getCurrentTools, getDeclaredTools, toToolDeclaration, type AssistantMessage, type JsonObject, type Tool, type ToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { EXECUTED_ARGS, executedArgs } from "../agent/executed.js";
import { KEPT, type EarlierCall } from "../agent/parts.js";
import type { Json } from "../store/index.js";
import type { Step, Transcript } from "./journal.js";
import { SUBMIT_TOOL, submitOutputTool } from "./output.js";
import { capturedTurn, type CapturedTurn } from "./stream.js";

// Going on with a run from its transcript (docs/design/033-session-log.md §5): the model must get exactly what it was
// sent before, whatever this version of the bot would send.

/** The version of pi that writes this process's transcripts. */
export const PI_VERSION: string = (createRequire(import.meta.url)("@earendil-works/pi-agent-core/package.json") as { version: string }).version;
/** Versions whose transcripts this one goes on from; each has a fixture in test/fixtures/transcripts/. */
export const READS_PI: readonly string[] = ["1.12.0"];

/** Key of a tool result's `details` with what the run's caller keeps of the call (`RunInput.keep`). */
const NOTED = "mooseNoted";
const MAX_ARGS_CHARS = 16_000;

export const isAnswer = (m: AgentMessage): m is AssistantMessage => m.role === "assistant";
export const isResult = (m: AgentMessage): m is ToolResultMessage => m.role === "toolResult";
export const callsOf = (m: AssistantMessage): ToolCall[] => m.content.filter((c): c is ToolCall => c.type === "toolCall");
/** One that failed or was cut off is not part of what is sent later. */
export const stands = (m: AgentMessage): boolean => !isAnswer(m) || (m.stopReason !== "error" && m.stopReason !== "aborted");

const detail = (m: AgentMessage, key: string): Json | undefined => (isResult(m) ? ((m.details as Record<string, Json> | undefined)?.[key]) : undefined);

/** A call's result as pi sends it. Of `details`, which no model sees and which may hold a whole query result, only what going on needs. */
export function resultMessage(call: Pick<ToolCall, "id" | "name">, o: { result: { content?: ToolResultMessage["content"]; details?: unknown }; isError: boolean; durationMs?: number }, noted: Json | undefined): ToolResultMessage {
  const args = executedArgs(o.result);
  const kept = (o.result.details as Record<string, unknown> | undefined)?.[KEPT];
  const details = {
    ...(args !== undefined && JSON.stringify(args).length <= MAX_ARGS_CHARS && { [EXECUTED_ARGS]: args }),
    ...(kept !== undefined && { [KEPT]: kept }),
    ...(noted !== undefined && { [NOTED]: noted }),
  };
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: o.result.content ?? [],
    ...(Object.keys(details).length > 0 && { details: details as JsonObject }),
    isError: o.isError,
    ...(o.durationMs !== undefined && { durationMs: o.durationMs }),
    timestamp: Date.now(),
  };
}

/** The calls that have a result, for the run's own tools. */
export function earlierCalls(steps: readonly Step[]): EarlierCall[] {
  const calls = new Map(steps.flatMap((s) => (isAnswer(s.message) ? [[s.turn, callsOf(s.message)] as const] : [])));
  return steps.flatMap(({ message: m, turn, call }) => {
    if (!isResult(m)) return [];
    const kept = detail(m, KEPT);
    return [{ name: m.toolName, args: calls.get(turn)?.[call!]?.arguments, isError: m.isError, ...(kept !== undefined && { kept }) }];
  });
}

/** What the run's caller kept (`RunInput.keep`), in order. */
export const notedIn = (steps: readonly Step[]): Json[] => steps.flatMap((s) => detail(s.message, NOTED) ?? []);

/** The model that gave the latest answer: its thinking is of use to no other. */
export function modelOf(steps: readonly Step[]): { provider: string; id: string } | undefined {
  const m = steps.map((s) => s.message).findLast(isAnswer);
  return m && { provider: m.provider, id: m.model };
}

/** The thinking blocks that go with the answers so far. */
export const thinkingOf = (steps: readonly Step[]): CapturedTurn[] =>
  steps.flatMap(({ message: m, thinking }) => (isAnswer(m) && thinking ? [capturedTurn({ provider: m.provider, id: m.model }, m, thinking)] : []));

const parametersOf = (t: Tool) => JSON.stringify(toToolDeclaration(t).parameters);

/** Whether the run's caller still wants the output that the run was told to give: another schema could never be met. */
export function takesOutput({ system }: Transcript, schema: Record<string, unknown> | undefined): boolean {
  const told = getDeclaredTools([system]).find((t) => t.name === SUBMIT_TOOL);
  return (told && parametersOf(told)) === (schema && parametersOf(submitOutputTool(schema, () => {})));
}

/**
 * The tools as the model was told of them, run by this version's code. One that is gone, or takes other arguments now,
 * stays declared, since a changed declaration would change what was sent before, and answers that it cannot be called.
 */
export function asDeclared(declared: readonly Tool[], now: readonly AgentTool<any>[]): AgentTool<any>[] {
  const byName = new Map(now.map((t) => [t.name, t]));
  return declared.map((d): AgentTool<any> => {
    const t = byName.get(d.name);
    if (t && parametersOf(t) === parametersOf(d)) return { ...t, description: d.description, parameters: d.parameters };
    const text = `${d.name} is ${t ? "another tool now" : "gone"}: the bot was restarted with another version or configuration while this run went on. Go on without it.`;
    return { name: d.name, label: d.name, description: d.description, parameters: d.parameters, execute: async () => ({ content: [{ type: "text", text }], details: undefined, isError: true }) };
  });
}

/** The tools of the calls that have no result. */
export function openTools(steps: readonly Step[]): Set<string> {
  const at = steps.findLastIndex((s) => isAnswer(s.message));
  const answer = steps[at]?.message;
  const ended = new Set(steps.slice(at + 1).map((s) => s.call));
  return new Set(answer && isAnswer(answer) ? callsOf(answer).flatMap((c, i) => (ended.has(i) ? [] : [c.name])) : []);
}

/**
 * The tools that a run which has waited was told of and that are gone now, by name. Of its open calls also those that
 * take other arguments: what such a call waited for would be lost to it.
 */
export function goneTools({ system, steps }: Transcript, now: readonly AgentTool<any>[]): string[] {
  const open = openTools(steps);
  const byName = new Map(now.map((t) => [t.name, t]));
  return getCurrentTools([system, ...steps.map((s) => s.message)])
    .filter((d) => {
      const t = byName.get(d.name);
      return !t || (open.has(d.name) && parametersOf(t) !== parametersOf(d));
    })
    .map((d) => d.name);
}

/** What of a transcript goes to the model, message by message, to compare one with another. */
export function sent(messages: readonly AgentMessage[], thinking: readonly CapturedTurn[]): string[] {
  const part = (m: AgentMessage): unknown[] => {
    if (isAnswer(m)) return [m.role, m.content, m.provider, m.model];
    if (isResult(m)) return [m.role, m.toolCallId, m.toolName, m.content, m.isError];
    if (m.role === "system") return [m.role, m.content, m.sections, m.toolsAdded, m.toolsRemoved];
    return [m.role, m.content];
  };
  return [...messages.filter(stands).map(part), thinking].map((x) => JSON.stringify(x));
}
