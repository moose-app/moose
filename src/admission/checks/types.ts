import type { Config } from "../../config/index.js";
import type { TriageState } from "../../triage/state.js";
import type { Group } from "../decide.js";
import type { History } from "../history.js";
import type { Reason } from "../schema.js";

/** What a check found. `evidence` holds counts and reason codes only (it goes to the trace). */
export interface CheckResult {
  hit: boolean;
  reason: Reason;
  note: string;
  evidence: string;
  /** The finding as a sentence for the model step; absent when it has nothing to say. */
  sentence?: string;
}

export interface CheckContext {
  org: string;
  alert: { id: string; name: string; frequency_sec: number; silence_sec: number };
  cfg: Config["admission"]["checks"];
  history: History;
  /** Absent: triage is off, so nothing was reported. */
  triage?: Pick<TriageState, "reported">;
}

/** A check that cannot tell (no evidence) returns undefined. */
export type Check = (group: Group, ctx: CheckContext) => Promise<CheckResult | undefined>;
