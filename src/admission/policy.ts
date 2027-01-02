import { createHash } from "node:crypto";
import type { Config } from "../config/index.js";
import type { Decision } from "./decide.js";
import { globToRegExp } from "./history.js";
import type { Reason, Source } from "./schema.js";

// Which decision the evidence and the configuration allow (docs/design/013 §3). Pure: everything it reads is an argument.

export interface Hit {
  reason: Reason;
  note: string;
  source: Extract<Source, "case" | "check" | "model">;
}

export interface PolicyState {
  now: number;
  released: boolean;
  /** `admission:off:<rule>` is set. */
  off: boolean;
  tripwire: boolean;
  /** The group's cluster has more groups than storm.maxPerCluster in the window. */
  storm: boolean;
  /** No send is on record within `checks.duplicate.remindSec`: a duplicate is let through. */
  reminderDue?: boolean;
  /** Epoch ms of the fingerprint's first request. */
  firstAskedAt: number;
}

export interface PolicyInput {
  hits: Hit[];
  /** `ungrouped`: one firing covers every object, so a later fault would pass as a repeat. */
  alert: { name: string; priority: number | null; frequency_sec: number; folder_id?: string; ungrouped?: boolean };
  cfg: Config["admission"]["policy"];
  state: PolicyState;
}

const admit = (reason: Reason, source: Source = "policy"): Decision => ({ verdict: "admit", reason, source });

/** Seconds a firing is held back; at least one evaluation plus a minute, at most `maxSec`. */
export function deferWindowSec(d: { sec: number; p1Sec: number; maxSec: number }, p1: boolean, frequencySec: number): number {
  return Math.min(Math.max(p1 ? d.p1Sec : d.sec, frequencySec + 60), d.maxSec);
}

/** Whether the alert's priority or folder rules out any hold, whatever the hits. */
export function barred({ priority, folder_id }: Pick<PolicyInput["alert"], "priority" | "folder_id">, cfg: PolicyInput["cfg"]): boolean {
  if (folder_id !== undefined && cfg.annotateOnlyFolderIds.includes(folder_id)) return true;
  return cfg.suppressPriorities.length > 0 && (priority === null || !cfg.suppressPriorities.includes(priority));
}

/** Whether the configuration lets `reason` hold the alert back, markers and windows aside. */
export function allowed(reason: Reason, alert: PolicyInput["alert"], cfg: PolicyInput["cfg"]): boolean {
  if (barred(alert, cfg) || cfg.rules[alert.name]?.suppress === false) return false;
  if (!(reason === "model" ? cfg.modelOnlySuppress : (cfg.suppressReasons as string[]).includes(reason))) return false;
  return alert.priority !== 1 || ((cfg.p1.suppressReasons as string[]).includes(reason) && cfg.p1.alerts.some((g) => globToRegExp(g).test(alert.name)));
}

export function decideByPolicy({ hits, alert, cfg, state }: PolicyInput): Decision {
  if (state.released) return admit("released");
  if (state.tripwire) return admit("disabled");
  const rule = cfg.rules[alert.name];
  const p1 = alert.priority === 1;
  const blocked = state.off || state.storm;
  const may = (r: Reason) => !blocked && !((r === "duplicate" || r === "recently_sent") && alert.ungrouped) && allowed(r, alert, cfg);

  // A due reminder goes out whatever else would hold it.
  const due = state.reminderDue && allowed("duplicate", alert, cfg) ? hits.find((h) => h.reason === "duplicate") : undefined;
  if (due) return { verdict: "annotate", reason: due.reason, note: due.note, source: due.source };

  const hit = hits.find((h) => may(h.reason));
  if (hit) return { verdict: "suppress", reason: hit.reason, note: hit.note, source: hit.source };

  const defer = { ...cfg.defer, ...rule?.defer };
  if (defer.enabled && may("deferred")) {
    const windowSec = deferWindowSec(defer, p1, alert.frequency_sec);
    const min = Math.max(1, Math.round(windowSec / 60));
    const note = `Deferred ${min} min`;
    if (state.now - state.firstAskedAt < windowSec * 1000) return { verdict: "suppress", reason: "deferred", note, source: "policy" };
    if (!hits.length) return { verdict: "annotate", reason: "deferred", note, source: "policy" };
  }

  const first = hits[0];
  return first ? { verdict: "annotate", reason: first.reason, note: first.note, source: first.source } : admit("none", "default");
}

/** Stable for one fingerprint per UTC day, so a group is not suppressed on one ask and sampled on the next. */
export function inHoldout(fp: string, nowMs: number, ratio: number): boolean {
  const h = createHash("sha256")
    .update(`${fp}${new Date(nowMs).toISOString().slice(0, 10)}`)
    .digest()
    .readUInt32BE(0);
  return h / 2 ** 32 < ratio;
}

/** A sampled suppress becomes annotate with the same reason. */
export function holdout(d: Decision, fp: string, nowMs: number, ratio: number): Decision {
  if (d.verdict !== "suppress" || !inHoldout(fp, nowMs, ratio)) return d;
  return { verdict: "annotate", reason: d.reason, note: `Would have been suppressed (holdout sample): ${d.note ?? ""}`.slice(0, 300), source: "holdout" };
}
