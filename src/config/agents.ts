import { z } from "zod";
import { EVENT_NAMES, fieldIssue, isOutputField } from "../agents/events.js";
import { canBothMatch, type Subscription } from "../agents/match.js";
import { createTicketIssues, createTicketSchema } from "./create-ticket.js";
import { MAX_TIMER_MS, MIN_TIMER_MS } from "../timers/index.js";

// Agent definitions (docs/design/034-platform-boundaries.md §3). Strict keys: a typo must fail at startup.

/** zod drops a `__proto__` key without a word, and a `where` that lost a field matches more. */
const noProto = z.custom<unknown>((v) => !(typeof v === "object" && v !== null && Object.hasOwn(v, "__proto__")), "__proto__ is no valid key");

const delay = `a delay is ${MIN_TIMER_MS / 60_000} minutes to 14 days (${MAX_TIMER_MS / 60_000} minutes)`;

const subscriptionSchema = z.strictObject({
  event: z.enum(EVENT_NAMES, { error: (i) => `unknown event ${JSON.stringify(i.input)}; agents can subscribe to ${EVENT_NAMES.join(", ")}` }),
  // All must match; no expressions.
  where: noProto.pipe(z.record(z.string(), z.union([z.string(), z.number(), z.boolean()], { error: "a field is compared with one text, number or boolean" }))).prefault({}),
  // Absent: every channel the bot may read. Empty would read as "none" or as "all", so it is refused.
  channels: z.array(z.string().min(1)).min(1).optional(),
  delayMinutes: z
    .number()
    .int()
    .min(MIN_TIMER_MS / 60_000, delay)
    .max(MAX_TIMER_MS / 60_000, delay)
    .optional(),
});

const agentSchema = z.strictObject({
  description: z.string().min(1),
  // An agent without events is a route: `routes.<name>`.
  on: z.array(subscriptionSchema).min(1, "needs an event; an agent that people ask in Slack is a route (routes.<name>)"),
  packs: z.array(z.string().min(1)).min(1),
  maxRunsPerDay: z.number().int().positive().default(100),
  mcp: z.array(z.string().min(1)).default([]),
  workspace: z.enum(["none", "command", "investigate", "code", "review"]).default("none"),
  // Unset: agent.
  chain: z.string().min(1).optional(),
  // Unset: the limits of `agent`.
  budget: z.strictObject({ maxSteps: z.number().int().positive().optional(), wallClockSec: z.number().positive().optional() }).optional(),
  reply: z.enum(["none", "thread"]).default("none"),
  actions: z.strictObject({ create_ticket: createTicketSchema.optional() }).optional(),
});

export const agentsSchema = noProto.pipe(z.record(z.string().regex(/^[a-z][a-z0-9-]*$/, "an agent name is lowercase letters, digits and dashes"), agentSchema)).optional();

/** Open in DMs, and in no channel. */
const dmsOnly = (r: { allowedChannels: readonly string[]; allowedDmUsers: readonly string[] }) => r.allowedDmUsers.length > 0 && !r.allowedChannels.length;

