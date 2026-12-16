import { labelsSig } from "../history.js";
import type { Check } from "./types.js";

export const flapping: Check = async (group, { org, alert, cfg, history }) => {
  const { windowHours, minFlips } = cfg.flapping;
  const groups = await history.flappingGroups(org, alert.id, { frequencySec: alert.frequency_sec, silenceSec: alert.silence_sec, windowHours, minFlips });
  if (!groups) return undefined;
  const flips = groups.get(labelsSig(group.labels)) ?? 0;
  const hit = flips >= minFlips;
  return {
    hit,
    reason: "flapping",
    note: `Fired and recovered ${Math.ceil(flips / 2)} times in the last ${windowHours} h.`,
    evidence: `flips=${flips}`,
    ...(!hit && { sentence: `fewer than ${Math.ceil(minFlips / 2)} recoveries in the last ${windowHours} h` }),
  };
};
