import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxText, fauxToolCall, getCurrentTools, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { pino } from "pino";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { optionKey } from "../src/actions/card.js";
import { ActionService } from "../src/actions/service.js";
import type { ActionType } from "../src/actions/types.js";
import { repeatable, waits, type RunPart } from "../src/agent/parts.js";
import { actionsSchema } from "../src/config/actions.js";
import { Database } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { PgWorkspaceJobs } from "../src/job-queue/pg-store.js";
import { inboxRun, Interrupted } from "../src/inbox/context.js";
import { cause } from "../src/sessions/cause.js";
import { runRecords } from "../src/sessions/log.js";
import { PgSessions, type NewEntry } from "../src/sessions/pg.js";
import { tryAgain, woke } from "../src/sessions/waiting.js";
import type { Tx } from "../src/store/index.js";
import { FAKE_SLACK_SQL, pod, type PodOptions } from "./fixtures/inbox-pod.js";
import { scripted, transcriptText } from "./fake-stream.js";
import type { SlackMessage } from "../src/integrations/slack.js";
import { ASKER_EVENT } from "../src/replies/relayed.js";

// Runs that wait without a Pod and go on (docs/design/033-session-log.md §6), with real runs, a scripted model and a
// Slack kept in a table. Needs MOOSE_TEST_DATABASE_URL (see database.test.ts).
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const ASK_TS = "1796549900.000001";
const silent = pino({ level: "silent" });

const calls = (...c: [string, Record<string, unknown>, string][]) =>
  fauxAssistantMessage(
    c.map(([name, args, id]) => fauxToolCall(name, args as never, { id })),
    { stopReason: "toolUse" },
  );
const says = (text: string) => fauxAssistantMessage(fauxText(text));
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });

/** A question to UBOSS; only the answer matters. */
const question: ActionType<{ q: string }> = {
  name: "question",
  params: z.object({ q: z.string() }),
  targets: () => [],
  scope: () => ({ environment: "test", production: false }),
  approvers: { from: "route" },
  card: (p) => ({ title: "Question", facts: [["Q", p.q]] }),
  run: {
    by: "nobody",
    options: () => [
      { value: "yes", label: "Yes" },
      { value: "no", label: "No" },
    ],
  },
};

/** Something that Moose does itself once UBOSS approves it. */
const deed: ActionType<{ q: string }> = { ...question, name: "deed", run: { by: "bot", do: async () => ({ outcome: "succeeded" }) } };

