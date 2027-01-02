import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { HandoverCommands, renderNote } from "../src/handover/commands.js";
import { draftNote } from "../src/handover/draft.js";
import { PgInbox } from "../src/inbox/pg.js";
import type { SlackReader } from "../src/integrations/slack.js";
import { PgWorkspaceJobs } from "../src/job-queue/pg-store.js";
import type { LlmClient } from "../src/llm/client.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { buildRoutes } from "../src/router/registry.js";
import { inFlow } from "../src/sessions/cause.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Tx } from "../src/store/index.js";
import { sessionKey } from "../src/store/sessions.js";
import { Router } from "../src/router/index.js";
import { PgTasks } from "../src/tasks/store.js";
import { PgTimers } from "../src/timers/store.js";
import type { Task } from "../src/task.js";
import type { TriageMemory } from "../src/triage/followup.js";

const memory = {
  answer: {
    summary: "Disk is full [E1] [E9].",
    cause: "logs [E1]",
    actions: [{ action: "rotate logs", who: "owner" }],
    evidence: [
      { id: "E1", label: "disk at 100%" },
      { id: "E9", label: "made up" },
    ],
  },
  evidence: [{ id: "E1" }, { id: "E2" }],
} as unknown as TriageMemory;

const llm = (reply: string, seen: { purpose?: string; text: string }[] = []): LlmClient => ({
  chat: async (messages, o) => {
    seen.push({ ...(o?.purpose && { purpose: o.purpose }), text: messages.map((m) => m.content).join("\n") });
    return { text: reply, usage: { promptTokens: 0, completionTokens: 0 } };
  },
});

it("drafts with the model, keeping only the triage's evidence ids, and from records without one", async () => {
  const seen: { purpose?: string; text: string }[] = [];
  const reply = JSON.stringify({ ruledOut: "network [E1][E7]", nextStep: "model's step", goal: "" });
  const note = await draftNote(llm(reply, seen), { title: "T", personNextStep: "mine", transcripts: ["#1 a: hi"], memory }, () => {});
  expect(seen[0]!.purpose).toBe("handover");
  expect(note).toMatchObject({ goal: "T", ruledOut: "network [E1]", nextStep: "mine", conclusion: "Disk is full [E1] . Cause: logs [E1]", evidence: [{ id: "E1", label: "disk at 100%" }] });
  const errors: unknown[] = [];
  const plain = await draftNote(llm("not json"), { title: "T", transcripts: ["x"], memory }, (e) => errors.push(e));
  expect(errors).toHaveLength(1);
  expect(plain.nextStep).toBe("rotate logs (owner)");
});

it("keeps a secret of the triage's answer from the model, and one the model writes out of the note", async () => {
  const canary = `glpat-${"c4n4".repeat(6)}`;
  const seen: { purpose?: string; text: string }[] = [];
  const answer = { ...memory.answer!, summary: `saw ${canary}` };
  const note = await draftNote(llm(JSON.stringify({ done: `used ${canary}` }), seen), { title: "T", transcripts: ["#1 a: hi"], memory: { ...memory, answer } }, () => {});
  expect(seen[0]!.text).toContain("saw [REDACTED]");
  expect(seen[0]!.text).not.toContain(canary);
  expect(note.done).toBe("used [REDACTED]");
  expect(JSON.stringify(note)).not.toContain(canary);
});

it("drops every id the note does not list, grouped ones too", async () => {
  const reply = JSON.stringify({ ruledOut: "a [E7, E9] b (E1, E2) c \uff08E2\u3001E1\uff09" });
  const note = await draftNote(llm(reply), { title: "T", transcripts: ["x"], memory }, () => {});
  expect(note.ruledOut).toBe("a  b [E1] c [E1]");
});

it("leaves a code in the title, and in text drafted without a triage", async () => {
  const s = { title: "Washer stops with (E15)", transcripts: ["x"] };
  const note = await draftNote(llm(JSON.stringify({ done: "reset [E101]" })), s, () => {});
  expect(note).toMatchObject({ goal: s.title, done: "reset [E101]" });
  expect((await draftNote(llm("{}"), { ...s, memory }, () => {})).goal).toBe(s.title);
});

