import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Effort, RunSource } from "../config/index.js";
import type { RunPart, WaitFor } from "../agent/parts.js";
import type { PeerImage, PeerLedger, PeerPlace } from "../peers/contract.js";
import type { RunJournal } from "./journal.js";
import type { Json } from "../store/index.js";

export type { RunSource };

export type RunState = "queued" | "running" | "waiting" | "done" | "failed" | "cancelled" | "budget_exhausted";
export const FINAL_STATES: readonly RunState[] = ["done", "failed", "cancelled", "budget_exhausted"];

export interface HistoryTurn {
  role: "user" | "assistant";
  content: string;
}

const HIDDEN = "[REDACTED]";

/**
 * A credential carried on a run's input. The value sits in a private field, so JSON, pino and util.inspect see
 * only a placeholder: a RunInput that gets logged or put on a span cannot leak it. Only `reveal()` gives it out.
 */
export class Credential {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  reveal(): string {
    return this.#value;
  }
  toJSON(): string {
    return HIDDEN;
  }
  toString(): string {
    return HIDDEN;
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `Credential ${HIDDEN}`;
  }
}

/**
 * How a run reaches its MCP servers, when it is not the shared service-account clients for all of them
 * (O2 entry with `o2Gateway.auth: user`). Set by the entry's code, never from request text.
 */
export interface RunMcpAccess {
  /** Servers whose tools this run does not get (the other orgs' O2 servers). */
  hide?: readonly string[];
  /** When set, the only servers this run gets, less `hide` (a routine's `mcp`): a server added later stays out. */
  only?: readonly string[];
  /** Calls to `server` go out on a client of this run only, as `Authorization: Bearer <bearer>`. */
  asUser?: { server: string; bearer: Credential };
  /**
   * For servers configured `auth: "requester"`: calls go out on clients of this run only, each HTTP request carrying
   * a freshly signed `Authorization: Bearer <JWT>` for this identity (never model text). Fixed by the entry's code.
   */
  asRequester?: { userId: string; email: string; runId?: string };
}

/** An image attached to a question, validated by the entry (images.ts). Untrusted content. */
export interface RunImage {
  /** Base64, no data-URL prefix. */
  data: string;
  /** From the bytes, never from the request. */
  mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  /** Display name, sanitized. */
  name: string;
  bytes: number;
}