describe.skipIf(!admin)("runs that wait", { timeout: 40_000 }, () => {
  type Pod = ReturnType<typeof pod>;
  const name = `t_waiting_${randomBytes(6).toString("hex")}`;
  let url: string;
  let db: Database;
  const pods: Pod[] = [];
  const services = new Map<Pod, ActionService>();
  let asked: TranscriptContext[] = [];
  let ran: string[] = [];
  let cards: string[] = [];

  const sql = async (at: string, q: string, values?: unknown[]) => {
    const c = new pg.Client({ connectionString: at });
    await c.connect();
    try {
      return (await c.query(q, values)).rows as Record<string, any>[];
    } finally {
      await c.end();
    }
  };

  /** Approvals asked for by runs of this Pod. */
  const service = (p: Pod): ActionService => {
    let s = services.get(p);
    if (!s) {
      s = new ActionService({
        cfg: actionsSchema.parse({}),
        db: p.db,
        sessionLog: p.sessionLog,
        types: [question, deed],
        routes: { kb: { actions: { question: { approvers: ["UBOSS"] }, deed: { approvers: ["UBOSS"] } } } },
        controls: { check: async () => ({ allowed: true }) },
        auditors: [],
        log: silent,
        groupMembers: async () => [],
        cards: { post: async (_c: string, thread: string) => (cards.push(thread), `9.${cards.length}`), update: async () => {}, notice: async () => {} },
      } as never);
      services.set(p, s);
    }
    return s;
  };
  const answer = async (p: Pod, id: string, choice: "yes" | "no") => {
    const [a] = await sql(url, "SELECT params_hash AS hash FROM actions WHERE id = $1", [id]);
    return service(p).choose(id, a!.hash as string, optionKey(choice), "UBOSS", "C1");
  };
  /** `before`: what happens once the question is asked, before its call waits. */
  const askTool = (p: () => Pod, part: RunPart, before?: (id: string) => unknown): AgentTool<any> =>
    repeatable({
      name: "ask_boss",
      label: "a",
      description: "Asks",
      parameters: obj({ q: str() }) as never,
      execute: async (call: string, a: { q: string }) => {
        const made = await service(p()).proposeAction({
          type: a.q === "do it" ? "deed" : "question",
          route: "kb",
          params: { q: a.q },
          requester: "U7",
          reason: "r",
          channel: "C1",
          threadTs: ASK_TS,
          runCall: part.runCall?.(call),
        });
        if (!made.ok) return { ...text(made.message), isError: true };
        const { id, state, choice } = made.action;
        if (!["pending", "approved", "executing"].includes(state)) return text(`${state}: ${String(choice)}`);
        await before?.(id);
        return waits({ kind: "action", id });
      },
    } satisfies AgentTool<any>);
  const jobTool = (p: () => Pod, part: RunPart): AgentTool<any> =>
    repeatable({
      name: "build",
      label: "b",
      description: "Builds",
      parameters: obj({}) as never,
      execute: async (call: string) => {
        const jobs = new PgWorkspaceJobs(p().sessionLog);
        return p().db.transaction(async (tx) => {
          const sessionId = (await new PgSessions().find(tx, `slack:T1:C1:${ASK_TS}`))!;
          const { id } = await jobs.enqueue(tx, { idempotencyKey: `run:${part.runCall!(call)!}`, sessionId, kind: "command", spec: {} } as never);
          const job = (await jobs.get(tx, id))!;
          return job.state === "queued" || job.state === "running" ? waits({ kind: "job", id }) : text(`build ${job.state}`);
        });
      },
    } satisfies AgentTool<any>);
  const query = repeatable({
    name: "o2__SearchSQL",
    label: "q",
    description: "Runs a query",
    parameters: obj({ q: str() }) as never,
    execute: async (_id: string, a: { q: string }) => (ran.push(a.q), text(`rows of ${a.q}`)),
  } satisfies AgentTool<any>);

  type Model = (n: number, text: string) => AssistantMessage | "hang";
  const start = (model: Model, o: Partial<PodOptions> & { tools?: AgentTool<any>[]; slots?: number; maxSteps?: number; before?: (p: Pod, id: string) => unknown; without?: string } = {}): Pod => {
    const p: Pod = pod({
      url,
      name: `p${pods.length}`,
      logged: true,
      runs: "resume",
      waits: true,
      runTools: (part) => [askTool(() => p, part, o.before && ((id) => o.before!(p, id))), jobTool(() => p, part)].filter((t) => t.name !== o.without),
      ...o,
      agent: {
        tools: o.tools ?? [query],
        ...(o.slots && { concurrency: o.slots }),
        ...(o.maxSteps && { maxSteps: o.maxSteps }),
        model: (m, context, options) => {
          asked.push(context);
          const reply = model(context.messages.filter((x) => x.role === "assistant").length, transcriptText(context));
          return scripted([reply === "hang" ? "hang" : () => reply])(m, context, options);
        },
      },
    });
    pods.push(p);
    return p;
  };
  const texts = async () => (await sql(url, "SELECT text FROM fake_slack ORDER BY seq")).map((r) => r.text as string);
  const buttons = async () =>
    (await sql(url, "SELECT blocks FROM fake_slack WHERE blocks IS NOT NULL ORDER BY seq"))
      .flatMap((r) => ((r.blocks ?? []) as any[]).flatMap((b) => b.elements ?? []))
      .filter((e) => e.type === "button") as { action_id: string; value: string }[];
  /** Every event is handled, and every reply posted: that comes after. */
  const idle = () =>
    expect
      .poll(async () => (await sql(url, "SELECT 1 FROM inbox_events WHERE state NOT IN ('done', 'dead') UNION ALL SELECT 1 FROM reply_outbox WHERE state IN ('pending', 'sending')")).length, {
        timeout: 20_000,
        interval: 30,
      })
      .toBe(0);
  const runs = () => sql(url, "SELECT id, state, epoch, resumes, active_ms::int AS ms, waiting_for AS waiting, extract(epoch FROM ended_at - created_at) * 1000 AS took FROM runs ORDER BY created_at");
  const states = async () => (await runs()).map((r) => r.state);
  const waiting = async (n = 1) => {
    await expect.poll(async () => (await states()).filter((s) => s === "waiting").length, { timeout: 15_000, interval: 30 }).toBe(n);
    await idle();
  };
  const ended = async (...want: string[]) => {
    await expect.poll(states, { timeout: 20_000, interval: 30 }).toEqual(want);
    await idle();
  };
  const fire = () => sql(url, "UPDATE timers SET due_at = now() - interval '1 second' WHERE state = 'pending'");
  const timers = async () => (await sql(url, "SELECT state FROM timers ORDER BY changed_at")).map((r) => r.state);
  const actions = () => sql(url, "SELECT id, state, choice FROM actions ORDER BY created_at");
  const woken = async () => (await sql(url, "SELECT 1 FROM inbox_events WHERE kind = 'run.woken'")).length;
  const answers = async () => (await texts()).filter((t) => !t.startsWith("Waiting for"));
  const again = (minutes = 0) => db.transaction((tx) => tryAgain(tx, minutes));

  beforeAll(async () => {
    await sql(admin!, `CREATE DATABASE ${name}`);
    const u = new URL(admin!);
    u.pathname = `/${name}`;
    url = u.href;
    await migrate({ url, log: { info: () => {} } });
    await sql(url, FAKE_SLACK_SQL);
    db = new Database({ url, poolSize: 4, queryTimeoutMs: 2000, log: silent });
  });
  beforeEach(async () => {
    [asked, ran, cards] = [[], [], []];
    await sql(
      url,
      "TRUNCATE fake_slack, inbox_events, session_leases, reply_outbox, sessions, session_keys, session_entries, session_merges, session_erasures, run_stops, workspace_jobs, actions, action_audit, timers, runs, run_prompts CASCADE",
    );
  });
  afterEach(async () => {
    await Promise.all(pods.splice(0).map((p) => p.stop()));
    services.clear();
  });
  afterAll(async () => {
    await db.close();
    await sql(admin!, `DROP DATABASE ${name} WITH (FORCE)`);
  });

  /** A query and a wait at once, another query, the answer. */
  const later: Model = (n) => [calls(["o2__SearchSQL", { q: "a" }, "c1"], ["wait", { minutes: 30 }, "c2"]), calls(["o2__SearchSQL", { q: "b" }, "c3"]), says("the answer")][n]!;
  const asks: Model = (n, t) => (n === 0 ? calls(["ask_boss", { q: "go?" }, "c1"]) : says(`done with ${/(\w+: \w+)\s*$/.exec(t)![1]!}`));

  it("stops without a slot or a lease, and goes on with all it had once its timer fires", async () => {
    const p = start(later);
    await p.mention("Ev1", ASK_TS, "ask why");
    await waiting();
    expect(await texts()).toEqual([expect.stringMatching(/^Waiting for: <!date\^\d+\^\{date_short_pretty\} \{time\}\|.* UTC>\. Then I go on here by myself/)]);
    expect(await buttons()).toEqual([expect.objectContaining({ action_id: "kb:cancel", value: `${String((await runs())[0]!.id)}|en` })]);
    expect(p.agent!.stats()).toEqual({ running: 0, queued: 0 });
    expect(await sql(url, "SELECT 1 FROM session_leases WHERE held")).toEqual([]);
    expect(ran).toEqual(["a"]);
    const { ms } = (await runs())[0]!;
    await delay(600);
    await fire();
    await ended("done");
    await expect.poll(answers).toEqual(["the answer"]);
    expect(ran).toEqual(["a", "b"]);
    expect(asked).toHaveLength(3);
    expect(asked[1]!.messages.filter((m) => m.role !== "system").map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "toolResult"]);
    expect(transcriptText(asked[1]!)).toContain("The wait is over");
    const [run] = await runs();
    expect(run).toMatchObject({ epoch: 2, resumes: 0 });
    expect(run!.took - run!.ms).toBeGreaterThan(550);
    expect(run!.ms).toBeGreaterThanOrEqual(ms);
    expect((await sql(url, "SELECT body->>'note' AS note FROM session_entries WHERE kind = 'note' ORDER BY seq")).map((r) => r.note)).toEqual(["waits", "went on after it had waited"]);
  });

  it("leaves its slot to others, however many wait", async () => {
    const p = start((n, t) => (t.includes("ask now") ? says("at once") : later(n, t)), { slots: 1 });
    for (const i of [1, 2, 3]) await p.mention(`Ev${i}`, `1796549900.00000${i}`, `ask ${i}`);
    await waiting(3);
    await p.mention("Ev4", "1796549900.000004", "ask now");
    await expect.poll(answers).toEqual(["at once"]);
    await fire();
    await ended("done", "done", "done", "done");
    await expect.poll(answers).toEqual(["at once", "the answer", "the answer", "the answer"]);
  });

  it("goes on with what a person decided, once, whatever comes after", async () => {
    const p = start(asks);
    await p.mention("Ev1", ASK_TS, "ask");
    await waiting();
    const [a] = await actions();
    await Promise.all([answer(p, a!.id, "yes"), answer(p, a!.id, "yes"), answer(p, a!.id, "no")]);
    await ended("done");
    await expect.poll(answers).toEqual([expect.stringMatching(/^done with succeeded: (yes|no)$/)]);
    await answer(p, a!.id, "no");
    await db.transaction((tx) => woke(tx, { kind: "action", id: a!.id }));
    await idle();
    expect(await woken()).toBe(1);
    expect(cards).toHaveLength(1);
    expect(asked).toHaveLength(2);
  });

  it("waits until what was approved is done", async () => {
    const p = start((n, t) => (n === 0 ? calls(["ask_boss", { q: "do it" }, "c1"]) : asks(n, t)), { before: () => delay(300) });
    await p.mention("Ev1", ASK_TS, "ask");
    await waiting();
    // What it did since its last message counts.
    expect((await runs())[0]!.ms).toBeGreaterThanOrEqual(290);
    const [a] = await sql(url, "SELECT id, params_hash AS hash FROM actions");
    expect(await service(p).approve(a!.id, a!.hash, "UBOSS", "C1")).toMatchObject({ ok: true });
    expect(await states()).toEqual(["waiting"]);
    expect(await service(p).runOne()).toBe(true);
    await ended("done");
    await expect.poll(answers).toEqual(["done with succeeded: null"]);
    expect(await woken()).toBe(1);
  });

  it("goes on when it is rejected, and when it expires", async () => {
    const p = start(asks);
    await p.mention("Ev1", ASK_TS, "ask");
    await waiting();
    const [a] = await actions();
    const [{ hash }] = (await sql(url, "SELECT params_hash AS hash FROM actions")) as [{ hash: string }];
    expect(await service(p).reject(a!.id, hash, "UBOSS", "C1")).toMatchObject({ ok: true });
    await ended("done");
    await expect.poll(answers).toEqual(["done with rejected: null"]);
    await p.mention("Ev2", "1796549900.000002", "ask");
    await waiting();
    await sql(url, "ALTER TABLE actions DISABLE TRIGGER USER");
    await sql(url, "UPDATE actions SET expires_at = now() - interval '1 second' WHERE state = 'pending'");
    await sql(url, "ALTER TABLE actions ENABLE TRIGGER USER");
    await service(p).sweep();
    await ended("done", "done");
    await expect.poll(answers).toEqual(["done with rejected: null", "done with expired: null"]);
  });

  it("goes on with a job's result, once", async () => {
    const p = start((n) => (n === 0 ? calls(["build", {}, "c1"]) : says("built")));
    await p.mention("Ev1", ASK_TS, "ask");
    await waiting();
    const jobs = new PgWorkspaceJobs(p.sessionLog);
    const got = (await db.transaction((tx) => jobs.claim(tx, { kind: "command", runnerId: "r", ttlMs: 60_000 })))!;
    for (let i = 0; i < 2; i++) await db.transaction((tx) => jobs.complete(tx, got.lease, { state: "succeeded", result: {} }));
    await ended("done");
    await db.transaction((tx) => jobs.complete(tx, got.lease, { state: "succeeded", result: {} }));
    await idle();
    expect(transcriptText(asked[1]!)).toContain("build succeeded");
    expect(await woken()).toBe(1);
    expect(await sql(url, "SELECT 1 FROM workspace_jobs")).toHaveLength(1);
  });

  it.each(["timer", "action"])("waits for all that one turn waits for, the %s first", async (first) => {
    const p = start((n) => (n === 0 ? calls(["ask_boss", { q: "go?" }, "c1"], ["wait", { minutes: 5 }, "c2"]) : says("both")));
    await p.mention("Ev1", ASK_TS, "ask");
    await waiting();
    const [a] = await actions();
    const both = [fire, () => answer(p, a!.id, "yes")];
    if (first === "action") both.reverse();
    await both[0]!();
    await expect.poll(async () => (await runs())[0]!.waiting.for.length).toBe(1);
    expect(await states()).toEqual(["waiting"]);
    expect(await woken()).toBe(0);
    await both[1]!();
    await ended("done");
    expect(asked).toHaveLength(2);
    expect(transcriptText(asked[1]!)).toContain("succeeded: yes");
  });

  it("does not wait for what ended before it could, and says nothing of it", async () => {
    const p = start(asks, { before: (q, id) => answer(q, id, "yes") });
    await p.mention("Ev1", ASK_TS, "ask");
    await ended("done");
    await expect.poll(texts).toEqual(["done with succeeded: yes"]);
    // Its first event again: the answer was the other's to give.
    await sql(url, "UPDATE inbox_events SET state = 'queued', epoch = NULL, not_before = NULL WHERE kind = 'slack.task'");
    await idle();
    await delay(200);
    expect(await texts()).toEqual(["done with succeeded: yes"]);
  });

  it("misses no outcome that comes as it begins to wait", async () => {
    let n = 0;
    const p = start(asks, { slots: 20, before: (q, id) => void delay(n++ % 12).then(() => answer(q, id, "yes")) });
    await Promise.all(Array.from({ length: 30 }, (_, i) => p.mention(`Ev${i}`, `1796549900.0001${String(i).padStart(2, "0")}`, "ask")));
    await ended(...Array<string>(30).fill("done"));
    await expect.poll(async () => (await answers()).length).toBe(30);
  });

  const note = (what: string) => (e: NewEntry) => e.kind === "note" && (e.body as { note?: string }).note === what;
  it.each([
    ["it began to wait", note("waits")],
    ["it was to go on", note("went on after it had waited")],
    [
      "it had its outcome",
      (() => {
        let n = 0;
        return (e: NewEntry) => e.kind === "model" && ++n === 3;
      })(),
    ],
    ["it had ended", (e: NewEntry) => e.kind === "result"],
  ])("is finished by another Pod when its own is lost after %s", async (_, diesAfter) => {
    const a = start(asks, { diesAfter });
    await a.mention("Ev1", ASK_TS, "ask");
    await expect.poll(states, { timeout: 10_000 }).toEqual(["waiting"]);
    const b = start(asks);
    // The first request's event is done by either.
    await idle();
    await answer(b, (await actions())[0]!.id, "yes");
    await ended("done");
    await expect.poll(texts).toEqual([expect.stringContaining("Waiting for: action"), "done with succeeded: yes"]);
    expect(cards).toHaveLength(1);
    expect(await actions()).toHaveLength(1);
  });

  describe("cancelled", () => {
    const CANCELLED = "Cancelled. What was carried out already stays.";
    const say = (p: Pod, user: string, thread = ASK_TS) => p.send(`EvC${user}`, { type: "app_mention", user, channel: "C1", ts: "1796549950.000001", thread_ts: thread, text: "<@UBOT1> cancel" });
    const over = async (p: Pod) => {
      await fire();
      for (const a of await actions()) await answer(p, a.id, "yes");
      await delay(300);
      await idle();
      expect(await states()).toEqual(["cancelled"]);
      expect(asked).toHaveLength(1);
      expect(await woken()).toBe(0);
    };

    it("by the word: nothing is asked, called or said when the outcome comes", async () => {
      const p = start((n) => (n === 0 ? calls(["ask_boss", { q: "go?" }, "c1"], ["wait", { minutes: 5 }, "c2"]) : says("no")));
      await p.mention("Ev1", ASK_TS, "ask");
      await waiting();
      await say(p, "U7");
      await expect.poll(states).toEqual(["cancelled"]);
      expect(await timers()).toEqual(["cancelled"]);
      await over(p);
      expect(await answers()).toEqual([CANCELLED]);
    });

    it("by its button: for whoever asked and for admins", async () => {
      const p = start(later);
      await p.mention("Ev1", ASK_TS, "ask");
      await waiting();
      const [button] = await buttons();
      expect(await p.click("U8", button!)).toBeUndefined();
      expect(p.ephemerals).toEqual([{ channel: "C1", thread_ts: ASK_TS, user: "U8", text: "What goes on here was asked for by somebody else: only they or an admin can cancel it." }]);
      expect(await states()).toEqual(["waiting"]);
      expect(await p.click("UADMIN", button!)).toBe(CANCELLED);
      expect(await timers()).toEqual(["cancelled"]);
      await over(p);
      expect(await p.click("U7", button!)).toBeUndefined();
      expect(p.ephemerals.at(-1)).toMatchObject({ text: "There is nothing here that you can cancel." });
    });

    it("by its button: that run alone", async () => {
      const p = start(later);
      await p.mention("Ev1", ASK_TS, "ask one");
      await waiting();
      await p.mention("Ev2", "1796549900.000009", "ask two", ASK_TS);
      await waiting(2);
      const two = (await runs())[1]!.id;
      expect(
        await p.click(
          "U7",
          (await buttons()).find((b) => b.value.startsWith(two))!,
        ),
      ).toBe(CANCELLED);
      expect(await states()).toEqual(["waiting", "cancelled"]);
      await fire();
      await ended("done", "cancelled");
      await expect.poll(answers).toEqual(["the answer"]);
      // The answer of the first is given: its button stops nothing.
      expect(await p.click("U7", (await buttons())[0]!)).toBeUndefined();
      expect(await states()).toEqual(["done", "cancelled"]);
    });

    it("between the wake and its going on", async () => {
      const a = start(asks);
      await a.mention("Ev1", ASK_TS, "ask");
      await waiting();
      await pods.pop()!.stop();
      const b = start(asks, { concurrency: 1 });
      await b.durable.worker.drain(1000);
      await answer(b, (await actions())[0]!.id, "yes");
      expect(await states()).toEqual(["queued"]);
      await say(b, "U7");
      await expect.poll(states).toEqual(["cancelled"]);
      start(asks);
      await idle();
      expect(asked).toHaveLength(1);
      expect(await answers()).toEqual([CANCELLED]);
    });
  });

  it.each([
    ["a skill pack", { packs: ["p"], loaded: [] as string[] }, "skill pack p"],
    ["a pack of its route", { packs: [] as string[] }, "skill pack p"],
    ["a tool", { packs: ["p"], tools: [] as AgentTool<any>[] }, "tool o2__SearchSQL"],
    ["the tool it waits with", { packs: ["p"], without: "ask_boss" }, "tool ask_boss"],
  ])("does not go on without %s it had, says so once, and goes on when that is back", async (_, gone, missing) => {
    const a = start(asks, { packs: ["p"] });
    await a.mention("Ev1", ASK_TS, "ask");
    await waiting();
    await pods.pop()!.stop();
    const b = start(asks, gone);
    await answer(b, (await actions())[0]!.id, "yes");
    await waiting();
    const told = `I can't go on yet: \`${missing}\` is missing here. I look again every few minutes`;
    await expect.poll(answers).toEqual([expect.stringContaining(told)]);
    expect((await runs())[0]!.waiting).toMatchObject({ for: [], missing: [missing] });
    expect(await again(5)).toBe(0);
    expect(await again()).toBe(1);
    await waiting();
    expect(asked).toHaveLength(1);
    await pods.pop()!.stop();
    const c = start(asks, { packs: ["p"] });
    expect(await again()).toBe(1);
    await ended("done");
    await expect.poll(answers).toEqual([expect.stringContaining(told), "done with succeeded: yes"]);
    expect(await actions()).toMatchObject([{ state: "succeeded", choice: "yes" }]);
    expect(cards).toHaveLength(1);
    expect(c.agent).toBeDefined();
  });

  it("keeps its limits over several waits", async () => {
    const p = start((n) => (n === 2 ? says("wrapped up") : calls(["wait", { minutes: 5 }, `w${n}`])), { maxSteps: 2 });
    await p.mention("Ev1", ASK_TS, "ask");
    for (let i = 0; i < 2; i++) {
      await waiting();
      await fire();
      await expect.poll(async () => (await runs())[0]!.epoch).toBe(i + 2);
    }
    await ended("budget_exhausted");
    expect(await timers()).toEqual(["fired", "fired"]);
  });

  it("starts again after a deletion that came before it was asked, and ends with one that came after", async () => {
    const p = start((n, t) => (n === 0 && asked.length <= 2 ? calls(["wait", { minutes: 30 }, "c1"]) : says(t.includes("ask one") ? "answer one" : "answer two")));
    await p.mention("Ev1", ASK_TS, "ask one");
    await waiting();
    const at = (await sql(url, "SELECT clock_timestamp() AS at FROM pg_sleep(0.002)"))[0]!.at as Date;
    await p.mention("Ev2", "1796549900.000002", "ask two");
    await waiting(2);
    await p.db.transaction(async (tx: Tx) => {
      const s = new PgSessions();
      const [one, two] = [await s.find(tx, `slack:T1:C1:${ASK_TS}`), await s.find(tx, "slack:T1:C1:1796549900.000002")];
      await s.merge(tx, { from: two!, into: one!, confirmedBy: "U1" });
      expect(await p.sessionLog.erase(tx, { sessionId: one!, actor: "slack:U1", may: () => true, mayStop: () => true, event: "delete", askedAt: at })).not.toHaveProperty("refused");
    });
    expect(await timers()).toEqual(["cancelled", "cancelled"]);
    await ended("cancelled", "done");
    await expect.poll(async () => (await answers()).sort()).toEqual([expect.stringContaining("content was deleted after you asked"), "answer two"]);
    expect(asked[2]!.messages.filter((m) => m.role !== "system")).toHaveLength(1);
  });

  it("is given up after a day, its timer with it", async () => {
    const p = start((n) => (n === 0 ? calls(["ask_boss", { q: "go?" }, "c1"], ["wait", { minutes: 5 }, "c2"]) : says("no")));
    await p.mention("Ev1", ASK_TS, "ask");
    await waiting();
    await sql(url, "UPDATE runs SET created_at = created_at - interval '25 hours'");
    await db.transaction((tx) => runRecords.purge(tx));
    expect(await states()).toEqual(["failed"]);
    expect(await timers()).toEqual(["cancelled"]);
    expect(await sql(url, "SELECT 1 FROM session_entries WHERE replay IS NOT NULL")).toEqual([]);
    await answer(p, (await actions())[0]!.id, "yes");
    expect(await woken()).toBe(0);
  });

  const SORRY = "Something went wrong handling that. It has been logged.";
  it.each([
    ["and it was given up", true],
    ["before it is given up", false],
  ])("does not go on, or start again, once its day is over, %s", async (_, purged) => {
    const a = start(asks, { packs: ["p"] });
    await a.mention("Ev1", ASK_TS, "ask");
    await waiting();
    await pods.pop()!.stop();
    // It misses something until then.
    const b = start(asks, { packs: ["p"], loaded: [] });
    await answer(b, (await actions())[0]!.id, "yes");
    await waiting();
    await b.durable.worker.drain(1000);
    await sql(url, "UPDATE runs SET created_at = created_at - interval '24 hours'");
    expect(await again()).toBe(0);
    // Woken just before, and given up before its event was handled.
    await sql(url, "UPDATE runs SET created_at = created_at + interval '1 hour'");
    expect(await again()).toBe(1);
    await sql(url, "UPDATE runs SET created_at = created_at - interval '1 hour'");
    if (purged) await db.transaction((tx) => runRecords.purge(tx));
    start(asks, { packs: ["p"] });
    await ended("failed");
    await expect.poll(async () => (await answers()).at(-1)).toBe(SORRY);
    expect({ asked: asked.length, cards: cards.length, runs: (await runs()).length }).toEqual({ asked: 1, cards: 1, runs: 1 });
  });

  it.each<[string, Partial<PodOptions>]>([
    ["with the log switched off", { logged: false }],
    ["under `runs: record`", { runs: "record" }],
  ])("does not start again %s: it would ask for the same approval once more", async (_, o) => {
    const a = start((n, t) => (n === 0 ? calls(["ask_boss", { q: "go?" }, "c1"], ["wait", { minutes: 5 }, "c2"]) : asks(n, t)));
    await a.mention("Ev1", ASK_TS, "ask");
    await waiting();
    await answer(a, (await actions())[0]!.id, "yes");
    await pods.pop()!.stop();
    const b = start(asks, o);
    await fire();
    await expect.poll(answers, { timeout: 5000 }).toEqual(["not here any more"]);
    await idle();
    expect(b.goings).toEqual([{ waited: true, goesOn: true }]);
    if (o.runs) {
      // Its first event again: the router may choose its route once more.
      await sql(url, "UPDATE inbox_events SET state = 'queued', epoch = NULL, not_before = NULL WHERE kind = 'slack.task'");
      await idle();
      expect(b.goings).toHaveLength(2);
    }
    expect({ asked: asked.length, cards: cards.length }).toEqual({ asked: 1, cards: 1 });
  });

  it("starts nothing in place of a run that was to go on, as when a deletion comes in between", async () => {
    const p = start(asks);
    await p.mention("Ev1", ASK_TS, "ask");
    await waiting();
    await sql(url, "UPDATE runs SET prompt = NULL, from_seq = (SELECT max(seq) FROM session_entries), state = 'queued', waiting_for = waiting_for || '{\"for\": []}'");
    const [{ id, event }] = (await sql(url, "SELECT id, event_id AS event FROM runs")) as [{ id: string; event: string }];
    const key = `slack:T1:C1:${ASK_TS}`;
    const spec = { name: "answer", work: "chat" as const, route: "kb", key, place: "slack:T1:C1", private: false };
    const run = (fails = false) => ({
      owner: "x",
      team: "T1",
      signal: new AbortController().signal,
      write: <T>(fn: (tx: Tx) => Promise<T>) => (fails ? Promise.reject(new Error("transaction rolled back")) : db.transaction(fn)),
      replies: 0,
      pending: new Set<Promise<unknown>>(),
    });
    const begin = (goesOn: boolean, fails = false) =>
      cause.run({ keys: [key], at: new Date().toISOString(), event: { id: event, key: "slack:Ev1" } }, () =>
        inboxRun.run(run(fails), () => p.sessionLog.start({ ...spec, ...(goesOn && { goesOn }) })),
      );
    // Its event is handled again, and then asks for a new one.
    await expect(begin(true)).rejects.toThrow(Interrupted);
    expect(await states()).toEqual(["queued"]);
    // Nor unrecorded, when the database does not take it.
    await expect(begin(true, true)).rejects.toThrow("cannot go on");
    expect(await begin(false, true)).toBeUndefined();
    expect(await begin(false)).toMatchObject({ id });
  });

  it("starts again when a deletion that came before it was asked took its end, before that was told", async () => {
    const a = start(asks, { diesAfter: (e) => e.kind === "result" });
    await a.mention("Ev1", ASK_TS, "ask");
    await expect.poll(states, { timeout: 10_000 }).toEqual(["waiting"]);
    await idle();
    await answer(a, (await actions())[0]!.id, "yes");
    await expect.poll(states, { timeout: 10_000 }).toEqual(["done"]);
    await sql(url, "DELETE FROM session_entries");
    start(() => says("from the beginning"));
    await expect.poll(answers, { timeout: 10_000 }).toEqual(["from the beginning"]);
    await ended("done");
  });

  it("is still its route's when it started again after a deletion, and can no longer go on from the log", async () => {
    const a = start(later);
    await a.mention("Ev1", ASK_TS, "ask");
    await waiting();
    await pods.pop()!.stop();
    // As when somebody's own data came into the thread before it started again, and its Pod was lost then.
    await sql(url, "UPDATE runs SET resumable = false, prompt = NULL, from_seq = (SELECT max(seq) FROM session_entries)");
    const b = start(() => says("from the beginning"));
    await fire();
    await ended("done");
    expect(await answers()).toEqual(["from the beginning"]);
    expect(b.goings).toEqual([{ route: "kb", waited: true, goesOn: false }]);
  });

  it("is answered once when it is private by the time it starts again, though its first event was never done", async () => {
    const a = start(later);
    await a.mention("Ev1", ASK_TS, "ask");
    await waiting();
    await pods.pop()!.stop();
    await sql(url, "UPDATE runs SET prompt = NULL, from_seq = (SELECT max(seq) FROM session_entries)");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const slow = repeatable({ ...query, execute: async () => (await held, text("rows")) } satisfies AgentTool<any>);
    const theirs = { ts: "1796549999.000001", userId: "UBOT1", userName: "moose", text: "private", metadata: { event_type: ASKER_EVENT } } as SlackMessage;
    const b = start((n) => (n === 0 ? calls(["o2__SearchSQL", { q: "a" }, "c1"]) : says("the answer")), { tools: [slow], read: () => [theirs] });
    await fire();
    await expect.poll(async () => (await sql(url, "SELECT 1 FROM runs WHERE private AND state = 'running'")).length, { timeout: 10_000 }).toBe(1);
    await sql(url, "UPDATE inbox_events SET state = 'queued', epoch = NULL WHERE kind = 'slack.task'");
    await expect.poll(() => b.goings.length, { timeout: 10_000 }).toBe(2);
    await expect.poll(async () => (await sql(url, "SELECT 1 FROM inbox_events WHERE kind = 'slack.task' AND state = 'done'")).length, { timeout: 10_000 }).toBe(1);
    release();
    await ended("done");
    expect(await answers()).toEqual(["the answer"]);
    expect(asked).toHaveLength(3);
  });

  it("starts again in its own event when a deletion comes as it is to go on", async () => {
    let reads = 0;
    const p = start((n) => (n === 0 && asked.length === 1 ? calls(["wait", { minutes: 30 }, "c1"]) : says("the answer")), {
      // The thread is read after its run was found, and before that goes on.
      read: async () => {
        if (++reads === 2) await sql(url, "UPDATE runs SET prompt = NULL, from_seq = (SELECT max(seq) FROM session_entries)");
        return [];
      },
    });
    await p.mention("Ev1", ASK_TS, "ask");
    await waiting();
    await fire();
    await ended("done");
    await expect.poll(answers).toEqual(["the answer"]);
    expect(asked[1]!.messages.filter((m) => m.role !== "system")).toHaveLength(1);
  });

  it("is not woken in the hour before it is given up, and can be cancelled still", async () => {
    const p = start(asks);
    await p.mention("Ev1", ASK_TS, "ask");
    await waiting();
    await sql(url, "UPDATE runs SET created_at = created_at - interval '24 hours'");
    await answer(p, (await actions())[0]!.id, "yes");
    expect(await states()).toEqual(["waiting"]);
    expect(await p.click("U7", (await buttons())[0]!)).toContain("Cancelled");
    expect(await states()).toEqual(["cancelled"]);
  });

  it("goes on with what it was sent, whatever the thread says by then", async () => {
    const thread: SlackMessage[] = [];
    const p = start(asks, { read: () => thread });
    await p.mention("Ev1", ASK_TS, "ask");
    await waiting();
    // An answer with somebody's own data: a run that starts now is for its asker alone.
    thread.push({ ts: "1796549999.000001", userId: "UBOT1", userName: "moose", text: "private", metadata: { event_type: ASKER_EVENT } } as SlackMessage);
    await answer(p, (await actions())[0]!.id, "yes");
    await ended("done");
    await expect.poll(answers).toEqual(["done with succeeded: yes"]);
    expect(transcriptText(asked[1]!)).not.toContain("private");
    expect(cards).toHaveLength(1);
  });

  it("writes down once that something is missing", async () => {
    const a = start(asks, { packs: ["p"] });
    await a.mention("Ev1", ASK_TS, "ask");
    await waiting();
    await pods.pop()!.stop();
    const b = start(asks, { packs: ["p"], loaded: [] });
    await answer(b, (await actions())[0]!.id, "yes");
    await waiting();
    for (let i = 0; i < 3; i++) {
      await again();
      await waiting();
    }
    expect((await sql(url, "SELECT body->>'note' AS note FROM session_entries WHERE kind = 'note' ORDER BY seq")).map((r) => r.note)).toEqual([
      "waits",
      "went on after it had waited",
      "cannot go on yet",
    ]);
  });

  it("does not go on twice when its first event is handled again", async () => {
    const a = start(asks);
    await a.mention("Ev1", ASK_TS, "ask");
    await waiting();
    await pods.pop()!.stop();
    const redo = () => sql(url, "UPDATE inbox_events SET state = 'queued', epoch = NULL, not_before = NULL WHERE kind = 'slack.task'");
    const b = start(asks);
    await redo();
    await waiting();
    await b.durable.worker.drain(1000);
    await answer(b, (await actions())[0]!.id, "yes");
    await redo();
    const c = start(asks);
    await ended("done");
    await redo();
    await idle();
    // It is for its route each time, though the run has another event by now.
    expect(c.goings).toEqual(Array(3).fill({ route: "kb", waited: true, goesOn: true }));
    await expect.poll(texts).toEqual([expect.stringContaining("Waiting for"), "done with succeeded: yes"]);
    expect(asked).toHaveLength(2);
    expect(await runs()).toHaveLength(1);
  });

  it("ends when its route is gone", async () => {
    const a = start(later);
    await a.mention("Ev1", ASK_TS, "ask");
    await waiting();
    await pods.pop()!.stop();
    start(later, { routeGone: true });
    await fire();
    await ended("cancelled");
    await expect.poll(answers).toEqual(["not here any more"]);
    expect(asked).toHaveLength(1);
  });

  it.each([
    ["with `runs: record`", { runs: "record" as const }],
    ["for the asker alone", { ephemeral: true }],
    ["without `waits`", { waits: false }],
  ])("is not offered %s", async (_, o) => {
    const p = start(() => says("the answer"), o);
    await p.mention("Ev1", ASK_TS, "ask");
    await idle();
    await expect.poll(() => asked.length).toBe(1);
    expect(getCurrentTools(asked[0]!.messages).map((t) => t.name)).not.toContain("wait");
  });
});
