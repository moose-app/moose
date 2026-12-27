import type { Logger } from "pino";
import { actionRoute } from "../actions/route.js";
import type { ActionService } from "../actions/service.js";
import type { AdmissionCommands } from "../admission/commands.js";
import type { ApiStore } from "../apis/store.js";
import type { IdentityCommands } from "../identity/commands.js";
import { BUILTIN_ROUTES, type Config } from "../config/index.js";
import type { SlackReader } from "../integrations/slack.js";
import type { RunManager } from "../runs/index.js";
import type { CodeSkill, SkillContext } from "../skills/types.js";
import type { TaskCommands } from "../tasks/commands.js";
import type { Notifier, Task } from "../task.js";
import { agentRoute } from "./agent.js";
import { DEFAULT_TRIGGERS, admissionRoute, codeRoute, handoverRoute, identityRoute, tasksRoute, trigger, triageRoutes, type Route, type TriageRouteHooks } from "./routes.js";

export interface RegistryDeps {
  cfg: Pick<Config, "routes"> & { actions?: Pick<Config["actions"], "clusters">; mcp?: Pick<Config["mcp"], "servers" | "requester"> };
  /** Slack reader with `userIdentity` and `botWorkspace` for routes that list a requester server. */
  slack?: Pick<SlackReader, "userIdentity" | "botWorkspace">;
  /** The code skills left after skills.disabled, in the order the router lists them. */
  skills: CodeSkill[];
  /** Builds the per-request skill context (Slack reader, Onyx, ...); undefined without an LLM. */
  context: () => SkillContext | undefined;
  notifier: Notifier;
  /** Alert triage's hooks, once it runs; its routes are offered only then. */
  triage?: () => TriageRouteHooks | undefined;
  /** The Slack admission commands, once admission runs; the route is available only then. */
  admission?: () => AdmissionCommands | undefined;
  /** The `identity` commands; configured only with a database. */
  identity?: () => Pick<IdentityCommands, "run"> | undefined;
  /** The `tasks` commands; configured only with a database. */
  tasks?: () => Pick<TaskCommands, "run"> | undefined;
  /** The `handover` commands; configured by `handover.enabled`. */
  handover?: () => { run(task: Task): Promise<string> } | undefined;
  /** Production actions; configured only with `actions.clusters`. */
  actions?: () => ActionService | undefined;
  /** The run manager, once agent runs are started; agent routes need it. */
  runs?: () => RunManager | undefined;
  /** The configured APIs (docs/design/024-api-operations.md). */
  apis?: Pick<ApiStore, "get"> | undefined;
  /** One tool output of an agent run (agent.toolOutputChars). */
  maxToolChars?: number;
  /** A Slack user group's members. */
  groupMembers?: (id: string) => Promise<string[]>;
  /** Whether a listening route has to stay quiet in the task's thread. */
  quiet?: (task: Task) => Promise<boolean>;
  log: Logger;
}

/**
 * The route registry, in the order triggers are checked and the LLM reads it: the code skills, triage's two routes,
 * then the configured agent routes. A new route is configuration only (`routes.<name>` with its packs).
 */
export function buildRoutes(d: RegistryDeps): Route[] {
  const triggersOf = (name: string) => [...(DEFAULT_TRIGGERS[name] ?? []), ...(d.cfg.routes[name]?.triggers ?? [])].map(trigger);
  const requesterServers = new Set((d.cfg.mcp?.servers ?? []).filter((s) => s.auth === "requester").map((s) => s.name));
  const emailDomains = d.cfg.mcp?.requester.emailDomains ?? [];
  const routes: Route[] = d.skills.map((s) => codeRoute(s, d.context, triggersOf(s.name), d.notifier));
  for (const r of triageRoutes(d.triage ?? (() => undefined), d.notifier, d.log)) {
    routes.push({ ...r, triggers: [...r.triggers, ...triggersOf(r.name)] });
  }
  routes.push({ ...admissionRoute(d.admission ?? (() => undefined), d.notifier), triggers: triggersOf("admission") });
  routes.push({ ...identityRoute(d.identity ?? (() => undefined), d.slack, d.notifier), triggers: triggersOf("identity") });
  routes.push({ ...tasksRoute(d.tasks ?? (() => undefined), d.slack, d.notifier), triggers: triggersOf("tasks") });
  routes.push({ ...handoverRoute(d.handover ?? (() => undefined), d.notifier), triggers: triggersOf("handover") });
  const actions = actionRoute(d.actions ?? (() => undefined), d.notifier, Object.keys(d.cfg.actions?.clusters ?? {}).length > 0);
  routes.push({ ...actions, triggers: [...actions.triggers, ...triggersOf("action")] });
  for (const [name, r] of Object.entries(d.cfg.routes)) {
    if ((BUILTIN_ROUTES as readonly string[]).includes(name)) continue;
    routes.push(
      agentRoute(
        name,
        // Config validation has made sure an agent route has both.
        {
          description: r.description!,
          packs: r.packs!,
          mcp: r.mcp,
          triggers: r.triggers.map(trigger),
          allowedChannels: r.allowedChannels,
          allowedDmUsers: r.allowedDmUsers,
          ephemeral: r.ephemeral,
          linkHosts: r.linkHosts,
          requester: r.mcp.some((m) => requesterServers.has(m)),
          apis: r.apis,
          ...(r.actions.api_change && { approvers: r.actions.api_change.approvers }),
          quoteToolText: r.quoteToolText ?? true,
        },
        {
          runs: d.runs ?? (() => undefined),
          notifier: d.notifier,
          log: d.log,
          userName: (id) => d.context()?.slack.userName(id),
          emailDomains,
          ...(d.slack && { slack: d.slack }),
          apis: d.apis,
          ...(d.maxToolChars !== undefined && { maxToolChars: d.maxToolChars }),
          ...(d.groupMembers && { groupMembers: d.groupMembers }),
          ...(d.quiet && { quiet: d.quiet }),
        },
      ),
    );
  }
  return routes;
}

/** Whether any configured route is an agent route: agent runs then start even without the O2 entry or routines. */
export const hasAgentRoutes = (cfg: Pick<Config, "routes">): boolean =>
  Object.keys(cfg.routes).some((n) => !(BUILTIN_ROUTES as readonly string[]).includes(n));
