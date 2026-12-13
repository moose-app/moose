import { randomUUID } from "node:crypto";
import type { AdmissionRequest, Reason, Source, Verdict } from "./schema.js";

// The seam the checks, cases and model plug into (docs/design/013 §3): one group in, one decision out.

export type Group = AdmissionRequest["groups"][number];
export interface DecideContext {
  req: AdmissionRequest;
  /** Aborts at the request's deadline. */
  signal: AbortSignal;
}
export interface Decision {
  verdict: Verdict;
  reason: Reason;
  note?: string;
  source: Source;
}
export type Decide = (group: Group, ctx: DecideContext) => Promise<Decision>;

export const newId = (): string => `adm_${randomUUID().replaceAll("-", "")}`;

export const decideAdmit: Decide = async () => ({ verdict: "admit", reason: "none", source: "default" });
