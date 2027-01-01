import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { ZodError } from "zod";
import { type EventName, type Where } from "../src/agents/events.js";
import { canBothMatch, matches, whereMatches } from "../src/agents/match.js";
import { outputIssues } from "../src/agents/outputs.js";
import { loadConfig } from "../src/config/index.js";

// docs/design/034 §3 and §4.

const ENV = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MCP_REQUESTER_SIGNING_KEY: "k", RUNNER_KEY: "r".repeat(32), MOOSE_CONFIG: "f" };
const NOT_USABLE = "agents: not usable yet: this version checks agent definitions but hands them no events. Remove the section to start";

type Obj = Record<string, unknown>;
const agent = (over: Obj = {}): Obj => ({ description: "Looks into it", on: [{ event: "alert.posted" }], packs: ["pack-a"], ...over });
const config = (agents: unknown, over: Obj = {}) => ({
  agents,
  skillPacks: { packs: ["pack-a"] },
  mcp: { servers: [{ name: "metrics", url: "https://mcp.example.com", allowTools: ["q"] }] },
  llm: { models: { m: { id: "m" } }, chains: Object.fromEntries(["agent", "job", "gate", "summary", "premium"].map((c) => [c, [{ model: "m" }]])) },
  routes: { "ops-check": { description: "d", packs: ["pack-a"] }, "kb-ask": { triggers: ["x"] } },
  ...over,
});
/** What the start says, one "path: message" per problem. */
function problems(yaml: string): string[] {
  try {
    loadConfig(ENV, () => yaml);
    return [];
  } catch (err) {
    if (!(err instanceof ZodError)) throw err;
    return err.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
  }
}
const TRIAGE = {
  triage: { enabled: true, channels: ["C0000000T"], platforms: [{ baseUrl: "https://o2.example.com", orgs: { prod: "metrics" } }] },
  agent: { entries: { triage: ["pack-a"] } },
  jobsApi: { enabled: true, callers: { job: { keyFromEnv: "JOB_KEY" } } },
};
const refused = (over: Obj, cfg: Obj = {}) => problems(stringify(config({ a: agent(over) }, cfg)));
const refusedOn = (on: Obj) => refused({ on: [{ event: "run.completed", ...on }] });

