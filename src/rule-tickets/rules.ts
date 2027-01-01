import { rulePart } from "../tickets/patterns.js";

// Which alerts are one rule (docs/design/032 §4). A rule is often deployed once per cluster, each with its own id and name.

export interface RuleEntry {
  id: string;
  orgs: readonly string[];
  names: readonly string[];
}

/** The key all deployments of a rule share: the first entry that matches, else this alert alone. */
export function ruleKey(rules: readonly RuleEntry[], alert: { baseUrl: string; org: string; alertName: string }): string {
  for (const r of rules) {
    if (!r.orgs.includes(alert.org)) continue;
    for (const pattern of r.names) {
      const rule = rulePart(pattern, alert.alertName);
      if (rule !== undefined) return `${r.id}/${rule}`;
    }
  }
  return `${alert.baseUrl}/${alert.org}/${alert.alertName}`;
}
