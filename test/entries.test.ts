import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { Dedupe } from "../src/entries/dedupe.js";
import { isDmMessage } from "../src/entries/dm.js";
import { stripMention } from "../src/entries/mention.js";
import { pino } from "pino";
import { createSlack } from "../src/entries/slack.js";
import type { Notifier } from "../src/task.js";
import { authorize } from "../src/guardrails/policy.js";

describe("stripMention", () => {
  it("removes the bot mention and leading punctuation", () => {
    expect(stripMention("<@U0BOT>, record the knowledge", "U0BOT")).toBe("record the knowledge");
  });
  it("handles labelled and mid-sentence mentions, leaves other users", () => {
    expect(stripMention("hey <@U0BOT|moose> please ask <@U2>", "U0BOT")).toBe("hey please ask <@U2>");
  });
});

describe("Dedupe", () => {
  it("flags repeats within ttl and forgets after", () => {
    let t = 0;
    const d = new Dedupe(1000, 10, () => t);
    expect(d.isDuplicate("a")).toBe(false);
    expect(d.isDuplicate("a")).toBe(true);
    t = 2000;
    expect(d.isDuplicate("a")).toBe(false);
  });
  it("evicts oldest beyond max", () => {
    const d = new Dedupe(1e9, 2);
    d.isDuplicate("a");
    d.isDuplicate("b");
    d.isDuplicate("c");
    expect(d.isDuplicate("a")).toBe(false);
  });
});

describe("authorize", () => {
  it("allows when lists empty, enforces when set", () => {
    expect(authorize({ allowedChannels: [], allowedUsers: [] }, "C1", "U1").ok).toBe(true);
    expect(authorize({ allowedChannels: ["C2"], allowedUsers: [] }, "C1", "U1").ok).toBe(false);
    expect(authorize({ allowedChannels: [], allowedUsers: ["U2"] }, "C1", "U1").ok).toBe(false);
  });
});

describe("loadConfig", () => {
  const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y" };
  it("applies defaults without a file", () => {
    const c = loadConfig(env);
    expect(c.bot.name).toBe("moose");
    expect(c.onyx.ingestionPath).toBe("/api/ingestion");
  });
  it("keeps private-channel recording off unless enabled", () => {
    expect(loadConfig(env).slack.allowPrivateChannels).toBe(false);
    const on = loadConfig({ ...env, MOOSE_CONFIG: "f" }, () => "slack:\n  allowPrivateChannels: true\n");
    expect(on.slack.allowPrivateChannels).toBe(true);
  });
  it("needs the signing secret in events-http mode and the app token in socket mode", () => {
    expect(() => loadConfig({ SLACK_BOT_TOKEN: "x" })).toThrow(/SLACK_SIGNING_SECRET/);
    const socket = { SLACK_BOT_TOKEN: "x", MOOSE_CONFIG: "f" };
    const read = () => "slack:\n  mode: socket\n";
    expect(() => loadConfig(socket, read)).toThrow(/SLACK_APP_TOKEN/);
    const c = loadConfig({ ...socket, SLACK_APP_TOKEN: "xapp-1" }, read);
    expect(c.secrets.slackAppToken).toBe("xapp-1");
    expect(c.secrets.slackSigningSecret).toBeUndefined();
  });
  it("reads yaml and requires secrets", () => {
    const c = loadConfig({ ...env, MOOSE_CONFIG: "f" }, () => "bot:\n  name: ops\n");
    expect(c.bot.name).toBe("ops");
    expect(() => loadConfig({})).toThrow(/SLACK_BOT_TOKEN/);
    for (const name of ["CONFIG", "DISABLED_SKILLS"]) expect(() => loadConfig({ ...env, [`NEOTAGS_${name}`]: "" })).toThrow(`MOOSE_${name}`);
  });
});

describe("stripMention escaping", () => {
  it("treats the bot id literally", () => {
    expect(stripMention("<@U.BOT> hi <@UXBOT>", "U.BOT")).toBe("hi <@UXBOT>");
  });
});

