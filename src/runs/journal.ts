import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SystemMessage } from "@earendil-works/pi-ai";
import type { CapturedTurn } from "./stream.js";

// What a run stores of itself as it goes, so that another Pod can go on with it (docs/design/033-session-log.md §5).
// `src/sessions/journal.ts` keeps it in the session log; the runner knows nothing of that.

/** Why a run's last turn began: what `finalPrompt` tells the model. */
export type LastTurn = "final" | "submit" | "steps" | "time" | "tokens";

/** One message of a run's transcript, exactly as the model is sent it. */
export interface Step {
  message: AgentMessage;
  /** Counts the messages; a tool result has the number of the answer that called. */
  turn: number;
  /** A tool result's place among the calls of its turn: parallel calls end in any order. */
  call?: number;
  /** Set from the last turn's prompt on. */
  last?: LastTurn;
  /** The provider's thinking blocks of this answer, which go with it into later requests (stream.ts). */
  thinking?: CapturedTurn["blocks"];
}

/** A step from the log, with its id there. */
export type StoredStep = Step & { id: string };

/** What a run was sent and answered before its Pod was lost. */
export interface Transcript {
  /** The system prompt and the tool definitions. */
  system: SystemMessage;
  /** In the order the model sees them. */
  steps: StoredStep[];
  /** The time it had used. */
  activeMs: number;
  /** `Beginning.versions`, as they were then. */
  versions: Record<string, string>;
}

/** What is stored with a run's first step. */
export interface Beginning {
  system: SystemMessage;
  /** What it runs on: the model, its skill packs. */
  versions: Record<string, string>;
}

export interface RunJournal {
  /** Set when the run goes on, else it begins. */
  readonly before?: Transcript;
  /** As `RunPart.waitUntil`. */
  readonly waitUntil?: Date | undefined;
  /** It has waited: it goes on only with what it had then, so not counting what was gone before (`without`). */
  readonly waited?: { readonly without: readonly string[] };
  /**
   * Stores a step; nothing may follow from it before this resolves. Never rejects: when the run is no longer this
   * Pod's, or is not to go on, the run's signal aborts. The step's id, if it was stored.
   */
  add(step: Step, o: { activeMs: number; begin?: Beginning }): Promise<string | undefined>;
  /**
   * What was said in the thread meanwhile, as one message for the model, which has the number `turn` and is stored: the
   * next request has it. Undefined when nothing was, or the run is not to be given it. Never rejects, as `add`.
   */
  added?(turn: number, o: { activeMs: number }): Promise<AgentMessage | undefined>;
  /** The run starts over on another model: what it stored so far does not count. */
  restart(): Promise<void>;
  /** After a run that ended by itself: whether the log would give back what the model was sent. */
  check?(sent: { messages: readonly AgentMessage[]; thinking: readonly CapturedTurn[] }): Promise<void>;
}
