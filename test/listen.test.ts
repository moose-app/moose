import { WebClient } from "@slack/web-api";
import { pino, type Logger } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { createListener, listenRoutes, type ListenRoute } from "../src/entries/listen.js";
import { createSlack } from "../src/entries/slack.js";
import type { DurableEntries } from "../src/entries/durable.js";
import type { SlackMessage } from "../src/integrations/slack.js";
import { Router } from "../src/router/index.js";
import type { Route } from "../src/router/routes.js";
import type { TriageHooks } from "../src/entries/slack.js";
import type { Notifier, Task } from "../src/task.js";

const log = pino({ level: "silent" });
const NOW = 1_700_000_000_000;
const NOW_TS = "1700000000";
const OLD_TS = "1699990000";

afterEach(() => {
  vi.restoreAllMocks();
});

const msg = (ts: string, userId: string | undefined, text = "message", bot = false): SlackMessage => {
  const mentions = [...new Set([...text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]!))];
  return { ts, ...(userId && { userId }), userName: userId ?? "bot", text, files: [], bot, ...(mentions.length && { mentions }) };
};

const listenRoute = (over: Partial<ListenRoute> = {}): ListenRoute => ({
  name: "library-help",
  channels: ["C9"],
  quietFor: ["U001", "SGROUP"],
  ...over,
});

function listenerSetup(messages: SlackMessage[] = [], group: string[] = [], o: { groupError?: boolean; now?: number } = {}) {
  const thread = vi.fn(async () => messages);
  const groupMembers = vi.fn(async () => {
    if (o.groupError) throw new Error("user group unavailable");
    return group;
  });
  const listener = createListener({
    routes: [listenRoute()],
    slack: { thread },
    groupMembers,
    log,
    now: () => o.now ?? NOW,
  })!;
  return { listener, thread, groupMembers };
}

describe("listenRoutes", () => {
  it("collects routes with listen and expands approvers as quietFor", () => {
    const routes = listenRoutes({
      routes: {
        "library-help": {
          listen: { quietFor: "approvers" },
          actions: { api_change: { approvers: ["U1"] } },
          allowedChannels: ["C9"],
        },
        other: { allowedChannels: ["C8"] },
      },
    } as never);
    expect(routes).toEqual([{ name: "library-help", channels: ["C9"], quietFor: ["U1"] }]);
  });
});

describe("listener take", () => {
  const event = (over: object = {}) => ({
    type: "message",
    channel: "C9",
    channel_type: "channel",
    ts: "1700000001",
    user: "U2",
    text: "where is the book?",
    ...over,
  });

  it("takes people's new top-level posts and file shares", async () => {
    const { listener } = listenerSetup();
    expect(await listener.take(event(), "UBOT")).toBe("library-help");
    expect(await listener.take(event({ subtype: "file_share", text: "" }), "UBOT")).toBe("library-help");
  });

  it.each([
    ["a bot post", { bot_id: "B1" }],
    ["an edit", { subtype: "message_changed" }],
    ["a mention", { text: "hey <@UBOT> help" }],
    ["a labelled mention", { text: "hey <@UBOT|moose> help" }],
    ["a quietFor person", { user: "U001" }],
    ["a quietFor group member", { user: "U003" }],
    ["a reply in somebody else's thread", { thread_ts: "1699999990", parent_user_id: "U4" }],
    ["a DM", { channel_type: "im" }],
    ["a group DM", { channel_type: "mpim" }],
  ] as [string, object][])("refuses %s", async (_name, over) => {
    const { listener, thread } = listenerSetup([], ["U003"]);
    expect(await listener.take(event(over), "UBOT")).toBeUndefined();
    expect(thread).not.toHaveBeenCalled();
  });

  it("fails closed when a quietFor group cannot be read", async () => {
    const { listener } = listenerSetup([], [], { groupError: true });
    expect(await listener.take(event(), "UBOT")).toBeUndefined();
  });

  it.each([
    ["the first author's fresh reply", [msg(NOW_TS, "U2")], { thread_ts: NOW_TS }, "library-help"],
    ["the first author's reply while a bot is in the thread", [msg(OLD_TS, "U2"), msg(OLD_TS, "UBOT", "reply", true)], { thread_ts: OLD_TS }, "library-help"],
    ["another person's reply", [msg(NOW_TS, "U2")], { thread_ts: NOW_TS, user: "U4" }, undefined],
    ["a reply to a bot root", [msg(NOW_TS, "UBOT", "root", true)], { thread_ts: NOW_TS }, undefined],
    ["a reply in an old thread without a bot", [msg(OLD_TS, "U2")], { thread_ts: OLD_TS }, undefined],
    ["a reply after a quietFor person answered", [msg(NOW_TS, "U2"), msg(NOW_TS, "UBOT", "reply", true), msg("1700000005", "U001")], { thread_ts: NOW_TS }, undefined],
    ["a reply after a later mention", [msg(NOW_TS, "U2"), msg("1700000005", "UBOT", "reply", true), msg("1700000010", "U001"), msg("1700000015", "U2", "<@UBOT> please"), msg("1700000020", "U2")], { thread_ts: NOW_TS }, "library-help"],
  ] as [string, SlackMessage[], object, string | undefined][])("takes a thread reply by the first author only: %s", async (_name, messages, over, want) => {
    const { listener } = listenerSetup(messages);
    expect(await listener.take(event({ ts: "1700000020", ...over }), "UBOT")).toBe(want);
  });

  it("does not take a reply when the thread cannot be read", async () => {
    const { listener, thread } = listenerSetup();
    thread.mockRejectedValueOnce(new Error("thread unavailable"));
    expect(await listener.take(event({ thread_ts: NOW_TS }), "UBOT")).toBeUndefined();
  });
});

