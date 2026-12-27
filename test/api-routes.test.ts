import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiStore } from "../src/apis/store.js";
import { loadConfig } from "../src/config/index.js";
import type { SlackIdentity, SlackMessage } from "../src/integrations/slack.js";
import { createLlmModels } from "../src/llm/models.js";
import { agentRoute, type AgentRouteSpec } from "../src/router/agent.js";
import type { RouteContext } from "../src/router/routes.js";
import { PiAgentRunner, RunManager } from "../src/runs/index.js";
import { SkillPackIndex } from "../src/skillpacks/index.js";
import type { Task } from "../src/task.js";
import { callTool, fail, say, scripted, transcriptText, type Reply } from "./fake-stream.js";
import { apiConfig, libraryServer, LOCK, RULES } from "./fixtures/library-api.js";

// An agent route with an API, from the Slack task to what is posted: the real run manager, runner and tools, with a
// scripted model and the invented library service.

const log = pino({ level: "silent" });
const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of closing.splice(0)) await c();
});

const LOG_LINE = "ERROR 10:00:00 db timeout user=sam ip=10.1.2.3 after 30s";
const card = { api: "library", steps: [{ operation: "CreateCard", path: { branch: "east" }, body: { holder: "sam@example.com" } }], deliver: { step: 1, fields: ["/key"] } };
const message = (userId: string, text: string, over: Partial<SlackMessage> = {}): SlackMessage => ({ ts: "100", userId, userName: userId, text, files: [], bot: false, ...over });
const member: SlackIdentity = { email: "a@example.com", bot: false, deleted: false, guest: false, stranger: false };

async function setup(o: { replies: Reply[]; spec?: Partial<AgentRouteSpec>; messages?: SlackMessage[]; identity?: Record<string, SlackIdentity>; quiet?: boolean }) {
  const server = await libraryServer({ answers: { "GET /v1/branches/east/books": { body: { items: [{ title: LOG_LINE }] } } } });
  closing.push(server.close);
  const apis = new ApiStore({ apis: { library: apiConfig(server.url) }, log, env: { LIBRARY_READ: "x" }, read: (p) => (p.endsWith(".lock.json") ? LOCK : RULES) });
  closing.push(() => apis.stop());
  await apis.start();
  server.seen.length = 0;
  const cfg = loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", NEOTAGS_CONFIG: "f" }, () => "llm: { baseUrl: 'http://gw.test/v1', model: m }");
  const stream = scripted(o.replies);
  const index = new SkillPackIndex(new Map([["library-help", { name: "library-help", description: "The library", body: "Help readers.", refs: new Map() }]]));
  const runner = new PiAgentRunner({ jobOnly: [], llmModels: createLlmModels(cfg), index, botName: "moose", entries: {}, firstTokenTimeoutMs: 1000, maxRetries: 0, charsPerToken: 4, streamFn: stream, sleep: async () => {} });
  const runs = new RunManager({ runner, concurrency: 2, perUserPerHour: 20, maxSteps: 10, maxInputTokens: 100_000, wallClockSec: cfg.agent.wallClockSec, finalReserveSec: 5, botName: "moose", log });
  const sent: { text: string; blocks: unknown[] | undefined; checked: boolean | undefined }[] = [];
  const react = vi.fn(async () => {});
  const route = agentRoute(
    "library-help",
    { description: "d", packs: ["library-help"], mcp: [], triggers: [], allowedChannels: ["C1"], allowedDmUsers: ["U1"], ephemeral: false, linkHosts: [], requester: false, apis: ["library"], approvers: ["U0APPROVER", "S0GROUP"], quoteToolText: true, ...o.spec },
    {
      runs: () => runs,
      notifier: { reply: async (_t, text, blocks, opts) => void sent.push({ text, blocks, checked: opts?.checked }), react },
      log,
      slack: { userIdentity: async (id) => o.identity?.[id] ?? member },
      emailDomains: ["example.com"],
      apis,
      groupMembers: async (id) => (id === "S0GROUP" ? ["U0INGROUP"] : []),
      quiet: async () => o.quiet ?? false,
    },
  );
  const run = async (text: string, over: Partial<Task> = {}) => {
    const task: Task = { id: "e1", source: "slack", actor: { id: "U1" }, text, botUserId: "UBOT", triggerTs: "102", reply: { kind: "slack", channel: "C1", threadTs: "100" }, ...over };
    const c: RouteContext = { channel: "C1", dm: !!task.dm, user: task.actor.id, messages: o.messages ?? [], files: 0, triageChannel: false, boundTriage: false, alertRoot: false };
    await route.run(task, c);
  };
  // What the first request offers the model, wherever its transcript carries it.
  const tools = () => ["api_search", "api_read", "propose_api_change"].filter((name) => JSON.stringify(stream.calls[0]!.context).includes(`"name":"${name}"`));
  return { run, sent, react, server, stream, tools };
}