describe("isDmMessage", () => {
  it("accepts a plain user DM and a file upload", () => {
    expect(isDmMessage({ channel: "D1", ts: "1", channel_type: "im", user: "U1", text: "hi" })).toBe(true);
    expect(isDmMessage({ channel: "D1", ts: "2", channel_type: "im", subtype: "file_share", user: "U1", text: "" })).toBe(true);
  });
  it("rejects channel traffic, bot echoes, edits and subtypes without user text", () => {
    expect(isDmMessage({ channel: "C1", ts: "1", channel_type: "channel", user: "U1", text: "hi" })).toBe(false);
    expect(isDmMessage({ channel: "D1", ts: "1", channel_type: "im", subtype: "bot_message", bot_id: "B1", text: "hi" })).toBe(false);
    expect(isDmMessage({ channel: "D1", ts: "1", channel_type: "im", bot_id: "B1", user: "U1", text: "hi" })).toBe(false);
    expect(isDmMessage({ channel: "D1", ts: "1", channel_type: "im", subtype: "message_changed" })).toBe(false);
    expect(isDmMessage({ channel: "G1", ts: "1", channel_type: "group", user: "U1", text: "hi" })).toBe(false);
    expect(isDmMessage({ channel: "G1", ts: "1", channel_type: "mpim", user: "U1", text: "hi" })).toBe(false);
  });
});

describe("Dedupe.forget", () => {
  it("lets a failed event be reprocessed", () => {
    const d = new Dedupe();
    expect(d.isDuplicate("e1")).toBe(false);
    d.forget("e1");
    expect(d.isDuplicate("e1")).toBe(false);
  });
});

