import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { pino } from "pino";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkLateTasks, type LateAnswer, type LateOptions, PgLateTasks } from "../src/a2a/late.js";
import { createA2a, lateText } from "../src/a2a/index.js";
import { A2aError, type A2aState } from "../src/a2a/client.js";
import { createWaker, wakeHandler, wakeKind } from "../src/app/wake.js";
import { a2aSchema } from "../src/config/a2a.js";
import { loadConfig } from "../src/config/index.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { InboxWorker, PgInbox } from "../src/inbox/index.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { inFlow } from "../src/sessions/cause.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Tx } from "../src/store/index.js";
import { MemoryDatabase, MemoryInbox, MemoryReplyOutbox, MemorySessions } from "./doubles/store.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const thread = { channel: "C1", threadTs: "1.1", asked: { route: "ops", user: "U1", ts: "1.1" } };

describe("waking a thread", () => {
  /** An extension's waker, handler and a worker on the in-memory stores. */
  function setup(onWake: Parameters<typeof wakeHandler>[0]["onWake"], team?: string) {
    const db = new MemoryDatabase();
    const inbox = new MemoryInbox(db);
    const outbox = new MemoryReplyOutbox(db);
    const sessions = new MemorySessions(db);
    const worker = new InboxWorker({ db, inbox, holder: "pod", log: quiet, settleMs: 0, concurrency: 2, pollMs: 5 });
    const at: { team: string | undefined } = { team };
    worker.handle(wakeKind("demo"), wakeHandler({ extension: "demo", onWake, outbox, sessions, goOn: async () => {}, team: async () => at.team, backoffMs: [5, 5, 5] }));
    worker.start();
    const waker = createWaker({ extension: "demo", inbox });
    const replies = () => db.transaction(async (tx) => outbox.list(tx, (await sessions.resolve(tx, "slack:T1:C1:1.1")).sessionId));
    return { db, waker, replies, at, stop: () => worker.drain(1000) };
  }

  it("happens only if the transaction does, and once for a key", async () => {
    const onWake = vi.fn(async () => "done");
    const s = setup(onWake, "T1");
    await expect(
      s.db.transaction(async (tx) => {
        await s.waker.wake(tx, { key: "a", thread, data: 1 });
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    const wake = () => s.db.transaction((tx) => s.waker.wake(tx, { key: "b", thread, data: { n: 1 } }));
    expect(await wake()).toEqual({ duplicate: false });
    expect(await wake()).toEqual({ duplicate: true });
    await vi.waitFor(async () => expect(await s.replies()).toHaveLength(1));
    await s.stop();
    expect(onWake).toHaveBeenCalledTimes(1);
    expect(onWake).toHaveBeenCalledWith(expect.objectContaining({ key: "b", thread, data: { n: 1 } }));
    expect((await s.replies())[0]).toMatchObject({
      target: { kind: "slack", team: "T1", channel: "C1", threadTs: "1.1" },
      body: { text: "done", metadata: { event_type: "moose_relayed", event_payload: { from: "demo" } } },
    });
  });

  it("is tried again after a failure, and posts nothing for undefined", async () => {
    let n = 0;
    const s = setup(async (w) => {
      if (w.key === "quiet") return undefined;
      if (++n < 3) throw new Error("not yet");
      return "third time";
    }, "T1");
    await s.db.transaction(async (tx) => {
      await s.waker.wake(tx, { key: "quiet", thread, data: null });
      await s.waker.wake(tx, { key: "loud", thread, data: null });
    });
    await vi.waitFor(async () => expect(await s.replies()).toHaveLength(1));
    await s.stop();
    expect((await s.replies())[0]!.body).toMatchObject({ text: "third time" });
  });

  it("posts the others when one keeps failing, and what jsonb would refuse", async () => {
    const tried: string[] = [];
    const s = setup(async (w) => {
      tried.push(w.key);
      if (w.key === "bad") throw new Error("never");
      return w.key === "cut" ? `${"x".repeat(19_999)}😀 tail` : "a\0b";
    }, "T1");
    await s.db.transaction(async (tx) => {
      for (const key of ["bad", "cut", "nul"]) await s.waker.wake(tx, { key, thread, data: null });
    });
    await vi.waitFor(async () => expect(await s.replies()).toHaveLength(2));
    await s.stop();
    const texts = (await s.replies()).map((r) => (r.body as { text: string }).text);
    expect(texts.some((t) => t === "ab")).toBe(true);
    for (const t of texts) expect(t).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(tried.filter((k) => k !== "bad")).toEqual(["cut", "nul"]);
  });

  it("waits for Slack to name the workspace", async () => {
    const s = setup(async () => "hello");
    await s.db.transaction((tx) => s.waker.wake(tx, { key: "k", thread, data: null }));
    setTimeout(() => (s.at.team = "T1"), 12);
    await vi.waitFor(async () => expect(await s.replies()).toHaveLength(1));
    await s.stop();
  });
});

describe("the post of a late answer", () => {
  const base: LateAnswer = { agent: "storage", displayName: "Storage agent", lang: "en", state: "completed", text: "", files: 0 };
  it("names the agent, mentions nobody, and tells of a failure", () => {
    const text = lateText({ ...base, text: "**Because** <!channel> of [this](https://x.example.com)", files: 2 });
    expect(text).toMatch(/^\*Answer of Storage agent\*/);
    expect(text).not.toContain("<");
    expect(text).toContain("2 attached files");
    expect(lateText({ ...base, state: "timeout" })).toBe("Storage agent did not answer in time.");
    expect(lateText({ ...base, state: "failed", text: "no index" })).toBe("Storage agent could not answer: no index");
    expect(lateText({ ...base, state: "failed", lang: "zh", text: "" })).toBe("Storage agent 未能给出答复。");
    expect(lateText({ ...base, state: "input_required", text: "Which region?" })).toContain("needs more information");
  });
});

// MOOSE_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;

describe.skipIf(!admin)("late answers on PostgreSQL", () => {
  const name = `l_${randomBytes(6).toString("hex")}`;
  const tasks = new PgLateTasks();
  let db: Database;
  async function server(text: string) {
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    await c.query(text).finally(() => c.end());
  }
  beforeAll(async () => {
    await server(`CREATE DATABASE ${name}`);
    const url = new URL(admin!);
    url.pathname = `/${name}`;
    await migrate({ url: url.href, log: quiet });
    db = new Database({ url: url.href, poolSize: 4, queryTimeoutMs: 20_000, log: quiet, migrationsDir: MIGRATIONS_DIR });
  }, 60_000);
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });
  beforeEach(async () => void (await rows("TRUNCATE a2a_tasks, inbox_events, session_leases, reply_outbox, sessions, session_keys, session_merges, session_entries")));
  const rows = async <R extends object>(text: string) => (await db.transaction((tx: Tx) => pgTx(tx).query<R>(text))).rows;

  function options(get: () => Promise<A2aState>) {
    const cfg = a2aSchema.parse({ agents: { storage: { displayName: "Storage agent", description: "d", url: "https://a.example.com/" } } }).agents.storage!;
    const client = { get: vi.fn(get), cancel: vi.fn(async () => {}), send: async () => Promise.reject(new Error("unused")) };
    const o: LateOptions = {
      db,
      tasks,
      sessions: createWaker({ extension: "a2a", inbox: new PgInbox() }),
      agents: new Map([["storage", { name: "storage", cfg, client }]]),
      count: () => {},
      log: quiet,
    };
    return { o, client };
  }
  const add = async (agent = "storage") => {
    await db.transaction((tx) => tasks.add(tx, { agent, taskId: "t1", thread, lang: "en", deadlineAt: new Date(Date.now() + 600_000) }));
    await due();
  };
  const due = () => rows("UPDATE a2a_tasks SET next_check_at = now() - interval '1 second'");
  const wakes = () => rows<{ payload: { data: LateAnswer; thread: object } }>("SELECT payload FROM inbox_events");

  it("asks until the task ends, then posts the answer once", async () => {
    let s: A2aState = { state: "working", taskId: "t1" };
    const { o, client } = options(async () => s);
    await add();
    await checkLateTasks(o);
    expect(client.get).toHaveBeenCalledWith("t1", undefined);
    // Not due again yet.
    await checkLateTasks(o);
    expect(client.get).toHaveBeenCalledTimes(1);
    s = { state: "completed", taskId: "t1", text: "It is the quota. password=hunter2hunter2", files: 0 };
    await due();
    // Two Pods at once.
    await Promise.all([checkLateTasks(o), checkLateTasks(o)]);
    expect(client.get).toHaveBeenCalledTimes(2);
    const found = await wakes();
    expect(found).toHaveLength(1);
    expect(found[0]!.payload.data).toMatchObject({ agent: "storage", state: "completed" });
    expect(JSON.stringify(found)).not.toContain("hunter2hunter2");
    await due();
    await checkLateTasks(o);
    expect(client.get).toHaveBeenCalledTimes(2);

    const worker = new InboxWorker({ db, inbox: new PgInbox(), holder: "pod", log: quiet, settleMs: 0, concurrency: 1, pollMs: 10 });
    worker.handle(
      wakeKind("a2a"),
      wakeHandler({
        extension: "a2a",
        onWake: async (w) => lateText(w.data as unknown as LateAnswer),
        outbox: new PgReplyOutbox(),
        sessions: new PgSessions(),
        goOn: async () => {},
        team: async () => "T1",
      }),
    );
    worker.start();
    await vi.waitFor(async () => expect(await rows("SELECT body FROM reply_outbox")).toHaveLength(1), 5000);
    await worker.drain(1000);
    expect((await rows<{ body: { text: string } }>("SELECT body FROM reply_outbox"))[0]!.body.text).toContain("It is the quota.");
  });

  it("wakes the thread in the flow that asked", async () => {
    const { o } = options(async () => ({ state: "completed", taskId: "t1", text: "x", files: 0 }));
    const flowId = randomUUID();
    await inFlow({ flowId }, () => add());
    await checkLateTasks(o);
    expect(await rows("SELECT flow_id FROM inbox_events")).toEqual([{ flow_id: flowId }]);
  });

  it("leaves the run time to say that the answer follows", async () => {
    const { o, client } = options(async () => ({ state: "completed", taskId: "t1", text: "yes", files: 0 }));
    await db.transaction((tx) => tasks.add(tx, { agent: "storage", taskId: "t1", thread, lang: "en", deadlineAt: new Date(Date.now() + 600_000) }));
    await checkLateTasks(o);
    expect(client.get).not.toHaveBeenCalled();
  });

  it("is plugged in by the configuration: asks, waits, posts; also what is left once late answers are off", async () => {
    let state = "TASK_STATE_WORKING";
    let skipped = 0;
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const c of req) raw += c;
      const { id, method } = JSON.parse(raw);
      const t = { id: "t9", status: { state }, artifacts: [{ artifactId: "a", parts: [{ text: "the late truth" }] }] };
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: method === "SendMessage" ? { task: t } : t }));
    }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const cfg = (lateAnswers: boolean) =>
      loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "s", DATABASE_URL: "postgres://u:p@h/d", MOOSE_CONFIG: "c" }, () =>
        JSON.stringify({
          database: { urlFromEnv: "DATABASE_URL" },
          a2a: { agents: { storage: { displayName: "Storage agent", description: "d", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, timeoutSec: 60, lateAnswers } } },
        }),
      );
    const parts = (late: boolean) =>
      createA2a({
        cfg: cfg(late),
        db,
        sessions: createWaker({ extension: "a2a", inbox: new PgInbox() }),
        log: pino({ level: "silent" }),
        clock: { now: () => Date.now() + skipped, sleep: async (ms) => void (skipped += ms) },
      })!;
    const on = parts(true);
    try {
      const run = await on.peers!.consult.forRun({ place: { source: "slack", channel: "C1", user: "U1", lang: "en", thread } });
      const r: any = await run!.tools!({ softDeadline: Date.now() + 30_000 })[0]!.execute("1", { agent: "storage", question: "why?" });
      expect(r.content[0].text).toContain("go on with this request");
      state = "TASK_STATE_COMPLETED";
      await due();
      const off = parts(false);
      await off.start!();
      await vi.waitFor(async () => expect(await wakes()).toHaveLength(1), 5000);
      await off.stop!();
      const woken = (over: object = {}) => off.onWake!({ key: "k", thread, data: { ...data, ...over } as never, signal: new AbortController().signal });
      const { data, thread: kept } = (await wakes())[0]!.payload;
      expect(kept).toEqual(thread);
      expect(await woken()).toEqual({ from: "Storage agent", text: "the late truth", post: expect.stringMatching(/Answer of Storage agent[^]*the late truth/) });
      // Nothing to go on with: these are posted.
      expect(await woken({ state: "input_required" })).toContain("needs more information");
      expect(await woken({ state: "failed" })).toContain("could not answer");
      expect(await woken({ text: " " })).toContain("could not answer");
      expect(on.metrics!().join("\n")).toContain('moose_a2a_tasks_total{agent="storage",outcome="late"} 1');
    } finally {
      server.close();
    }
  });

  it("does not end a task whose wake was not stored", async () => {
    const { o } = options(async () => ({ state: "completed", taskId: "t1", text: "yes", files: 0 }));
    await add();
    await expect(checkLateTasks({ ...o, sessions: { wake: async () => Promise.reject(new Error("no")) } })).rejects.toThrow("no");
    await due();
    await checkLateTasks(o);
    expect(await wakes()).toHaveLength(1);
  });

  it("keeps asking an agent that cannot be reached, until the deadline; then cancels and says so", async () => {
    const { o, client } = options(async () => Promise.reject(new A2aError("it could not be reached")));
    await add();
    await checkLateTasks(o);
    expect(await wakes()).toHaveLength(0);
    await rows("UPDATE a2a_tasks SET deadline_at = now(), next_check_at = now()");
    await checkLateTasks(o);
    expect((await wakes())[0]!.payload.data.state).toBe("timeout");
    expect(client.cancel).toHaveBeenCalledWith("t1");
  });

  it("says at once when the agent no longer has the task", async () => {
    const { o } = options(async () => Promise.reject(new A2aError("no such task", true)));
    await add();
    await checkLateTasks(o);
    expect((await wakes())[0]!.payload.data).toMatchObject({ state: "failed", text: "no such task" });
  });

  it("leaves another version's agent alone until the deadline, and forgets old rows", async () => {
    const { o } = options(async () => ({ state: "working", taskId: "t1" }));
    await add("elsewhere");
    await checkLateTasks(o);
    expect(await wakes()).toHaveLength(0);
    await rows("UPDATE a2a_tasks SET ended_at = now() - interval '8 days'");
    await checkLateTasks(o);
    expect(await rows("SELECT id FROM a2a_tasks")).toHaveLength(0);
  });
});
