import { context, type Context, type Span } from "@opentelemetry/api";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { endChatSpan, endRunSpan, startChatSpan, startRunSpan, ToolSpans, withSpan } from "../src/telemetry/spans.js";
import type { HarnessEvent, HarnessJob, HarnessResult } from "./types.js";

const AGENT = "coding";

/**
 * A run's spans, built from the unified events, so every harness has them: `invoke_agent coding` over a `chat` per
 * model reply and an `execute_tool` per call. The content of single replies is not in the events; the prompt, the
 * closing words and the calls' input and output are recorded only with `captureContent`.
 */
export class HarnessTrace {
  private readonly span: Span;
  private readonly ctx: Context;
  private readonly tools: ToolSpans;
  private readonly captureContent: boolean;
  private chat: Span | undefined;

  constructor(private readonly job: HarnessJob, o: { harness: string; captureContent: boolean }) {
    const sessionId = job.sessionId ?? job.runId;
    this.captureContent = o.captureContent;
    this.span = startRunSpan({ agent: AGENT, runId: job.runId, sessionId, ...(job.traceparent && { traceparent: job.traceparent }) });
    this.span.setAttribute("neotags.harness.name", o.harness);
    this.ctx = withSpan(this.span, () => context.active(), { conversation: sessionId, agent: AGENT });
    this.tools = new ToolSpans({ captureContent: o.captureContent, parent: this.ctx });
  }

  /** `e` is already scrubbed; `costUsd` is the reply's, when the model has a price. */
  event(e: HarnessEvent, costUsd?: number): void {
    if (e.type === "progress" && e.phase === "turn") {
      this.closeChat("no usage reported");
      this.chat = this.startChat(this.job.model.id);
    } else if (e.type === "usage") {
      const model = this.job.model.id;
      const chat = this.chat ?? this.startChat(e.model ?? model);
      this.chat = undefined;
      endChatSpan(chat, { msg: reply(e, model, costUsd), captureContent: false });
    } else if (e.type === "tool_call" && e.phase === "start") {
      this.tools.start({ id: e.id, name: e.name, args: parsed(e.input) });
    } else if (e.type === "tool_call") {
      this.tools.end({ id: e.id, isError: e.isError, output: e.output });
    }
  }

  end(r: HarnessResult): void {
    const why = r.reason ?? "harness exited";
    this.closeChat(why);
    this.tools.closeAll(why);
    this.span.setAttributes({
      ...(r.harness.version && { "neotags.harness.version": r.harness.version }),
      ...(r.checksPassed !== undefined && { "neotags.harness.checks_passed": r.checksPassed }),
      "neotags.harness.commands_killed": r.commandsKilled,
      ...(r.patch && { "neotags.harness.patch_files": r.patch.files.length, "neotags.harness.patch_bytes": r.patch.diff.length }),
    });
    endRunSpan(this.span, {
      state: r.status === "finished" ? "done" : r.status === "cancelled" ? "cancelled" : "failed",
      answer: r.claim ?? "",
      question: this.job.prompt,
      // The message can quote the harness; the reason is the runner's own word.
      ...(r.reason && { errorType: r.reason, reason: this.captureContent && r.message ? r.message : r.reason }),
      steps: r.turns,
      toolCalls: r.toolCalls,
      usage: { inputTokens: r.usage.input, outputTokens: r.usage.output },
      model: this.job.model.id,
      captureContent: this.captureContent,
    });
  }

  private startChat(model: string): Span {
    return context.with(this.ctx, () =>
      startChatSpan({ model, priced: this.job.model.price !== undefined, purpose: AGENT, messages: [], captureContent: false }),
    );
  }

  private closeChat(why: string): void {
    if (this.chat) endChatSpan(this.chat, { error: why });
    this.chat = undefined;
  }
}

/** The event in the shape `endChatSpan` reads. */
function reply(e: Extract<HarnessEvent, { type: "usage" }>, model: string, costUsd: number | undefined): AssistantMessage {
  const { input, output, cacheRead, cacheWrite } = e;
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "proxy",
    model: e.model ?? model,
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens: input + output + cacheRead + cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costUsd ?? 0 },
    },
    stopReason: (e.stopReason ?? "stop") as AssistantMessage["stopReason"],
    timestamp: Date.now(),
  };
}

function parsed(input: string): unknown {
  try {
    return JSON.parse(input);
  } catch {
    return input; // Cut short.
  }
}
