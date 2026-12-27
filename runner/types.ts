/**
 * What a coding harness (Pi, later others) prints, as the runner sees it. One line of output is at most one event.
 * Everything here is the harness's claim: it drives limits, records and spans, never the result (docs/design/021).
 */
export type HarnessEvent =
  /** `turn`: a model request starts; the turn limit counts these. */
  | { type: "progress"; phase: "started" | "turn" }
  | { type: "tool_call"; phase: "start"; id: string; name: string; input: string }
  | { type: "tool_call"; phase: "end"; id: string; name: string; isError: boolean; output: string }
  /** Tokens of one model reply, or of a summary the harness asked for (no `model`). `input` leaves out the cached part. */
  | { type: "usage"; model?: string; input: number; output: number; cacheRead: number; cacheWrite: number; stopReason?: string }
  /** The harness says it is done. The last one counts: a harness may retry after an end. */
  | { type: "end"; ok: boolean; text?: string; error?: string }
  /** Something went wrong that did not by itself end the run. */
  | { type: "error"; message: string };

export interface HarnessModel {
  id: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  /** USD per million tokens. A cost limit needs it; a cache price left out counts as `input`. */
  price?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
}

/** The only model access a harness gets: a proxy on this host and a token that is good for this run. */
export interface ModelProxy {
  baseUrl: string;
  token: string;
}

export interface LaunchRequest {
  prompt: string;
  /** The harness's own empty home directory, outside the checkout. */
  home: string;
  model: HarnessModel;
  proxy: ModelProxy;
  /** Skill directories, absolute and outside the checkout; no other skill may be loaded. */
  skills: readonly string[];
  /** The harness should end a single shell command after this long. The runner kills it later if it does not. */
  commandTimeoutMs: number;
}

export interface HarnessLaunch {
  argv: string[];
  /** Added to the runner's minimal environment. Never the token: every command the agent runs would inherit it. */
  env: Record<string, string>;
  /** Written under `home` (relative paths), readable by the owner only. */
  files: { path: string; content: string }[];
  /**
   * Top-level names in the checkout the harness would load code or settings from. The runner removes them before the
   * start and restores them before the diff, so it does not depend on the harness honouring a flag.
   */
  hide: string[];
}

export interface HarnessAdapter {
  name: string;
  /** Absolute path, or a name looked up in the job's PATH. */
  command: string;
  versionArgs: string[];
  /** Releases the adapter was written against: `min` <= version < `below`. */
  supported: { min: string; below: string };
  launch(req: LaunchRequest): HarnessLaunch;
  /** One line of stdout; undefined for lines without a unified event. Throws on a line that is not the harness's format. */
  parse(line: string): HarnessEvent | undefined;
  /** Whether a line too long to parse, of which this is the start, was the harness's end. */
  isEnd(head: string): boolean;
}

export interface HarnessLimits {
  /** The harness process, from start to exit. Checks have their own. */
  wallClockMs: number;
  maxTurns: number;
  /** Input (cached or not) plus output tokens, over all replies. */
  maxTokens: number;
  maxCostUsd?: number;
  /**
   * One tool call. The harness is told to end a shell command then; `killGraceMs` later the runner kills the call's
   * processes, and if the call still does not end, the run.
   */
  commandTimeoutMs: number;
  maxPatchBytes: number;
  /** Between SIGTERM and SIGKILL, and for a killed command's call to end. */
  killGraceMs: number;
}

export interface CheckCommand {
  name: string;
  /** No shell: use ["bash", "-c", ...] for one. */
  argv: string[];
  timeoutMs: number;
}

export interface CheckResult {
  name: string;
  status: "passed" | "failed" | "timed_out" | "cancelled";
  exitCode?: number;
  /** End of stdout and stderr, secrets removed. */
  output: string;
  durationMs: number;
}

export interface HarnessJob {
  runId: string;
  /** Conversation the run belongs to, for its trace; default the run id. */
  sessionId?: string;
  /** W3C `traceparent` of the delegating run. */
  traceparent?: string;
  /** Root of a clean, disposable checkout of `baseCommit`. Checks do not run here: a new one holds only the patch. */
  workspace: string;
  /** Full commit id the patch is made against. */
  baseCommit: string;
  prompt: string;
  model: HarnessModel;
  proxy: ModelProxy;
  skills?: string[];
  checks?: CheckCommand[];
  limits: HarnessLimits;
  /** Environment for the harness and the checks, next to PATH, HOME, TMPDIR and LANG. Nothing else is passed on. */
  env?: Record<string, string>;
  path?: string;
}

export type HarnessStatus = "finished" | "failed" | "timed_out" | "cancelled" | "over_limit";

export type HarnessReason =
  | "invalid_job"
  | "unsupported_version"
  /** The harness could not be started. */
  | "harness_start"
  /** It exited by itself with an error, or without saying it was done. */
  | "harness_crash"
  | "bad_output"
  /** It ran, and reports that the model request failed or was cut off. */
  | "model_error"
  | "wall_clock"
  | "command_timeout"
  | "max_turns"
  | "max_tokens"
  | "max_cost"
  | "cancelled"
  /** Processes of the run could not be killed, so nothing in the checkout can be trusted. */
  | "survivors"
  | "patch"
  | "internal";

export interface PatchFile {
  path: string;
  status: "added" | "modified" | "deleted" | "type_changed";
  /** Git mode after the change (120000: symlink, 100755: executable); 000000 when deleted. */
  mode: string;
}

export interface Patch {
  base: string;
  /** `git apply` input. Bytes, not text: file content need not be UTF-8. */
  diff: Buffer;
  files: PatchFile[];
}

export interface HarnessResult {
  status: HarnessStatus;
  reason?: HarnessReason;
  message?: string;
  harness: { name: string; version?: string };
  exit?: { code: number | null; signal: string | null };
  /** What the checkout differs by, whatever the status; absent when the harness never ran or the diff failed. */
  patch?: Patch;
  /** Hidden names the run wrote to. Those changes are not in the patch. */
  droppedPaths: string[];
  /** Run by the runner, only after a finished harness, on a clean checkout of the base plus `patch`. */
  checks: CheckResult[];
  /** Every declared check passed; undefined when none was declared or they did not run. */
  checksPassed?: boolean;
  /** The harness's own closing words: for a person to read, not a result. */
  claim?: string;
  turns: number;
  toolCalls: number;
  commandsKilled: number;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** From `usage` and the model's price; undefined without one. */
  costUsd?: number;
  events: HarnessEvent[];
  /** Events past the recording limit. */
  droppedEvents: number;
  /** End of the harness's stderr. */
  stderr: string;
  durationMs: number;
}

export class HarnessError extends Error {
  constructor(
    readonly reason: HarnessReason,
    message: string,
  ) {
    super(message);
    this.name = "HarnessError";
  }
}
