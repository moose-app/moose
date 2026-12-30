import type { Logger } from "pino";
import type { CodeChanges } from "../code-changes/index.js";
import { actionRoute } from "../actions/route.js";
import type { ActionService } from "../actions/service.js";
import type { AdmissionCommands } from "../admission/commands.js";
import type { ArtifactStore } from "../artifacts/types.js";
import type { IdentityCommands } from "../identity/commands.js";
import { BUILTIN_ROUTES, type Config } from "../config/index.js";
import type { SlackReader } from "../integrations/slack.js";
import type { RunManager } from "../runs/index.js";
import type { CodeSkill, SkillContext } from "../skills/types.js";
import type { TaskCommands } from "../tasks/commands.js";
import type { Notifier, Task } from "../task.js";
import { agentRoute } from "./agent.js";
import { DEFAULT_TRIGGERS, admissionRoute, codeChangeRoute, codeRoute, handoverRoute, identityRoute, incidentRecordRoute, sessionRoute, tasksRoute, trigger, triageRoutes, type Route, type TriageRouteHooks } from "./routes.js";

export interface RegistryDeps {
  cfg: Pick<Config, "routes"> & { actions?: Pick<Config["actions"], "clusters">; mcp?: Pick<Config["mcp"], "servers" | "requester">; peers?: Config["peers"] };
  /** Slack reader with `userIdentity` and `botWorkspace` for routes that list a requester server. */
  slack?: Pick<SlackReader, "userIdentity" | "botWorkspace" | "channel" | "userName">;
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
  /** Code changes; configured only with `codeChanges`. */
  codeChanges?: () => Pick<CodeChanges, "request" | "mayAsk"> | undefined;
  /** The `handover` commands; configured by `handover.enabled`. */
  handover?: () => { run(task: Task): Promise<string> } | undefined;
  /** The `session` commands; configured only with a database. */
  session?: () => { run(task: Task): Promise<string> } | undefined;
  /** Incident write-ups; configured by `incidentRecord.enabled`. */
  incidentRecord?: () => { run(task: Task): Promise<string[]> } | undefined;
  /** Production actions; configured only with `actions.clusters`. */
  actions?: () => ActionService | undefined;
  /** The run manager, once agent runs are started; agent routes need it. */
  runs?: () => RunManager | undefined;
  /** The artifact store peer images come from; absent means they cannot be posted. */
  files?: ArtifactStore;
  log: Logger;
}

/**
 * The prompt note of a peer route (a peer in `delegate` mode): answer the request by consulting that peer with
 * ask_peer, keep and attribute its facts, ask the user for missing input, and say plainly when the peer fails.
 */
export const PEER_ROUTE_NOTE = (displayName: string): string =>
  `Answer the user's request by consulting ${displayName} with ask_peer (pick the skill that fits, fill its params from the request and thread); keep the facts of its answer, say they come from it; if it needs input or a required parameter is missing, ask the user for exactly that; if it fails, say so plainly.`;

/**
 * The route registry, in the order triggers are checked and the LLM reads it: the code skills, triage's two routes,
 * then the configured agent routes and the peers' delegate routes. A new route is configuration only (`routes.<name>`
 * with its packs, or a peer with `mode: [delegate]`).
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
  routes.push({ ...codeChangeRoute(d.codeChanges ?? (() => undefined), d.slack as Parameters<typeof codeChangeRoute>[1], d.notifier), triggers: triggersOf("code-change") });
  routes.push({ ...handoverRoute(d.handover ?? (() => undefined), d.notifier), triggers: triggersOf("handover") });
  routes.push({ ...incidentRecordRoute(d.incidentRecord ?? (() => undefined), d.notifier), triggers: triggersOf("incident-record") });
  routes.push({ ...sessionRoute(d.session ?? (() => undefined), d.notifier), triggers: triggersOf("session") });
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
          chain: r.chain,
          mcp: r.mcp,
          triggers: r.triggers.map(trigger),
          allowedChannels: r.allowedChannels,
          allowedDmUsers: r.allowedDmUsers,
          ephemeral: r.ephemeral,
          linkHosts: r.linkHosts,
          requester: r.mcp.some((m) => requesterServers.has(m)),
        },
        {
          runs: d.runs ?? (() => undefined),
          notifier: d.notifier,
          log: d.log,
          userName: (id) => d.context()?.slack.userName(id),
          emailDomains,
          ...(d.slack && { slack: d.slack }),
          ...(d.files && { files: d.files }),
        },
      ),
    );
  }
  for (const [name, peer] of Object.entries(d.cfg.peers ?? {})) {
    // Only an active peer with delegate mode is a route; consult-only and off peers are not offered at all.
    if (peer.state === "off" || !peer.mode.includes("delegate")) continue;
    const route = agentRoute(
      name,
      {
        description: `${peer.displayName}: ${peer.description}`,
        packs: [],
        mcp: [],
        triggers: [],
        allowedChannels: peer.allowedChannels,
        allowedDmUsers: peer.allowedDmUsers,
        ephemeral: false,
        linkHosts: [],
        requester: false,
        peerOnly: name,
        notes: [PEER_ROUTE_NOTE(peer.displayName)],
      },
      {
        runs: d.runs ?? (() => undefined),
        notifier: d.notifier,
        log: d.log,
        userName: (id) => d.context()?.slack.userName(id),
        emailDomains,
        ...(d.slack && { slack: d.slack }),
        ...(d.files && { files: d.files }),
      },
    );
    const canRunHere = route.available;
    routes.push({
      ...route,
      // The peer's route is available only in a Slack place where a peer is offered (C1): active, listed in `entries`,
      // and its channel/DM allowlists open. O2 and triage have no Slack channel to answer in.
      available: (c) => (peer.state === "on" || peer.state === "shadow") && peer.entries.includes("slack") && canRunHere(c),
      ...(peer.notFor && { notFor: peer.notFor }),
      ...(peer.state === "shadow" && { shadow: true }),
    });
  }
  return routes;
}

/** Whether any configured route is an agent route: agent runs then start even without the O2 entry or routines. */
export const hasAgentRoutes = (cfg: Pick<Config, "routes"> & { peers?: Config["peers"] }): boolean =>
  Object.keys(cfg.routes).some((n) => !(BUILTIN_ROUTES as readonly string[]).includes(n)) ||
  Object.values(cfg.peers ?? {}).some((p) => p.state !== "off" && p.mode.includes("delegate"));
