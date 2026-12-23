import type { Check, SentRecord } from "./types.js";

type Level = Pick<SentRecord, "operator" | "value">;

/** A change that cannot be ordered counts as higher, which sends. */
function higher(now: Level, then: Level): boolean {
  if (now.operator !== then.operator) return true;
  if (now.operator === ">" || now.operator === ">=") return now.value > then.value;
  if (now.operator === "<" || now.operator === "<=") return now.value < then.value;
  return now.value !== then.value;
}

export const recentlySent: Check = async (group, { cfg, lastSend }) => {
  const miss = (why: string) => ({ hit: false, reason: "recently_sent" as const, note: "", evidence: `recent=${why}` });
  if (!lastSend) return undefined;
  if (!Object.keys(group.labels).length) return miss("skipped:ungrouped");
  if (group.firing_started_at === null) return miss("skipped:firing");
  if (!group.threshold) return miss("skipped:threshold");
  const last = await lastSend.read();
  if (!last) return miss("none");
  const same = last.firing === group.firing_started_at;
  const age = lastSend.now - last.at;
  if (age >= (same ? cfg.duplicate.remindSec : cfg.recentlySent.retriggerSec) * 1000) return miss("expired");
  if (higher(group.threshold, last)) return miss("escalated");
  return {
    hit: true,
    reason: "recently_sent",
    note: `Sent ${Math.round(age / 60_000)} min ago at the same or a higher level.`,
    evidence: `recent=${same ? "continuing" : "retrigger"}`,
  };
};
