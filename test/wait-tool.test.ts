import { afterEach, describe, expect, it, vi } from "vitest";
import { mayRepeat, waitOf, type RunPart } from "../src/agent/parts.js";
import { slackReplySender } from "../src/replies/slack.js";
import { createCancelButton, type CancelOptions } from "../src/sessions/cancel.js";
import { Waiting } from "../src/sessions/cause.js";
import { SessionsChanged } from "../src/sessions/pg.js";
import { waitingNotice } from "../src/sessions/waiting.js";
import type { Json } from "../src/store/index.js";
import type { Timer } from "../src/store/timers.js";
import { MIN_TIMER_MS } from "../src/timers/index.js";
import { RUN_TIMER, WAIT_TOOL, waitTool } from "../src/timers/tool.js";
import { MemoryDatabase, MemoryTimers } from "./doubles/store.js";

const NOW = new Date("2027-01-01T00:00:00.000Z");
const MINUTE = 60_000;
const at = (minutes: number, from = NOW) => new Date(from.getTime() + minutes * MINUTE).toISOString();

afterEach(() => {
  vi.useRealTimers();
});

describe("the tool `wait`", () => {
  function setup(part: Partial<Pick<RunPart, "earlier" | "runCall" | "waitUntil">> = {}) {
    const db = new MemoryDatabase();
    const timers = new MemoryTimers(db);
    const tool = waitTool({ db, timers }, { runCall: (id) => id, waitUntil: new Date(NOW.getTime() + 60 * MINUTE), ...part });
    return { db, timers, tool };
  }
  const waits = (minutes: number, over: Partial<Pick<RunPart, "earlier" | "runCall" | "waitUntil">> = {}) => Array.from({ length: minutes }, (_, i) => ({ name: WAIT_TOOL, args: { minutes: 5 }, isError: false, kept: undefined, i }));
  const pending = (s: ReturnType<typeof setup>) => s.db.transaction((tx) => s.timers.pending(tx));

  it("names itself, may be called again, and takes minutes of at least the shortest timer", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const { tool } = setup();
    expect(tool.name).toBe("wait");
    expect(tool.label).toBe("Wait");
    expect(mayRepeat(tool, { minutes: 5 })).toBe(true);
    const schema: { properties: { minutes: { minimum: number } } } = tool.parameters;
    expect(schema.properties.minutes.minimum).toBe(MIN_TIMER_MS / MINUTE);
  });

  it("schedules one timer for the run's call and waits for it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const s = setup();
    const result = await s.tool.execute("c1", { minutes: 10 });
    const w = waitOf(result);
    expect(w).toEqual({ kind: "timer", id: expect.any(String), at: "2027-01-01T00:10:00.000Z" });
    const timer = await s.db.transaction((tx) => s.timers.find(tx, "run:c1"));
    expect(timer).toMatchObject({ id: w!.id, key: "run:c1", sessionId: "run:c1", purpose: RUN_TIMER, data: {}, state: "pending" });
    expect(timer!.dueAt.toISOString()).toBe("2027-01-01T00:10:00.000Z");
    expect(await pending(s)).toHaveLength(1);
  });

  it("makes the same call again with the same timer, also when the run could not make another wait", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const s = setup();
    const first = await s.tool.execute("c1", { minutes: 10 });
    const again = await s.tool.execute("c1", { minutes: 10 });
    expect(waitOf(again)).toEqual(waitOf(first));
    expect(await pending(s)).toHaveLength(1);
    // Eight waits are made and the run has no time left for one; the call it already made still waits for its timer.
    const full = waitTool({ db: s.db, timers: s.timers }, { earlier: waits(8), runCall: (id) => id, waitUntil: new Date(NOW.getTime() + 30 * MINUTE) });
    expect(waitOf(await full.execute("c1", { minutes: 10 }))).toEqual(waitOf(first));
    expect(await pending(s)).toHaveLength(1);
  });

  it("refuses a run that cannot wait, or that made its eight waits", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const cannot = "You cannot wait in this run. Answer with what you have.";
    const none = setup({ runCall: () => undefined });
    expect(await none.tool.execute("c1", { minutes: 10 })).toEqual({ content: [{ type: "text", text: cannot }], details: undefined, isError: true });
    const noUntil = setup({ waitUntil: undefined });
    expect(await noUntil.tool.execute("c1", { minutes: 10 })).toMatchObject({ isError: true, content: [{ type: "text", text: cannot }] });
    expect(await pending(none)).toEqual([]);
    expect(await pending(noUntil)).toEqual([]);

    const eight = setup({ earlier: waits(8) });
    expect(await eight.tool.execute("c1", { minutes: 10 })).toEqual({ content: [{ type: "text", text: "You cannot wait again in this run. Answer with what you have." }], details: undefined, isError: true });
    expect(await pending(eight)).toEqual([]);
    // A failed wait and the calls of other tools do not count.
    const notWaits = [...waits(8).map((c) => ({ ...c, isError: true })), ...Array.from({ length: 5 }, () => ({ name: "read", args: {}, isError: false }))];
    expect(waitOf(await setup({ earlier: notWaits }).tool.execute("c1", { minutes: 10 }))).toMatchObject({ kind: "timer" });
    const seven = setup({ earlier: waits(7) });
    expect(waitOf(await seven.tool.execute("c1", { minutes: 10 }))).toMatchObject({ kind: "timer" });
    // One made before counts once it is over, though it had no result yet; and those of one answer.
    const open = setup({ earlier: waits(7) });
    await open.tool.execute("c1", { minutes: 10 });
    const next = waitTool({ db: open.db, timers: open.timers }, { earlier: waits(7), runCall: (id) => id, waitUntil: new Date(NOW.getTime() + 60 * MINUTE) });
    await next.execute("c1", { minutes: 10 });
    expect(await next.execute("c2", { minutes: 10 })).toMatchObject({ isError: true });
    expect(await seven.tool.execute("c2", { minutes: 10 })).toMatchObject({ isError: true });
    expect(await pending(seven)).toHaveLength(1);
  });

  it("keeps half an hour for the answer and says how long the run may wait", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const again = "You cannot wait again in this run. Answer with what you have.";
    for (const left of [30, 34]) {
      const s = setup({ waitUntil: new Date(NOW.getTime() + left * MINUTE) });
      expect(await s.tool.execute("c1", { minutes: 5 }), `${left} minutes left`).toEqual({ content: [{ type: "text", text: again }], details: undefined, isError: true });
      expect(await pending(s)).toEqual([]);
    }
    // 5 minutes left to wait at most with 35 minutes to the run's end: 5 fits, 6 does not.
    const five = setup({ waitUntil: new Date(NOW.getTime() + 35 * MINUTE) });
    expect(await five.tool.execute("c6", { minutes: 6 })).toEqual({ content: [{ type: "text", text: "At most 5 minutes: this run ends by then." }], details: undefined, isError: true });
    expect(waitOf(await five.tool.execute("c5", { minutes: 5 }))).toMatchObject({ kind: "timer", at: "2027-01-01T00:05:00.000Z" });
    const ten = setup({ waitUntil: new Date(NOW.getTime() + 40 * MINUTE) });
    expect(await ten.tool.execute("c11", { minutes: 11 })).toEqual({ content: [{ type: "text", text: "At most 10 minutes: this run ends by then." }], details: undefined, isError: true });
    expect(waitOf(await ten.tool.execute("c10", { minutes: 10 }))).toMatchObject({ kind: "timer" });
    const hour = setup({ waitUntil: new Date(NOW.getTime() + 60 * MINUTE) });
    expect(await hour.tool.execute("c31", { minutes: 31 })).toEqual({ content: [{ type: "text", text: "At most 30 minutes: this run ends by then." }], details: undefined, isError: true });
    expect(waitOf(await hour.tool.execute("c30", { minutes: 30 }))).toMatchObject({ kind: "timer" });
  });

  it("tells the model when the wait is over, whatever ended the timer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const s = setup();
    const w = waitOf(await s.tool.execute("c1", { minutes: 10 }))!;
    await s.db.transaction((tx) => s.timers.cancel(tx, w.id));
    const after = await s.tool.execute("c1", { minutes: 10 });
    expect(waitOf(after)).toBeUndefined();
    expect(after).toEqual({ content: [{ type: "text", text: "The wait is over: it is 2027-01-01T00:00:00.000Z now. What you read before it may have changed." }], details: undefined });
    // A timer that fired.
    const t = setup();
    waitOf(await t.tool.execute("c2", { minutes: 10 }));
    vi.setSystemTime(new Date(NOW.getTime() + 11 * MINUTE));
    const fired: Timer[] = await t.db.transaction((tx) => t.timers.fire(tx, 10));
    expect(fired.map((x) => x.state)).toEqual(["fired"]);
    expect(await t.tool.execute("c2", { minutes: 10 })).toEqual({
      content: [{ type: "text", text: "The wait is over: it is 2027-01-01T00:11:00.000Z now. What you read before it may have changed." }],
      details: undefined,
    });
  });
});