describe("createSlack notifier", () => {
  const cfg = loadConfig({ SLACK_BOT_TOKEN: "xoxb-1", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => "slack:\n  port: 0\n");
  const platformError = (error: string) => Object.assign(new Error(error), { code: "slack_webapi_platform_error", data: { ok: false, error } });
  const build = (postMessage: (...args: unknown[]) => Promise<unknown>, postEphemeral = postMessage) => {
    const lines: string[] = [];
    const log = pino({ level: "warn" }, { write: (line: string) => void lines.push(line) });
    let notifier: Notifier | undefined;
    const g = createSlack(cfg, log, (d) => ((notifier = d.notifier), {} as never));
    Object.assign(g.app.client.chat, { postMessage, postEphemeral });
    return { notifier: notifier!, lines };
  };
  const blocks = [{ type: "section", text: { type: "mrkdwn", text: "hi" } }];
  const t = { kind: "slack" as const, channel: "C1", threadTs: "100" };

  it("sends blocks with the text fallback, and retries once text-only when Slack rejects them", async () => {
    const calls: unknown[] = [];
    const ok = build(async (a) => void calls.push(a));
    await ok.notifier.reply(t, "fallback", blocks);
    await ok.notifier.ephemeral!(t, "U1", "fallback", blocks);
    expect(calls).toEqual([
      { channel: "C1", thread_ts: "100", text: "fallback", blocks },
      { channel: "C1", user: "U1", thread_ts: "100", text: "fallback", blocks },
    ]);
    expect(ok.lines).toEqual([]);

    for (const code of ["invalid_blocks", "invalid_blocks_format", "msg_blocks_too_long", "msg_too_long"]) {
      for (const kind of ["reply", "ephemeral"] as const) {
        const seen: unknown[] = [];
        const lines: string[] = [];
        const log = pino({ level: "warn" }, { write: (line: string) => void lines.push(line) });
        let notifier: Notifier | undefined;
        const g = createSlack(cfg, log, (d) => ((notifier = d.notifier), {} as never));
        const post = async (a: unknown) => {
          seen.push(a);
          if (seen.length === 1) throw platformError(code);
        };
        Object.assign(g.app.client.chat, { postMessage: post, postEphemeral: post });
        if (kind === "reply") await notifier!.reply(t, "fallback", blocks);
        else await notifier!.ephemeral!(t, "U1", "fallback", blocks);
        expect(seen, `${kind} ${code}`).toEqual([
          kind === "reply" ? { channel: "C1", thread_ts: "100", text: "fallback", blocks } : { channel: "C1", user: "U1", thread_ts: "100", text: "fallback", blocks },
          kind === "reply" ? { channel: "C1", thread_ts: "100", text: "fallback" } : { channel: "C1", user: "U1", thread_ts: "100", text: "fallback" },
        ]);
        expect(lines.join(""), `${kind} ${code}`).toContain(`"code":"${code}"`);
      }
    }
  });

  it("keeps a reply's mark, also when it is sent again as text", async () => {
    const seen: { metadata?: unknown; blocks?: unknown }[] = [];
    const s = build(async (a) => {
      if (seen.push(a as never) === 1) throw platformError("invalid_blocks");
    });
    await s.notifier.reply(t, "yours", blocks, "moose_asker_data");
    expect(seen.map((m) => [!!m.blocks, m.metadata])).toEqual([true, false].map((b) => [b, { event_type: "moose_asker_data", event_payload: {} }]));
  });

  it("uploads a file into the target's thread with files.uploadV2", async () => {
    const lines: string[] = [];
    const log = pino({ level: "warn" }, { write: (line: string) => void lines.push(line) });
    let notifier: Notifier | undefined;
    const g = createSlack(cfg, log, (d) => ((notifier = d.notifier), {} as never));
    const calls: unknown[] = [];
    Object.assign(g.app.client.files, { uploadV2: async (a: unknown) => void calls.push(a) });
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    await notifier!.upload!({ kind: "slack", channel: "C1", threadTs: "100" }, { bytes, name: "a.png", title: "Networking agent: a.png" });
    expect(calls).toEqual([{ channel_id: "C1", thread_ts: "100", file: Buffer.from(bytes), filename: "a.png", title: "Networking agent: a.png" }]);
    await expect(notifier!.upload!({ kind: "slack", channel: "C1" }, { bytes, name: "a.png", title: "t" })).rejects.toThrow(/thread/);
  });

  it("does not retry other Slack errors", async () => {
    let n = 0;
    const { notifier } = build(async () => {
      n++;
      throw platformError("ratelimited");
    });
    await expect(notifier.reply(t, "fallback", blocks)).rejects.toThrow(/ratelimited/);
    await expect(notifier.ephemeral!(t, "U1", "fallback", blocks)).rejects.toThrow(/ratelimited/);
    expect(n).toBe(2);
  });
});

describe("createSlack", () => {
  const cfg = (mode: "events-http" | "socket") =>
    loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", SLACK_APP_TOKEN: "xapp-1", MOOSE_CONFIG: "f" }, () => `slack:\n  mode: ${mode}\n  port: 0\n`);
  const build = (mode: "events-http" | "socket") => createSlack(cfg(mode), pino({ level: "silent" }), () => ({}) as never);

  it("turns the socket client's own reconnect off: superviseSocket owns it", () => {
    const { app } = build("socket");
    const client = (app as unknown as { receiver: { client: { autoReconnectEnabled: boolean } } }).receiver.client;
    expect(client.autoReconnectEnabled).toBe(false);
  });

  it("builds an app in both modes", () => {
    expect(build("events-http").app).toBeDefined();
    expect(build("socket").app).toBeDefined();
  });

  it("stops safely before it was started (a signal during startup), and then never starts", async () => {
    for (const mode of ["events-http", "socket"] as const) {
      const g = build(mode);
      await g.stop();
      await g.start(() => {});
      await g.stop();
    }
  });
});

describe("createSlack app_mention in a triage channel's thread", () => {
  const cfg = loadConfig({ SLACK_BOT_TOKEN: "xoxb-1", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => "slack:\n  port: 0\ntriage:\n  channels: [C1]\n");

  it("sends every mention to the router, with the bot's user id; triage is reached through its routes", async () => {
    const routed: { text: string; botUserId?: string; thread?: { ts: string } }[] = [];
    const triaged: string[] = [];
    const hooks = {
      onAlert: async () => {},
      onMessage: async () => {},
      onCommand: async () => void triaged.push("command"),
      onFollowUp: async () => (triaged.push("follow-up"), true),
      onRate: async () => undefined,
      onSplit: async () => undefined,
      noteView: () => undefined,
      onNote: async () => {},
    };
    const g = createSlack(
      cfg,
      pino({ level: "silent" }),
      () => ({ handle: async (t: (typeof routed)[number]) => void routed.push(t) }) as never,
      new Dedupe(),
      () => hooks,
    );
    (g.app as unknown as { authorize: () => Promise<unknown> }).authorize = async () => ({ botUserId: "UBOT1", botId: "B1", botToken: "xoxb-1", teamId: "T1" });
    let n = 0;
    for (const text of ["triage again", "why is it real?", "record this"]) {
      const event = { type: "app_mention", user: "U7", channel: "C1", ts: `1796549900.00000${++n}`, thread_ts: "1796549775.000001", text: `<@UBOT1> ${text}` };
      await g.app.processEvent({ body: { type: "event_callback", team_id: "T1", event_id: `Ev${n}`, event }, ack: async () => {} } as never);
    }
    await g.drain(1000);
    expect(triaged).toEqual([]);
    expect(routed.map((t) => t.text)).toEqual(["triage again", "why is it real?", "record this"]);
    expect(routed.every((t) => t.botUserId === "UBOT1" && t.thread?.ts === "1796549775.000001")).toBe(true);
  });
});

describe("createSlack's triage split button", () => {
  const cfg = loadConfig({ SLACK_BOT_TOKEN: "xoxb-1", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => "slack:\n  port: 0\n  allowedUsers: [U7]\n");
  const click = async (user: string, onSplit: (value: string) => Promise<string>) => {
    const said: string[] = [];
    // What `respond` posts to the response_url; Bolt takes fetch when the app is built.
    const real = globalThis.fetch;
    globalThis.fetch = async (_url, init) => (said.push((JSON.parse(String(init?.body)) as { text: string }).text), new Response("ok"));
    try {
      const g = createSlack(
        cfg,
        pino({ level: "silent" }),
        () => ({}) as never,
        new Dedupe(),
        () => ({ onSplit }) as never,
      );
      (g.app as unknown as { authorize: () => Promise<unknown> }).authorize = async () => ({ botUserId: "UBOT1", botId: "B1", botToken: "xoxb-1", teamId: "T1" });
      const body = {
        type: "block_actions",
        user: { id: user },
        team: { id: "T1" },
        channel: { id: "C1" },
        response_url: "https://hooks.example.com/r",
        actions: [{ type: "button", action_id: "triage.split", block_id: "b", value: "m1", action_ts: "1.0" }],
      };
      await g.app.processEvent({ body, ack: async () => {} } as never);
      await g.drain(1000);
    } finally {
      globalThis.fetch = real;
    }
    return said;
  };

  it("refuses a user outside the allowlist, and says when the split failed", async () => {
    const split: string[] = [];
    expect(await click("U8", async (v) => (split.push(v), "done"))).toEqual([expect.stringContaining("Sorry")]);
    expect(split).toEqual([]);
    expect(await click("U7", async () => Promise.reject(new Error("database down")))).toEqual(["The split didn't work. It has been logged."]);
  });
});

describe("createSlack's buttons", () => {
  const cfg = loadConfig({ SLACK_BOT_TOKEN: "xoxb-1", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => "slack:\n  port: 0\n  allowedUsers: [U7]\n  allowedChannels: [C2]\n");

  it("work where the request does: in the channels listed, and in DMs, for the users listed", async () => {
    const clicked: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ ok: true, user_id: "UBOT1", bot_id: "B1" });
    try {
      const g = createSlack(
        cfg,
        pino({ level: "silent" }),
        () => ({ handleAction: async (...a: unknown[]) => void clicked.push(`${a[3] as string} ${(a[2] as { id: string }).id}`) }) as never,
        new Dedupe(),
      );
      (g.app as unknown as { authorize: () => Promise<unknown> }).authorize = async () => ({ botUserId: "UBOT1", botId: "B1", botToken: "xoxb-1", teamId: "T1" });
      for (const [channel, user] of [
        ["C2", "U7"],
        ["D1", "U7"],
        ["C1", "U7"],
        ["C2", "U8"],
        ["D2", "U8"],
      ]) {
        const body = {
          type: "block_actions",
          user: { id: user },
          team: { id: "T1" },
          channel: { id: channel },
          response_url: "https://hooks.example.com/r",
          actions: [{ type: "button", action_id: "kb:cancel", block_id: "b", value: "r|en", action_ts: "1.0" }],
        };
        await g.app.processEvent({ body, ack: async () => {} });
      }
      await g.drain(1000);
    } finally {
      globalThis.fetch = real;
    }
    expect(clicked).toEqual(["C2 U7", "D1 U7"]);
  });
});

describe("createSlack's reason labels", () => {
  const cfg = loadConfig(
    { SLACK_BOT_TOKEN: "xoxb-1", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" },
    // The triage channel is not among slack.allowedChannels.
    () => "slack:\n  port: 0\n  allowedUsers: [U7]\n  allowedChannels: [C2]\ntriage:\n  channels: [C1]\n",
  );

  it("refuses a rating and a note from a user outside the allowlist", async () => {
    const hooks = { noteView: vi.fn(), onRate: vi.fn(), onNote: vi.fn() };
    const said: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = async (_url, init) => (said.push((JSON.parse(String(init?.body)) as { text: string }).text), new Response("ok"));
    const acked: unknown[] = [];
    try {
      const g = createSlack(
        cfg,
        pino({ level: "silent" }),
        () => ({}) as never,
        new Dedupe(),
        () => hooks as never,
      );
      (g.app as unknown as { authorize: () => Promise<unknown> }).authorize = async () => ({ botUserId: "UBOT1", botId: "B1", botToken: "xoxb-1", teamId: "T1" });
      const base = { user: { id: "U8" }, team: { id: "T1" } };
      await g.app.processEvent({
        body: {
          ...base,
          type: "block_actions",
          channel: { id: "C1" },
          trigger_id: "tr1",
          response_url: "https://hooks.example.com/r",
          actions: [{ type: "button", action_id: "triage.rate.down", block_id: "b", value: "k|down", action_ts: "1.0" }],
        },
        ack: async () => {},
      } as never);
      await g.app.processEvent({
        body: {
          ...base,
          type: "view_submission",
          view: { id: "V1", type: "modal", callback_id: "triage.note", private_metadata: "meta", state: { values: { note: { text: { type: "plain_text_input", value: "made up" } } } } },
        },
        ack: async (r: unknown) => void acked.push(r),
      } as never);
      await g.drain(1000);
    } finally {
      globalThis.fetch = real;
    }
    const refusal = "Sorry, you are not allowed to use me.";
    expect(said).toEqual([refusal]);
    expect(acked).toEqual([{ response_action: "errors", errors: { note: refusal } }]);
    for (const hook of Object.values(hooks)) expect(hook).not.toHaveBeenCalled();
  });

  it("records a click without waiting for the note modal, and hands the modal's sentence on", async () => {
    const got: unknown[][] = [];
    let opened: () => void = () => {};
    const hooks = {
      noteView: () => ({ type: "modal", callback_id: "triage.note" }),
      onRate: async (value: string, user: string) => (got.push(["rate", value, user]), opened(), "Thanks"),
      onNote: async (meta: string, user: string, note: string) => void got.push(["note", meta, user, note]),
    };
    const real = globalThis.fetch;
    // The response_url post, and the client's own calls while the app is built.
    globalThis.fetch = async () => new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
    try {
      const g = createSlack(
        cfg,
        pino({ level: "silent" }),
        () => ({}) as never,
        new Dedupe(),
        () => hooks as never,
      );
      (g.app as unknown as { authorize: () => Promise<unknown> }).authorize = async () => ({ botUserId: "UBOT1", botId: "B1", botToken: "xoxb-1", teamId: "T1" });
      // Open only once the label is in: a click that waited for the modal would never end.
      const open = vi.fn(() => new Promise<object>((r) => (opened = () => r({ ok: true }))));
      (g.app.client.views as unknown as { open: unknown }).open = open;
      const base = { user: { id: "U7" }, team: { id: "T1" } };
      await g.app.processEvent({
        body: {
          ...base,
          type: "block_actions",
          channel: { id: "C1" },
          trigger_id: "tr1",
          response_url: "https://hooks.example.com/r",
          actions: [{ type: "button", action_id: "triage.rate.wrong", block_id: "b", value: "k|wrong:real", action_ts: "1.0" }],
        },
        ack: async () => {},
      } as never);
      await g.app.processEvent({
        body: {
          ...base,
          type: "view_submission",
          view: { id: "V1", type: "modal", callback_id: "triage.note", private_metadata: "meta", state: { values: { note: { text: { type: "plain_text_input", value: "made up" } } } } },
        },
        ack: async () => {},
      } as never);
      await g.drain(1000);
      expect(open).toHaveBeenCalledWith({ trigger_id: "tr1", view: hooks.noteView() });
    } finally {
      globalThis.fetch = real;
    }
    expect(got).toEqual([
      ["rate", "k|wrong:real", "U7"],
      ["note", "meta", "U7", "made up"],
    ]);
  });
});
