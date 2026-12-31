import { z } from "zod";
import { RULE_PART } from "../rule-tickets/rules.js";

/**
 * Tickets for faulty alert rules (docs/design/032-ticket-driven-fixes.md). Only `shadow` is built: it replays the rule of
 * a false positive and records in PostgreSQL what would be filed. Nothing is written to Jira or Slack.
 */
export const ruleTicketsSchema = z
  .strictObject({
    mode: z.enum(["off", "shadow", "on"]).default("off"),
    // The Jira project the tickets would go to: one of jira.projects.
    project: z.string().min(1).optional(),
    // Of triage.channels: only their triages count. A private one also needs slack.allowPrivateChannels.
    channels: z.array(z.string().min(1)).default([]),
    // Which alerts are one rule. `*` (the shortest) and `{rule}` match any characters; the first match counts. An alert
    // that matches none is a rule of its own.
    rules: z
      .array(
        z.strictObject({
          id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "letters, digits, dots, underscores and dashes"),
          orgs: z.array(z.string().min(1)).min(1),
          names: z.array(z.string().refine((n) => n.split(RULE_PART).length === 2, `a name needs exactly one ${RULE_PART}`)).min(1),
        }),
      )
      .default([]),
  })
  .prefault({});

export type RuleTicketsConfig = z.infer<typeof ruleTicketsSchema>;

export function ruleTicketsIssues(cfg: {
  ruleTickets: RuleTicketsConfig;
  database?: unknown;
  jira: { projects: readonly string[] };
  mcp: { servers: readonly { name: string; allowTools: readonly string[]; innerAllow?: readonly string[] | undefined }[] };
  triage: { enabled: boolean; channels: readonly string[]; platforms: readonly { orgs: Record<string, string> }[] };
}): { path: (string | number)[]; message: string }[] {
  const r = cfg.ruleTickets;
  if (r.mode === "off") return [];
  const issues: { path: (string | number)[]; message: string }[] = [];
  const add = (path: (string | number)[], message: string) => issues.push({ path: ["ruleTickets", ...path], message });
  if (r.mode === "on") add(["mode"], '"on" is not built yet: this version files no tickets. Use shadow, which records what would be filed');
  if (!cfg.database) add([], "needs database: firings and what would be filed are kept there");
  if (!cfg.triage.enabled) add([], "needs triage.enabled");
  if (!r.project) add(["project"], "is required");
  else if (!cfg.jira.projects.includes(r.project)) add(["project"], `${r.project} is not in jira.projects`);
  if (!r.channels.length) add(["channels"], "needs at least one channel");
  r.channels.forEach((c, i) => {
    if (!cfg.triage.channels.includes(c)) add(["channels", i], `${c} is not one of triage.channels`);
  });
  const orgs = new Set(cfg.triage.platforms.flatMap((p) => Object.keys(p.orgs)));
  const ids = new Set<string>();
  r.rules.forEach((rule, i) => {
    if (ids.has(rule.id)) add(["rules", i, "id"], `"${rule.id}" is used twice`);
    ids.add(rule.id);
    rule.orgs.forEach((org, j) => {
      if (!orgs.has(org)) add(["rules", i, "orgs", j], `org ${org} is not in triage.platforms`);
    });
  });
  for (const name of new Set(cfg.triage.platforms.flatMap((p) => Object.values(p.orgs)))) {
    const s = cfg.mcp.servers.find((x) => x.name === name);
    if (!s) continue; // refused by triage.platforms' own check
    const missing = [
      ...["PrometheusRangeQuery", "tools_call"].filter((t) => !s.allowTools.includes(t)).map((t) => `allowTools: ${t}`),
      ...(s.innerAllow?.includes("GetAlert") ? [] : ["innerAllow: GetAlert"]),
    ];
    if (missing.length) add([], `MCP server "${name}" of triage.platforms must allow what the replay calls (${missing.join(", ")})`);
  }
  return issues;
}