describe("listener quiet", () => {
  const task = (over: Partial<Task> = {}): Task => ({
    id: "e1",
    source: "slack",
    actor: { id: "U2" },
    text: "question",
    reply: { kind: "slack", channel: "C9" },
    triggerTs: NOW_TS,
    thread: { ts: NOW_TS },
    botUserId: "UBOT",
    ...over,
  });

  it("stays quiet after a quietFor person replies, until the bot is mentioned again", async () => {
    const withReply = listenerSetup([msg(NOW_TS, "U2"), msg("1700000005", "U001")]);
    expect(await withReply.listener.quiet(task())).toBe(true);
    const afterMention = listenerSetup([
      msg(NOW_TS, "U2"),
      msg("1700000005", "U001"),
      msg("1700000010", "U2", "<@UBOT> answer"),
    ]);
    expect(await afterMention.listener.quiet(task())).toBe(false);
  });

  it("is not quiet without a quietFor reply or outside a listening channel", async () => {
    const fresh = listenerSetup([msg(NOW_TS, "U2")]);
    expect(await fresh.listener.quiet(task())).toBe(false);
    expect(await fresh.listener.quiet({ ...task(), reply: { kind: "slack", channel: "C8" } })).toBe(false);
    expect(await fresh.listener.quiet({ ...task(), thread: undefined, triggerTs: undefined })).toBe(false);
  });

  it("fails closed when the thread or a user group cannot be read", async () => {
    const { listener, thread } = listenerSetup();
    thread.mockRejectedValueOnce(new Error("thread unavailable"));
    expect(await listener.quiet(task())).toBe(true);
    const group = listenerSetup([msg(NOW_TS, "U2"), msg(String(Number(NOW_TS) + 1), "U4")], [], { groupError: true });
    expect(await group.listener.quiet(task())).toBe(true);
  });

  it("caches user group membership and retries a failed lookup", async () => {
    let fail = true;
    const groupMembers = vi.fn(async () => {
      if (fail) throw new Error("temporarily unavailable");
      return ["U003"];
    });
    const listener = createListener({ routes: [listenRoute()], slack: { thread: vi.fn(async () => []) }, groupMembers, log, now: () => NOW })!;
    const e = { type: "message", channel: "C9", ts: "1700000001", user: "U002", text: "hi" };
    expect(await listener.take(e, "UBOT")).toBeUndefined();
    fail = false;
    expect(await listener.take(e, "UBOT")).toBe("library-help");
    expect(await listener.take(e, "UBOT")).toBe("library-help");
    expect(groupMembers).toHaveBeenCalledTimes(2);
  });
});

