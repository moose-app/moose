import type { Config } from "../../config/index.js";
import type { TriageState } from "../../triage/state.js";
import type { Group } from "../decide.js";
import type { History } from "../history.js";
import type { LiveQuery, LiveResults } from "../live.js";
import type { AdmissionRequest, Reason } from "../schema.js";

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
  alert: Pick<AdmissionRequest["alert"], "id" | "name" | "frequency_sec" | "silence_sec" | "priority" | "promql" | "threshold">;
  /** How many groups the request has. */
  groups: number;
  cfg: Config["admission"]["checks"];
  history: History;
  /** Data queries at the evaluation time; absent: none can run. */
  query?: (queries: LiveQuery[]) => Promise<LiveResults>;
  /** Absent: triage is off, so nothing was reported. */
  triage?: Pick<TriageState, "reported">;
}

/** A check that cannot tell (no evidence) returns undefined. */
export type Check = (group: Group, ctx: CheckContext) => Promise<CheckResult | undefined>;