describe("agents in the configuration", () => {
  it("changes nothing without agents", () => {
    expect(loadConfig(ENV, () => "")).not.toHaveProperty("agents");
    expect(problems("agents: {}")).toEqual([]);
  });

  it("stops the start with one message when every definition is right", () => {
    const full = agent({
      on: [
        {
          event: "run.completed",
          where: { agent: "triage", "output.verdict": "false_positive", "alert.identity": "o2", "alert.primary": true, complete: true, state: "done", "alert.priority": 2 },
          channels: ["C0000000A"],
          delayMinutes: 10,
        },
        { event: "alert.resolved", delayMinutes: 20160 },
      ],
      maxRunsPerDay: 50,
      mcp: ["metrics"],
      workspace: "command",
      chain: "premium",
      budget: { maxSteps: 20, wallClockSec: 300 },
      reply: "thread",
    });
    const after = (name: string) => agent({ on: [{ event: "run.completed", where: { agent: name }, delayMinutes: 5 }] });
    expect(problems(stringify(config({ a: full, b: after("a"), c: after("ops-check") }, { ...TRIAGE, sandbox: { backend: "local" } })))).toEqual([NOT_USABLE]);
  });

  it.each<[string, Obj, RegExp]>([
    ["actions", { actions: { create_ticket: {} } }, /^agents\.a\.actions: not built yet/],
    ["empty actions", { actions: null }, /^agents\.a\.actions: not built yet/],
    ["an unknown key", { maxRunPerDay: 1 }, /Unrecognized key: "maxRunPerDay"/],
    ["an unknown key of an event", { on: [{ event: "alert.posted", channel: "C1" }] }, /Unrecognized key: "channel"/],
    ["no description", { description: undefined }, /^agents\.a\.description/],
    ["no pack", { packs: [] }, /^agents\.a\.packs/],
    ["no event", { on: [] }, /^agents\.a\.on: needs an event/],
    ["no `on`", { on: undefined }, /^agents\.a\.on/],
    ["no run a day", { maxRunsPerDay: 0 }, /^agents\.a\.maxRunsPerDay/],
    ["an unknown workspace", { workspace: "gvisor" }, /^agents\.a\.workspace/],
    ["an unknown pack", { packs: ["pack-b"] }, /^agents\.a\.packs\.0: skill pack "pack-b" is not in skillPacks\.packs/],
    ["an unknown server", { mcp: ["logs"] }, /^agents\.a\.mcp\.0: MCP server "logs" is not in mcp\.servers/],
    ["an unknown chain", { chain: "cheap" }, /^agents\.a\.chain: unknown chain "cheap"/],
  ])("refuses %s", (_, over, message) => {
    expect(refused(over)).toContainEqual(expect.stringMatching(message));
  });

  it.each<[string, Obj, RegExp]>([
    ["an unknown event", { event: "alert.closed" }, /^agents\.a\.on\.0\.event: unknown event "alert\.closed"; agents can subscribe to alert\.posted, alert\.resolved, run\.completed/],
    ["an event named like a property of every object", { event: "constructor" }, /unknown event "constructor"/],
    ["a delay under 5 minutes", { delayMinutes: 4 }, /delayMinutes: a delay is 5 minutes to 14 days/],
    ["a delay over 14 days", { delayMinutes: 20161 }, /delayMinutes: a delay is 5 minutes to 14 days/],
    ["a fraction of a minute", { delayMinutes: 5.5 }, /delayMinutes/],
    ["an empty channel list", { channels: [] }, /channels/],
    ["an unknown field", { where: { "alert.nme": "x" } }, /where\.alert\.nme: run\.completed has no such field; it has agent, state/],
    ["a field named like a property of every object", { where: { toString: "x" } }, /where\.toString: run\.completed has no such field/],
    ["the whole output", { where: { agent: "triage", output: "x" } }, /where\.output: run\.completed has no such field/],
    ["a number in quotes", { where: { "alert.priority": "2" } }, /where\.alert\.priority: must be a number/],
    ["a boolean in quotes", { where: { complete: "true" } }, /where\.complete: must be a boolean/],
    ["a value the field cannot have", { where: { state: "completed" } }, /where\.state: must be one of done, budget_exhausted/],
    ["a list of values", { where: { "alert.org": ["a", "b"] } }, /where\.alert\.org: a field is compared with one/],
    ["null", { where: { "alert.org": null } }, /where\.alert\.org: a field is compared with one/],
    ["an agent that does not exist", { where: { agent: "triag" } }, /where\.agent: no agent "triag"/],
    ["a code skill as the agent", { where: { agent: "kb-ask" } }, /where\.agent: no agent "kb-ask"/],
    ["an output of no agent", { where: { "output.verdict": "real" } }, /where\.output\.verdict: needs `agent` beside it/],
  ])("refuses %s", (_, on, message) => {
    expect(refusedOn(on)).toContainEqual(expect.stringMatching(message));
  });

  it("refuses a field that only another event has", () => {
    expect(refused({ on: [{ event: "alert.posted", where: { "alert.primary": true } }] })).toContainEqual(expect.stringMatching(/alert\.posted has no such field/));
    expect(refused({ on: [{ event: "alert.posted", where: { agent: "a", "output.x": 1 } }] })).toContainEqual(expect.stringMatching(/where\.output\.x: alert\.posted has no such field/));
  });

  it("refuses __proto__, which zod would drop, and a name that is no name", () => {
    const on = (where: string) => `agents: { a: { description: d, packs: [pack-a], on: [{ event: alert.posted, where: ${where} }] } }`;
    expect(problems(on("{ __proto__: x }"))).toContainEqual(expect.stringMatching(/where: __proto__ is no valid key/));
    expect(problems("agents: { __proto__: {} }")).toEqual(["agents: __proto__ is no valid key"]);
    expect(problems(stringify(config({ "A b": agent() })))).toContainEqual(expect.stringMatching(/agents\.A b: /));
    expect(problems("agents: []")).toHaveLength(1);
  });

  it("refuses a server that signs for a person", () => {
    const mcp = { servers: [{ name: "metrics", url: "https://mcp.example.com", allowTools: ["q"], auth: "requester" }] };
    expect(refused({ mcp: ["metrics"] }, { mcp })).toContainEqual(expect.stringMatching(/^agents\.a\.mcp\.0: .*an event has no Slack requester/));
  });

  it("refuses a name that a route has", () => {
    for (const name of ["ops-check", "triage"]) expect(problems(stringify(config({ [name]: agent() })))).toContainEqual(`agents.${name}: is also a route: agents and routes share their names`);
  });

  it("refuses the name of another team's agent, whatever its mode", () => {
    for (const mode of ["consult", "delegate"]) {
      const a2a = { agents: { dba: { displayName: "DBA", description: "d", url: "https://dba.example.com", mode: [mode] } } };
      expect(problems(stringify(config({ dba: agent() }, { a2a })))).toEqual(["agents.dba: is also in a2a.agents: agents share their names", NOT_USABLE]);
      expect(problems(stringify(config({ dbb: agent() }, { a2a })))).toEqual([NOT_USABLE]);
    }
  });

  it("refuses more steps than agent.maxSteps", () => {
    const steps = (maxSteps: number) => refused({ budget: { maxSteps } }, { agent: { maxSteps: 10 } });
    expect(steps(11)).toEqual(["agents.a.budget.maxSteps: may not exceed agent.maxSteps (10)", NOT_USABLE]);
    expect(steps(10)).toEqual([NOT_USABLE]);
  });

  it("refuses to follow an agent whose run.completed never comes", () => {
    const server = { url: "https://mcp.example.com", allowTools: ["q"] };
    const cfg = {
      mcp: { servers: [{ name: "metrics", ...server }, { name: "mine", ...server, auth: "requester" }], requester: { emailDomains: ["example.com"] } },
      routes: {
        "ops-check": { description: "d", packs: ["pack-a"], mcp: ["metrics"] },
        whisper: { description: "d", packs: ["pack-a"], ephemeral: true },
        "my-costs": { description: "d", packs: ["pack-a"], mcp: ["mine"], allowedDmUsers: ["U1"] },
      },
    };
    const follow = (name: string, over: Obj = {}) => refused({ on: [{ event: "run.completed", where: { agent: name } }] }, { ...cfg, ...over });
    const at = "agents.a.on.0.where.agent: ";
    expect(follow("a")).toEqual([`${at}is the agent itself: an agent gets no event that its own run caused`, NOT_USABLE]);
    expect(follow("whisper")).toEqual([`${at}route "whisper" answers for its asker alone (ephemeral): private runs send no run.completed`, NOT_USABLE]);
    expect(follow("my-costs")).toEqual([`${at}route "my-costs" answers for its asker alone (a server with auth "requester"): private runs send no run.completed`, NOT_USABLE]);
    expect(follow("triage")).toEqual([`${at}triage is off (triage.enabled), so it has no runs`, NOT_USABLE]);
    expect(follow("triage", TRIAGE)).toEqual([NOT_USABLE]);
    expect(follow("ops-check")).toEqual([NOT_USABLE]);
  });

  it("refuses two delays of one agent for one event", () => {
    const two = (a: Obj, b: Obj) => refused({ on: [{ event: "alert.posted", ...a }, { event: "alert.posted", ...b }] });
    const conflict = "agents.a.on.1.delayMinutes: differs from on.0, and one event can match both: an agent gets an event once";
    expect(two({}, { where: { "alert.priority": 1 }, delayMinutes: 60 })).toEqual([conflict, NOT_USABLE]);
    expect(two({ delayMinutes: 5 }, { delayMinutes: 60 })).toEqual([conflict, NOT_USABLE]);
    expect(two({ delayMinutes: 60 }, { where: { "alert.priority": 1 }, delayMinutes: 60 })).toEqual([NOT_USABLE]);
    expect(two({ where: { "alert.priority": 2 } }, { where: { "alert.priority": 1 }, delayMinutes: 60 })).toEqual([NOT_USABLE]);
  });

  it("refuses a workspace that nothing provides", () => {
    const why = (workspace: string, cfg: Obj = {}) => refused({ workspace }, cfg).filter((p) => p.startsWith("agents.a.workspace"));
    const runner = (kind: string) => ({ database: { urlFromEnv: "DATABASE_URL" }, jobQueue: { runners: { r: { keyFromEnv: "RUNNER_KEY", kinds: [kind] } } } });
    for (const w of ["command", "investigate", "code", "review"]) expect(why(w), w).toHaveLength(1);
    expect(why("none")).toEqual([]);
    expect(why("command", { sandbox: { backend: "local" } })).toEqual([]);
    expect(why("code", runner("code"))).toEqual([]);
    expect(why("review", runner("code"))).toHaveLength(1);
    // The queue's kind of that name is another thing.
    expect(why("command", runner("command"))).toHaveLength(1);
  });

  it("refuses two agents that may both reply to one event", () => {
    const two = (a: Obj, b: Obj, reply = "thread") =>
      problems(stringify(config({ a: agent({ on: [{ event: "alert.posted", ...a }], reply: "thread" }), b: agent({ on: [{ event: "alert.resolved" }, { event: "alert.posted", ...b }], reply }) })));
    const conflict = 'agents.b.reply: agent "a" also replies to alert.posted, and one event can match both: only one may have reply: thread';
    expect(two({}, {})).toEqual([conflict, NOT_USABLE]);
    expect(two({ where: { "alert.org": "x" } }, { where: { "alert.name": "y" } })).toEqual([conflict, NOT_USABLE]);
    expect(two({ channels: ["C1", "C2"] }, { channels: ["C2"] })).toEqual([conflict, NOT_USABLE]);
    expect(two({ where: { "alert.org": "x" } }, { where: { "alert.org": "y" } })).toEqual([NOT_USABLE]);
    expect(two({ channels: ["C1"] }, { channels: ["C2"] })).toEqual([NOT_USABLE]);
    expect(two({}, {}, "none")).toEqual([NOT_USABLE]);
  });

  it("refuses a reply where triage replies", () => {
    const replies = (on: Obj, cfg: Obj = TRIAGE) => refused({ on: [{ event: "alert.posted", ...on }], reply: "thread" }, cfg);
    const conflict = 'agents.a.reply: agent "triage" also replies to alert.posted, and one event can match both: only one may have reply: thread';
    expect(replies({})).toEqual([conflict, NOT_USABLE]);
    expect(replies({ channels: ["C0000000T"] })).toEqual([conflict, NOT_USABLE]);
    expect(replies({ channels: ["C0000000A"] })).toEqual([NOT_USABLE]);
    expect(replies({ event: "alert.resolved" })).toEqual([NOT_USABLE]);
    expect(replies({}, { ...TRIAGE, triage: { ...TRIAGE.triage, enabled: false } })).toEqual([NOT_USABLE]);
  });
});

