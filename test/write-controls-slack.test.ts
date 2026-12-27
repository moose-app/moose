import { WebClient } from "@slack/web-api";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { createSlack } from "../src/entries/slack.js";
import type { Router } from "../src/router/index.js";
import { createCommands } from "../src/write-controls/commands.js";
import { WriteRefused } from "../src/write-controls/gate.js";
import { WriteControlService } from "../src/write-controls/service.js";
import { MemoryDatabase, MemoryWriteControls } from "./doubles/store.js";

const log = pino({ level: "silent" });

afterEach(() => vi.restoreAllMocks());

function setup(handle = vi.fn(async () => {})) {
  const reactions: string[] = [];
  const posts: { channel: string; text: string }[] = [];
  vi.spyOn(WebClient.prototype, "apiCall").mockImplementation(async (method: string, args?: any) => {
    if (method === "chat.postMessage") posts.push(args);
    if (method === "reactions.add") reactions.push(args.name);
    return { ok: true, user_id: "UBOT", bot_id: "BBOT" };
  });
  const cfg = loadConfig({ NEOTAGS_CONFIG: "c", SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "x" }, () => "slack: { allowedChannels: [CALLOWED] }");
  const db = new MemoryDatabase();
  const controls = new MemoryWriteControls(db);
  const service = new WriteControlService({ cfg: { sre: ["UAAA", "UBBB"], onCall: [], nonProdClusters: [], freezes: [] }, db, controls, post: async () => {}, log });
  const entry = createSlack(cfg, log, () => ({ handle }) as unknown as Router, undefined, undefined, createCommands(service, log));
  let n = 0;
  const mention = async (user: string, text: string, extra: object = {}) => {
    const ts = `1.${++n}`;
    const event = { type: "app_mention", user, text: `<@UBOT> ${text}`, channel: "COTHER", ts, ...extra };
    await entry.app.processEvent({ body: { type: "event_callback", event_id: `E${n}`, team_id: "T", event }, ack: async () => {} });
    await entry.drain(5000);
  };
  return { posts, reactions, service, handle, mention };
}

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
  });
});
