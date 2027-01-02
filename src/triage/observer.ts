import type { AlertEvent } from "./event.js";
import type { TriageOutput } from "./output.js";
import type { AlertThread } from "./state.js";

/** A run that answered. */
export interface EndedRun {
  id: string;
  state: "done" | "budget_exhausted";
  /** In ms. */
  endedAt: number;
}

/** What the full run, or an incident's update, answered. */
export interface Conclusion {
  event: AlertEvent;
  /** The triage's run record. */
  record: string;
  out: TriageOutput;
  /** A cluster is listed as unread. */
  unread: boolean;
  /** The run has read source code, which may have shaped every text of `out`. */
  code?: boolean;
  /** The Slack threads that show the answer, the alert's own when absent. */
  threads?: AlertThread[];
  /** `threads` joined after the triage had concluded, so the answer may have been told before. */
  late?: boolean;
  /** The run that said it; absent in what a version before this kept. */
  run?: EndedRun;
  /** When `triage again` asked for this triage, in seconds; absent for the alert's own. */
  asked?: number;
}

/** Told what triages conclude and how people rate them. Neither call may throw. */
export interface TriageObserver {
  /** Its conclusions need `rule_fault`, so the full run is asked for it. */
  readonly asksRuleFault: boolean;
  concluded(c: Conclusion): Promise<void>;
  rated(record: string, rating: string): Promise<void>;
}

/** Ratings that say the triage was wrong. */
export const AGAINST: ReadonlySet<string> = new Set(["down", "real", "wrong"]);

/** All of them told as one. */
export const observers = (all: readonly TriageObserver[]): TriageObserver => ({
  asksRuleFault: all.some((o) => o.asksRuleFault),
  concluded: async (c) => void (await Promise.all(all.map((o) => o.concluded(c)))),
  rated: async (record, rating) => void (await Promise.all(all.map((o) => o.rated(record, rating)))),
});