describe("the matcher", () => {
  const data = parse('{ agent: triage, complete: true, alert: { name: "[a]_X", priority: 0, org: null }, output: { verdict: real, actions: [x], n: { deep: 1 } } }');

  it("needs every field to have exactly its value", () => {
    expect(whereMatches({}, data)).toBe(true);
    expect(whereMatches({ agent: "triage", complete: true, "alert.name": "[a]_X", "alert.priority": 0, "output.n.deep": 1 }, data)).toBe(true);
    expect(whereMatches({ agent: "triage", complete: false }, data)).toBe(false);
  });

  it.each<[string, Where]>([
    ["an absent field", { "alert.primary": false }],
    ["a field below a text", { "agent.name": "x" }],
    ["null", { "alert.org": "null" }],
    ["a boolean and a text", { complete: "true" }],
    ["0 and false", { "alert.priority": false }],
    ["0 and the empty text", { "alert.priority": "" }],
    ["another case", { agent: "Triage" }],
    ["a pattern", { agent: "*" }],
    ["a list", { "output.actions": "x" }],
    ["an item of a list", { "output.actions.0": "x" }],
    ["the length of a list", { "output.actions.length": 1 }],
    ["the length of a text", { "agent.length": 6 }],
    ["an inherited property", { "constructor.name": "Object" }],
    ["the prototype", { "__proto__.constructor.name": "Object" }],
    ["an empty part", { "alert..name": "[a]_X" }],
  ])("does not match %s", (_, where) => {
    expect(whereMatches(where, data)).toBe(false);
  });

  it("matches nothing in data that is no object", () => {
    for (const d of [undefined, null, "agent", 1, [], [{ agent: "x" }]]) expect(whereMatches({ agent: "x" }, d)).toBe(false);
  });

  it("is quick on a very long field or text", () => {
    const long = "a.".repeat(1_000_000);
    const at = performance.now();
    expect(whereMatches({ [long]: "x", agent: long }, { agent: long })).toBe(false);
    expect(performance.now() - at).toBeLessThan(2000);
  });

  it("compares the event and the channel", () => {
    const on = { event: "alert.posted", where: {}, channels: ["C1"] } as const;
    const sub = { ...on, channels: [...on.channels] };
    expect(matches(sub, { name: "alert.posted", channel: "C1", data })).toBe(true);
    expect(matches(sub, { name: "alert.resolved", channel: "C1", data })).toBe(false);
    expect(matches(sub, { name: "alert.posted", channel: "C2", data })).toBe(false);
    expect(matches(sub, { name: "alert.posted", data })).toBe(false);
    expect(matches({ event: "alert.posted", where: {} }, { name: "alert.posted", channel: "C2", data })).toBe(true);
    expect(matches({ ...sub, where: { agent: "x" } }, { name: "alert.posted", channel: "C1", data })).toBe(false);
  });

  it("finds two filters that one event can match, whichever comes first", () => {
    const sub = (where: Where, event: EventName = "alert.posted") => ({ event, where });
    const both = (a: ReturnType<typeof sub>, b: ReturnType<typeof sub>) => [canBothMatch(a, b), canBothMatch(b, a)];
    expect(both(sub({ "alert.org": "x", "alert.priority": 1 }), sub({ "alert.org": "x" }))).toEqual([true, true]);
    expect(both(sub({ "alert.org": "x", "alert.priority": 1 }), sub({ "alert.priority": 2 }))).toEqual([false, false]);
    expect(both(sub({}), sub({}, "alert.resolved"))).toEqual([false, false]);
  });
});

