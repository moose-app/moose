import { Agent, runToolCall, type AgentEvent, type AgentMessage, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { getCurrentTools, type AssistantMessage, type ToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { context as otelContext, trace } from "@opentelemetry/api";
import type { Logger } from "pino";
import { agentChatRequest, codeResult, executedArgs, resultData, thinkingLevel, toBeforeToolCall, toolOutput, traceToolCalls, type ToolGuard } from "../agent/index.js";
import { isConfidential, mayRepeat, type RunPart, type WaitFor, waitOf, wasConfidential } from "../agent/parts.js";
import { isBudgetExceeded } from "../llm/breaker.js";
import { ModelUnavailableError, isRequestError } from "../llm/client.js";
import { isPriced, type LlmModel, type LlmModels, type ModelPolicy } from "../llm/models.js";
import type { Effort } from "../config/index.js";
import { answerLang } from "../lang.js";
import type { PeerConsult, RunConsult } from "../peers/contract.js";
import { endChatSpan, startChatSpan, ToolSpans, traceparentOf } from "../telemetry/spans.js";
import { packsVersion, SkillPackIndex, skillPackTools, type SkillPack } from "../skillpacks/index.js";
import { commandLost, EXEC_TOOL } from "../sandbox/index.js";
import { compactToBudget } from "./budget.js";
import type { LastTurn, Step, Transcript } from "./journal.js";
import { MAX_INVALID_SUBMITS, SUBMIT_TOOL, submitOutputTool } from "./output.js";
import { finalPrompt, systemPrompt, userPrompt } from "./prompt.js";
import { asDeclared, callsOf, earlierCalls, goneTools, isAnswer, isResult, modelOf, notedIn, openTools, resultMessage, stands, thinkingOf } from "./resume.js";
import { resilientStream } from "./stream.js";
import { RunAbort, RunError, type AgentRunner, type RunContext, type RunInput, type RunOutcome, type RunSource } from "./types.js";

export interface PiRunnerOptions {
  llmModels: Pick<LlmModels, "models" | "policy">;
  index: SkillPackIndex;
  botName: string;
  /** Skill packs in the system prompt per entry (agent.entries). */
  entries: Partial<Record<RunSource, string[]>>;
  /**
   * Packs only routines and agents that events start use (`jobOnlyPacks`): hidden from every other entry's runs. Required, so that a runner built
   * without it cannot hand routine-only instructions to a question's run.
   */
  jobOnly: readonly string[];
  /**
   * More tools (MCP) next to read_skill / read_skill_ref; a function is read at the start of every run, with its
   * input and skill packs, and again if the run starts over on another model. What it registers with `onEnd` runs when
   * that attempt ends, however it ends (run-scoped clients).
   */
  tools?: AgentTool<any>[] | ((run: { packs: readonly string[]; input: RunInput; signal: AbortSignal; onEnd: (f: () => unknown) => void }) => AgentTool<any>[] | Promise<AgentTool<any>[]>);
  /** Data sources (MCP servers) that are down at the start of a run; the system prompt names them. */
  unavailable?: (input: RunInput) => string[];
  /** Checked after the built-in rule that only registered tools run. */
  guard?: ToolGuard;
  /** Resolves peers for a run whose `input.peers` is set (their tools and prompt notes); absent: no peers. */
  peerConsult?: PeerConsult;
  firstTokenTimeoutMs: number;
  /** A streamed request whose output stalls this long is aborted (llm.timeoutMs). */
  idleTimeoutMs?: number;
  maxRetries: number;
  extraBody?: Record<string, unknown>;
  temperature?: number;
  charsPerToken: number;
  /** Put prompts, replies and tool input/output on trace spans (telemetry.captureContent), redacted. */
  captureContent?: boolean;
  log?: Pick<Logger, "warn">;
  now?: () => number;
  /** Replaces llmModels.models.streamSimple (tests). */
  streamFn?: StreamFn;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const OBSERVED_OUTPUT_CHARS = 4000;

const cutNote = (question: string) => (answerLang(question) === "zh" ? "\n\n_（回答被中断，请重新提问）_" : "\n\n_(The answer was cut off; please ask again.)_");

const textOf = (m: AssistantMessage | undefined): string =>
  (m?.content ?? [])
    .filter((c): c is Extract<typeof c, { type: "text" }> => c.type === "text")
    .map((c) => c.text)
    .join("")
    .trim();

/** A structured run's result: the output, and as the answer (logs, spans) the same as JSON. */
const submitted = (value: unknown) => ({ answer: JSON.stringify(value), output: value });

/**
 * The packs of `index` a run may list and read. Step packs never: only the pipeline engine uses them, whatever a
 * run's `packs` say (startup checks that no routine names one; this does not rely on it).
 */
const packView = (index: SkillPackIndex, keep: (p: SkillPack) => boolean) =>
  new SkillPackIndex(
    new Map(
      index
        .list()
        .filter((p) => !p.pipeline && keep(p))
        .map((p) => [p.name, p]),
    ),
  );

const lastAssistant = (messages: AgentMessage[]): AssistantMessage | undefined => messages.findLast(isAnswer);

/** The result of a call that was cut off and may not be made again. */
const UNKNOWN_OUTCOME =
  "Nobody knows whether this call ran: the bot was restarted before its result was stored. It was not made again. Check what it changed before you rely on it, and call it again only if that shows that it did not run.";
/** In place of a wait that the session log cannot bring the run back from. */
const NO_WAIT = "This cannot be waited for in this run: a message of it could not be stored. Go on without it, and say so.";
/** As pi answers the calls of a message that hit the output limit. */
const cutOff = (name: string) => `Tool call "${name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`;

/** The model's budget was used up before it answered anything, so another model can take the run from the start. */
class BudgetExceededError extends RunError {}

/**
 * AgentRunner on pi-agent-core. One run = one model from its chain (one breaker lease; if its first request
 * finds the model's budget used up, the run starts over on the next model): investigation
 * turns at the chain's `effort` with tools, then, when tools were used and `finalEffort` differs, one more turn
 * without tools at `finalEffort` that writes the answer. A budget running out (steps, time, context) ends the
 * investigation the same way, and the run is reported as budget_exhausted.
 *
 * A run with an `outputSchema` answers through `submit_output` instead of text: the run ends at the first call that
 * validates. If the investigation ends without one, or a budget runs out, the last turn has `submit_output` as its
 * only tool. One invalid call gets its errors back to fix; a second, or no call at all, fails the run.
 * A run takes its model from `input.chain`; without one, a job run (routine) from `job`, every other from `agent`.
 *
 * With `ctx.journal` each message is stored before anything follows from it, and with its `before` the run goes on from
 * there: on the same model if it can, with the prompt and tool definitions of that time, its budgets as they were left.
 * Before a request that follows a turn it is given what was said in its thread meanwhile (`journal.added`).
 * A call that waits (`waits`) ends its part as `waiting` once the others of its turn have ended. After a wait it goes on
 * only with all it had: else it waits again, for what is missing.
 */
export class PiAgentRunner implements AgentRunner {
  /** What every non-job run sees; it depends only on startup config, so it is built once. */
  private readonly interactive: SkillPackIndex;

  constructor(private o: PiRunnerOptions) {
    const jobOnly = new Set(o.jobOnly);
    this.interactive = packView(o.index, (p) => !jobOnly.has(p.name));
  }

  async run(input: RunInput, ctx: RunContext): Promise<RunOutcome> {
    const { o } = this;
    const chain = input.chain ?? (input.source === "job" ? "job" : "agent");
    // Images go only to a model that takes them; the entry has checked that one exists and said so when not.
    const images = input.images?.length && o.llmModels.policy.sees(chain) ? input.images : undefined;
    // Resolved once per run, before failover: an offered run is counted once, not once per model attempt.
    let consult: RunConsult | undefined;
    if (input.peers && o.peerConsult) {
      const active = trace.getSpan(otelContext.active());
      const traceparent = (active && traceparentOf(active)) ?? input.traceparent;
      try {
        consult = await o.peerConsult.forRun({ ...input.peers, ...(traceparent && { traceparent }) });
      } catch (err) {
        o.log?.warn({ runId: ctx.runId, err }, "peer consult unavailable");
      }
    }
    const tried: LlmModel[] = [];
    let budgetError: BudgetExceededError | undefined;
    // Without a step it was lost right after it had started over: it begins, in the time that is left.
    let before = ctx.journal?.before?.steps.length ? ctx.journal.before : undefined;
    const first = before && modelOf(before.steps);
    for (;;) {
      const picked = o.llmModels.policy.pick(chain, { vision: !!images, skip: tried, ...(first && { first }) });
      if (!picked) {
        if (budgetError) throw budgetError;
        if (before && ctx.journal?.waited)
          return { state: "waiting", answer: "", missing: ["model"], without: [...ctx.journal.waited.without], steps: 0, toolCalls: 0, usage: { inputTokens: 0, outputTokens: 0 } };
        const last = o.llmModels.policy
          .steps(chain)
          .map((s) => s.breaker.lastError)
          .find(Boolean);
        throw new RunError(new ModelUnavailableError(chain, last).message, "model_unavailable");
      }
      try {
        return await this.attempt(input, ctx, chain, picked, images, consult, before);
      } catch (err) {
        // Past the soft deadline too little time is left to investigate from the start.
        if (!(err instanceof BudgetExceededError) || ctx.signal.aborted || (o.now?.() ?? Date.now()) >= ctx.budget.softDeadline) throw err;
        budgetError = err;
        tried.push(picked.step.model);
        await ctx.journal?.restart();
        before = undefined;
      }
    }
  }

  /** The run on one model, from the start or from where `before` ends. */
  private async attempt(
    input: RunInput,
    ctx: RunContext,
    chain: string,
    { step, lease }: NonNullable<ReturnType<ModelPolicy["pick"]>>,
    images: RunInput["images"],
    consult: RunConsult | undefined,
    before: Transcript | undefined,
  ): Promise<RunOutcome> {
    const { o } = this;
    const { journal } = ctx;
    const now = () => o.now?.() ?? Date.now();
    const usage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      stopReasons: {} as Record<string, number>,
      maxResponseOutputTokens: 0,
      maxOutputTokens: step.model.maxTokens,
    };
    // The picked model's resolved temperature (number sends it, null sends none); fall back to the runner's
    // global option only when a step carries no resolved value.
    const resolvedTemperature = step.temperature !== undefined ? step.temperature : o.temperature;
    const stats = {
      steps: 0,
      toolCalls: 0,
      peerCalls: 0,
      // Read when the outcome is built (run end), so every peer answer's images are included.
      get peerImages() {
        return consult?.images() ?? [];
      },
      usage,
      model: step.model.id,
      ...(step.effort && { effort: step.effort }),
    };

    const packs = input.packs ?? o.entries[input.source] ?? [];
    // The packs of a routine, or of an agent that an event started, bound what the run may read, not only what it may execute: its read_skill tools and system
    // prompt see those packs, plus reference-only packs (skillPacks.refs: reference files other packs cite, never
    // instructions or execution). Other entries see every loaded pack but step packs (the pipeline engine's, never a
    // model's) and the packs only those use (a classify run's instructions would mislead a question's run).
    const index = input.source === "job" || input.source === "event" ? packView(o.index, (p) => packs.includes(p.name) || p.body === undefined) : this.interactive;
    // Registered here, run in the finally below. A tools function may connect (a run client listing its tools): if it
    // throws, what it registered is closed and the model lease released here.
    const onEnd: (() => unknown)[] = [];
    const cleanup = () => {
      for (const f of onEnd) {
        void Promise.resolve()
          .then(f)
          .catch((err: unknown) => o.log?.warn({ runId: ctx.runId, err }, "run cleanup failed"));
      }
    };
    const runInput: RunInput = consult?.notes.length ? { ...input, notes: [...(input.notes ?? []), ...consult.notes] } : input;
    let extra: AgentTool<any>[];
    try {
      extra = typeof o.tools === "function" ? await o.tools({ packs, input, signal: ctx.signal, onEnd: (f) => onEnd.push(f) }) : (o.tools ?? []);
    } catch (err) {
      cleanup();
      lease.release();
      throw err;
    }
    // Structured output: the first submit_output call that validates is the result.
    // Read through a function: it is set inside the agent loop, which control-flow narrowing does not see.
    let output: { value: unknown } | undefined;
    const accepted = (): { value: unknown } | undefined => output;
    let invalidSubmits = 0;
    const submit = input.outputSchema ? submitOutputTool(input.outputSchema, (value) => (output ??= { value })) : undefined;
    const shared = [...(submit ? [submit] : []), ...skillPackTools(index), ...extra];
    const taken = new Set(shared.map((t) => t.name));
    // A run's own tool never shadows a shared one: two tools with one name would leave the guard unable to tell them apart.
    // `runTools` and peer tools are built from the run's soft deadline, so a run scoped tool stays inside its budget.
    /** The latest answer's calls, by where the log has them. */
    const callIds = new Map<string, string>();
    const part: RunPart = {
      softDeadline: ctx.budget.softDeadline,
      ...(before && { earlier: earlierCalls(before.steps) }),
      ...(journal && { runCall: (id) => callIds.get(id) }),
      // As it is when asked: a message that could not be stored ends it.
      get waitUntil() {
        return journal?.waitUntil;
      },
    };
    const runTools = input.runTools?.(part) ?? [];
    const peerToolList = consult?.tools?.(part) ?? [];
    const own = [...(input.tools ?? []), ...runTools, ...peerToolList].filter((t) => {
      if (!taken.has(t.name)) {
        taken.add(t.name);
        return true;
      }
      o.log?.warn({ runId: ctx.runId, tool: t.name }, "run tool dropped: the name is taken");
      return false;
    });
    const gone = before
      ? [
          ...(before.versions.packs?.split(",") ?? []).filter((p) => !packs.includes(p) || !index.get(p)).map((p) => `skill pack ${p}`),
          ...goneTools(before, [...shared, ...own]).map((t) => `tool ${t}`),
        ]
      : [];
    if (journal?.waited) {
      const without = [...journal.waited.without];
      // Not of an open call: then the tool was back, and is gone again.
      const open = openTools(before?.steps ?? []);
      const missing = gone.filter((g) => !without.includes(g) || open.has(g.replace(/^tool /, "")));
      if (missing.length) {
        cleanup();
        lease.release();
        return { state: "waiting", answer: "", missing, without, ...stats };
      }
    }
    const transcript = before && [before.system, ...before.steps.map((s) => s.message)];
    const tools = transcript ? asDeclared(getCurrentTools(transcript), [...shared, ...own]) : [...shared, ...own];
    const names = new Set(tools.map((t) => t.name));
    const peerToolNames = new Set(peerToolList.map((t) => t.name));
    const keeps = new Set([...shared, ...own].filter(isConfidential).map((t) => t.name));
    // Once the run holds such a result, no tool that can carry text out. Marked as the call begins: it may fail and say something all the same.
    let holds = input.confidential === true || (part.earlier ?? []).some((c) => keeps.has(c.name) || wasConfidential(c));
    const guard: ToolGuard = async (call) => {
      if (!names.has(call.name)) return { ok: false, reason: `unknown tool ${call.name}` };
      if (holds && (peerToolNames.has(call.name) || call.name === EXEC_TOOL))
        return { ok: false, reason: "this run has read source code, which other agents and commands may not get. Go on without them." };
      if (keeps.has(call.name)) holds = true;
      return o.guard ? o.guard({ ...call, packs }) : { ok: true };
    };
    const budget = ctx.budget;
    const fits = (messages: AgentMessage[]) => compactToBudget(messages, { maxTokens: budget.maxInputTokens, charsPerToken: o.charsPerToken }).fits;

    /** Set once the last turn has begun. */
    let lastTurn: LastTurn | undefined;
    let wrap: "steps" | "time" | "tokens" | undefined;
    let answered = false;
    /** The model has answered here: `answered` is also set by answers from before the run went on. */
    let heard = false;
    let streamed = "";
    // Effort of the request being made; the stream wrapper adds that effort's effortBody.
    let effortNow: Effort | undefined = step.effort;

    const captureContent = o.captureContent ?? false;
    // The run's span (the RunManager's invoke_agent) is active here; tool spans hang off it, next to the chat spans.
    const toolSpans = new ToolSpans({ captureContent, parent: otelContext.active() });

    /** The calls of this turn that wait, by id. */
    const waiting = new Map<string, WaitFor>();
    /** After each turn: true ends the phase it was in. */
    const turnEnds = (results: readonly ToolResultMessage[], messages: AgentMessage[]): boolean => {
      if (waiting.size && journal?.waitUntil) return true;
      for (const r of results) if (waiting.delete(r.toolCallId)) Object.assign(r, { content: [{ type: "text", text: NO_WAIT }], details: undefined, isError: true });
      if (output || invalidSubmits >= MAX_INVALID_SUBMITS) return true;
      // In the last turn a rejected submit_output still gets its retry; anything else ends the run.
      if (lastTurn) return ctx.signal.aborted || !(submit && results.some((r) => r.toolName === SUBMIT_TOOL));
      if (results.length === 0) return false;
      stats.steps++;
      if (stats.steps >= budget.maxSteps) wrap = "steps";
      else if (now() >= budget.softDeadline) wrap = "time";
      else if (!fits(messages)) wrap = "tokens";
      return !!wrap || ctx.signal.aborted;
    };

    const thinking = before ? thinkingOf(before.steps) : [];
    const initialLevel = thinkingLevel(step.effort);
    const agent = new Agent({
      initialState: {
        ...(transcript
          ? { messages: transcript }
          : {
              systemPrompt: systemPrompt({
                botName: o.botName,
                index,
                entryPacks: packs,
                unavailable: o.unavailable?.(input) ?? [],
                structured: !!submit,
              }),
            }),
        model: step.model,
        tools,
        ...(initialLevel && { thinkingLevel: initialLevel }),
      },
      streamFn: resilientStream(o.streamFn ?? o.llmModels.models.streamSimple.bind(o.llmModels.models), {
        firstTokenMs: o.firstTokenTimeoutMs,
        ...(o.idleTimeoutMs && { idleMs: o.idleTimeoutMs }),
        maxRetries: o.maxRetries,
        ...(o.extraBody && { extraBody: o.extraBody }),
        ...(step.effortBody && { effortBody: step.effortBody }),
        effort: () => effortNow,
        thinking,
        ...(typeof resolvedTemperature === "number" && { temperature: resolvedTemperature }),
        ...(o.sleep && { sleep: o.sleep }),
        onAttemptError: (error, attempt, retrying) => o.log?.warn({ runId: ctx.runId, model: step.model.id, attempt, retrying, error }, "agent llm request failed"),
        // One chat span per gateway request: retries and the tool-less final turn each get their own.
        onAttempt: (attempt, request, options) => {
          const span = startChatSpan({
            ...agentChatRequest(step.model, request, options, {
              captureContent,
              chain,
              gateway: step.gateway,
              ...(effortNow && { effort: effortNow }),
              phase: lastTurn ? "final" : "investigate",
              attempt,
              ...(images && { images: images.length }),
            }),
            priced: isPriced(step.model),
          });
          return (msg) => endChatSpan(span, { msg, captureContent });
        },
      }),
      sessionId: input.sessionId,
      beforeToolCall: toBeforeToolCall(guard, (id, reason) => toolSpans.denied(id, reason)),
      ...(input.annotateTool && {
        afterToolCall: async ({ toolCall, args, result, isError }) => {
          if (waitOf(result)) return undefined;
          const note = input.annotateTool!({ id: toolCall.id, name: toolCall.name, args: executedArgs(result) ?? args, isError });
          return note ? { content: [{ type: "text" as const, text: note }, ...result.content] } : undefined;
        },
      }),
      transformContext: async (messages) => compactToBudget(messages, { maxTokens: budget.maxInputTokens, charsPerToken: o.charsPerToken }).messages,
      finishTurn: async (turn) => {
        if (turnEnds(turn.toolResults, turn.context.messages)) return { action: "end" };
        // Not after an answer: that one is not held back for what was said meanwhile, which then has its own turn.
        if (turn.toolResults.length) await takeAdded();
        return undefined;
      },
    });

    /** The number of the latest step, and the latest answer's calls. */
    let turn = before?.steps.at(-1)?.turn ?? 0;
    let calls: ToolCall[] = [];
    /** Answers with thinking blocks, as far as they are stored. */
    let thoughts = thinking.length;
    // After an abort nothing more is stored: pi reports the calls it cut off as failed results, which would look like
    // answers to them.
    const store = async (s: Omit<Step, "last">): Promise<string | undefined> => {
      if (!journal || ctx.signal.aborted) return undefined;
      const begin = !before &&
        s.turn === 1 && {
          system: agent.state.messages[0] as Transcript["system"],
          versions: { model: `${step.model.provider}/${step.model.id}`, ...skills() },
        };
      return journal.add({ ...s, ...(lastTurn && { last: lastTurn }) }, { activeMs: activeMs(), ...(begin && { begin }) });
    };
    const activeMs = () => now() - (ctx.startedAt ?? now());
    /** The message made of what was said meanwhile: the log has it before the model. */
    let added: AgentMessage | undefined;
    /**
     * Only once the model has answered: until then the run may have to begin again on another one. The last turn has no
     * tools to follow it up with.
     */
    const takeAdded = async (): Promise<void> => {
      if (!answered || lastTurn || ctx.signal.aborted) return;
      added = await journal?.added?.(turn + 1, { activeMs: activeMs() });
      if (!added) return;
      turn++;
      agent.steer(added);
    };
    const skills = () => {
      const loaded = packs.flatMap((name) => index.get(name) ?? []);
      const version = packsVersion(loaded);
      const digests = loaded
        .flatMap((p) => (p.digest ? [`${p.name}@${p.digest}`] : []))
        .sort()
        .join(",");
      return version && { skills: version, packs: loaded.map((p) => p.name).join(","), ...(digests && { digests }) };
    };
    const storeResult = async (call: Pick<ToolCall, "id" | "name">, o: Parameters<typeof resultMessage>[1]): Promise<ToolResultMessage> => {
      const message = resultMessage(call, o, input.keep?.save(call.id));
      await store({ message, turn, call: calls.findIndex((c) => c.id === call.id) });
      return message;
    };
    const calledBy = (m: AssistantMessage, id: string | undefined) => {
      calls = callsOf(m);
      callIds.clear();
      if (id) calls.forEach((c, i) => callIds.set(c.id, `${id}:${i}`));
    };
    /** An answer, now or before the run went on. */
    const counted = (m: AssistantMessage) => {
      const out = m.usage?.output ?? 0;
      usage.inputTokens += m.usage?.input ?? 0;
      usage.outputTokens += out;
      usage.cacheReadTokens += m.usage?.cacheRead ?? 0;
      usage.cacheWriteTokens += m.usage?.cacheWrite ?? 0;
      usage.maxResponseOutputTokens = Math.max(usage.maxResponseOutputTokens, out);
      usage.stopReasons[m.stopReason] = (usage.stopReasons[m.stopReason] ?? 0) + 1;
      if (stands(m)) answered = true;
    };

    const listeners: ((ev: AgentEvent) => Promise<void> | void)[] = [];
    const on = (listener: (ev: AgentEvent) => Promise<void> | void) => {
      listeners.push(listener);
      agent.subscribe(listener);
    };
    traceToolCalls({ subscribe: on }, toolSpans);
    on(async (ev) => {
      switch (ev.type) {
        case "tool_execution_start":
          stats.toolCalls++;
          if (peerToolNames.has(ev.toolName)) stats.peerCalls++;
          ctx.observer.toolStart?.({ id: ev.toolCallId, name: ev.toolName, args: ev.args });
          break;
        case "tool_execution_end": {
          const wait = waitOf(ev.result);
          // No result to store, or to show.
          if (wait) {
            waiting.set(ev.toolCallId, wait);
            break;
          }
          // Rejected by pi's argument check or by the schema validator: either way an attempt.
          if (ev.toolName === SUBMIT_TOOL && ev.isError) invalidSubmits++;
          const output = toolOutput(codeResult(ev.result));
          const args = executedArgs(ev.result);
          const data = resultData(ev.result);
          ctx.observer.toolEnd?.({
            ...(args !== undefined && { args }),
            ...(data !== undefined && { data }),
            id: ev.toolCallId,
            name: ev.toolName,
            isError: ev.isError,
            output: output.length > OBSERVED_OUTPUT_CHARS ? `${output.slice(0, OBSERVED_OUTPUT_CHARS)}…` : output,
            ...(ev.durationMs !== undefined && { durationMs: ev.durationMs }),
          });
          await storeResult({ id: ev.toolCallId, name: ev.toolName }, ev);
          break;
        }
        case "message_update":
          // Only the final turn streams: an investigation turn's text is either commentary before tool calls or a
          // draft the final turn rewrites, and which one is only known once the turn ends.
          if (lastTurn && !submit && ev.assistantMessageEvent.type === "text_delta") {
            streamed += ev.assistantMessageEvent.delta;
            ctx.observer.delta?.(ev.assistantMessageEvent.delta);
          }
          break;
        case "message_end": {
          const m = ev.message;
          if (isAnswer(m)) {
            counted(m);
            heard ||= stands(m);
          }
          // A result is stored as its call ends, before the others of its turn.
          if (isResult(m) || !stands(m) || m === added) break;
          const blocks = isAnswer(m) && thinking.length > thoughts ? thinking[(thoughts = thinking.length) - 1]!.blocks : undefined;
          const id = await store({ message: m, turn: ++turn, ...(blocks && { thinking: blocks }) });
          if (isAnswer(m)) calledBy(m, id);
          break;
        }
      }
    });

    const runCall = (call: ToolCall, assistantMessage: AssistantMessage) =>
      runToolCall(call, {
        assistantMessage,
        tools: agent.state.tools,
        context: { messages: agent.state.messages, tools: agent.state.tools },
        signal: ctx.signal,
        ...(agent.beforeToolCall && { beforeToolCall: agent.beforeToolCall }),
        ...(agent.afterToolCall && { afterToolCall: agent.afterToolCall }),
      });

    /** Makes the calls that have no result, as the agent loop would. All results, in the order of the calls. */
    const finishCalls = async (answer: AssistantMessage, have: readonly Step[]): Promise<ToolResultMessage[]> => {
      const results = new Map(have.map((s) => [s.call!, s.message as ToolResultMessage]));
      const emit = async (ev: AgentEvent) => {
        for (const listener of listeners) await listener(ev);
      };
      const toolOf = (c: ToolCall) => agent.state.tools.find((t) => t.name === c.name);
      const one = async ([i, c]: readonly [number, ToolCall]) => {
        const refused = (text: string) => ({ result: { content: [{ type: "text" as const, text }], details: undefined }, isError: true });
        const tool = toolOf(c);
        await emit({ type: "tool_execution_start", toolCallId: c.id, toolName: c.name, args: c.arguments });
        // Without a result the command of a lost Pod has an unknown end.
        if (c.name === EXEC_TOOL && answer.stopReason !== "length") commandLost(c.id, c.arguments, input.commandRan);
        const done = answer.stopReason === "length" ? refused(cutOff(c.name)) : tool && !mayRepeat(tool, c.arguments) ? refused(UNKNOWN_OUTCOME) : await runCall(c, answer);
        await emit({ type: "tool_execution_end", toolCallId: c.id, toolName: c.name, ...done });
        results.set(i, resultMessage(c, done, undefined));
      };
      const missing = [...calls.entries()].filter(([i]) => !results.has(i));
      if (missing.some(([, c]) => toolOf(c)?.executionMode === "sequential")) for (const m of missing) await one(m);
      else await Promise.all(missing.map(one));
      return calls.map((_, i) => results.get(i)!);
    };

    /** Goes on where the log ends: the calls without a result, then the next request, unless that turn ended its phase. */
    const goOn = async ({ system, steps }: Transcript): Promise<void> => {
      const at = steps.findLastIndex((s) => isAnswer(s.message));
      const answer = steps[at]?.message;
      const rest = steps.slice(at + 1);
      if (answer && isAnswer(answer) && rest.every((s) => isResult(s.message))) {
        if (!calls.length) return;
        const results = await finishCalls(answer, rest);
        if (ctx.signal.aborted) return;
        agent.state.messages = [system, ...steps.slice(0, at + 1).map((s) => s.message), ...results];
        if (turnEnds(results, agent.state.messages)) return;
      }
      await takeAdded();
      await agent.continue();
    };

    if (before) {
      input.keep?.restore(notedIn(before.steps));
      lastTurn = before.steps.at(-1)?.last;
      if (lastTurn && lastTurn !== "final" && lastTurn !== "submit") wrap = lastTurn;
      for (const { message: m, id, call, last } of before.steps) {
        if (isAnswer(m)) {
          counted(m);
          calledBy(m, id);
          if (calls.length && !last) stats.steps++;
        } else if (isResult(m)) {
          stats.toolCalls++;
          if (peerToolNames.has(m.toolName)) stats.peerCalls++;
          if (m.toolName !== SUBMIT_TOOL) continue;
          if (m.isError) invalidSubmits++;
          // It only checks its arguments: again, for the output they are.
          else await runCall(calls[call!]!, lastAssistant(agent.state.messages)!);
        }
      }
      // The turn it was cut in counts once its calls have ended, as they had if a message was added after it.
      if (calls.length && !lastTurn && before.steps.at(-1)?.message.role !== "user") stats.steps--;
    }

    const onAbort = () => agent.abort();
    if (ctx.signal.aborted) onAbort();
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    let outcome: "success" | "failure" | "neutral" = "neutral";
    let failure: string | undefined;
    try {
      if (ctx.signal.aborted) return this.stopped(ctx, stats, undefined);
      let last: AssistantMessage | undefined;
      let final = lastTurn;
      if (!final) {
        if (before) await goOn(before);
        else {
          await agent.prompt(
            userPrompt(runInput, new Date(now())),
            images?.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })),
          );
        }
        // An accepted submit_output is the result even when the run was aborted just after it.
        const early = accepted();
        if (early) {
          outcome = "success";
          return { state: "done", ...submitted(early.value), ...stats };
        }
        last = lastAssistant(agent.state.messages);
        const ended = this.check(last, ctx);
        if (ended.kind === "aborted") return this.stopped(ctx, stats, undefined);
        if (waiting.size) return { state: "waiting", answer: "", waits: [...waiting.values()], without: gone, ...stats };
        if (ended.kind === "error") {
          ({ outcome, failure } = ended);
          throw new (!answered && isBudgetExceeded(ended.message) ? BudgetExceededError : RunError)(ended.message, "model_error", stats);
        }
        if (invalidSubmits >= MAX_INVALID_SUBMITS) {
          outcome = "success";
          throw new RunError(`${SUBMIT_TOOL} was rejected ${invalidSubmits} times`, "model_error", stats);
        }
        final = wrap ?? (submit ? "submit" : stats.toolCalls > 0 && step.finalEffort && step.finalEffort !== step.effort ? "final" : undefined);
      } else last = before!.steps.findLast((s) => !s.last && isAnswer(s.message))?.message as AssistantMessage | undefined;

      // A wrap-up interrupts a turn that was calling tools: its text is commentary, not a draft answer. A structured
      // run's text is never the answer.
      const draft = wrap || submit ? "" : textOf(last);
      if (!final) {
        outcome = "success";
        if (!draft) throw new RunError("the model returned no answer", "model_error", stats);
        ctx.observer.delta?.(draft);
        return { state: "done", answer: draft, ...stats };
      }

      const begun = lastTurn && before;
      lastTurn = final;
      agent.state.tools = agent.state.tools.filter((t) => submit && t.name === SUBMIT_TOOL);
      effortNow = final === "final" ? step.finalEffort : (step.finalEffort ?? step.effort);
      const finalLevel = thinkingLevel(effortNow);
      if (finalLevel) agent.state.thinkingLevel = finalLevel;
      // Its prompt may be missing still: the message that takes the tools away is stored before it.
      if (begun && begun.steps.at(-1)!.message.role !== "system") await goOn(begun);
      else await agent.prompt(finalPrompt(final, !!submit));
      last = lastAssistant(agent.state.messages);
      const ended2 = this.check(last, ctx);
      if (submit) {
        const late = accepted();
        if (late) {
          outcome = "success";
          return { state: wrap ? "budget_exhausted" : "done", ...submitted(late.value), ...(wrap && { reason: `budget: ${wrap}` }), ...stats };
        }
        if (ended2.kind === "aborted") return this.stopped(ctx, stats, undefined);
        if (ended2.kind === "error") {
          ({ outcome, failure } = ended2);
          throw new RunError(ended2.message, "model_error", stats);
        }
        outcome = "success";
        const why = invalidSubmits >= MAX_INVALID_SUBMITS ? `${SUBMIT_TOOL} was rejected ${invalidSubmits} times` : `the model did not call ${SUBMIT_TOOL}`;
        throw new RunError(why, "model_error", stats);
      }
      if (ended2.kind !== "ok" && streamed) {
        // Part of the answer already reached the asker: finish it with a note rather than replace it, so the
        // deltas still add up to the answer.
        if (ended2.kind === "error") ({ outcome, failure } = ended2);
        const note = cutNote(input.question);
        ctx.observer.delta?.(note);
        throw new RunError(ended2.kind === "error" ? ended2.message : "aborted during the final answer", "model_error", { ...stats, answer: streamed + note });
      }
      if (ended2.kind === "aborted") return this.stopped(ctx, stats, draft);
      const answer = ended2.kind === "ok" ? textOf(last) : "";
      if (answer) {
        outcome = "success";
        return { state: wrap ? "budget_exhausted" : "done", answer, ...(wrap && { reason: `budget: ${wrap}` }), ...stats };
      }
      // The final turn failed or came back empty: the investigation's own answer is still an answer.
      if (draft) {
        if (ended2.kind === "error") ({ outcome, failure } = ended2);
        else outcome = "success";
        ctx.observer.delta?.(draft);
        return { state: "done", answer: draft, ...stats };
      }
      if (ended2.kind === "error") {
        ({ outcome, failure } = ended2);
        throw new RunError(ended2.message, "model_error", stats);
      }
      outcome = "success";
      throw new RunError("the model returned no answer", "model_error", stats);
    } finally {
      if (outcome === "success" && !ctx.signal.aborted) await journal?.check?.({ messages: agent.state.messages, thinking });
      if (input.peers) {
        // Whether a peer was offered and whether the model consulted it (observability of the right-time rule).
        const span = trace.getSpan(otelContext.active());
        span?.setAttribute("moose.peer.offered", (consult?.peers ?? []).join(","));
        span?.setAttribute("moose.peer.calls", stats.peerCalls);
      }
      toolSpans.closeAll("the run stopped before the tool finished");
      ctx.signal.removeEventListener("abort", onAbort);
      cleanup();
      if (outcome === "failure") lease.failure(failure);
      else if (heard) lease.success();
      else lease.release();
    }
  }

  /** How the last request ended. Content rejections (context too long, filters) do not count against the model. */
  private check(last: AssistantMessage | undefined, ctx: RunContext): { kind: "ok" } | { kind: "aborted" } | { kind: "error"; message: string; outcome: "failure" | "neutral"; failure?: string } {
    if (ctx.signal.aborted || last?.stopReason === "aborted") return { kind: "aborted" };
    if (!last) return { kind: "error", message: "the model returned nothing", outcome: "failure", failure: "no response" };
    if (last.stopReason === "error") {
      const message = last.errorMessage ?? "LLM request failed";
      return isRequestError(message) ? { kind: "error", message, outcome: "neutral" } : { kind: "error", message, outcome: "failure", failure: message };
    }
    return { kind: "ok" };
  }

  /** Cancelled, shut down or out of time. Out of time with a draft still answers; otherwise the manager degrades. */
  private stopped(ctx: RunContext, stats: Omit<RunOutcome, "state" | "answer">, draft: string | undefined): RunOutcome {
    const why = ctx.signal.reason;
    if (why instanceof RunAbort && why.kind === "deadline") {
      if (draft) {
        ctx.observer.delta?.(draft);
        return { state: "budget_exhausted", answer: draft, reason: "budget: wall clock", ...stats };
      }
      throw new RunError(why.message, "error", stats);
    }
    return { state: "cancelled", answer: "", reason: why instanceof RunAbort ? why.message : "aborted", ...stats };
  }
}
