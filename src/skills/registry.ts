import { createKbAsk } from "./kb-ask/index.js";
import { createKbCollect } from "./kb-collect/index.js";
import { createKbFiles } from "./kb-files/index.js";
import { createServiceOwner } from "./service-owner/index.js";
import { createTicketCreate } from "./ticket-create/index.js";
import type { Config } from "../config/index.js";
import type { CodeSkill } from "./types.js";

/** Every skill the bot ships with, in the order the router lists them. */
export const allSkills = (): CodeSkill[] => [createKbCollect(), createKbFiles(), createKbAsk(), createTicketCreate(), createServiceOwner()];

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
 * The skills this configuration runs: `selectSkills` after `skills.disabled`, ticket-create only with Jira set up and
 * service-owner only with a service catalog. Without jira.baseUrl or catalog.path they are not registered at all, so
 * their fixed triggers ("create a ticket") don't take requests from a configured agent route or the router.
 * `catalogLoaded`: false when the configured catalog failed to load, which counts as no catalog.
 */
export function skillsFor(cfg: Pick<Config, "skills" | "jira" | "catalog">, catalogLoaded = true): CodeSkill[] {
  const unset = [...(cfg.jira.baseUrl ? [] : ["ticket-create"]), ...(cfg.catalog.path && catalogLoaded ? [] : ["service-owner"])];
  return selectSkills(allSkills(), [...new Set([...cfg.skills.disabled, ...unset])]);
}
