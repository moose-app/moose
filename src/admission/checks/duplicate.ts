import { firingKey } from "../../triage/event.js";
import type { Check } from "./types.js";

export const duplicate: Check = async (group, { org, alert, triage }) => {
  if (!triage || group.firing_started_at === null) return undefined;
  const threads = await triage.threads(firingKey({ org, alertId: alert.id, groupKey: group.group_key, firingStartedAt: group.firing_started_at }));
  return { hit: threads.length > 0, reason: "duplicate", note: "This firing was already reported.", evidence: `reported_threads=${threads.length}` };
};