it("answers `handover` to the sender alone", async () => {
  const sent: unknown[] = [];
  const notifier = { reply: async () => void sent.push("reply"), react: async () => {}, ephemeral: async (_t: unknown, user: string, text: string) => void sent.push([user, text]) };
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;
  const routes = buildRoutes({ cfg: { routes: {} }, skills: [], context: () => undefined, notifier, log, handover: () => ({ run: async (t) => `ran ${t.text}` }) });
  await new Router({ botName: "bot", notifier, routes, log }).handle({ id: "e", source: "slack", actor: { id: "U1" }, text: "handover list", reply: { kind: "slack", channel: "C1" } });
  expect(sent).toEqual([["U1", "ran handover list"]]);
});

it("escapes what people and models wrote", () => {
  const note = { goal: "<!channel>", conclusion: "", done: "", ruledOut: "", openQuestions: "", nextStep: "", deadline: "", evidence: [], hidden: 0, unread: 0, threads: [] };
  expect(renderNote("<@U1>", note)).not.toMatch(/<[!@]/);
});

it("is off by default, needs the database, and is never the model's choice", () => {
  const load = (config: string) => loadConfig({ MOOSE_CONFIG: "c.yaml", SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y" }, () => config);
  expect(load("{}").handover.enabled).toBe(false);
  expect(() => load("handover: { enabled: true }")).toThrow("needs database");
  const routes = (on: boolean) =>
    buildRoutes({ cfg: { routes: {} }, skills: [], context: () => undefined, notifier: {} as never, log: {} as never, ...(on && { handover: () => ({ run: async () => "" }) }) });
  const route = routes(true).find((r) => r.name === "handover")!;
  expect(route.offered!({} as never)).toBe(false);
  expect(
    routes(false)
      .find((r) => r.name === "handover")!
      .available({} as never),
  ).toBe(false);
  for (const text of ["handover", "handover <@U2>", "handover all <@U2> team=dev", "handover send all", "handover reject x too busy"]) {
    expect(
      route.triggers.some((t) => t.test(text)),
      text,
    ).toBe(true);
  }
  for (const text of ["handover to <@U2> please", "how do we do handover?"])
    expect(
      route.triggers.some((t) => t.test(text)),
      text,
    ).toBe(false);
});

// MOOSE_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;

describe.skipIf(!admin)("handover on PostgreSQL", () => {
  const name = `t_${randomBytes(6).toString("hex")}`;
  const quiet = { info: () => {}, warn: () => {}, error: () => {} };
  const sessions = new PgSessions();
  const tasks = new PgTasks({ jobs: new PgWorkspaceJobs(), timers: new PgTimers(), inbox: new PgInbox() });
  const prompts: { text: string }[] = [];
  let db: Database;
  let commands: HandoverCommands;

  const server = async (text: string) => {
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    await c.query(text).finally(() => c.end());
  };
  beforeAll(async () => {
    await server(`CREATE DATABASE ${name}`);
    const url = new URL(admin!);
    url.pathname = `/${name}`;
    await migrate({ url: url.href, log: quiet });
    db = new Database({ url: url.href, poolSize: 8, queryTimeoutMs: 20_000, log: quiet, migrationsDir: MIGRATIONS_DIR });
    commands = new HandoverCommands({
      db,
      tasks,
      outbox: new PgReplyOutbox(),
      wake: () => {},
      llm: llm(JSON.stringify({ openQuestions: "why now?" }), prompts),
      memory: async () => memory,
      allowedUsers: [],
      emailDomains: ["example.com"],
      log: quiet,
    });
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  const sql = async (text: string, values?: unknown[]) => (await tx((t) => pgTx(t).query(text, values))).rows as any[];
  beforeEach(async () => {
    prompts.length = 0;
    await sql("TRUNCATE tasks, task_events, task_handovers, sessions, session_keys, reply_outbox CASCADE");
  });

  const slack = {
    botWorkspace: async () => ({ teamId: "T1" }),
    openDm: async (id: string) => {
      if (id === "UNODM") throw new Error("missing_scope");
      return `D${id}`;
    },
    userIdentity: async (id: string) => {
      if (id === "UFLAKY") throw new Error("ratelimited");
      return { bot: false, deleted: false, guest: id === "UGUEST", stranger: false, email: `${id.toLowerCase()}@example.com` };
    },
    channel: async (id: string) => ({ id, name: id, kind: id.startsWith("CPUB") ? "public" : "private" }),
    permalink: async (c: string, ts: string) => `https://example.com/${c}/${ts}`,
    thread: async (c: string, ts: string) =>
      c === "CPUBNOREAD" ? Promise.reject(new Error("not_in_channel")) : [{ ts: "1.0", userName: "a", text: c === "CPUB" ? `public words ${ts}` : "secret words", files: [], bot: false }],
  } as unknown as SlackReader;

  const say = (user: string, text: string, o: { channel?: string; thread?: string } = {}) =>
    commands.run(
      {
        id: randomUUID(),
        source: "slack",
        actor: { id: user },
        text,
        reply: { kind: "slack", channel: o.channel ?? "D1" },
        ...(o.thread && { thread: { ts: o.thread } }),
      } as Task,
      slack,
    );

  const task = async (channel = "CPUB", owner = "slack:UANN", ts = "1.0") =>
    tx(async (t) => {
      const { sessionId } = await sessions.resolve(t, sessionKey.slack("T1", channel, ts));
      return (await tasks.create(t, { sessionId, title: "disk alert", source: "slack", owner, actor: "test" })).id;
    });
  const get = async (id: string) => (await tx((t) => tasks.get(t, id)))!;
  const handoverId = async () => (await sql("SELECT id FROM task_handovers ORDER BY created_at DESC LIMIT 1"))[0].id as string;
  const dms = async () => (await sql("SELECT target->>'channel' AS to, body->>'text' AS text FROM reply_outbox ORDER BY seq")) as { to: string; text: string }[];
  const steps = async (id: string) => (await tx((t) => tasks.timeline(t, id)))!.flatMap((i) => (i.type === "change" && i.action === "handover" ? [(i.after as { step: string }).step] : []));

  it("moves the task only when the receiver accepts, and records each step", async () => {
    const id = await task();
    const draft = await say("UANN", "handover <@UBOB> team=dev", { channel: "CPUB", thread: "1.0" });
    expect(draft).toContain("why now?");
    expect(draft).toContain("[E1] disk at 100%");
    const h = await handoverId();
    expect(await dms()).toEqual([]);
    expect(await say("UBOB", `handover accept ${h}`)).toContain("no such handover");
    expect(await say("UBOB", `handover show ${h}`)).toContain("no such handover");
    expect(await say("UEVE", `handover send ${h}`)).toContain("no such handover");
    await say("UANN", `handover edit ${h} deadline Friday &lt;EOD&gt;`);
    expect(await say("UANN", `handover send ${h}`)).toContain("You stay responsible");
    expect((await get(id)).owner).toBe("slack:UANN");
    const [offer] = await dms();
    expect(offer).toMatchObject({ to: "DUBOB" });
    expect(offer!.text).toContain("Friday &lt;EOD&gt;");
    expect(await say("UANN", `handover accept ${h}`)).toContain("no such handover");
    expect(await say("UBOB", `handover accept ${h}`)).toContain("It is yours now");
    // The receiver's verified email, as `tasks add` records an owner.
    expect(await get(id)).toMatchObject({ owner: "ubob@example.com", team: "dev" });
    expect(await say("UBOB", `handover accept ${h}`)).toContain("is accepted");
    expect(await say("UANN", "handover <@UBOB>", { channel: "CPUB", thread: "1.0" })).toContain("Only its owner");
    expect(await steps(id)).toEqual(["drafted", "offered", "accepted"]);
  });

  it("leaves the owner on reject and withdraw", async () => {
    const id = await task();
    await say("UANN", `handover ${id} <@UBOB>`);
    await say("UANN", "handover send all");
    const h = await handoverId();
    expect(await say("UANN", `handover ${id} <@UEVE>`)).toContain("already offered");
    expect(await say("UBOB", `handover reject ${h} on leave`)).toContain("stays with its owner");
    expect((await get(id)).owner).toBe("slack:UANN");
    expect((await dms()).at(-1)).toMatchObject({ to: "DUANN", text: expect.stringContaining("on leave") });
    await say("UANN", `handover ${id} <@UBOB>`);
    await say("UANN", "handover send all");
    const again = await handoverId();
    await say("UANN", `handover withdraw ${again}`);
    expect(await say("UBOB", `handover accept ${again}`)).toContain("is withdrawn");
    expect((await get(id)).owner).toBe("slack:UANN");
    expect(await steps(id)).toEqual(["drafted", "offered", "rejected", "drafted", "offered", "withdrawn"]);
  });

  it("copies nothing from a private thread, and says so", async () => {
    await task("CPRIV");
    const draft = await say("UANN", "handover <@UBOB>", { channel: "CPRIV", thread: "1.0" });
    expect(draft).toContain("Hidden: 1 private thread");
    expect(draft).not.toContain("[E1]");
    expect(JSON.stringify(await sql("SELECT note FROM task_handovers"))).not.toContain("secret words");
    expect(prompts.map((p) => p.text).join()).not.toContain("secret words");
  });

  it("refuses guests, strangers to the task and the sender", async () => {
    const id = await task();
    expect(await say("UGUEST", "handover list")).toContain("Only company members");
    expect(await say("UANN", `handover ${id} <@UGUEST>`)).toContain("can't hand a task");
    expect(await say("UANN", `handover ${id} <@UANN>`)).toContain("yourself");
    expect(await say("UEVE", `handover ${id} <@UBOB>`)).toContain("Only its owner");
    expect(prompts).toEqual([]);
  });

  it("drafts every open task of the owner at once", async () => {
    await task("CPUB", "slack:UANN", "1.0");
    await task("CPUB", "uann@example.com", "2.0");
    await task("CPUB", "slack:UEVE", "3.0");
    const drafts = await say("UANN", "handover all <@UBOB>");
    // Ids and titles only; `show` has the note.
    expect(drafts).toContain(await handoverId());
    expect(drafts).not.toContain("why now?");
    expect(await say("UANN", `handover show ${await handoverId()}`)).toContain("why now?");
    expect(await say("UANN", "handover send all")).toMatch(/Sent to[\s\S]*Sent to/);
    expect((await dms()).map((d) => d.to)).toEqual(["DUBOB", "DUBOB"]);
  });

  it("reaches every task over repeated `handover all`, keeping what was drafted", async () => {
    for (let i = 1; i <= 12; i++) await task("CPUB", i % 2 ? "slack:UANN" : "uann@example.com", `${i}.0`);
    expect(await say("UANN", "handover all <@UBOB>")).toContain("2 more open tasks");
    await say("UANN", `handover edit ${await handoverId()} done kept`);
    prompts.length = 0;
    expect(await say("UANN", "handover all <@UBOB>")).toContain("10 of your open tasks already have");
    expect(prompts).toHaveLength(2);
    expect(await sql("SELECT 1 FROM task_handovers WHERE state = 'draft'")).toHaveLength(12);
    expect(await sql("SELECT 1 FROM task_handovers WHERE note->>'done' = 'kept'")).toHaveLength(1);
    expect(await say("UANN", "handover all <@UBOB>")).toContain("12 of your open tasks already have");
  });

  it("sends nothing to whoever an earlier `handover all` named", async () => {
    for (let i = 1; i <= 12; i++) await task("CPUB", "slack:UANN", `${i}.0`);
    await say("UANN", "handover all <@UEVE>");
    await say("UANN", "handover all <@UEVE>");
    const again = await say("UANN", "handover all <@UBOB>");
    expect(again).toContain("Withdrew 12 earlier drafts");
    expect(again).toContain("2 more open tasks");
    await say("UANN", "handover send all");
    expect((await dms()).map((d) => d.to)).toEqual(Array(10).fill("DUBOB"));
    // Another team is another offer.
    await sql("TRUNCATE task_handovers");
    await say("UANN", "handover all <@UBOB>");
    expect(await say("UANN", "handover all <@UBOB> team=dev")).toContain("Withdrew 10 earlier drafts");
    expect(await sql("SELECT 1 FROM task_handovers WHERE state = 'draft' AND to_team IS NULL")).toEqual([]);
  }, 30_000);

  it("closes an unanswered offer of a task that ended", async () => {
    const id = await task();
    await say("UANN", `handover ${id} <@UBOB>`);
    await say("UANN", "handover send all");
    await sql("UPDATE task_handovers SET offered_at = now() - interval '31 minutes'");
    await tx((t) => tasks.cancel(t, id, "test"));
    await commands.remind();
    expect((await sql("SELECT state FROM task_handovers"))[0].state).toBe("withdrawn");
    expect((await dms()).map((d) => d.to)).toEqual(["DUBOB"]);
    expect(await steps(id)).toEqual(["drafted", "offered", "withdrawn"]);
  });

  it("takes one person's two forms of owner for the same", async () => {
    const before = await task("CPUB", "slack:UANN", "1.0");
    const after = await task("CPUB", "uann@example.com", "2.0");
    for (const id of [before, after]) {
      await say("UANN", `handover ${id} <@UBOB>`);
      expect(await say("UANN", "handover send all")).toContain("Sent to");
      await say("UBOB", `handover accept ${await handoverId()}`);
      expect((await get(id)).owner).toBe("ubob@example.com");
      // And back: the new owner is recognized by the email the task records.
      await say("UBOB", `handover ${id} <@UANN>`);
      expect(await say("UBOB", "handover send all")).toContain("Sent to");
      await say("UANN", `handover reject ${await handoverId()}`);
    }
  });

  it("reads a command with the sentence's punctuation", async () => {
    const id = await task();
    await say("UANN", `handover ${id} <@UBOB> team=dev.`);
    const h = await handoverId();
    expect(await say("UANN", "handover list!")).toContain(h);
    expect(await say("UANN", "handover send all.")).toContain("Sent to");
    expect(await say("UBOB", `handover accept ${h}.`)).toContain("It is yours now");
    expect((await get(id)).team).toBe("dev");
  });

  it("counts what it did not read, and reads the latest threads first", async () => {
    const id = await task("CPRIV", "slack:UANN", "9.0");
    const { sessionId } = (await sql('SELECT session_id AS "sessionId" FROM tasks WHERE id = $1', [id]))[0];
    const bind = (channel: string, ts: string) => tx((t) => sessions.bind(t, sessionId, sessionKey.slack("T1", channel, ts)));
    for (const ts of ["8.0", "7.0", "6.0"]) await bind("CPRIV", ts);
    await bind("CPUBNOREAD", "5.0");
    for (const ts of ["4.0", "3.0", "2.0", "1.0"]) await bind("CPUB", ts);
    const draft = await say("UANN", `handover ${id} <@UBOB>`);
    expect(draft).toContain("Hidden: 4 private thread");
    // One Slack refused, one over the limit of three.
    expect(draft).toContain("Not read: 2 thread");
    expect(draft).toContain("why now?");
    expect(prompts[0]!.text.match(/public words [\d.]+/g)).toEqual(["public words 4.0", "public words 3.0", "public words 2.0"]);
  });

  it("says when Slack could not be asked about the receiver, or opened no DM", async () => {
    const id = await task();
    expect(await say("UANN", `handover ${id} <@UFLAKY>`)).toContain("try again shortly");
    expect(await say("UANN", `handover ${id} <@UNODM>`)).toContain("couldn't open the direct messages");
    expect(await sql("SELECT 1 FROM task_handovers")).toEqual([]);
  });

  it("reminds without deadlocking an answer that holds the task", async () => {
    const id = await task();
    await say("UANN", `handover ${id} <@UBOB>`);
    await say("UANN", "handover send all");
    const h = await handoverId();
    await sql("UPDATE task_handovers SET offered_at = now() - interval '31 minutes'");
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const answering = tx(async (t) => {
      await tasks.locked(t, id);
      held();
      await new Promise((r) => setTimeout(r, 300));
      // As `change` goes on: the handover after the task.
      await pgTx(t).query("SELECT 1 FROM task_handovers WHERE id = $1 FOR UPDATE", [h]);
    });
    await holding;
    // Outside the transaction's async context, as the poller is.
    const reminding = commands.remind();
    await answering;
    await reminding;
    expect((await dms()).map((d) => d.to)).toEqual(["DUBOB", "DUANN"]);
  });

  it("reminds the owner once of an unanswered offer", async () => {
    const id = await task();
    await say("UANN", `handover ${id} <@UBOB>`);
    const flowId = randomUUID();
    await inFlow({ flowId }, () => say("UANN", "handover send all"));
    await commands.remind();
    expect(await dms()).toHaveLength(1);
    await sql("UPDATE task_handovers SET offered_at = now() - interval '31 minutes'");
    await commands.remind();
    await commands.remind();
    expect((await dms()).map((d) => d.to)).toEqual(["DUBOB", "DUANN"]);
    expect(await steps(id)).toEqual(["drafted", "offered", "reminded"]);
    // The reminder is in the offer's flow.
    expect(await sql("SELECT DISTINCT flow_id FROM reply_outbox")).toEqual([{ flow_id: flowId }]);
  });
});