/** One question to the agent, already mapped from its entry (O2 QueryRequest, Slack thread, job request). */
export interface RunInput {
  source: RunSource;
  /** llm.chains entry to take the model from; default: job for a routine, else agent. Set from configuration, never from a request. */
  chain?: string;
  /** Conversation the run belongs to (O2 assistant session, Slack thread); one run per session at a time. */
  sessionId: string;
  /**
   * Asker, for rate limits and audit only. Never an authorization input: data is queried with the agent's own
   * read-only identity, or with the credential in `mcp.asUser` that O2 issued for this user.
   */
  user?: string;
  /**
   * Who to show for the run in traces (a display name, or `alert-triage` for a triage no person asked for). Display only:
   * not the rate-limit key, which is `user`. Set by the entry's code.
   */
  userLabel?: string;
  question: string;
  /**
   * Images of this turn, in the run's first user message: every model request of the run sends them again, but a later
   * turn of the conversation does not (it is rebuilt from text). Set by the entry's code.
   */
  images?: RunImage[];
  /** Earlier turns of the conversation, oldest first. Untrusted. */
  history?: HistoryTurn[];
  /** Page context (O2: stream, SQL, time range, org) or alert labels. Untrusted. */
  context?: Record<string, unknown>;
  /**
   * The event that started the run. With `sandbox.dataFiles` every `run_skill_command` of the run finds it as
   * /work/event.json (docs/design/034-platform-boundaries.md §6). Set by the entry's code, never from model text.
   */
  event?: unknown;
  /**
   * Skill packs in the system prompt; default: agent.entries[source]. They are also the packs the run may execute
   * commands through (their `sandbox` hosts and credentials), so set them from configuration, never from a request.
   */
  packs?: string[];
  /** False: the run gets no `run_skill_command`, whatever its packs declare. Set from configuration. */
  commands?: boolean;
  /** Links for the "AI unavailable" answer (stream, dashboard, ...), built by the entry. */
  links?: { title: string; url: string }[];
  /**
   * Facts the entry states in code, outside the untrusted tags (O2: the current org and the tools that query it).
   * Never request text: what is built from a request must be validated first.
   */
  notes?: string[];
  /** Tools of this run only, next to the shared ones (O2: opening a query in the user's page). Set by the entry's code. */
  tools?: AgentTool<any>[];
  /**
   * Tools of this run that need its budget (triage: `propose_restart`, whose check runs inside the run's budget).
   * Called when the run starts, again if it restarts on another model, and when it goes on after a lost Pod; merged
   * with `tools` before shared names win.
   */
  runTools?: (run: RunPart) => AgentTool<any>[];
  /**
   * Other teams' agents this run may ask (docs/design/031): where the run came from (Slack channel/DM, O2, triage), the
   * evidence ledger when its answers are cited (triage), the one peer to offer (`only`), the session the run belongs
   * to (`contextKey`: a Slack thread, an O2 session; A2A does not use it), and whether this entry can post the
   * images a peer attaches ("post") or not ("none": the answer says they cannot be shown here). Absent: no peer is offered.
   */
  peers?: { place: PeerPlace; ledger?: PeerLedger; only?: readonly string[]; contextKey?: string; images: "post" | "none" };
  /**
   * A line the model sees before a tool's result, set by the entry's code (triage: the evidence id to cite). Called
   * once for each tool call that ran, with the arguments that ran; undefined leaves the result as it is.
   */
  annotateTool?: (call: { id: string; name: string; args: unknown; isError: boolean }) => string | undefined;
  /**
   * What the entry's code itself keeps of the run's calls (triage: the evidence), for a run that goes on after a lost
   * Pod. `save` is asked once a call has ended and `toolEnd` was called; `restore` gets what it returned, in order,
   * before the run goes on, or when it has ended already.
   */
  keep?: { save(callId: string): Json | undefined; restore(saved: readonly Json[]): void };
  /** Told of each command of a skill pack that ran, as code saw it, before the call's result is kept. */
  commandRan?: (callId: string, command: CommandRun) => void;
  /**
   * What the run is given holds results of a confidential tool (agent/parts.ts) already: it is refused the tools that
   * can carry text out from its start. Set by the entry's code.
   */
  confidential?: boolean;
  /** MCP servers this run may use and with which credential; default: every server, as the service account. */
  mcp?: RunMcpAccess;
  /**
   * When the run's own credential (`mcp.asUser`) stops working, epoch ms, less a margin: the run's tool calls must
   * end by then, so its wall clock is cut to fit, and a run left with less than `minMs` when it starts is not run.
   */
  credentialDeadline?: { at: number; minMs: number };
  /** W3C trace context of the caller; the run's trace span is its child when it is sampled. */
  traceparent?: string;
  /** Which pass of a multi-run task this run is (triage: first_look, full), for its trace span. */
  phase?: string;
  /** A routine's input (internal API), or the event that started an agent, serialized; in the prompt inside <job_input>. Untrusted. */
  jobInput?: string;
  /**
   * JSON Schema (an object schema) of the run's result. The run then gets a `submit_output` tool taking exactly this
   * and ends when a call passes validation; its arguments are `RunResult.output`. Without one the answer is text.
   */
  outputSchema?: Record<string, unknown>;
  /** Limits of this run, below the configured ones (agent.maxSteps, agent.wallClockSec); never above them. */
  budget?: RunLimits;
  /** The routine and period a job run belongs to, for its trace span. */
  routine?: { name: string; period: string };
}

/** A command of a skill pack that ran in a run, as code saw it. */
export interface CommandRun {
  pack: string;
  /** Of the pack's files just after it ran; empty when they could not be read. */
  digest: string;
  argv: readonly string[];
  /** -1: it did not run to its end. */
  exitCode: number;
  /** The last line alone; empty when the output was cut. */
  stdout: string;
}

export interface RunLimits {
  wallClockSec?: number;
  maxSteps?: number;
}

export interface RunUsage {
  /** Uncached prompt tokens (pi-ai usage.input); cache reads and writes are counted separately below. */
  inputTokens: number;
  outputTokens: number;
  /** Prompt tokens read from the provider's prompt cache (pi-ai usage.cacheRead). */
  cacheReadTokens?: number;
  /** Prompt tokens written to the provider's prompt cache (pi-ai usage.cacheWrite). */
  cacheWriteTokens?: number;
  /**
   * How the model's responses ended, counted by stop reason (`toolUse`, `stop`, `length`: it hit the output cap,
   * `error`, `aborted`), the largest response's output tokens and the output cap they ran under: so a run that ran
   * out of output budget shows it in its log line.
   */
  stopReasons?: Record<string, number>;
  maxResponseOutputTokens?: number;
  maxOutputTokens?: number;
}

