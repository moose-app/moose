import { z } from "zod";
import { EVENT_NAMES, fieldIssue, isOutputField } from "../agents/events.js";
import { canBothMatch } from "../agents/match.js";
import { MAX_TIMER_MS, MIN_TIMER_MS } from "../timers/index.js";

// Agent definitions (docs/design/034-platform-boundaries.md §3). Checked only: nothing hands out events yet, so a
// definition stops the start. Strict keys: a typo must fail at startup.

/** zod drops a `__proto__` key without a word, and a `where` that lost a field matches more. */
const noProto = z.custom<unknown>((v) => !(typeof v === "object" && v !== null && Object.hasOwn(v, "__proto__")), "__proto__ is no valid key");

const delay = `a delay is ${MIN_TIMER_MS / 60_000} minutes to 14 days (${MAX_TIMER_MS / 60_000} minutes)`;

const subscriptionSchema = z.strictObject({
  event: z.enum(EVENT_NAMES, { error: (i) => `unknown event ${JSON.stringify(i.input)}; agents can subscribe to ${EVENT_NAMES.join(", ")}` }),
  // All must match; no expressions.
  where: noProto.pipe(z.record(z.string(), z.union([z.string(), z.number(), z.boolean()], { error: "a field is compared with one text, number or boolean" }))).prefault({}),
  // Absent: every channel the bot may read. Empty would read as "none" or as "all", so it is refused.
  channels: z.array(z.string().min(1)).min(1).optional(),
  delayMinutes: z.number().int().min(MIN_TIMER_MS / 60_000, delay).max(MAX_TIMER_MS / 60_000, delay).optional(),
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
  actions: z.never({ error: "not built yet: this version has no actions for agents" }).optional(),
});

export const agentsSchema = noProto.pipe(z.record(z.string().regex(/^[a-z][a-z0-9-]*$/, "an agent name is lowercase letters, digits and dashes"), agentSchema)).optional();

/** `routeNames`: all routes; `agentRoutes`: those whose runs an agent may follow, by the name in `run.completed`. */
export function agentsIssues(
  cfg: {
    agents?: z.infer<typeof agentsSchema>;
    skillPacks: { packs: readonly string[] };
    mcp: { servers: readonly { name: string; auth: string }[] };
    sandbox: { backend: string };
    jobQueue: { runners: Record<string, { kinds: readonly string[] }> };
  },
  routeNames: ReadonlySet<string>,
  agentRoutes: readonly string[],
): { path: (string | number)[]; message: string }[] {
  const agents = Object.entries(cfg.agents ?? {});
  if (!agents.length) return [];
  const issues: { path: (string | number)[]; message: string }[] = [];
  const known = new Set([...agentRoutes, ...agents.map(([name]) => name)]);
  const provided = new Set([
    "none",
    ...(cfg.sandbox.backend !== "none" ? ["command"] : []),
    // A job of kind `command` is a question about a merge request, not this workspace.
    ...Object.values(cfg.jobQueue.runners).flatMap((r) => r.kinds.filter((k) => k !== "command")),
  ]);
  for (const [name, a] of agents) {
    const add = (path: (string | number)[], message: string) => issues.push({ path: ["agents", name, ...path], message });
    if (routeNames.has(name)) add([], "is also a route: agents and routes share their names");
    a.packs.forEach((p, i) => {
      if (!cfg.skillPacks.packs.includes(p)) add(["packs", i], `skill pack "${p}" is not in skillPacks.packs`);
    });
    a.mcp.forEach((m, i) => {
      const server = cfg.mcp.servers.find((s) => s.name === m);
      if (!server) add(["mcp", i], `MCP server "${m}" is not in mcp.servers`);
      else if (server.auth === "requester") add(["mcp", i], `MCP server "${m}" has auth "requester": an event has no Slack requester to sign for`);
    });
    if (!provided.has(a.workspace)) add(["workspace"], `nothing provides "${a.workspace}": command needs sandbox.backend, code and review a runner of that kind in jobQueue.runners; investigate is not built`);
    a.on.forEach((o, i) => {
      for (const [field, value] of Object.entries(o.where)) {
        const why = fieldIssue(o.event, field, value);
        if (why) add(["on", i, "where", field], why);
        else if (field === "agent" && !known.has(String(value))) add(["on", i, "where", field], `no agent "${value}"`);
        else if (isOutputField(o.event, field) && !Object.hasOwn(o.where, "agent")) add(["on", i, "where", field], "needs `agent` beside it: each agent has an output of its own");
      }
    });
  }
  const replying = agents.filter(([, a]) => a.reply === "thread");
  replying.forEach(([name, a], n) => {
    for (const [other, b] of replying.slice(n + 1)) {
      const on = a.on.find((x) => b.on.some((y) => canBothMatch(x, y)));
      if (on) issues.push({ path: ["agents", other, "reply"], message: `agent "${name}" also replies to ${on.event}, and one event can match both: only one may have reply: thread` });
    }
  });
  issues.push({ path: ["agents"], message: "not usable yet: this version checks agent definitions but hands them no events. Remove the section to start" });
  return issues;
}