/** `routeNames`: all routes, built-in ones too; `agentRoutes`: those whose runs an agent may follow, by the name in `run.completed`. */
export function agentsIssues(
  cfg: {
    agents?: z.infer<typeof agentsSchema>;
    skillPacks: { packs: readonly string[] };
    mcp: { servers: readonly { name: string; auth: string }[] };
    agent: { maxSteps: number; wallClockSec: { event: number } };
    routes: Record<string, { ephemeral: boolean; mcp: readonly string[]; allowedChannels: readonly string[]; allowedDmUsers: readonly string[]; actions?: Record<string, unknown> | undefined }>;
    a2a: { agents: Record<string, { mode: readonly string[]; entries: readonly string[]; allowedChannels: readonly string[]; allowedDmUsers: readonly string[] }> };
    triage: { enabled: boolean; channels: string[]; platforms: readonly { baseUrl: string; orgs: Record<string, string> }[]; textAlerts: { enabled: boolean } };
    sandbox: { backend: string; dataFiles: boolean };
    jira: { baseUrl?: string | undefined; projects: readonly string[] };
    database?: unknown;
    inbox: { triage: boolean };
    extensions: Record<string, unknown>;
  },
  routeNames: ReadonlySet<string>,
  agentRoutes: readonly string[],
): { path: (string | number)[]; message: string }[] {
  const agents = Object.entries(cfg.agents ?? {});
  // No route has a tool or a key for it.
  const issues: { path: (string | number)[]; message: string }[] = Object.entries(cfg.routes)
    .filter(([, r]) => r.actions && Object.hasOwn(r.actions, "create_ticket"))
    .map(([name]) => ({ path: ["routes", name, "actions", "create_ticket"], message: "only agents (agents.<name>.actions) propose tickets" }));
  if (!agents.length) return issues;
  issues.push(...createTicketIssues({ agents: cfg.agents!, jira: cfg.jira, platforms: cfg.triage.platforms }));
  if (!cfg.database || !cfg.inbox.triage) issues.push({ path: ["agents"], message: "needs database and inbox.triage: true: agents get their events from the inbox" });
  const known = new Set([...agentRoutes, ...agents.map(([name]) => name)]);
  /** Why no `run.completed` of `agent` can reach the agent `name` (§4), or undefined. */
  const unheard = (name: string, agent: string): string | undefined => {
    const peer = Object.hasOwn(cfg.a2a.agents, agent) ? cfg.a2a.agents[agent] : undefined;
    if (peer && dmsOnly(peer)) return `"${agent}" is another team's agent that is open only in DMs (a2a.agents): runs in DMs send no run.completed`;
    if (peer)
      return peer.mode.includes("delegate") && peer.entries.includes("slack")
        ? undefined
        : `"${agent}" is another team's agent that runs only ask (a2a.agents): only one in mode delegate, with the entry slack, has runs of its own`;
    if (!known.has(agent) && routeNames.has(agent)) return `"${agent}" is a built-in route, which sends no run.completed`;
    // It may be an extension's, which are known once those are set up (src/agents/outputs.ts).
    if (!known.has(agent)) return Object.keys(cfg.extensions).length ? undefined : `no agent "${agent}"`;
    if (agent === name) return "is the agent itself: an agent gets no event that its own run caused";
    if (agent === "triage") return cfg.triage.enabled ? undefined : "triage is off (triage.enabled), so it has no runs";
    const route = Object.hasOwn(cfg.routes, agent) ? cfg.routes[agent] : undefined;
    const asAsker = route?.mcp.some((m) => cfg.mcp.servers.some((s) => s.name === m && s.auth === "requester"));
    const dmOnly = route && dmsOnly(route);
    if (route?.ephemeral || asAsker || dmOnly)
      return `route "${agent}" answers for its asker alone (${asAsker ? 'a server with auth "requester"' : dmOnly ? "open only in DMs" : "ephemeral"}): private runs and those in DMs send no run.completed`;
    return undefined;
  };
  for (const [name, a] of agents) {
    const add = (path: (string | number)[], message: string) => issues.push({ path: ["agents", name, ...path], message });
    const ticket = a.actions?.create_ticket;
    if (ticket && !cfg.jira.baseUrl) add(["actions", "create_ticket"], "needs jira.baseUrl");
    ticket?.requires.forEach((r, i) => {
      const at = ["actions", "create_ticket", "requires", i];
      if (!a.packs.includes(r.pack)) add([...at, "pack"], `"${r.pack}" is not in the agent's packs, so its command cannot run`);
      if (a.workspace !== "command") add(at, "needs workspace: command");
      if (!cfg.sandbox.dataFiles) add(at, "needs sandbox.dataFiles: the command reads the event from event.json");
    });
    if (routeNames.has(name)) add([], "is also a route: agents and routes share their names");
    if (Object.hasOwn(cfg.a2a.agents, name)) add([], "is also in a2a.agents: agents share their names");
    if ((a.budget?.maxSteps ?? 0) > cfg.agent.maxSteps) add(["budget", "maxSteps"], `may not exceed agent.maxSteps (${cfg.agent.maxSteps})`);
    if ((a.budget?.wallClockSec ?? 0) > cfg.agent.wallClockSec.event) add(["budget", "wallClockSec"], `may not exceed agent.wallClockSec.event (${cfg.agent.wallClockSec.event})`);
    a.packs.forEach((p, i) => {
      if (!cfg.skillPacks.packs.includes(p)) add(["packs", i], `skill pack "${p}" is not in skillPacks.packs`);
    });
    a.mcp.forEach((m, i) => {
      const server = cfg.mcp.servers.find((s) => s.name === m);
      if (!server) add(["mcp", i], `MCP server "${m}" is not in mcp.servers`);
      else if (server.auth === "requester") add(["mcp", i], `MCP server "${m}" has auth "requester": an event has no Slack requester to sign for`);
    });
    if (a.workspace === "command" && cfg.sandbox.backend === "none") add(["workspace"], 'nothing provides "command": it needs sandbox.backend');
    else if (a.workspace !== "none" && a.workspace !== "command") add(["workspace"], `not built yet: this version has no "${a.workspace}" workspace for agents`);
    a.on.forEach((o, i) => {
      for (const [field, value] of Object.entries(o.where)) {
        const why = fieldIssue(o.event, field, value) ?? (field === "agent" ? unheard(name, String(value)) : undefined);
        if (why) add(["on", i, "where", field], why);
        else if ((field === "complete" || field === "alert.primary") && Object.hasOwn(o.where, "agent") && o.where.agent !== "triage")
          add(["on", i, "where", field], "only triage's run.completed has it");
        else if (isOutputField(o.event, field) && !Object.hasOwn(o.where, "agent")) add(["on", i, "where", field], "needs `agent` beside it: each agent has an output of its own");
      }
      const first = a.on.slice(0, i).findIndex((x) => x.delayMinutes !== o.delayMinutes && canBothMatch(x, o));
      if (first >= 0) add(["on", i, "delayMinutes"], `differs from on.${first}, and one event can match both: an agent gets an event once`);
    });
  }
  const replying: [string, { on: Subscription[] }][] = agents.filter(([, a]) => a.reply === "thread");
  // Triage replies to the alert posts of its platforms' orgs; to a resolved one it says nothing. The event does not name
  // the platform, so an org of the same name on another one counts too.
  const { enabled, channels, platforms, textAlerts } = cfg.triage;
  const orgs = [...new Set(platforms.flatMap((p) => Object.keys(p.orgs)))];
  if (enabled) replying.unshift(["triage", { on: orgs.map((org) => ({ event: "alert.posted", where: { "alert.org": org, ...(!textAlerts.enabled && { "alert.identity": "o2" }) }, channels })) }]);
  replying.forEach(([name, a], n) => {
    for (const [other, b] of replying.slice(n + 1)) {
      const on = a.on.find((x) => b.on.some((y) => canBothMatch(x, y)));
      if (on) issues.push({ path: ["agents", other, "reply"], message: `agent "${name}" also replies to ${on.event}, and one event can match both: only one may have reply: thread` });
    }
  });
  return issues;
}
