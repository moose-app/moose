import { firingKey } from "../../triage/event.js";
import type { Check } from "./types.js";

export const duplicate: Check = async (group, { org, alert, triage }) => {
  if (group.escalated) return { hit: false, reason: "duplicate", note: "", evidence: "reported=skipped:escalated" };
  if (!triage || group.firing_started_at === null) return undefined;
  const reported = await triage.reported(firingKey({ org, alertId: alert.id, groupKey: group.group_key, firingStartedAt: group.firing_started_at }));
  return { hit: reported, reason: "duplicate", note: "This firing was already reported.", evidence: `reported=${reported}` };
};
