import type { AgentDeliveries } from "../agents/deliveries.js";
import type { Logger } from "pino";
import type { CodeChanges } from "../code-changes/index.js";
import { actionRoute } from "../actions/route.js";
import type { ActionService } from "../actions/service.js";
import type { AdmissionCommands } from "../admission/commands.js";
import type { ArtifactStore } from "../artifacts/types.js";
import { LINK_COMMAND, type IdentityCommands } from "../identity/commands.js";
import { BUILTIN_ROUTES, type Config } from "../config/index.js";
import type { SlackReader } from "../integrations/slack.js";
import type { RunManager } from "../runs/index.js";
import type { CodeSkill, SkillContext } from "../skills/types.js";
import type { TaskCommands } from "../tasks/commands.js";
import type { PeerRoute } from "../peers/contract.js";
import type { SessionLog } from "../sessions/log.js";
import type { Notifier, Task } from "../task.js";
import { agentRoute } from "./agent.js";
import {
  DEFAULT_TRIGGERS,
  admissionRoute,
  codeChangeRoute,
  codeRoute,
  flowRoute,
  handoverRoute,
  identityRoute,
  incidentRecordRoute,
  sessionRoute,
  tasksRoute,
  trigger,
  triageRoutes,
  type Route,
  type TriageRouteHooks,
} from "./routes.js";

export interface RegistryDeps {
  cfg: Pick<Config, "routes"> & Partial<Pick<Config, "agents">> & { actions?: Pick<Config["actions"], "clusters">; mcp?: Pick<Config["mcp"], "servers" | "requester"> };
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
  /** The `flow` command; without a database it says so. */
  flow?: () => { run(task: Task): Promise<string> } | undefined;
  /** Incident write-ups; configured by `incidentRecord.enabled`. */
  incidentRecord?: () => { run(task: Task): Promise<string[]> } | undefined;
  /** Production actions; configured only with `actions.clusters`. */
  actions?: () => ActionService | undefined;
  /** The run manager, once agent runs are started; agent routes need it. */
  runs?: () => RunManager | undefined;
  /** The artifact store peer images come from; absent means they cannot be posted. */
  files?: ArtifactStore;
  /** With sessionLog.enabled: agent routes record their runs. */
  sessionLog?: SessionLog | undefined;
  /** With agents: the events of the agent routes' runs go to them. */
  deliveries?: AgentDeliveries | undefined;
  /** As `agentRoute` takes it. */
  waiting?: Parameters<typeof agentRoute>[2]["waiting"];
  log: Logger;
}

/**
 * Whether no fixed trigger of these routes matches, available or not, nor a one-time code may be in it. Read at each
 * call: some routes are added later.
 */
const claimedByNone = (routes: readonly Route[]) => (t: Task) => !LINK_COMMAND.test(t.text) && !routes.some((r) => r.triggers.some((x) => x.test(t.text)));

/**
 * The route registry, in the order triggers are checked and the LLM reads it: the code skills, triage's two routes,
 * then the configured agent routes. A new route is configuration only (`routes.<name>` with its packs). Other teams'
 * agents come after these: `buildPeerRoutes`.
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
  routes.push({ ...flowRoute(d.flow ?? (() => undefined), d.notifier), triggers: triggersOf("flow") });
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
          waits: r.waits,
        },
        {
          runs: d.runs ?? (() => undefined),
          notifier: d.notifier,
          log: d.log,
          userName: (id) => d.context()?.slack.userName(id),
          emailDomains,
          ...(d.slack && { slack: d.slack }),
          ...(d.files && { files: d.files }),
          sessionLog: d.sessionLog,
          deliveries: d.deliveries,
          waiting: d.waiting,
          free: claimedByNone(routes),
        },
      ),
    );
  }
  return routes;
}

/**
 * Routes that ask one agent of another team: an agent run with only that agent's tool. `taken` are the routes there
 * are; a name that is one of theirs, or of an agent in `agents`, is refused.
 */
export function buildPeerRoutes(d: Omit<RegistryDeps, "skills">, peers: readonly PeerRoute[], taken: readonly Route[]): Route[] {
  const names = new Set([...taken.map((r) => r.name), ...BUILTIN_ROUTES, ...Object.keys(d.cfg.agents ?? {})]);
  return peers.map((peer) => {
    if (names.has(peer.name)) throw new Error(`the route of the agent "${peer.name}" has another route's name`);
    names.add(peer.name);
    const route = agentRoute(
      peer.name,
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
        peerOnly: peer.name,
        notes: [peer.note],
      },
      {
        runs: d.runs ?? (() => undefined),
        notifier: d.notifier,
        log: d.log,
        userName: (id) => d.context()?.slack.userName(id),
        ...(d.slack && { slack: d.slack }),
        ...(d.files && { files: d.files }),
        sessionLog: d.sessionLog,
        deliveries: d.deliveries,
        free: claimedByNone(taken),
      },
    );
    return {
      ...route,
      available: (c) => (peer.available?.() ?? true) && route.available(c),
      ...(peer.notFor && { notFor: peer.notFor }),
      ...(peer.shadow && { shadow: true }),
    };
  });
}

/** Whether any route is an agent route: agent runs then start even without the O2 entry or routines. */
export const hasAgentRoutes = (cfg: Pick<Config, "routes">, peerRoutes: readonly PeerRoute[]): boolean =>
  Object.keys(cfg.routes).some((n) => !(BUILTIN_ROUTES as readonly string[]).includes(n)) || peerRoutes.length > 0;