describe("router listen path", () => {
  const makeRouter = (available: boolean, routes: Route[] = []) => {
    const ran: Task[] = [];
    const sent: string[] = [];
    const chat = vi.fn(async () => ({ text: '{"route":"none"}', usage: { promptTokens: 1, completionTokens: 1 } }));
    const route: Route = {
      name: "library-help",
      kind: "agent",
      description: "Questions about the library service",
      triggers: [],
      available: () => available,
      run: async (t) => void ran.push(t),
    };
    const notifier: Notifier = { reply: vi.fn(async (_t, text) => void sent.push(text)), react: vi.fn(async () => {}) };
    const router = new Router({ botName: "moose", notifier, routes: [...routes, route], log, llm: { chat } as never });
    return { router, ran, sent, chat };
  };
  const task = (over: Partial<Task> = {}): Task => ({
    id: "e1",
    source: "slack",
    actor: { id: "U2" },
    text: "where is the book?",
    reply: { kind: "slack", channel: "C9" },
    triggerTs: NOW_TS,
    listen: "library-help",
    ...over,
  });

  it("runs the named route without the LLM or a reply", async () => {
    const s = makeRouter(true);
    await s.router.handle(task());
    expect(s.ran.map((t) => [t.listen, t.text])).toEqual([["library-help", "where is the book?"]]);
    expect(s.chat).not.toHaveBeenCalled();
    expect(s.sent).toEqual([]);
  });

  it("runs the route for an attachment with empty text", async () => {
    const s = makeRouter(true);
    await s.router.handle(task({ text: "", files: 1 }));
    expect(s.ran).toHaveLength(1);
    expect(s.sent).toEqual([]);
    expect(s.chat).not.toHaveBeenCalled();
  });

  it("posts and asks nothing when the route is unavailable or unknown", async () => {
    for (const [s, listen] of [[makeRouter(false), "library-help"], [makeRouter(true), "missing"]] as const) {
      await s.router.handle(task({ listen }));
      expect(s.ran).toEqual([]);
      expect(s.chat).not.toHaveBeenCalled();
      expect(s.sent).toEqual([]);
    }
  });
});