export interface RunResult {
  id: string;
  sessionId: string;
  /** `waiting`: it stopped here and goes on later, for what started it with a journal that has `waitUntil`. */
  state: Extract<RunState, "waiting" | "done" | "failed" | "cancelled" | "budget_exhausted">;
  /** Markdown for the asker. Also set for failed runs (the degraded answer) and cancelled ones (why). */
  answer: string;
  /** With `outputSchema`: the arguments of the `submit_output` call that passed validation. */
  output?: unknown;
  /** What a `waiting` run waits for. */
  waits?: WaitFor[];
  /** What did not load when it was to go on after a wait: then it waits for that. */
  missing?: string[];
  /** What a `waiting` run was told of and had gone on without already. */
  without?: string[];
  /** The answer is the context package written by code, not by the model. */
  degraded?: boolean;
  /** Why the run did not finish normally (error, budget, cancel reason). */
  reason?: string;
  /**
   * What stopped a failed or cancelled run: model_unavailable, model_error, deadline, error (failed);
   * cancelled, interrupted (shutdown). Entries pick their wording by it.
   */
  errorType?: string;
  /** Trace id of the run's span (32 hex), when tracing is on; O2 sends it back with feedback. */
  traceId?: string;
  steps: number;
  toolCalls: number;
  usage: RunUsage;
  model?: string;
  effort?: Effort;
  /** Calls of other teams' agents this run made. */
  peerCalls?: number;
  /** Images attached to completed peer answers, posted after the answer (C5). */
  peerImages?: PeerImage[];
  durationMs: number;
}

/**
 * Progress of one run, for the entry that asked (SSE to O2, a Slack message edited in place). Callbacks must
 * not throw; errors are logged and ignored so a broken client cannot fail the run.
 */
export interface RunObserver {
  /** Waiting for a slot; `ahead` runs are before this one. */
  queued?(info: { runId: string; ahead: number }): void;
  started?(info: { runId: string }): void;
  toolStart?(call: { id: string; name: string; args: unknown }): void;
  /**
   * `args`: what actually ran, when a tool changed the model's arguments (MCP query defaults); for evidence links.
   * `data`: what code parsed out of the whole result (the dashboards a list returned), when the tool reports it.
   */
  toolEnd?(call: { id: string; name: string; isError: boolean; output: string; durationMs?: number; args?: unknown; data?: unknown }): void;
  /** Text of the answer, in order. Concatenated, the deltas are the answer. */
  delta?(text: string): void;
  done?(result: RunResult): void;
}

export interface RunBudget {
  maxSteps: number;
  /** Epoch ms after which the model is asked to wrap up (wall clock minus the final reserve). */
  softDeadline: number;
  maxInputTokens: number;
}

export interface RunContext {
  runId: string;
  /** Aborted on cancel, disconnect, hard deadline, or when the run is interrupted; `signal.reason` is a {@link RunAbort}. */
  signal: AbortSignal;
  /** Where the run stores its transcript, and what it goes on from. */
  journal?: RunJournal;
  /** When it began, epoch ms, less the time it had used before (`journal.before`). */
  startedAt?: number;
  budget: RunBudget;
  observer: RunObserver;
}

export class RunAbort extends Error {
  /** `interrupted`: the Pod stops, or its inbox event is taken away; the run may go on elsewhere. */
  constructor(
    public readonly kind: "cancelled" | "deadline" | "interrupted",
    message: string,
  ) {
    super(message);
    this.name = "RunAbort";
  }
}

export interface RunOutcome {
  state: "waiting" | "done" | "budget_exhausted" | "cancelled";
  answer: string;
  output?: unknown;
  waits?: WaitFor[];
  missing?: string[];
  without?: string[];
  reason?: string;
  steps: number;
  toolCalls: number;
  usage: RunUsage;
  model?: string;
  effort?: Effort;
  peerCalls?: number;
  peerImages?: PeerImage[];
}

/** A run that ended without an answer, with what it had used up to then. */
export class RunError extends Error {
  constructor(
    message: string,
    /** model_unavailable: every model's breaker is open; model_error: the gateway failed this run. */
    public readonly kind: "model_unavailable" | "model_error" | "error",
    /** `answer`: text already streamed to the asker, which stands as the answer instead of the context package. */
    public readonly partial: Partial<Pick<RunOutcome, "steps" | "toolCalls" | "usage" | "model" | "effort" | "peerCalls" | "peerImages" | "answer">> = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "RunError";
  }
}

/**
 * Runs one question to an answer. Throws when it cannot produce one (model unavailable, gateway errors); the
 * RunManager then answers with the context package instead. The pi-agent-core runner is the MVP implementation.
 */
export interface AgentRunner {
  run(input: RunInput, ctx: RunContext): Promise<RunOutcome>;
}
