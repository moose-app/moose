import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { replyDelivery, type DeliveryOptions } from "../src/replies/delivery.js";
import { MARKER_EVENT, slackReplySender, type ReplySlackApi } from "../src/replies/slack.js";
import { KeyTaken, sessionKey } from "../src/store/sessions.js";
import type { NewReply } from "../src/store/replies.js";
import { MemoryDatabase, MemoryReplyOutbox, MemorySessions } from "./doubles/store.js";

const log = { info: () => {}, warn: () => {}, error: () => {} };
const LEASE = 100;
const lapse = () => new Promise((r) => setTimeout(r, LEASE * 2));
const TOKEN = `xoxb-${"1".repeat(12)}-${"a".repeat(24)}`;

const slackError = (code: string, extra: object = {}) => Object.assign(new Error(code), { code, ...extra });
const platform = (error: string) => slackError("slack_webapi_platform_error", { data: { error } });

interface Posted {
  channel: string;
  thread_ts?: string;
  text: string;
  blocks?: unknown[];
  metadata: { event_type: string; event_payload: { key: string } };
  ts: string;
}

/** A Slack that keeps what it is sent. `fail` throws before the post is kept, `lose` after. */
function fakeSlack() {
  const posted: Posted[] = [];
  const slack = {
    posted,
    fail: undefined as Error | undefined,
    lose: undefined as Error | undefined,
    searchFail: undefined as Error | undefined,
    api: {
      chat: {
        postMessage: async (a: Omit<Posted, "ts">) => {
          if (slack.fail) throw slack.fail;
          const ts = `${1000 + posted.length}.000100`;
          posted.push({ ...a, ts });
          if (slack.lose) throw slack.lose;
          return { ts };
        },
        getPermalink: async (a: { message_ts: string }) => ({ permalink: `https://example.slack.com/p${a.message_ts}` }),
      },
      conversations: {
        replies: async (a: { channel: string; ts: string }) => {
          if (slack.searchFail) throw slack.searchFail;
          return { messages: posted.filter((m) => m.channel === a.channel && m.thread_ts === a.ts) };
        },
        history: async (a: { channel: string }) => {
          if (slack.searchFail) throw slack.searchFail;
          return { messages: posted.filter((m) => m.channel === a.channel && !m.thread_ts) };
        },
      },
    } as unknown as ReplySlackApi,
  };
  return slack;
}

async function setup(o: Partial<DeliveryOptions> = {}) {
  const db = new MemoryDatabase();
  const outbox = new MemoryReplyOutbox(db);
  const sessions = new MemorySessions(db);
  const slack = fakeSlack();
  const { sessionId } = await db.transaction((tx) => sessions.resolve(tx, "alert:o:1"));
  const worker = (over: Partial<DeliveryOptions> = {}) =>
    replyDelivery({ db, outbox, sessions, senders: { slack: slackReplySender(slack.api, log) }, holder: "w", log, leaseMs: LEASE, laneGapMs: 0, ...o, ...over });
  const add = (r: Partial<NewReply> = {}) =>
    db.transaction((tx) =>
      outbox.add(tx, { idempotencyKey: randomUUID(), sessionId, target: { kind: "slack", team: "T1", channel: "C1", threadTs: "1.0" }, body: { text: "done" }, ...r }),
    );
  const replies = () => db.transaction((tx) => outbox.list(tx, sessionId));
  return { db, outbox, sessions, sessionId, slack, worker, add, replies };
}

/** An outbox whose receipt write fails, as when the Pod dies right after posting. */
const dies = (outbox: MemoryReplyOutbox): MemoryReplyOutbox =>
  Object.assign(Object.create(outbox) as MemoryReplyOutbox, {
    sent: async () => {
      throw new Error("crash");
    },
  });