describe("Slack entry listening", () => {
  const cfg = () =>
    loadConfig(
      { SLACK_BOT_TOKEN: "xoxb-1", SLACK_SIGNING_SECRET: "y", NEOTAGS_CONFIG: "f" },
      () =>
        `slack:\n  port: 0\nskillPacks:\n  packs: [library-help]\nroutes:\n  library-help:\n    description: Questions about the library service\n    packs: [library-help]\n    allowedChannels: [C9]\n    listen: { quietFor: [U001, SGROUP] }\ntriage:\n  channels: [C9]\n`,
    );

  function setup(o: { thread?: unknown[]; group?: string[]; groupError?: boolean; hooks?: TriageHooks; durable?: DurableEntries; handle?: () => Promise<void> } = {}) {
    const posts: unknown[] = [];
    const reactions: unknown[] = [];
    const routed: Task[] = [];
    const thread = o.thread ?? [];
    vi.spyOn(WebClient.prototype, "apiCall").mockImplementation(async (method: string, args?: any) => {
      if (method === "chat.postMessage") return (posts.push(args), { ok: true, ts: "900" });
      if (method === "reactions.add") return (reactions.push(args), { ok: true });
      if (method === "conversations.replies") return { ok: true, messages: thread };
      if (method === "usergroups.users.list") {
        if (o.groupError) throw new Error("group unavailable");
        return { ok: true, users: o.group ?? ["U3"] };
      }
      if (method === "users.info") return { ok: true, user: { name: args?.user ?? "user", real_name: args?.user ?? "user", profile: { display_name: args?.user ?? "user" } } };
      return { ok: true };
    });
    const g = createSlack(
      cfg(),
      log,
      () => ({ handle: async (t: Task) => (routed.push(t), o.handle?.()) }) as never,
      undefined,
      () => o.hooks,
      undefined,
      o.durable,
    );
    (g.app as unknown as { authorize: () => Promise<unknown> }).authorize = async () => ({
      botUserId: "UBOT",
      botId: "B1",
      botToken: "xoxb-1",
      teamId: "T1",
    });
    let n = 0;
    const process = (event: object, eventId = `Ev${++n}`, ack: () => Promise<void> = async () => {}) =>
      g.app.processEvent({ body: { type: "event_callback", team_id: "T1", event_id: eventId, event }, ack } as never);
    const send = async (event: object, eventId?: string) => {
      await process(event, eventId);
      await g.drain(1000);
    };
    return { g, posts, reactions, routed, process, send };
  }
  const message = (over: object = {}) => ({
    type: "message",
    channel: "C9",
    channel_type: "channel",
    ts: "1700000001",
    user: "U2",
    text: "where is the book?",
    ...over,
  });

  it("sends a top-level post to the listener route without a mention and runs a redelivery once", async () => {
    const s = setup();
    await s.send(message(), "Ev1");
    await s.send(message(), "Ev1");
    expect(s.routed).toHaveLength(1);
    expect(s.routed[0]).toMatchObject({ listen: "library-help", text: "where is the book?", reply: { channel: "C9" } });
    expect(s.posts).toEqual([]);
    expect(s.reactions).toEqual([]);
  });

  it("keeps quietFor people out and does not consume refused events", async () => {
    const s = setup();
    await s.send(message({ user: "U001" }), "Ev1");
    await s.send(message({ text: "hey <@UBOT> help" }), "Ev2");
    expect(s.routed).toEqual([]);
  });

  it("still sends a bot alert in the same channel to triage", async () => {
    const onMessage = vi.fn(async () => {});
    const hooks: TriageHooks = {
      onAlert: vi.fn(async () => {}),
      onMessage,
      onCommand: vi.fn(async () => {}),
      onFollowUp: vi.fn(async () => true),
      onSplit: vi.fn(async () => undefined),
      onRate: vi.fn(async () => undefined),
    };
    const s = setup({ hooks });
    await s.send(message({ subtype: "bot_message", bot_id: "B9", text: "Alert: disk full [FIRING]" }), "Ev1");
    expect(onMessage).toHaveBeenCalledOnce();
    expect(s.routed).toEqual([]);
  });

  it("stores a listened task in the inbox with its listen route and acks only after storing", async () => {
    const stored: Task[] = [];
    const durable = {
      on: { slack: true, triage: false },
      notifier: (direct: Notifier) => direct,
      handle: vi.fn(),
      storeTask: vi.fn(async (t: Task) => void stored.push(t)),
      isExact: async () => false,
      unavailable: () => undefined,
      expectsText: () => false,
      expects: async () => false,
      storeAlert: async () => {},
      storeText: async () => {},
    } as unknown as DurableEntries;
    const s = setup({ durable });
    const acked = vi.fn(async () => {});
    await s.process(message(), "Ev1", acked);
    expect(acked).toHaveBeenCalledOnce();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ listen: "library-help", text: "where is the book?" });
    expect(s.routed).toEqual([]);
    expect(s.posts).toEqual([]);
  });

  it("acks a listened message at once when only triage uses the inbox", async () => {
    let finish!: () => void;
    const done = new Promise<void>((r) => (finish = r));
    const s = setup({ durable: { on: { slack: false, triage: true }, notifier: (direct: Notifier) => direct, handle: vi.fn() } as unknown as DurableEntries, handle: () => done });
    const acked = vi.fn(async () => {});
    const run = s.process(message(), "Ev1", acked);
    await vi.waitFor(() => expect(s.routed).toHaveLength(1));
    expect(acked).toHaveBeenCalledOnce();
    finish();
    await run;
  });

  it("withholds the ack and runs nothing when storing a listened task fails", async () => {
    const durable = {
      on: { slack: true, triage: false },
      notifier: (direct: Notifier) => direct,
      handle: vi.fn(),
      storeTask: vi.fn(async () => {
        throw new Error("database down");
      }),
      isExact: async () => false,
      unavailable: () => undefined,
      expectsText: () => false,
      expects: async () => false,
      storeAlert: async () => {},
      storeText: async () => {},
    } as unknown as DurableEntries;
    const s = setup({ durable });
    const acked = vi.fn(async () => {});
    await expect(s.process(message(), "Ev1", acked)).rejects.toThrow(/not stored/);
    expect(acked).not.toHaveBeenCalled();
    expect(s.routed).toEqual([]);
    expect(s.posts).toEqual([]);
  });
});