describe("an agent route with an API", () => {
  it("posts the proposal under the answer, with its approvers and nothing run", async () => {
    const s = await setup({ replies: [callTool("propose_api_change", { ...card, note: "One card." }), say("I proposed it.")] });
    await s.run("a card for sam please");
    expect(s.sent.map((m) => m.text)).toEqual(["I proposed it.", expect.stringContaining("POST /v1/branches/east/cards")]);
    expect(s.sent[1]!.text).toContain("<@U0APPROVER> <!subteam^S0GROUP>");
    expect(s.sent[1]!.text).toContain("has a key, for <@U1>");
    expect(s.server.seen).toEqual([]);
  });

  it("offers proposals only where approvers see them, and only to a verified person", async () => {
    const guest = { ...member, guest: true };
    for (const [over, spec, identity] of [
      [{ dm: true }, {}, {}],
      [{}, { approvers: [] }, {}],
      [{}, {}, { U1: guest }],
      [{}, {}, { U1: { ...member, email: "a@elsewhere.example" } }],
    ] as [Partial<Task>, Partial<AgentRouteSpec>, Record<string, SlackIdentity>][]) {
      const s = await setup({ replies: [say("ok")], spec, identity });
      await s.run("a card please", over);
      expect(s.tools()).toContain("api_read");
      expect(s.tools(), JSON.stringify([over, spec, identity])).not.toContain("propose_api_change");
      if (identity.U1) expect(transcriptText(s.stream.calls[0]!.context)).toContain("could not be verified");
    }
  });

  it("sends a key to the thread's author only when an approver asks for them", async () => {
    const messages = [message("U0AUTHOR", "I need a card")];
    for (const [actor, recipient] of [
      ["U0APPROVER", "for <@U0AUTHOR>. Send"],
      ["U0INGROUP", "for <@U0AUTHOR>. Send"],
      ["U0OTHER", "for <@U0OTHER>. Send"],
    ] as const) {
      const s = await setup({ messages, replies: [callTool("propose_api_change", { ...card, note: "n" }), say("ok")] });
      await s.run("please prepare it", { actor: { id: actor }, thread: { ts: "100" } });
      expect(s.sent[1]!.text, actor).toContain(recipient);
    }
    const unverified = await setup({ messages, identity: { U0AUTHOR: { ...member, stranger: true } }, replies: [callTool("propose_api_change", { ...card, note: "n" }), say("I could not.")] });
    await unverified.run("please prepare it", { actor: { id: "U0APPROVER" }, thread: { ts: "100" } });
    expect(unverified.sent.map((m) => m.text)).toEqual(["I could not."]);
  });

  it("removes text copied from a result, from the answer and the note, unless the route allows it", async () => {
    const replies = () => [
      callTool("api_read", { api: "library", operation: "ListBooks", path: { branch: "east" } }),
      callTool("propose_api_change", { ...card, note: `Because of ${LOG_LINE}` }),
      say(`It says ${LOG_LINE}`),
    ];
    const closed = await setup({ replies: replies(), spec: { quoteToolText: false } });
    await closed.run("why?");
    expect(closed.sent).toHaveLength(2);
    expect(JSON.stringify(closed.sent)).not.toContain("user=sam");
    expect(closed.sent[0]!.text).toBe("It says [text removed]");
    const open = await setup({ replies: replies() });
    await open.run("why?");
    expect(open.sent[0]!.text).toContain("user=sam");
    // The asker's own words are in the thread already.
    const own = await setup({ replies: replies(), spec: { quoteToolText: false } });
    await own.run(`what is "${LOG_LINE}"?`);
    expect(own.sent[0]!.text).toContain("user=sam");
  });

  it("does not propose a value copied from a result there, and may explain why something was refused", async () => {
    const s = await setup({
      spec: { quoteToolText: false },
      replies: [
        callTool("api_read", { api: "library", operation: "ListBooks", path: { branch: "east" } }),
        callTool("propose_api_change", { ...card, steps: [{ operation: "CreateCard", path: { branch: "east" }, body: { holder: "sam", note: LOG_LINE } }], note: "n" }),
        callTool("propose_api_change", { api: "library", steps: [{ operation: "LendShelf", path: { branch: "east", shelf: "maps" } }], note: "n" }),
        say("I cannot: refused even with an approval: only the archive is lent"),
      ],
    });
    await s.run("lend me the maps");
    expect(s.sent.map((m) => m.text)).toEqual(["I cannot: refused even with an approval: only the archive is lent"]);
    expect(transcriptText(s.stream.calls.at(-1)!.context)).toContain("this change cannot be proposed here");
  });

  it("takes no proposal from an app that posts under a person's name, and marks a card as checked", async () => {
    const app = await setup({ replies: [say("ok")] });
    await app.run("a card please", { viaApp: true });
    expect(app.tools()).not.toContain("propose_api_change");
    const s = await setup({ replies: [callTool("propose_api_change", { ...card, note: "n" }), say("ok")] });
    await s.run("a card please");
    expect(s.sent.map((m) => m.checked)).toEqual([undefined, true]);
  });
});

describe("a message the route only listened to", () => {
  const listened = { listen: "library-help" };

  it("is answered like any other, without a reaction, and the model is told", async () => {
    const s = await setup({ replies: [say("It opens at nine.")] });
    await s.run("when does it open?", listened);
    expect(s.sent.map((m) => m.text)).toEqual(["It opens at nine."]);
    expect(s.react).not.toHaveBeenCalled();
    expect(transcriptText(s.stream.calls[0]!.context)).toContain("Nobody mentioned you");
  });

  it("gets nothing when none is needed, when a person took over, or when the run failed", async () => {
    for (const [reply, quiet] of [[say("NO_REPLY"), false], [say("`NO_REPLY`."), false], [say("Here you go."), true], [fail("gateway down"), false]] as const) {
      const s = await setup({ replies: [reply], quiet });
      await s.run("thanks!", listened);
      expect(s.sent).toEqual([]);
    }
    const proposal = await setup({ replies: [callTool("propose_api_change", { ...card, note: "n" }), say("NO_REPLY")] });
    await proposal.run("a card please", listened);
    expect(proposal.sent.map((m) => m.text)).toEqual([expect.stringContaining("Proposed change")]);
    // Somebody who mentions the bot waits for an answer.
    const mentioned = await setup({ replies: [fail("gateway down")], quiet: true });
    await mentioned.run("when does it open?");
    expect(mentioned.sent).toHaveLength(1);
  });
});