describe("what the thread is told of a run that waits", () => {
  const until = new Date("2027-01-01T12:00:00.000Z");
  const UNTIL = "<!date^1798804800^{date_short_pretty} {time}|2027-01-01 12:00 UTC>";
  const T1 = "<!date^1798765200^{date_short_pretty} {time}|2027-01-01 01:00 UTC>";
  const T2 = "<!date^1798763400^{date_short_pretty} {time}|2027-01-01 00:30 UTC>";
  const T3 = "<!date^1798764300^{date_short_pretty} {time}|2027-01-01 00:45 UTC>";
  const button = (action: string, run: string, lang: string, text: string) => ({ type: "button", action_id: action, value: `${run}|${lang}`, text: { type: "plain_text", text } });

  it("says what it waits for, in the language of the request, with a Cancel button", () => {
    const en = waitingNotice(new Waiting("r1", [{ kind: "timer", id: "t1", at: "2027-01-01T01:00:00.000Z" }], [], until), "why is it slow?", "ops:cancel");
    const text = `Waiting for: ${T1}. Then I go on here by myself, until ${UNTIL} at the latest.`;
    expect(en).toEqual({
      text,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text } },
        { type: "actions", elements: [button("ops:cancel", "r1", "en", "Cancel")] },
      ],
    });
    const zhText = `正在等待：${T1}。之后我会在这里自动继续，最晚到 ${UNTIL}。`;
    expect(waitingNotice(new Waiting("r1", [{ kind: "timer", id: "t1", at: "2027-01-01T01:00:00.000Z" }], [], until), "为什么变慢了？", "ops:cancel")).toEqual({
      text: zhText,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: zhText } },
        { type: "actions", elements: [button("ops:cancel", "r1", "zh", "取消")] },
      ],
    });
  });

  it("names the latest timer, an action and a coding job", () => {
    const waits = [
      { kind: "action" as const, id: "a1" },
      { kind: "timer" as const, id: "t1", at: "2027-01-01T00:30:00.000Z" },
      { kind: "job" as const, id: "j1" },
      { kind: "timer" as const, id: "t2", at: "2027-01-01T00:45:00.000Z" },
    ];
    const en = waitingNotice(new Waiting("r1", waits, [], until), "what now?", "ops:cancel");
    expect(en!.text).toBe(`Waiting for: ${T3}, action \`a1\`, coding job \`j1\`. Then I go on here by myself, until ${UNTIL} at the latest.`);
    // The earliest timer alone is not named.
    expect(en!.text).not.toContain(T2);
    const zh = waitingNotice(new Waiting("r1", waits, [], until), "现在怎样了？", "ops:cancel");
    expect(zh!.text).toBe(`正在等待：${T3}、操作 \`a1\`、代码任务 \`j1\`。之后我会在这里自动继续，最晚到 ${UNTIL}。`);
  });

  it("says what is missing instead, naming at most five", () => {
    const en = waitingNotice(new Waiting("r1", [{ kind: "action", id: "a1" }], ["o2", "jira"], until), "why?", "ops:cancel");
    const text = `I can't go on yet: \`o2\`, \`jira\` are missing here. I look again every few minutes, until ${UNTIL} at the latest.`;
    expect(en!.text).toBe(text);
    expect(en!.text).not.toContain("action");
    const zh = waitingNotice(new Waiting("r1", [{ kind: "action", id: "a1" }], ["o2", "jira"], until), "为什么？", "ops:cancel");
    expect(zh!.text).toBe(`暂时无法继续：这里缺少 \`o2\`, \`jira\`。我每隔几分钟会再检查一次，最晚到 ${UNTIL}。`);
    const many = waitingNotice(new Waiting("r1", [], ["o2", "jira", "gitlab", "github", "slack", "k8s"], until), "why?", "ops:cancel");
    expect(many!.text).toContain("I can't go on yet: `o2`, `jira`, `gitlab`, `github`, `slack`, … are missing here.");
    expect(many!.text).not.toContain("k8s");
  });

  it("says nothing when there is nothing to say or it was said already", () => {
    expect(waitingNotice(new Waiting("r1", [], [], until), "why?", "ops:cancel")).toBeUndefined();
    expect(waitingNotice(new Waiting("r1", [{ kind: "timer", id: "t1", at: "2027-01-01T01:00:00.000Z" }], [], until, true), "why?", "ops:cancel")).toBeUndefined();
  });

  it("posts through Slack with its button's identifiers kept, and the text redacted", async () => {
    const posted: Record<string, any>[] = [];
    const api = {
      chat: {
        postMessage: async (m: Record<string, unknown>) => (posted.push(m), { ts: "1.000" }),
        getPermalink: async () => ({}),
      },
      conversations: { replies: async () => ({}), history: async () => ({}) },
    } as never;
    const sender = slackReplySender(api, { warn: () => {} });
    const run = "abc123def456ghi789jkl012mno345pqr678stu";
    const notice = waitingNotice(new Waiting(run, [{ kind: "timer", id: "t1", at: "2027-01-01T01:00:00.000Z" }], ["password=hunter2hunter2"], until), "why?", "ops:cancel")!;
    await sender.send({
      id: "x",
      state: "sending",
      attempts: 1,
      createdAt: NOW,
      idempotencyKey: "k1",
      sessionId: "s1",
      target: { kind: "slack", team: "T1", channel: "C1", threadTs: "100" },
      body: { text: notice.text, blocks: notice.blocks as Json[] },
    });
    expect(posted).toHaveLength(1);
    const sent = posted[0]!;
    expect(sent).toMatchObject({ channel: "C1", thread_ts: "100" });
    expect(sent.text).toContain("`password=[REDACTED]` is missing here");
    expect(sent.text).not.toContain("hunter2");
    const elements = sent.blocks[1].elements;
    expect(elements).toEqual([{ type: "button", action_id: "ops:cancel", value: `${run}|en`, text: { type: "plain_text", text: "Cancel" } }]);
  });
});

