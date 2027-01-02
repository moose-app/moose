import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { replyDelivery, startDelivery, type DeliveryOptions } from "../src/replies/delivery.js";
import { MARKER_EVENT, slackReplySender, type ReplySlackApi } from "../src/replies/slack.js";
import { inboxRun } from "../src/inbox/context.js";
import { cause, flow, inFlow } from "../src/sessions/cause.js";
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
interface Query {
  channel: string;
  ts?: string;
  oldest: string;
  limit: number;
  cursor?: string;
  include_all_metadata?: boolean;
}

/** A Slack that keeps what it is sent, and searches as Slack does. `fail` throws before the post is kept, `lose` after. */
function fakeSlack() {
  const posted: Posted[] = [];
  const page = (q: Query, inPlace: (m: Posted) => boolean) => {
    if (slack.searchFail) throw slack.searchFail;
    slack.searches++;
    const all = posted.filter((m) => m.channel === q.channel && inPlace(m) && Number(m.ts) >= Number(q.oldest));
    const from = Number(q.cursor ?? 0);
    const size = Math.min(q.limit, slack.pageSize);
    return {
      messages: all.slice(from, from + size).map(({ metadata, ...m }) => (q.include_all_metadata ? { ...m, metadata } : m)),
      response_metadata: { next_cursor: from + size < all.length ? String(from + size) : "" },
    };
  };
  const slack = {
    posted,
    pageSize: 200,
    searches: 0,
    fail: undefined as Error | undefined,
    lose: undefined as Error | undefined,
    searchFail: undefined as Error | undefined,
    /** Another's message, in the thread the tests reply in. */
    chatter: () => posted.push({ channel: "C1", thread_ts: "1.0", text: "hm", metadata: { event_type: "other", event_payload: { key: "" } }, ts: `${Date.now() / 1000}` }),
    api: {
      chat: {
        postMessage: async (a: Omit<Posted, "ts">) => {
          if (slack.fail) throw slack.fail;
          const ts = (Date.now() / 1000 + posted.length / 1e6).toFixed(6);
          posted.push({ ...a, ts });
          if (slack.lose) throw slack.lose;
          return { ts };
        },
        getPermalink: async (a: { message_ts: string }) => ({ permalink: `https://example.slack.com/p${a.message_ts}` }),
      },
      conversations: {
        replies: async (q: Query) => page(q, (m) => m.thread_ts === q.ts),
        history: async (q: Query) => page(q, (m) => !m.thread_ts),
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
  const options = (over: Partial<DeliveryOptions> = {}): DeliveryOptions => ({
    db,
    outbox,
    sessions,
    senders: { slack: slackReplySender(slack.api, log) },
    holder: "w",
    log,
    leaseMs: LEASE,
    laneGapMs: 0,
    ...o,
    ...over,
  });
  /** A worker's `run` is one claim, delivered. */
  const worker = (over: Partial<DeliveryOptions> = {}) => {
    const delivery = replyDelivery(options(over));
    return async (stopped?: () => boolean) => void (await (await delivery.tick(stopped)).done);
  };
  const add = (r: Partial<NewReply> = {}) =>
    db.transaction((tx) => outbox.add(tx, { idempotencyKey: randomUUID(), sessionId, target: { kind: "slack", team: "T1", channel: "C1", threadTs: "1.0" }, body: { text: "done" }, ...r }));
  const replies = () => db.transaction((tx) => outbox.list(tx, sessionId));
  return { db, outbox, sessions, sessionId, slack, options, worker, add, replies };
}

/** An outbox whose receipt write fails, as when the Pod dies right after posting. */
const dies = (outbox: MemoryReplyOutbox): MemoryReplyOutbox =>
  Object.assign(Object.create(outbox) as MemoryReplyOutbox, {
    sent: async () => {
      throw new Error("crash");
    },
  });

describe("reply delivery", () => {
  it("changes nothing of a rendered message's links, marks and cut words, and redacts the rest", async () => {
    const posted: unknown[] = [];
    const api = { chat: { postMessage: async (m: unknown) => (posted.push(m), { ts: "1.2" }), getPermalink: async () => ({}) } } as unknown as ReplySlackApi;
    const kept = [
      "<https://example.com/a|[1] for secret: app-tls>",
      "secret: <https://example.com/a|[1]>",
      "(token=[REDACTED])",
      "password=[REDACTED]<https://example.com/a|[1]>",
      "password=[REDAC…",
      "password=abcde…",
      "secret: [1][2]",
    ];
    const text = [...kept, TOKEN].join("\n");
    const body = { text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }], keepLinks: true, rendered: true };
    await slackReplySender(api, { warn: vi.fn() }).send({ target: { team: "T1", channel: "C1" }, body, idempotencyKey: "k" } as never);
    const clean = [...kept, "[REDACTED]"].join("\n");
    expect(posted[0]).toMatchObject({ text: clean, blocks: [{ text: { text: clean } }] });
  });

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
    s.slack.searchFail = platform("channel_not_found");
    await s.worker()();
    s.slack.searchFail = undefined;
    await lapse();
    await s.worker()();
    expect(s.slack.posted).toHaveLength(1);
    expect((await s.replies())[0]).toMatchObject({ state: "unknown", error: expect.stringContaining("channel_not_found") });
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
    const run = s.worker();
    await run();
    await run();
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
    expect((await s.replies()).map((r) => [r.state, r.attempts])).toEqual([
      ["pending", 0],
      ["pending", 0],
      ["sent", 1],
    ]);
  });

  it("spaces a channel's posts", async () => {
    const s = await setup();
    await s.add();
    await s.add();
    const at: number[] = [];
    const post = s.slack.api.chat.postMessage;
    s.slack.api.chat.postMessage = async (a) => (at.push(Date.now()), post(a));
    const running = startDelivery(s.options({ laneGapMs: 50, laneBurst: 1, leaseMs: 5000 }));
    await vi.waitFor(() => expect(at).toHaveLength(2), { interval: 10 });
    await running.stop(1000);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(45);
  });

  /** `n` replies to C1, each in its own thread, and when each was posted. */
  async function burstOf(n: number, over: Partial<DeliveryOptions> = {}) {
    const s = await setup({ leaseMs: 5000, ...over });
    for (let i = 0; i < n; i++) await s.add({ target: { kind: "slack", team: "T1", channel: "C1", threadTs: `${i}.0` } });
    const at: number[] = [];
    const post = s.slack.api.chat.postMessage;
    s.slack.api.chat.postMessage = async (a) => (at.push(Date.now()), post(a));
    return { ...s, at };
  }

  it("sends a channel's burst at once, then holds the sustained rate", async () => {
    const s = await burstOf(14, { laneGapMs: 100 });
    const start = Date.now();
    const running = startDelivery(s.options());
    await vi.waitFor(() => expect(s.at).toHaveLength(14), { timeout: 3000, interval: 10 });
    await running.stop(1000);
    expect(s.at[9]! - start).toBeLessThan(90);
    // The 11th to 14th, one per gap. A timer may fire a shade early.
    for (let i = 10; i < 14; i++) expect(s.at[i]! - start).toBeGreaterThanOrEqual((i - 9) * 100 - 5);
    expect(s.at[13]! - start).toBeLessThan(900);
  });

  it("stops a channel on a 429, and resumes without a burst", async () => {
    const s = await burstOf(6, { laneGapMs: 100, laneBurst: 2 });
    const post = s.slack.api.chat.postMessage;
    let tries = 0;
    let limitedAt = 0;
    s.slack.api.chat.postMessage = async (a) => {
      if (++tries !== 3) return post(a);
      limitedAt = Date.now();
      throw slackError("slack_webapi_rate_limited_error", { retryAfter: 0.5 });
    };
    const running = startDelivery(s.options());
    await vi.waitFor(() => expect(s.at).toHaveLength(6), { timeout: 3000, interval: 10 });
    await running.stop(1000);
    const after = s.at.slice(2);
    // One when the hold ends, then one per gap from there.
    for (let i = 0; i < 4; i++) expect(after[i]! - limitedAt).toBeGreaterThanOrEqual(495 + i * 100);
  });

  it("claims only what the channel can post now", async () => {
    const s = await burstOf(5, { laneGapMs: 10_000, laneBurst: 2 });
    const delivery = replyDelivery(s.options());
    await (
      await delivery.tick()
    ).done;
    await delivery.tick();
    // None is leased to wait: after a Pod dies, a leased reply is searched for.
    expect((await s.replies()).map((r) => [r.state, r.attempts])).toEqual([
      ["sent", 1],
      ["sent", 1],
      ["pending", 0],
      ["pending", 0],
      ["pending", 0],
    ]);
  });

  it("leaves a held channel's backlog alone", async () => {
    const s = await burstOf(30);
    s.slack.api.chat.postMessage = async () => {
      throw slackError("slack_webapi_rate_limited_error", { retryAfter: 30 });
    };
    const release = vi.spyOn(s.outbox, "release");
    const running = startDelivery(s.options());
    await new Promise((r) => setTimeout(r, 200));
    await running.stop(1000);
    expect(release).toHaveBeenCalledTimes(10);
  });

  it("posts to a quiet channel at once while five others are backed up", async () => {
    const s = await setup({ leaseMs: 5000, laneGapMs: 1000 });
    const to = (channel: string, threadTs: string) => s.add({ target: { kind: "slack", team: "T1", channel, threadTs } });
    for (let c = 1; c <= 5; c++) for (let i = 0; i < 30; i++) await to(`C${c}`, `${i}.0`);
    const running = startDelivery(s.options());
    await vi.waitFor(() => expect(s.slack.posted).toHaveLength(50), { interval: 10 });
    await to("C6", "1.0");
    running.wake();
    await vi.waitFor(() => expect(s.slack.posted.map((m) => m.channel)).toContain("C6"), { timeout: 500, interval: 10 });
    await running.stop(1000);
  });

  it("posts a reply, and logs its failure, in the reply's flow, not in that of what woke it", async () => {
    const s = await setup({ leaseMs: 5000 });
    const flowId = randomUUID();
    await inFlow({ flowId }, () => s.add());
    const lines: unknown[] = [];
    const seen: unknown[] = [];
    const post = s.slack.api.chat.postMessage;
    s.slack.api.chat.postMessage = (a) => (seen.push(flow.getStore()), post(a));
    s.slack.fail = platform("channel_not_found");
    const running = startDelivery({ ...s.options(), log: { ...log, error: (_: unknown, msg: string) => void lines.push([msg, flow.getStore()]) } as never });
    inFlow({ flowId: randomUUID() }, () => running.wake());
    await vi.waitFor(() => expect(lines).toEqual([["reply not sent", flowId]]));
    expect(seen).toEqual([flowId]);
    await running.stop(1000);
  });

  it("delivers for nobody who woke it: a stop or a lost lease of theirs is not the reply's", async () => {
    const s = await setup({ leaseMs: 5000 });
    await s.add();
    const seen: unknown[] = [];
    const post = s.slack.api.chat.postMessage;
    s.slack.api.chat.postMessage = (a) => (seen.push([cause.getStore(), inboxRun.getStore()]), post(a));
    const running = startDelivery(s.options());
    inboxRun.run({} as never, () => cause.run({ keys: ["k"], at: new Date().toISOString() }, () => running.wake()));
    await vi.waitFor(() => expect(seen).toEqual([[undefined, undefined]]));
    await running.stop(1000);
  });

  it("asks for no wake-up while every slot is taken", async () => {
    const s = await setup({ leaseMs: 5000, laneGapMs: 1000, laneBurst: 1 });
    for (let c = 0; c < 60; c++) await s.add({ target: { kind: "slack", team: "T1", channel: `C${c}`, threadTs: "1.0" } });
    s.slack.api.chat.postMessage = () => new Promise(() => {});
    const delivery = replyDelivery(s.options());
    await delivery.tick();
    expect(delivery.nextToken()).toBeDefined();
    // A time left standing would pass, and fire again and again.
    await delivery.tick();
    expect(delivery.nextToken()).toBeUndefined();
  });

  /** A database whose next transaction, once `hold` is called, commits and returns only after `open`. */
  function gated(db: MemoryDatabase) {
    let gate: Promise<void> | undefined;
    let open!: () => void;
    let committed!: () => void;
    let held: Promise<void> = Promise.resolve();
    return {
      db: {
        transaction: async <T>(fn: Parameters<MemoryDatabase["transaction"]>[0]) => {
          const wait = gate;
          gate = undefined;
          const result = (await db.transaction(fn)) as T;
          if (wait) {
            committed();
            await wait;
          }
          return result;
        },
      } as DeliveryOptions["db"],
      hold() {
        gate = new Promise((r) => (open = r));
        held = new Promise((r) => (committed = r));
        return held;
      },
      open: () => open(),
    };
  }
  /** `postMessage` that answers when told to, then as `post` does. */
  function slowPost(s: Awaited<ReturnType<typeof setup>>) {
    const post = s.slack.api.chat.postMessage;
    let refuse!: (err: Error) => void;
    const answer = new Promise<never>((_, reject) => (refuse = reject));
    s.slack.api.chat.postMessage = async () => {
      s.slack.api.chat.postMessage = post;
      return answer;
    };
    return (retryAfter: number) => refuse(slackError("slack_webapi_rate_limited_error", { retryAfter }));
  }

  it("holds a channel whose 429 comes after its bucket has refilled", async () => {
    const s = await setup({ leaseMs: 5000, laneGapMs: 20 });
    const to = (threadTs: string) => s.add({ target: { kind: "slack", team: "T1", channel: "C1", threadTs } });
    await to("1.0");
    const limit = slowPost(s);
    const delivery = replyDelivery(s.options());
    const first = await delivery.tick();
    await new Promise((r) => setTimeout(r, 50));
    await (
      await delivery.tick()
    ).done;
    limit(30);
    await first.done;
    await to("2.0");
    await (
      await delivery.tick()
    ).done;
    expect(s.slack.posted).toEqual([]);
    expect((await s.replies()).map((r) => [r.state, r.attempts])).toEqual([
      ["pending", 0],
      ["pending", 0],
    ]);
  });

  it("posts once when a hold ends, whatever a claim was taking as it began", async () => {
    const s = await setup({ leaseMs: 5000, laneGapMs: 10_000, laneBurst: 3 });
    const to = (threadTs: string) => s.add({ target: { kind: "slack", team: "T1", channel: "C1", threadTs } });
    await to("1.0");
    const limit = slowPost(s);
    const g = gated(s.db);
    const delivery = replyDelivery(s.options({ db: g.db }));
    const first = await delivery.tick();
    await to("2.0");
    await to("3.0");
    const held = g.hold();
    const second = delivery.tick();
    await held;
    limit(0.2);
    await first.done;
    g.open();
    await (
      await second
    ).done;
    await new Promise((r) => setTimeout(r, 250));
    await (
      await delivery.tick()
    ).done;
    expect(s.slack.posted).toHaveLength(1);
  });

  it("does not post a reply another worker took between its claim and its post", async () => {
    const s = await setup();
    await s.add();
    const g = gated(s.db);
    const held = g.hold();
    const stalled = replyDelivery(s.options({ db: g.db })).tick();
    await held;
    await lapse();
    await s.worker()();
    g.open();
    await (
      await stalled
    ).done;
    expect(s.slack.posted).toHaveLength(1);
  });

  it("is not stopped while a claim is still coming back", async () => {
    const s = await setup({ leaseMs: 5000 });
    await s.add();
    const g = gated(s.db);
    const held = g.hold();
    const running = startDelivery(s.options({ db: g.db }));
    // The first poll is still to come.
    running.wake();
    await held;
    let stopped = false;
    const stop = running.stop(1000).then((clean) => ((stopped = true), clean));
    await new Promise((r) => setTimeout(r, 50));
    expect(stopped).toBe(false);
    g.open();
    expect(await stop).toBe(true);
    expect((await s.replies())[0]).toMatchObject({ state: "pending", attempts: 0 });
  });

  it("posts a thread's replies one at a time, in order", async () => {
    const s = await setup({ leaseMs: 5000 });
    for (const text of ["1", "2", "3"]) await s.add({ body: { text } });
    const post = s.slack.api.chat.postMessage;
    let posting = 0;
    let most = 0;
    s.slack.api.chat.postMessage = async (a) => {
      most = Math.max(most, ++posting);
      await new Promise((r) => setTimeout(r, 10));
      posting--;
      return post(a);
    };
    const running = startDelivery(s.options());
    await vi.waitFor(() => expect(s.slack.posted).toHaveLength(3), { interval: 10 });
    await running.stop(1000);
    expect(s.slack.posted.map((m) => m.text)).toEqual(["1", "2", "3"]);
    expect(most).toBe(1);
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

  it("never gives up on a reply for claims that posted nothing", async () => {
    const s = await setup();
    await s.add();
    await s.add();
    const post = s.slack.api.chat.postMessage;
    s.slack.api.chat.postMessage = async () => {
      throw slackError("slack_webapi_rate_limited_error", { retryAfter: 0.001 });
    };
    const run = s.worker();
    for (let i = 0; i < 60; i++) {
      await run();
      await new Promise((r) => setTimeout(r, 2));
    }
    for (let i = 0; i < 30; i++) await run(() => true);
    expect((await s.replies()).map((r) => [r.state, r.attempts])).toEqual([
      ["pending", 0],
      ["pending", 0],
    ]);
    s.slack.api.chat.postMessage = post;
    await new Promise((r) => setTimeout(r, 5));
    await run();
    await run();
    expect(s.slack.posted).toHaveLength(2);
  });

  for (const error of ["team_added_to_org", "invalid_auth", "token_revoked"]) {
    it(`tries again after ${error}`, async () => {
      const s = await setup();
      await s.add();
      s.slack.fail = platform(error);
      await s.worker()();
      expect((await s.replies())[0]).toMatchObject({ state: "pending", error: expect.stringContaining(error) });
    });
  }

  for (const error of ["rate_limited", "message_limit_exceeded"]) {
    it(`takes ${error} for a rate limit`, async () => {
      const s = await setup();
      await s.add();
      s.slack.fail = platform(error);
      await s.worker()();
      expect((await s.replies())[0]).toMatchObject({ state: "pending", attempts: 0 });
    });
  }

  it("fails after the last attempt at a passing error", async () => {
    const s = await setup();
    await s.add();
    s.slack.fail = platform("invalid_auth");
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now });
    try {
      const run = s.worker();
      for (let i = 1; i <= 21; i++) {
        vi.setSystemTime(now + i * 3_600_000);
        await run();
      }
    } finally {
      vi.useRealTimers();
    }
    expect((await s.replies())[0]).toMatchObject({ state: "failed", attempts: 20 });
  });

  it("delivers to other channels while one is slow or backed up", async () => {
    const s = await setup();
    for (let i = 0; i < 30; i++) await s.add();
    await s.add({ target: { kind: "slack", team: "T1", channel: "C2" } });
    const post = s.slack.api.chat.postMessage;
    let release!: () => void;
    const stuck = new Promise<void>((r) => (release = r));
    s.slack.api.chat.postMessage = async (a) => (a.channel === "C1" && (await stuck), post(a));
    const delivery = replyDelivery(s.options({ leaseMs: 5000 }));
    const first = await delivery.tick();
    await vi.waitFor(() => expect(s.slack.posted.map((m) => m.channel)).toEqual(["C2"]));
    await s.add({ target: { kind: "slack", team: "T1", channel: "C3" } });
    await (
      await delivery.tick()
    ).done;
    expect(s.slack.posted.map((m) => m.channel)).toEqual(["C2", "C3"]);
    release();
    await first.done;
  });

  it("leaves a reply never claimed unmarked when a Pod dies", async () => {
    const s = await setup();
    await s.add();
    await s.add();
    await s.worker({ outbox: dies(s.outbox) })();
    await lapse();
    s.slack.searchFail = platform("channel_not_found");
    const run = s.worker();
    await run();
    await run();
    expect((await s.replies()).map((r) => r.state)).toEqual(["unknown", "sent"]);
  });

  it("sends a card Slack finds too long as text", async () => {
    const s = await setup();
    await s.add({ body: { text: "done", blocks: [{ type: "section" }] } });
    const post = s.slack.api.chat.postMessage;
    s.slack.api.chat.postMessage = async (a) => {
      if (a.blocks) throw platform("msg_too_long");
      return post(a);
    };
    await s.worker()();
    expect((await s.replies())[0]!.state).toBe("sent");
  });

  it("finds the marker on a later page", async () => {
    const s = await setup();
    s.slack.pageSize = 2;
    for (let i = 0; i < 3; i++) s.slack.chatter();
    await s.add();
    await s.worker({ outbox: dies(s.outbox) })();
    await lapse();
    await s.worker()();
    expect(s.slack.searches).toBe(2);
    expect(s.slack.posted).toHaveLength(4);
    expect((await s.replies())[0]!.state).toBe("sent");
  });

  it("does not post when there is too much to search", async () => {
    const s = await setup();
    s.slack.pageSize = 1;
    for (let i = 0; i < 25; i++) s.slack.chatter();
    await s.add();
    await s.worker({ outbox: dies(s.outbox) })();
    await lapse();
    await s.worker()();
    expect(s.slack.posted).toHaveLength(26);
    expect((await s.replies())[0]!.state).toBe("unknown");
  });

  it("ends a search between pages when stopping", async () => {
    const s = await setup();
    s.slack.pageSize = 1;
    for (let i = 0; i < 3; i++) s.slack.chatter();
    await s.add();
    await s.worker({ outbox: dies(s.outbox) })();
    await lapse();
    await s.worker()(() => s.slack.searches > 0);
    expect(s.slack.searches).toBe(1);
    expect((await s.replies())[0]).toMatchObject({ state: "pending", attempts: 1 });
  });

  it("leaves a reply that has no token yet to another worker", async () => {
    const s = await setup();
    await s.add();
    await s.add();
    const slow = s.worker({ laneGapMs: 400, laneBurst: 1 });
    await slow();
    const waiting = slow();
    await lapse();
    await s.worker()();
    await waiting;
    expect(s.slack.posted).toHaveLength(2);
  });

  it("stops within its timeout while a post hangs", async () => {
    const s = await setup();
    await s.add();
    let posting = false;
    s.slack.api.chat.postMessage = () => ((posting = true), new Promise(() => {}));
    const running = startDelivery(s.options());
    await vi.waitFor(() => expect(posting).toBe(true));
    expect(await running.stop(50)).toBe(false);
  });

  it("binds again after a passing failure", async () => {
    const s = await setup();
    await s.add();
    let fails = 1;
    const sessions = { bind: async (...a: Parameters<typeof s.sessions.bind>) => (fails-- > 0 ? Promise.reject(new Error("unavailable")) : s.sessions.bind(...a)) };
    await s.worker({ sessions })();
    expect((await s.replies())[0]!.state).toBe("sending");
    await lapse();
    await s.worker({ sessions })();
    expect(s.slack.posted).toHaveLength(1);
    expect((await s.replies())[0]!.state).toBe("sent");
    expect(await s.db.transaction((tx) => s.sessions.find(tx, sessionKey.slack("T1", "C1", "1.0")))).toBe(s.sessionId);
  });

  it("keeps the receipt in the end when binding always fails", async () => {
    const s = await setup();
    await s.add();
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now });
    try {
      const run = s.worker({ sessions: { bind: async () => Promise.reject(new Error("unknown session")) } });
      for (let i = 1; i <= 20; i++) {
        vi.setSystemTime(now + i * 1000);
        await run();
      }
    } finally {
      vi.useRealTimers();
    }
    expect(s.slack.posted).toHaveLength(1);
    expect((await s.replies())[0]).toMatchObject({ state: "sent", attempts: 20 });
  });

  it("lets a channel's later replies past one whose post keeps ending unsure", async () => {
    const s = await setup();
    await s.add({ body: { text: "poison" } });
    await s.add();
    const post = s.slack.api.chat.postMessage;
    s.slack.api.chat.postMessage = async (a) => {
      if (a.text === "poison") throw platform("internal_error");
      return post(a);
    };
    await s.worker()();
    await lapse();
    await s.worker()();
    expect(s.slack.posted.map((m) => m.text)).toEqual(["done"]);
  });

  for (const [where, state] of [
    ["post", "failed"],
    ["marker search", "unknown"],
  ] as const) {
    it(`logs a rate limit of the ${where}, and ends a day-old reply as ${state}`, async () => {
      const warn = vi.fn();
      const s = await setup({ log: { ...log, warn } });
      await s.add();
      const limited = slackError("slack_webapi_rate_limited_error", { retryAfter: 1 });
      if (where === "post") s.slack.fail = limited;
      else {
        await s.worker({ outbox: dies(s.outbox) })();
        await lapse();
        s.slack.searchFail = limited;
      }
      await s.worker()();
      expect((await s.replies())[0]!.state).toBe("pending");
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ retryAfterMs: 1000 }), "reply rate limited");
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 3_600_000 });
      try {
        await s.worker()();
      } finally {
        vi.useRealTimers();
      }
      expect((await s.replies())[0]!.state).toBe(state);
    });
  }
});
