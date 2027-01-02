import { recoveredQuery, thresholdOf } from "../live.js";
import type { Check } from "./types.js";

const MAX_GROUPS = 30;
// A value that recovers more often than this within 60 min is flickering, so being back now says nothing.
const MAX_CYCLES = 1;

const OPERATORS: Record<string, [string, (a: number, b: number) => boolean]> = {
  ">": [">", (a, b) => a > b],
  ">=": [">=", (a, b) => a >= b],
  "<": ["<", (a, b) => a < b],
  "<=": ["<=", (a, b) => a <= b],
  "=": ["==", (a, b) => a === b],
  "==": ["==", (a, b) => a === b],
  "!=": ["!=", (a, b) => a !== b],
};

const verdict = (hit: boolean, evidence: string) => ({ hit, reason: "recovered" as const, note: "The value is back within the threshold.", evidence: `recovered=${evidence}` });
const skipped = (why: "noquery" | "threshold" | "value" | "groups" | "nodata" | "cycles") => verdict(false, `skipped:${why}`);

/** Runs the rule again at the evaluation time: is the group's value back within the threshold? */
export const recovered: Check = async (group, { alert, groups, query }) => {
  if (!alert.promql || !query) return skipped("noquery");
  const threshold = thresholdOf(group, alert);
  const op = threshold && OPERATORS[threshold.operator];
  if (!op) return skipped("threshold");
  // A value that did not cross it means this is not the threshold that fired.
  if (group.value === null || !op[1](group.value, threshold.value)) return skipped("value");
  if (groups > MAX_GROUPS) return skipped("groups");
  const q = recoveredQuery(alert.promql, group.labels, op[0], threshold.value);
  if (!q) return skipped("noquery");
  const got = await query([
    { id: "recovered", promql: q.value, kind: "now" },
    { id: "recovered:cycles", promql: q.cycles, kind: "now" },
  ]);
  const [points, cycles] = ["recovered", "recovered:cycles"].map((id) => (got.get(id) ?? []).flatMap((s) => s.values.map(([, v]) => Number(v))));
  // No data is not a recovery: a component that is down has none either.
  if (![points!, cycles!].every((p) => p.length && p.every(Number.isFinite))) return skipped("nodata");
  if (cycles!.some((n) => n > MAX_CYCLES)) return skipped("cycles");
  const back = points!.every((v) => v === 0);
  return verdict(back, String(back));
};