describe("the Cancel button of a run that waits", () => {
  const place = (p: string) => ({ kind: "place" as const, place: p });

  function setup(o: { keys?: string[]; result?: { stopped: number; others: boolean }; fails?: Error; admins?: string[] } = {}) {
    const db = new MemoryDatabase();
    const cancelFn = o.fails ? vi.fn(async () => Promise.reject(o.fails)) : vi.fn(async () => o.result ?? { stopped: 1, others: false });
    const source = vi.fn(async (p: string) => place(p));
    const keysOf = vi.fn(async () => o.keys ?? ["slack:T1:C1:9.1"]);
    const log = { info: vi.fn(), error: vi.fn() };
    const cfg: CancelOptions["cfg"] = { identity: { admins: o.admins ?? ["UADMIN"] }, writeControls: { sre: [] } };
    const sessionLog = { keysOf, cancel: cancelFn, places: { source } } as unknown as CancelOptions["sessionLog"];
    return { button: createCancelButton({ db, sessionLog, cfg, log }), cancelFn, source, keysOf, log };
  }

  it("cancels the run in the channel that the click came from", async () => {
    const s = setup({ keys: ["o2:x", "slack:T1:C2:8.1", "slack:T1:C1:9.1"] });
    expect(await s.button({ value: "r1|en", user: "U1", channel: "C1" })).toEqual({ stopped: true, text: "Cancelled. What was carried out already stays.", threadTs: "9.1" });
    expect(s.keysOf).toHaveBeenCalledWith(expect.anything(), "r1");
    expect(s.source).toHaveBeenCalledWith("slack:T1:C1");
    expect(s.cancelFn).toHaveBeenCalledWith(expect.anything(), {
      key: "slack:T1:C1:9.1",
      run: "r1",
      user: "U1",
      admin: false,
      event: "click:r1:U1",
      visibility: { kind: "place", place: "slack:T1:C1" },
    });
    expect(s.log.info).toHaveBeenCalled();
  });

  it("lets an admin cancel someone else's run", async () => {
    const s = setup();
    await s.button({ value: "r1|en", user: "UADMIN", channel: "C1" });
    expect(s.cancelFn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ user: "UADMIN", admin: true }));
  });

  it("says what somebody else is doing there, and does nothing when the run is gone", async () => {
    const partial = setup({ result: { stopped: 1, others: true } });
    expect(await partial.button({ value: "r1|en", user: "U1", channel: "C1" })).toEqual({
      stopped: true,
      text: "Cancelled. What was carried out already stays. Something that somebody else asked for goes on here: only they or an admin can cancel it.",
      threadTs: "9.1",
    });
    const partialZh = setup({ result: { stopped: 1, others: true } });
    expect((await partialZh.button({ value: "r1|zh", user: "U1", channel: "C1" })).text).toBe("已取消。已经执行的操作不会撤回。这里还有别人发起的任务在继续，只有发起人或管理员可以取消。");
    const others = setup({ result: { stopped: 0, others: true } });
    expect(await others.button({ value: "r1|en", user: "U1", channel: "C1" })).toEqual({ stopped: false, text: "What goes on here was asked for by somebody else: only they or an admin can cancel it.", threadTs: "9.1" });
    const none = setup({ result: { stopped: 0, others: false } });
    expect(await none.button({ value: "r1|en", user: "U1", channel: "C1" })).toEqual({ stopped: false, text: "There is nothing here that you can cancel.", threadTs: "9.1" });
    expect((await setup({ result: { stopped: 0, others: false } }).button({ value: "r1|zh", user: "U1", channel: "C1" })).text).toBe("这里没有你可以取消的任务。");
  });

  it("finds nothing to cancel when the run was not asked in that channel", async () => {
    const s = setup({ keys: ["slack:T1:C2:8.1"] });
    expect(await s.button({ value: "r1|en", user: "U1", channel: "C1" })).toEqual({ stopped: false, text: "There is nothing here that you can cancel." });
    expect((await s.button({ value: "r1|zh", user: "U1", channel: "C1" })).text).toBe("这里没有你可以取消的任务。");
    expect(s.source).not.toHaveBeenCalled();
    expect(s.cancelFn).not.toHaveBeenCalled();
    expect(await setup({ keys: [] }).button({ value: "r1|en", user: "U1", channel: "C1" })).toEqual({ stopped: false, text: "There is nothing here that you can cancel." });
  });

  it("says when the thread changed, and when it cannot tell whether the run stopped", async () => {
    const changed = setup({ fails: new SessionsChanged("moved") });
    expect(await changed.button({ value: "r1|en", user: "U1", channel: "C1" })).toEqual({ stopped: false, text: "This thread was just merged or separated: try again.", threadTs: "9.1" });
    expect((await setup({ fails: new SessionsChanged("moved") }).button({ value: "r1|zh", user: "U1", channel: "C1" })).text).toBe("这个话题刚刚被合并或拆分，请再试一次。");
    const failed = setup({ fails: new Error("database is away") });
    expect(await failed.button({ value: "r1|en", user: "U1", channel: "C1" })).toEqual({ stopped: false, text: ":warning: That failed, and I cannot tell whether it was cancelled: try again.", threadTs: "9.1" });
    expect(failed.log.error).toHaveBeenCalled();
    // Nor does it say that there is nothing when it could not look.
    failed.keysOf.mockRejectedValueOnce(new Error("database is away"));
    expect(await failed.button({ value: "r1|en", user: "U1", channel: "C1" })).toEqual({ stopped: false, text: ":warning: That failed, and I cannot tell whether it was cancelled: try again." });
    expect((await setup({ fails: new Error("database is away") }).button({ value: "r1|zh", user: "U1", channel: "C1" })).text).toBe(":warning: 取消失败，不能确定是否已经停止，请再试一次。");
  });
});
