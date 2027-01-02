import { WebClient } from "@slack/web-api";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { createSlack } from "../src/entries/slack.js";
import { inboxRun, type InboxRun } from "../src/inbox/context.js";
import type { Router } from "../src/router/index.js";
import { createCommands, routerCommands } from "../src/write-controls/commands.js";
import { createGate, WriteRefused } from "../src/write-controls/gate.js";
import { WriteControlService } from "../src/write-controls/service.js";
import { MemoryDatabase, MemoryWriteControls } from "./doubles/store.js";

const lines: { level: number; msg: string }[] = [];
const log = pino({ level: "info" }, { write: (line: string) => void lines.push(JSON.parse(line)) });
const errors = () => lines.filter((l) => l.level >= 50);

/** A real gate whose control store cannot be read. */
const unreadable = () => createGate({ transaction: async () => Promise.reject(new Error("database down")) }, {} as never, log)("kb");

afterEach(() => {
  vi.restoreAllMocks();
  lines.length = 0;
});

function setup(handle = vi.fn(async () => {}), handleAction = vi.fn(async (): Promise<string | undefined> => undefined)) {
  const reactions: string[] = [];
  const posts: { channel: string; text: string }[] = [];
  vi.spyOn(WebClient.prototype, "apiCall").mockImplementation(async (method: string, args?: any) => {
    if (method === "chat.postMessage") posts.push(args);
    if (method === "reactions.add") reactions.push(args.name);
    return { ok: true, user_id: "UBOT", bot_id: "BBOT" };
  });
  const cfg = loadConfig({ MOOSE_CONFIG: "c", SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "x" }, () => "slack: { allowedChannels: [CALLOWED] }");
  const db = new MemoryDatabase();
  const controls = new MemoryWriteControls(db);
  const service = new WriteControlService({ cfg: { sre: ["UAAA", "UBBB"], onCall: [], nonProdClusters: [], freezes: [] }, db, controls, post: async () => {}, log });
  const entry = createSlack(cfg, log, () => ({ handle, handleAction }) as unknown as Router, undefined, undefined, createCommands(service, log));
  let n = 0;
  const mention = async (user: string, text: string, extra: object = {}) => {
    const ts = `1.${++n}`;
    const event = { type: "app_mention", user, text: `<@UBOT> ${text}`, channel: "COTHER", ts, ...extra };
    await entry.app.processEvent({ body: { type: "event_callback", event_id: `E${n}`, team_id: "T", event }, ack: async () => {} });
    await entry.drain(5000);
  };
  const click = async (user: string, action_id: string) => {
    const body = {
      type: "block_actions",
      team: { id: "T" },
      user: { id: user },
      channel: { id: "CALLOWED" },
      response_url: "https://hooks.example.com/r",
      actions: [{ type: "button", action_id, value: "v" }],
    };
    await entry.app.processEvent({ body, ack: async () => {} });
    await entry.drain(5000);
  };
  return { posts, reactions, service, handle, mention, click };
}

describe("the gate for writes to other systems", () => {
  const open = { transaction: async (fn: (tx: never) => unknown) => fn({} as never) };
  const controls = { check: async () => ({ allowed: true }) };
  const ctx = () => ({ owner: "e", team: "T", signal: new AbortController().signal, write: async () => {}, replies: 0, pending: new Set() }) as unknown as InboxRun;

  it("writes nothing for what a person cancelled, and notes a write so that its reply is given", async () => {
    let why: "erased" | "cancelled" | undefined;
    const gate = createGate(open as never, controls as never, log, async () => why);
    const run = ctx();
    why = "cancelled";
    await expect(inboxRun.run(run, () => gate("kb"))).rejects.toMatchObject({ name: "Withdrawn", why: "cancelled" });
    expect(run.wrote).toBeUndefined();
    why = undefined;
    await inboxRun.run(run, () => gate("kb"));
    expect(run.wrote).toBe(true);
  });
});

describe("routerCommands", () => {
  it("names stop and resume only where they are configured", () => {
    expect(routerCommands({ service: { configured: true } })).toEqual([expect.stringMatching(/`stop .*`resume /)]);
    expect(routerCommands({ service: { configured: false } })).toEqual([]);
    expect(routerCommands(undefined)).toEqual([]);
  });
});

describe("stop and resume in the Slack entry", () => {
  it("answers in code, from a channel outside the allowlist, without routing", async () => {
    const s = setup();
    await s.mention("UAAA", "stop");
    expect(s.posts).toMatchObject([{ channel: "COTHER", text: expect.stringContaining("Stopped *actions*") }]);
    expect((await s.service.state()).stops).toHaveLength(1);
    expect(s.handle).not.toHaveBeenCalled();
  });

  it("gives someone the allowlists deny only the quiet reaction", async () => {
    const s = setup();
    await s.mention("UOUT", "resume");
    expect([s.posts, s.reactions]).toEqual([[], ["no_entry_sign"]]);
  });

  it("refuses a resume an app posted under the SRE's name", async () => {
    const s = setup();
    await s.mention("UAAA", "stop");
    const id = (await s.service.state()).stops[0]!.id;
    await s.mention("UAAA", `resume ${id} reason=r`, { bot_id: "BAPP" });
    expect(s.posts.at(-1)!.text).toContain("not posted by an app");
    expect((await s.service.state()).stops[0]!.resumeRequest).toBeUndefined();
  });

  it("tells the requester why a write was refused", async () => {
    const s = setup(
      vi.fn(async () => {
        throw new WriteRefused("stopped: writes, everything");
      }),
    );
    await s.mention("UAAA", "record this", { channel: "CALLOWED" });
    expect(s.posts.at(-1)!.text).toBe("I did not write that: stopped: writes, everything.");
    expect(errors()).toEqual([]);
    expect(lines).toContainEqual(expect.objectContaining({ level: 30, msg: "task refused" }));
  });

  it("does not log a refused button click as an error", async () => {
    const answers = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const handleAction = vi.fn(async (): Promise<string | undefined> => {
      throw new WriteRefused("stopped: writes, everything");
    });
    const s = setup(undefined, handleAction);
    await s.click("UAAA", "kb-collect:undo");
    expect(handleAction).toHaveBeenCalled();
    expect(errors()).toEqual([]);
    expect(lines).toContainEqual(expect.objectContaining({ level: 30, msg: "action refused" }));
    answers.mockRestore();
  });

  it("keeps an unreadable control store at error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const s = setup(
      vi.fn(unreadable),
      vi.fn(async () => unreadable().then(() => undefined)),
    );
    await s.mention("UAAA", "record this", { channel: "CALLOWED" });
    await s.click("UAAA", "kb-collect:undo");
    expect(errors()).toMatchObject([
      { msg: "task failed", err: expect.anything() },
      { msg: "action failed", err: expect.anything() },
    ]);
  });

  it("logs how far a refused Undo got", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const s = setup(
      undefined,
      vi.fn(async () => {
        throw new WriteRefused("stopped: writes, everything", "I removed 1 of 3 entries, then stopped.");
      }),
    );
    await s.click("UAAA", "kb-files:undo");
    expect(lines).toContainEqual(expect.objectContaining({ msg: "action refused", reason: expect.stringContaining("1 of 3") }));
  });
});
