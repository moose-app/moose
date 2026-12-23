import { recoveredQuery, thresholdOf } from "../live.js";
import type { Check } from "./types.js";

const MAX_GROUPS = 30;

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
const skipped = (why: "priority" | "noquery" | "threshold" | "value" | "groups" | "nodata") => verdict(false, `skipped:${why}`);

/** Runs the rule again at the evaluation time: is the group's value back within the threshold? */
export const recovered: Check = async (group, { alert, groups, query }) => {
  if (alert.priority === 1) return skipped("priority");
  if (!alert.promql || !query) return skipped("noquery");
  const threshold = thresholdOf(group, alert);
  const op = threshold && OPERATORS[threshold.operator];
  if (!op) return skipped("threshold");
  // A value that did not cross it means this is not the threshold that fired.
  if (group.value === null || !op[1](group.value, threshold.value)) return skipped("value");
  if (groups > MAX_GROUPS) return skipped("groups");
  const promql = recoveredQuery(alert.promql, group.labels, op[0], threshold.value);
  if (!promql) return skipped("noquery");
  const got = await query([{ id: "recovered", promql, kind: "now" }]);
  const points = (got.get("recovered") ?? []).flatMap((s) => s.values.map(([, v]) => Number(v)));
  // No data is not a recovery: a component that is down has none either.
  if (!points.length || !points.every(Number.isFinite)) return skipped("nodata");
  const back = points.every((v) => v === 0);
  return verdict(back, String(back));
};