describe("a `where` on another agent's output", () => {
  const schema = {
    type: "object",
    properties: { verdict: { enum: ["real", "false_positive"] }, n: { type: "object", properties: { deep: { type: "integer" } } }, list: { type: "array" }, any: true, ref: { $ref: "#/$defs/x" }, either: { anyOf: [{ properties: { x: {} } }] } },
    $defs: { x: { type: "string" } },
  };
  const issues = (where: Where, of: Record<string, unknown> | undefined = schema) => outputIssues({ b: { on: [{ event: "run.completed", where: { agent: "a", ...where } }] } }, (name) => (name === "a" ? of : undefined));

  it("accepts a field and value that the schema allows", () => {
    expect(issues({ "output.verdict": "real", "output.n.deep": 3, complete: true })).toEqual([]);
  });

  it.each<[string, Where, RegExp]>([
    ["an unknown field", { "output.verdit": "real" }, /^agents\.b\.on\.0\.where\.output\.verdit: the output schema has no such field \(agent a\)$/],
    ["an inherited name", { "output.constructor": "x" }, /no such field/],
    ["an empty part", { "output.": "x" }, /no such field/],
    ["a field below a value", { "output.verdict.x": "real" }, /no such field/],
    ["a value the field cannot have", { "output.verdict": "fake" }, /cannot have this value/],
    ["another type", { "output.n.deep": "3" }, /cannot have this value: .*integer/],
    ["a list", { "output.list": "x" }, /cannot have this value/],
    ["a field without a description", { "output.any": "x" }, /does not describe/],
    ["a field below a reference", { "output.ref.x": "x" }, /: the field cannot be checked through \$ref/],
    ["a field below a combinator", { "output.either.x": "x" }, /: the field cannot be checked through anyOf/],
    ["a reference", { "output.ref": "x" }, /cannot be checked on its own/],
  ])("refuses %s", (_, where, message) => {
    expect(issues(where)).toEqual([expect.stringMatching(message)]);
  });

  it("refuses one of an agent without an output schema", () => {
    expect(outputIssues({ b: { on: [{ event: "run.completed", where: { agent: "c", "output.x": 1 } }] } }, () => undefined)).toEqual([expect.stringMatching(/the agent has no output schema \(agent c\)/)]);
  });
});