describe("reply delivery", () => {
  it("posts with the marker, keeps the receipt and binds the thread to the session", async () => {
    const s = await setup();
    await s.add();
    await s.add({ target: { kind: "slack", team: "T1", channel: "C2" } });
    await s.worker()();
    expect(s.slack.posted.map((m) => m.metadata.event_type)).toEqual([MARKER_EVENT, MARKER_EVENT]);
    const [inThread, topLevel] = await s.replies();
    expect(inThread).toMatchObject({ state: "sent", receipt: { discussionId: "1.0", url: expect.stringContaining("https://") } });
    const ts = topLevel!.receipt!.ts!;
    expect(topLevel!.receipt!.discussionId).toBe(ts);
    for (const key of [sessionKey.slack("T1", "C1", "1.0"), sessionKey.slack("T1", "C2", ts)]) {
      expect(await s.db.transaction((tx) => s.sessions.find(tx, key))).toBe(s.sessionId);
    }
  });

  it("keeps the receipt when the thread is another session's", async () => {
    const s = await setup();
    const key = sessionKey.slack("T1", "C1", "1.0");
    const other = (await s.db.transaction((tx) => s.sessions.resolve(tx, key))).sessionId;
    await s.add();
    await s.worker()();
    expect((await s.replies())[0]!.state).toBe("sent");
    await expect(s.db.transaction((tx) => s.sessions.bind(tx, s.sessionId, key))).rejects.toBeInstanceOf(KeyTaken);
    expect(await s.db.transaction((tx) => s.sessions.find(tx, key))).toBe(other);
  });

  for (const where of ["in a thread", "at the top level"]) {
    it(`does not post again after a crash between the post and the receipt, ${where}`, async () => {
      const s = await setup();
      await s.add(where === "in a thread" ? {} : { target: { kind: "slack", team: "T1", channel: "C1" } });
      await s.worker({ outbox: dies(s.outbox) })();
      expect((await s.replies())[0]!.state).toBe("sending");
      await lapse();
      await s.worker()();
      expect(s.slack.posted).toHaveLength(1);
      expect((await s.replies())[0]).toMatchObject({ state: "sent", receipt: { ts: s.slack.posted[0]!.ts } });
    });
  }

  it("leaves a post that may have arrived to the marker search", async () => {
    const s = await setup();
    await s.add();
    s.slack.lose = slackError("slack_webapi_request_error");
    const run = s.worker();
    await run();
    await run();
    expect(s.slack.posted).toHaveLength(1);
    await lapse();
    s.slack.lose = undefined;
    await run();
    expect(s.slack.posted).toHaveLength(1);
    expect((await s.replies())[0]!.state).toBe("sent");
  });

  it("posts once the search shows the earlier try did not arrive", async () => {
    const s = await setup();
    await s.add();
    s.slack.fail = platform("internal_error");
    await s.worker()();
    s.slack.fail = undefined;
    await lapse();
    await s.worker()();
    expect(s.slack.posted).toHaveLength(1);
    expect((await s.replies())[0]).toMatchObject({ state: "sent", attempts: 2 });
  });

  it("marks the reply unknown, and never sends it, when the search cannot tell", async () => {
    const s = await setup();
    await s.add();
    await s.worker({ outbox: dies(s.outbox) })();
    await lapse();
    s.slack.searchFail = platform("missing_scope");
    await s.worker()();
    s.slack.searchFail = undefined;
    await lapse();
    await s.worker()();
    expect(s.slack.posted).toHaveLength(1);
    expect((await s.replies())[0]).toMatchObject({ state: "unknown", error: expect.stringContaining("missing_scope") });
  });

  it("searches again later after a passing failure", async () => {
    const s = await setup();
    await s.add();
    await s.worker({ outbox: dies(s.outbox) })();
    await lapse();
    s.slack.searchFail = slackError("slack_webapi_request_error");
    await s.worker()();
    expect((await s.replies())[0]!.state).toBe("pending");
    expect(s.slack.posted).toHaveLength(1);
  });

  it("records a decision not to send, and posts nothing", async () => {
    const s = await setup();
    await s.add({ skip: "nothing changed" });
    await s.worker()();
    expect(s.slack.posted).toEqual([]);
    expect(await s.replies()).toMatchObject([{ state: "skipped", skip: "nothing changed" }]);
  });

  it("redacts the text and the blocks' text, and keeps their identifiers", async () => {
    const s = await setup();
    const value = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    await s.add({
      body: {
        text: `token ${TOKEN}`,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: `token ${TOKEN}` } },
          { type: "actions", elements: [{ type: "button", action_id: "undo", value, text: { type: "plain_text", text: "Undo" } }] },
        ],
      },
    });
    await s.worker()();
    const sent = JSON.stringify(s.slack.posted[0]);
    expect(sent).not.toContain(TOKEN);
    expect(sent).toContain(value);
  });

  it("sends blocks Slack rejects as text", async () => {
    const s = await setup();
    await s.add({ body: { text: "done", blocks: [{ type: "bad" }] } });
    const post = s.slack.api.chat.postMessage;
    s.slack.api.chat.postMessage = async (a) => {
      if (a.blocks) throw platform("invalid_blocks");
      return post(a);
    };
    await s.worker()();
    expect(s.slack.posted[0]).not.toHaveProperty("blocks");
    expect((await s.replies())[0]!.state).toBe("sent");
  });

  it("fails a reply Slack refuses, or that names no channel", async () => {
    const s = await setup();
    await s.add();
    await s.add({ target: { kind: "slack" } });
    s.slack.fail = platform("channel_not_found");
    await s.worker()();
    expect((await s.replies()).map((r) => r.state)).toEqual(["failed", "failed"]);
  });

  it("holds a rate limited channel, and only that one", async () => {
    const s = await setup();
    await s.add();
    await s.add();
    await s.add({ target: { kind: "slack", team: "T1", channel: "C2" } });
    const post = s.slack.api.chat.postMessage;
    let limited = 0;
    s.slack.api.chat.postMessage = async (a) => {
      if (a.channel !== "C1") return post(a);
      limited++;
      throw slackError("slack_webapi_rate_limited_error", { retryAfter: 30 });
    };
    const run = s.worker();
    await run();
    await run();
    expect(limited).toBe(1);
    expect((await s.replies()).map((r) => r.state)).toEqual(["pending", "pending", "sent"]);
  });

  it("spaces a channel's posts", async () => {
    const s = await setup();
    await s.add();
    await s.add();
    const at: number[] = [];
    const post = s.slack.api.chat.postMessage;
    s.slack.api.chat.postMessage = async (a) => (at.push(Date.now()), post(a));
    await s.worker({ laneGapMs: 50, leaseMs: 5000 })();
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(45);
  });

  it("keeps a reply of an unknown platform for a version that knows it", async () => {
    const s = await setup();
    await s.add({ target: { kind: "gitlab" } });
    await s.worker()();
    expect((await s.replies())[0]).toMatchObject({ state: "pending", error: "no sender for gitlab" });
  });

  it("puts back what it has not posted when stopping", async () => {
    const s = await setup();
    await s.add();
    await s.worker()(() => true);
    expect(s.slack.posted).toEqual([]);
    await s.worker()();
    expect(s.slack.posted).toHaveLength(1);
  });
});
