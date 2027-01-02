import { z } from "zod";
import { RULE_PART } from "../tickets/patterns.js";

/** `agents.<name>.actions.create_ticket` (docs/design/034-platform-boundaries.md §3, §5). Agents alone have it. */
export const createTicketSchema = z.strictObject({
  mode: z.enum(["shadow", "ask", "auto"]).default("shadow"),
  approvers: z
    .array(z.string().regex(/^[UWS][A-Z0-9]+$/, "a Slack user or user group id"))
    .min(1)
    .optional(),
  // One of jira.projects.
  project: z.string().min(1),
  labels: z.array(z.string().regex(/^[^\s]{1,255}$/, "a Jira label has no spaces")).default([]),
  // Agents that name the same one share its tickets; default the agent's name.
  about: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
    .optional(),
  key: z
    .strictObject({
      rules: z
        .array(
          z.strictObject({
            id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "letters, digits, dots, underscores and dashes"),
            // The platform's baseUrl; needed with more than one.
            platform: z.string().min(1).optional(),
            orgs: z.array(z.string().min(1)).min(1),
            names: z.array(z.string().refine((n) => n.split(RULE_PART).length === 2, `a name needs exactly one ${RULE_PART}`)).min(1),
          }),
        )
        .default([]),
    })
    .prefault({}),
  again: z
    .strictObject({
      // Resolutions after which the same thing gets a new ticket.
      fixedResolutions: z.array(z.string().min(1)).default([]),
      declinedDays: z.number().int().min(1).default(90),
    })
    .prefault({}),
  // Commands of a pack, by its content, that must have passed in the run.
  requires: z.array(z.strictObject({ pack: z.string().min(1), digest: z.string().regex(/^sha256:[0-9a-f]{64}$/), argv: z.array(z.string()).min(1) })).default([]),
  maxPerDay: z.number().int().min(1).default(1),
});

export type CreateTicketSettings = z.infer<typeof createTicketSchema>;

export function createTicketIssues(cfg: {
  agents: Record<string, { on: readonly { channels?: readonly string[] | undefined }[]; actions?: { create_ticket?: CreateTicketSettings | undefined } | undefined }>;
  jira: { projects: readonly string[] };
  platforms: readonly { baseUrl: string; orgs: Record<string, unknown> }[];
}): { path: (string | number)[]; message: string }[] {
  const issues: { path: (string | number)[]; message: string }[] = [];
  const shared = new Map<string, { name: string; same: string }>();
  for (const [name, agent] of Object.entries(cfg.agents)) {
    const s = agent.actions?.create_ticket;
    if (!s) continue;
    const add = (path: (string | number)[], message: string) => issues.push({ path: ["agents", name, ...path], message });
    const at = (path: (string | number)[], message: string) => add(["actions", "create_ticket", ...path], message);
    agent.on.forEach((o, i) => {
      if (!o.channels?.length) add(["on", i, "channels"], "is required with actions: a ticket has other readers than the channel");
    });
    if (s.mode === "ask" && !s.approvers) at(["approvers"], "is required with mode ask");
    if (!cfg.jira.projects.includes(s.project)) at(["project"], `${s.project} is not in jira.projects`);
    const ids = new Set<string>();
    s.key.rules.forEach((r, i) => {
      if (ids.has(r.id)) at(["key", "rules", i, "id"], `"${r.id}" is used twice`);
      ids.add(r.id);
      if (!r.platform && cfg.platforms.length > 1) at(["key", "rules", i, "platform"], "is required with more than one platform");
      const platforms = cfg.platforms.filter((p) => !r.platform || p.baseUrl === r.platform);
      r.orgs.forEach((org, j) => {
        if (!platforms.some((p) => Object.hasOwn(p.orgs, org))) at(["key", "rules", i, "orgs", j], `org ${org} is not in the platform`);
      });
    });
    const about = s.about ?? name;
    const same = JSON.stringify([s.project, s.key, s.again, s.approvers]);
    const first = shared.get(about);
    if (!first) shared.set(about, { name, same });
    else if (first.same !== same) at(["about"], `agent "${first.name}" shares it: project, key, again and approvers must be the same`);
  }
  return issues;
}
