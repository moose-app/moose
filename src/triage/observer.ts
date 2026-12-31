import type { AlertEvent } from "./event.js";
import type { TriageOutput } from "./output.js";
import type { AlertThread } from "./state.js";

/** What the full run, or an incident's update, answered. */
export interface Conclusion {
  event: AlertEvent;
  /** The triage's run record. */
  record: string;
  out: TriageOutput;
  /** A cluster is listed as unread. */
  unread: boolean;
  /** The Slack threads that show the answer, the alert's own when absent. */
  threads?: AlertThread[];
  /** `threads` joined after the triage had concluded, so the answer may have been told before. */
  late?: boolean;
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
