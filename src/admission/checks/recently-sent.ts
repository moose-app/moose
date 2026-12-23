import type { Check, SentRecord } from "./types.js";

type Level = Pick<SentRecord, "operator" | "value">;

/** A change that cannot be ordered counts as higher, which sends. */
function higher(now: Level, then: Level): boolean {
  if (now.operator !== then.operator) return true;
  if (now.operator === ">" || now.operator === ">=") return now.value > then.value;
  if (now.operator === "<" || now.operator === "<=") return now.value < then.value;
  return now.value !== then.value;
}

export const recentlySent: Check = async (group, { alert, cfg, lastSend }) => {
  const miss = (why: string) => ({ hit: false, reason: "recently_sent" as const, note: "", evidence: `recent=${why}` });
  if (!lastSend) return undefined;
  if (!Object.keys(group.labels).length) return miss("skipped:ungrouped");
  if (group.firing_started_at === null) return miss("skipped:firing");
  if (!group.threshold) return miss("skipped:threshold");
  // Without it an edit of the rule cannot be seen.
  if (alert.updated_at === null) return miss("skipped:updated_at");
  const last = await lastSend.read();
  if (!last) return miss("none");
  const same = last.firing === group.firing_started_at;
  const age = lastSend.now - last.at;
  if (age >= (same ? cfg.duplicate.remindSec : cfg.recentlySent.retriggerSec) * 1000) return miss("expired");
  if (higher(group.threshold, last)) return miss("escalated");
  // Usually never delivered; a level that fell and rose again within the firing looks the same, which also sends.
  if (same && group.escalated) return miss("undelivered");
  return {
    hit: true,
    reason: "recently_sent",
    note: `Already sent ${Math.round(age / 60_000)} min ago; the level is not higher now.`,
    evidence: `recent=${same ? "continuing" : "retrigger"}`,
  };
};
