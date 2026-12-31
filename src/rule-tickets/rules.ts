// Which alerts are one rule (docs/design/032 §4). A rule is often deployed once per cluster, each with its own id and name.

export interface RuleEntry {
  id: string;
  orgs: readonly string[];
  names: readonly string[];
}

export const RULE_PART = "{rule}";

/**
 * The `{rule}` part of `name`, or undefined when the pattern does not match all of it. Each `*` takes as little as it
 * can and `{rule}` the rest, at least one character. One scan from each end, never back: names come from alert posts.
 */
export function rulePart(pattern: string, name: string): string | undefined {
  const at = pattern.indexOf(RULE_PART);
  const [head, ...before] = pattern.slice(0, at).split("*") as [string, ...string[]];
  const after = pattern.slice(at + RULE_PART.length).split("*");
  const tail = after.pop()!;
  if (!name.startsWith(head) || !name.endsWith(tail)) return undefined;
  let from = head.length;
  for (const part of before) {
    const i = name.indexOf(part, from);
    if (i < 0) return undefined;
    from = i + part.length;
  }
  let to = name.length - tail.length;
  for (const part of after.reverse()) {
    if (to < part.length) return undefined;
    to = name.lastIndexOf(part, to - part.length);
    if (to < 0) return undefined;
  }
  return from < to ? name.slice(from, to) : undefined;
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
