import { createKbAsk } from "./kb-ask/index.js";
import { createKbCollect } from "./kb-collect/index.js";
import { createKbFiles } from "./kb-files/index.js";
import { createOpshubAsk } from "./opshub-ask/index.js";
import { createTicketCreate } from "./ticket-create/index.js";
import type { Config } from "../config/index.js";
import type { CodeSkill } from "./types.js";

/** Every skill the bot ships with, in the order the router lists them. */
export const allSkills = (cfg: Pick<Config, "opshub">): CodeSkill[] =>
  [createKbCollect(), createKbFiles(), createKbAsk(), createTicketCreate(), createOpshubAsk(cfg)];

/**
 * The skills left after `skills.disabled`. A disabled skill is not registered at all, so the router
 * neither offers nor runs it, and its button actions stop working. A name that matches no skill is a
 * configuration mistake (a typo would leave the skill running), so it fails at startup.
 */
export function selectSkills(all: CodeSkill[], disabled: string[]): CodeSkill[] {
  const unknown = disabled.filter((n) => !all.some((s) => s.name === n));
  if (unknown.length) {
    throw new Error(`skills.disabled names unknown skill(s): ${unknown.join(", ")} (known: ${all.map((s) => s.name).join(", ")})`);
  }
  return all.filter((s) => !disabled.includes(s.name));
}

/**
 * The skills this configuration runs: `selectSkills` after `skills.disabled`, and ticket-create only with Jira set up.
 * Without jira.baseUrl it is not registered at all, so its fixed triggers ("create a ticket") don't take requests from
 * a configured agent route or the router.
 */
export function skillsFor(cfg: Pick<Config, "skills" | "jira" | "opshub">): CodeSkill[] {
  // ticket-create needs Jira, opshub-ask the gateway: without baseUrl each is not registered at all, so its
  // fixed triggers don't take requests from a configured agent route or the router.
  const off = [
    ...new Set([
      ...(cfg.jira.baseUrl ? [] : ["ticket-create"]),
      ...(cfg.opshub.baseUrl ? [] : ["opshub-ask"]),
      ...cfg.skills.disabled,
    ]),
  ];
  return selectSkills(allSkills(cfg), off);
}
