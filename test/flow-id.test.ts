import { randomBytes, randomUUID } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj } from "@earendil-works/pi-schema";
import pg from "pg";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PgLateTasks } from "../src/a2a/late.js";
import { FollowUps } from "../src/actions/follow-up.js";
import { ActionService } from "../src/actions/service.js";
import { repeatable } from "../src/agent/parts.js";
import { createWaker, wakeHandler, wakeKind } from "../src/app/wake.js";
import { Catalog } from "../src/catalog/catalog.js";
import { mergeRequestFlow } from "../src/code-changes/store.js";
import { actionsSchema } from "../src/config/actions.js";
import { gitlabSchema } from "../src/config/gitlab.js";
import { writeControlsSchema } from "../src/config/write-controls.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { createGitlabEntry, GITLAB_EVENT } from "../src/entries/gitlab.js";
import { PgHandovers } from "../src/handover/store.js";
import { InboxWorker, PgInbox } from "../src/inbox/index.js";
import { GitlabApi } from "../src/integrations/gitlab.js";
import { jobDoneHandler } from "../src/job-queue/done.js";
import { PgWorkspaceJobs } from "../src/job-queue/pg-store.js";
import { jobEnded } from "../src/job-queue/queue.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import type { RunInput } from "../src/runs/types.js";
import { flow, flowAttribute, inFlow } from "../src/sessions/cause.js";
import { PgSessions, type NewEntry } from "../src/sessions/pg.js";
import type { Tx } from "../src/store/index.js";
import { PgTasks } from "../src/tasks/store.js";
import { Tickets } from "../src/tickets/index.js";
import { fireDueTimers, type TimerHandler } from "../src/timers/index.js";
import { PgTimers } from "../src/timers/store.js";
import { MemoryTriageState } from "../src/triage/state.js";
import { PgWriteControls } from "../src/write-controls/postgres.js";
import { callTool, say, scripted } from "./fake-stream.js";
import { FAKE_SLACK_SQL, pod, type PodOptions } from "./fixtures/inbox-pod.js";

// One id for everything that follows from one event (docs/design/034-platform-boundaries.md §4). Needs
// MOOSE_TEST_DATABASE_URL (see database.test.ts).
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const OWNER = "U0OWNER";
const TABLES = ["inbox_events", "runs", "actions", "workspace_jobs", "timers", "tickets", "reply_outbox", "a2a_tasks"];

describe.skipIf(!admin)("the flow's id on PostgreSQL", { timeout: 40_000 }, () => {
  const name = `t_flow_${randomBytes(6).toString("hex")}`;
  const [inbox, timers, outbox, sessions] = [new PgInbox(), new PgTimers(), new PgReplyOutbox(), new PgSessions()];
  const wake: TimerHandler = async (tx, t) => void (await inbox.add(tx, { source: "timer", dedupeKey: t.id, sessionId: t.sessionId, kind: "timer", payload: {} }));
  let url: string;
  let db: Database;
  const pods: ReturnType<typeof pod>[] = [];
  const workers: InboxWorker[] = [];

  async function server(text: string) {
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    await c.query(text).finally(() => c.end());
  }
  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  const sql = async (text: string, values: unknown[] = []) => (await tx((t) => pgTx(t).query(text, values))).rows as Record<string, any>[];
  /** The ids in `table`, each once. */
  const flows = async (table: string) => (await sql(`SELECT DISTINCT flow_id FROM ${table}`)).map((r) => r.flow_id as string | null);
  const job = (sessionId: string, key: string = randomUUID()) => ({ idempotencyKey: key, sessionId, kind: "code" as const, spec: {} });

  beforeAll(async () => {
    await server(`CREATE DATABASE ${name}`);
    url = Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
    await migrate({ url, log: quiet });
    db = new Database({ url, poolSize: 8, queryTimeoutMs: 5000, log: quiet });
    await sql(FAKE_SLACK_SQL);
  });
  beforeEach(() =>
    sql(
      `TRUNCATE ${TABLES}, fake_slack, session_leases, sessions, session_keys, session_entries, session_merges, session_erasures, run_prompts, action_audit, action_follow_ups, alert_incidents, code_changes, tasks, task_events, task_handovers, gitlab_reconcile CASCADE`,
    ),
  );
  afterEach(async () => {
    await Promise.all([...workers.splice(0).map((w) => w.drain(1000)), ...pods.splice(0).map((p) => p.stop())]);
  });
  afterAll(async () => {
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });

  const start = (o: Partial<PodOptions>) => {
    const p = pod({ url, name: `p${pods.length}`, logged: true, runs: "resume", ...o });
    pods.push(p);
    return p;
  };
  const idle = () => expect.poll(async () => (await sql("SELECT 1 FROM inbox_events WHERE kind <> 'timer' AND state NOT IN ('done', 'dead')")).length, { timeout: 20_000, interval: 50 }).toBe(0);

  function actions(sessionLog?: ReturnType<typeof pod>["sessionLog"]) {
    const catalog = Catalog.from([
      {
        name: "c.yaml",
        text: `
default: { team: d, channels: [C0DEF], oncall: { name: d, url: "https://example.com/d" } }
services:
  - { name: api, team: pay, channels: [C0PAY], oncall: { name: o, slack: ${OWNER} }, runtime: [{ cluster: prod-1, namespaces: [pay, pay2] }] }
`,
      },
    ]);
    const checked = new Set<string>();
    const lines: Record<string, unknown>[] = [];
    const log = pino({ mixin: flowAttribute }, { write: (l: string) => void lines.push(JSON.parse(l)) });
    const post = async () => "1.1";
    const service = new ActionService({
      cfg: actionsSchema.parse({ clusters: { "prod-1": { environment: "production", namespaces: ["pay", "pay2"] } }, verify: { enabled: true } }),
      db,
      controls: new PgWriteControls(writeControlsSchema.parse({ sre: [OWNER], onCall: [OWNER], freezes: [] }).freezes),
      catalog,
      sessionLog,
      log,
      auditors: [OWNER],
      cards: { post, update: async () => {}, notice: async () => {} },
      groupMembers: async () => [],
    } as never);
    const checks = new FollowUps({
      db,
      service,
      cards: { post },
      sessionLog,
      log,
      settleMinutes: 0,
      recheckMinutes: 0,
      cluster: async (t: { namespace: string }) => (checked.add(`${t.namespace} ${flow.getStore()}`), { status: "ok" as const, detail: "d", pods: [] }),
      alert: async () => ({ status: "clear", detail: "x" }),
    });
    return { service, checks, checked, lines };
  }

  it("carries one id from a message through its run, action, job, timer and ticket to the run and reply that follow, and tells no model", async () => {
    const sent: unknown[] = [];
    let acted = 0;
    let p!: ReturnType<typeof pod>;
    let a!: ReturnType<typeof actions>;
    const tickets = new Tickets({ db, jira: {} as never, log: quiet, settled: { test: async () => {} } } as never);
    const act: AgentTool<any> = {
      name: "act",
      label: "a",
      description: "Acts",
      parameters: obj({}) as never,
      execute: async () => {
        // Two flows with one target would share its action.
        const n = acted++;
        const proposed = await a.service.propose({ namespace: n ? "pay2" : "pay", name: "api", requester: OWNER, reason: "r", channel: "C1", threadTs: String(n) });
        if (!proposed.ok) throw new Error(proposed.message);
        await tx(async (t) => {
          const session = randomUUID();
          await new PgWorkspaceJobs().enqueue(t, job(session));
          await timers.schedule(t, { sessionId: session, key: session, dueAt: new Date(Date.now() - 1000), purpose: "p", data: {} });
          await tickets.request(t, { source: "test", key: session, project: "OPS", type: "Task", summary: "s", description: [{ text: "d" }], labels: [] }, 1000);
          await new PgLateTasks().add(t, { agent: "x", taskId: session, thread: { channel: "C1", threadTs: "1.1" }, lang: "en", deadlineAt: new Date(Date.now() + 60_000) } as never);
        });
        return { content: [{ type: "text", text: "done" }], details: {} };
      },
    };
    p = start({
      agent: {
        tools: [act],
        model: (m, context, options) => {
          sent.push(structuredClone({ context: JSON.parse(JSON.stringify(context)), headers: options?.headers, metadata: options?.metadata }));
          return scripted([context.messages.some((x) => x.role === "assistant") || JSON.stringify(context.messages).includes("go on") ? say("the answer") : callTool("act", {}, "c1")])(
            m,
            context,
            options,
          );
        },
      },
    });
    a = actions(p.sessionLog);
    await p.mention("Ev1", "1796549900.000001", "ask one");
    await p.mention("Ev2", "1796549901.000001", "ask two");
    await expect.poll(async () => (await sql("SELECT 1 FROM reply_outbox")).length, { timeout: 15_000 }).toBe(2);
    await idle();
    const events = await sql("SELECT id, flow_id FROM inbox_events ORDER BY seq");
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.flow_id === e.id)).toBe(true);
    const ids = events.map((e) => e.id as string).sort();
    for (const table of TABLES) expect({ table, ids: (await flows(table)).sort() }).toEqual({ table, ids });

    // The action's steps and its follow-up run outside the event, in the action's flow.
    for (const { id, params_hash: hash, flow_id: f } of await sql("SELECT id, params_hash, flow_id FROM actions ORDER BY created_at")) {
      expect(await a.service.approve(id, hash, OWNER, "C1")).toMatchObject({ ok: true });
      const claimed = (await a.service.claim("prod-1", "x1"))!;
      expect(claimed.id).toBe(id);
      expect(JSON.stringify(claimed)).not.toContain(f);
      expect(await a.service.finish(id, "x1", "succeeded", "r")).toBe(true);
    }
    while (await a.checks.runOne());
    expect([...a.checked].sort()).toEqual((await sql("SELECT namespace || ' ' || flow_id AS f FROM actions")).map((r) => r.f).sort());
    const of = new Map((await sql("SELECT id, flow_id FROM actions")).map((r) => [r.id, r.flow_id]));
    expect(new Set(a.lines.map((l) => l.msg))).toEqual(new Set(["action proposed", "action decision", "action checked"]));
    for (const l of a.lines) expect(l["moose.flow_id"]).toBe(of.get(l.actionId));

    // Both jobs end; what handles that starts a run and replies with its answer.
    const jobs = new PgWorkspaceJobs();
    const worker = new InboxWorker({ db, inbox, holder: "jobs", log: quiet, settleMs: 0, concurrency: 2, pollMs: 20 });
    workers.push(worker);
    worker.handle(
      "job_done",
      jobDoneHandler({
        db,
        jobs,
        log: quiet,
        byKind: {
          code: {
            async run({ events: [e], sessionId }) {
              const key = `slack:T1:C1:${sessionId}`;
              await tx((t) => sessions.resolve(t, key));
              await p.sessionLog.start({ name: e!.id, work: "chat", route: "after", key, place: "slack:T1:C1", private: false });
              const r = p.agent!.submit({ source: "slack", sessionId, question: "go on" });
              if (!r.ok) throw new Error(r.code);
              const { answer } = await r.run.result;
              return async (t) => void (await outbox.add(t, { idempotencyKey: `after:${e!.id}`, sessionId, target: { kind: "x", channel: "x" }, body: { text: answer } }));
            },
          },
        },
      }),
    );
    await tx(async (t) => {
      for (let i = 0; i < 2; i++) {
        const claimed = (await jobs.claim(t, { kind: "code", runnerId: "r", ttlMs: 60_000 }))!;
        await jobs.complete(t, claimed.lease, { state: "succeeded", result: {} });
        await jobEnded(inbox, t, claimed.job);
      }
    });
    await fireDueTimers({ db, timers, handlers: { p: wake }, log: quiet });
    worker.start();
    await idle();
    expect((await sql("SELECT flow_id FROM runs WHERE route = 'after'")).map((r) => r.flow_id).sort()).toEqual(ids);
    expect(await sql("SELECT body->>'text' AS text, flow_id FROM reply_outbox WHERE idempotency_key LIKE 'after:%' ORDER BY flow_id")).toEqual(ids.map((id) => ({ text: "the answer", flow_id: id })));
    for (const kind of ["job_done", "timer"]) expect((await sql("SELECT flow_id FROM inbox_events WHERE kind = $1", [kind])).map((r) => r.flow_id).sort()).toEqual(ids);

    expect(sent).toHaveLength(6);
    for (const id of ids) expect(JSON.stringify(sent)).not.toContain(id);
  });

  it("keeps the id when a message is delivered again and another Pod goes on with its run", async () => {
    const query = repeatable({
      name: "o2__SearchSQL",
      label: "q",
      description: "q",
      parameters: obj({}) as never,
      execute: async () => ({ content: [{ type: "text" as const, text: "rows" }], details: {} }),
    } satisfies AgentTool<any>);
    const agent: PodOptions["agent"] = {
      tools: [query],
      model: (m, c, o) => scripted([c.messages.some((x) => x.role === "assistant") ? say("the answer") : callTool("o2__SearchSQL", {}, "c1")])(m, c, o),
    };
    let n = 0;
    const lost = start({ agent, diesAfter: (e: NewEntry) => e.kind === "model" && ++n === 2 });
    await lost.mention("Ev1", "1796549900.000001", "ask why");
    await expect.poll(() => n, { timeout: 10_000 }).toBe(2);
    const next = start({ agent });
    await next.mention("Ev1", "1796549900.000001", "ask why");
    await idle();
    const events = await sql("SELECT id, flow_id FROM inbox_events");
    expect(events).toEqual([{ id: events[0]!.id, flow_id: events[0]!.id }]);
    expect(await sql("SELECT epoch, flow_id FROM runs")).toEqual([{ epoch: 2, flow_id: events[0]!.id }]);
    expect(await flows("reply_outbox")).toEqual([events[0]!.id]);
  });

  it("keeps the id of a mention in the triage it hands on, and of an alert in its run and reply", async () => {
    const p = start({ runs: "off" });
    await p.mention("Ev1", "1796549900.000001", "look into this", "1796549775.000001");
    await idle();
    await p.alert("Ev2", "1796549780.000001", { alert_id: "a2", group_key: "g2" });
    await idle();
    const events = await sql("SELECT id, kind, flow_id FROM inbox_events ORDER BY seq");
    expect(events.map((e) => e.kind)).toEqual(["slack.task", "triage.detached", "triage.alert"]);
    const [asked, , alert] = events;
    expect(events.map((e) => e.flow_id)).toEqual([asked!.id, asked!.id, alert!.id]);
    for (const table of ["runs", "reply_outbox"]) expect((await flows(table)).sort()).toEqual([asked!.id, alert!.id].sort());
  });

  describe("of an alert that meets another in one incident", () => {
    const [A, B, C] = ["1796549780.000001", "1796549790.000001", "1796549795.000001"] as const;
    const START = 1796549774980630;
    /** One after the other on one host, so that the first leads. */
    const alert = (p: ReturnType<typeof pod>, ts: string, n: number) =>
      p.alert(`Ev${n}`, ts, {
        alert_id: `a${Math.floor(n)}`,
        alert_name: `Alert${Math.floor(n)}`,
        group_key: `g${n}`,
        group_labels: { host: "h1" },
        firing_started_at: START + n * 1e6,
        priority: n === 1 ? 3 : 1,
      });
    const grouped = (n: number) => expect.poll(async () => (await sql("SELECT 1 FROM alert_incident_members WHERE NOT is_primary")).length, { timeout: 10_000 }).toBe(n);
    /** Holds the runs of the first alert until released. */
    const held = () => {
      let release!: () => void;
      const open = new Promise<void>((r) => (release = r));
      return { release, during: async (i: RunInput) => void (named(i) === "Alert1" && (await open)) };
    };
    const named = (i: RunInput) => (i.context as { alert: { name: string } }).alert.name;
    /** Each alert's event, by the alert's ts. */
    const events = async () =>
      Object.fromEntries((await sql("SELECT id, payload::text AS p FROM inbox_events WHERE kind = 'triage.alert'")).map((e) => [[A, B, C].find((ts) => e.p.includes(ts))!, e.id as string]));
    const runsOf = async (ts: string) => (await sql("SELECT flow_id FROM runs WHERE $1 = ANY(keys) ORDER BY created_at", [`slack:T1:C1:${ts}`])).map((r) => r.flow_id as string | null);
    const repliesOf = async (ts: string) => (await sql("SELECT DISTINCT flow_id FROM reply_outbox WHERE target->>'threadTs' = $1", [ts])).map((r) => r.flow_id as string | null);
    const seenByNobody = async (p: ReturnType<typeof pod>) => {
      const told = JSON.stringify([p.inputs, await sql("SELECT text, blocks, metadata FROM fake_slack")]);
      for (const id of Object.values(await events())) expect(told).not.toContain(id);
    };

    it("is each alert's own when the first gets no answer, and none for one stored without", async () => {
      const first = held();
      const p = start({ runs: "off", grouping: true, during: first.during, fails: (i) => named(i) === "Alert1" });
      await alert(p, A, 1);
      await expect.poll(() => p.inputs.length).toBe(1);
      await alert(p, B, 2);
      await grouped(1);
      await alert(p, C, 3);
      await grouped(2);
      // As an older Pod stores it.
      await sql("UPDATE alert_incident_members SET alert = alert - 'flowId' WHERE firing LIKE '%a3%'");
      first.release();
      await expect.poll(() => p.inputs.filter((i) => named(i) !== "Alert1").length, { timeout: 10_000 }).toBe(4);
      await idle();
      const ids = await events();
      expect({ a: await runsOf(A), b: await runsOf(B), c: await runsOf(C) }).toEqual({ a: [ids[A], ids[A]], b: [ids[B], ids[B]], c: [null, null] });
      // Also the notice in the first one's thread that an urgent alert joined.
      expect({ a: await repliesOf(A), b: await repliesOf(B) }).toEqual({ a: [ids[A]], b: [ids[B]] });
      await seenByNobody(p);
    });

    it("is each alert's own in the short replies that a burst's first one posts", async () => {
      const p = start({ runs: "off", burst: { windowSec: 5, quietSec: 1 } });
      await alert(p, A, 1);
      await alert(p, B, 1.5);
      await idle();
      const ids = await events();
      expect({ a: await repliesOf(A), b: await repliesOf(B) }).toEqual({ a: [ids[A]], b: [ids[B]] });
      await seenByNobody(p);
    });

    /** Each failure a triage logs: the alert it names, and its flow. */
    const failures = () => {
      const lines: Record<string, any>[] = [];
      return { lines, triageLog: pino({ mixin: flowAttribute }, { write: (l: string) => void (l.includes('"triage failed"') && lines.push(JSON.parse(l))) }) };
    };

    it("is the first one's in the log of an update that failed, whichever alert brought it about", async () => {
      const { lines, triageLog } = failures();
      class Broken extends MemoryTriageState {
        override memory(): Promise<never> {
          return Promise.reject(new Error("no memory"));
        }
      }
      const p = start({ runs: "off", grouping: true, state: new Broken(), triageLog });
      await alert(p, A, 1);
      await idle();
      await alert(p, B, 2);
      await expect.poll(() => lines.length, { timeout: 10_000 }).toBe(1);
      expect(lines[0]).toMatchObject({ firing: expect.stringContaining("/a1/"), "moose.flow_id": (await events())[A] });
    });

    it("is each alert's own in the log of a burst's short reply that failed", async () => {
      const { lines, triageLog } = failures();
      class Broken extends MemoryTriageState {
        override publish(...[firing, s]: Parameters<MemoryTriageState["publish"]>) {
          return firing.includes("/g1.5/") && s.seq === 1 ? Promise.reject(new Error("not published")) : super.publish(firing, s);
        }
      }
      const p = start({ runs: "off", burst: { windowSec: 5, quietSec: 1 }, state: new Broken(), triageLog });
      await alert(p, A, 1);
      await alert(p, B, 1.5);
      await expect.poll(() => lines.length, { timeout: 10_000 }).toBe(1);
      expect(lines[0]).toMatchObject({ firing: expect.stringContaining("/g1.5/"), "moose.flow_id": (await events())[B] });
    });

    it("is each alert's own when another Pod takes up what a lost one left", async () => {
      const state = new MemoryTriageState();
      const lost = start({ runs: "off", grouping: true, state, during: held().during });
      await alert(lost, A, 1);
      await expect.poll(() => lost.inputs.length).toBe(1);
      await alert(lost, B, 2);
      await grouped(1);
      const ids = await events();
      await expect.poll(async () => (await sql("SELECT state FROM inbox_events WHERE id = $1", [ids[B]]))[0]!.state).toBe("done");
      lost.lose();
      // So that only the sweep works, not the first alert's event again.
      await sql("UPDATE inbox_events SET state = 'done'");
      await sql("UPDATE alert_incidents SET claimed_until = now() - interval '1 second'");
      const next = start({ runs: "off", grouping: true, state });
      await next.triage.sweep();
      await expect.poll(() => next.inputs.length, { timeout: 10_000 }).toBe(2);
      await expect.poll(async () => (await sql("SELECT 1 FROM runs WHERE state = 'running'")).length).toBe(1);
      expect(await runsOf(B)).toEqual([ids[B], ids[B]]);
      await seenByNobody(next);
    });

    it("is the first one's for an update that another brings about, and each one's own after a split", async () => {
      const p = start({ runs: "off", grouping: true });
      await alert(p, A, 1);
      await idle();
      await alert(p, B, 2);
      await expect.poll(() => p.inputs.length, { timeout: 10_000 }).toBe(3);
      await idle();
      const ids = await events();
      expect(await runsOf(A)).toEqual([ids[A], ids[A], ids[A]]);
      const [member] = await sql("SELECT id FROM alert_incident_members WHERE NOT is_primary");
      // A message asks for it, in a flow of its own.
      expect(await inFlow({ flowId: randomUUID() }, () => p.triage.onSplit(member!.id, "U7", { channel: "C1" }))).toContain("Split out Alert2");
      expect(await p.triage.drain(10_000)).toBe(true);
      expect({ a: await runsOf(A), b: await runsOf(B) }).toEqual({ a: Array(4).fill(ids[A]), b: [ids[B], ids[B]] });
      await seenByNobody(p);
    });
  });

  it("works on rows without one, as an older Pod leaves them, and fills none in", async () => {
    const s = randomUUID();
    // What an older Pod writes: no column named.
    await sql("INSERT INTO inbox_events (source, dedupe_key, session_id, kind, payload) VALUES ('t', '1', $1, 'old', '{}')", [s]);
    await sql("INSERT INTO session_leases (session_id) VALUES ($1)", [s]);
    await sql("INSERT INTO workspace_jobs (idempotency_key, session_id, kind, spec) VALUES ('1', $1, 'code', '{}')", [s]);
    await sql("INSERT INTO timers (session_id, key, due_at, purpose, data) VALUES ($1, 'k', now() - interval '1 second', 'p', '{}')", [s]);
    const jobs = new PgWorkspaceJobs();
    const worker = new InboxWorker({ db, inbox, holder: "w", log: quiet, settleMs: 0, concurrency: 1, pollMs: 20 });
    workers.push(worker);
    worker.handle("old", {
      run: async () => async (t) => {
        await outbox.add(t, { idempotencyKey: "r", sessionId: s, target: { kind: "x", channel: "x" }, body: {} });
        await inbox.add(t, { source: "t", dedupeKey: "2", sessionId: s, kind: "later", payload: {} });
      },
    });
    worker.start();
    await expect.poll(async () => (await sql("SELECT state, last_error FROM inbox_events WHERE kind = 'old'"))[0]!, { timeout: 5000 }).toEqual({ state: "done", last_error: null });
    await tx(async (t) => {
      const claimed = (await jobs.claim(t, { kind: "code", runnerId: "r", ttlMs: 60_000 }))!;
      expect(claimed.job).not.toHaveProperty("flowId");
      await jobEnded(inbox, t, claimed.job);
    });
    await fireDueTimers({ db, timers, handlers: { p: wake }, log: quiet });
    expect((await sql("SELECT kind FROM inbox_events ORDER BY kind")).map((r) => r.kind)).toEqual(["job_done", "later", "old", "timer"]);
    for (const table of ["inbox_events", "workspace_jobs", "timers", "reply_outbox"]) expect(await flows(table)).toEqual([null]);
  });

  it("keeps a late answer, a task's retry and a handover's reminder in the flow of their record", async () => {
    const id = randomUUID();
    const [jobs, tasks] = [new PgWorkspaceJobs(), new PgTasks({ jobs: new PgWorkspaceJobs(), timers, inbox })];
    const session = (await tx((t) => sessions.resolve(t, "slack:T1:C1:1.1"))).sessionId;
    const task = await tx((t) => tasks.create(t, { sessionId: session, title: "x", source: "slack", actor: "t" }));
    await inFlow({ flowId: id }, () =>
      tx(async (t) => {
        await jobs.enqueue(t, job(session));
        await outbox.add(t, { idempotencyKey: "handover:h1:offer", sessionId: session, target: { kind: "x", channel: "x" }, body: {}, skip: "x" });
      }),
    );
    expect(await tx((t) => new PgHandovers().offerFlow(t, "h1"))).toBe(id);
    expect(await tx((t) => new PgHandovers().offerFlow(t, "h2"))).toBeNull();
    await tx(async (t) => {
      const claimed = (await jobs.claim(t, { kind: "code", runnerId: "r", ttlMs: 60_000 }))!;
      await jobs.complete(t, claimed.lease, { state: "failed", result: {} });
    });
    await tx((t) => tasks.retry(t, task.id, "t"));
    expect(await sql("SELECT flow_id FROM workspace_jobs")).toEqual([{ flow_id: id }, { flow_id: id }]);
    await inFlow({ flowId: id }, () => tx((t) => createWaker({ extension: "x", inbox }).wake(t, { key: "k", thread: { channel: "C1", threadTs: "1.1" }, data: {} } as never)));
    expect(await flows("inbox_events")).toEqual([id]);
  });

  it("works each of a session's wakes and comments in its own flow", async () => {
    const thread = { channel: "C1", threadTs: "1.1" };
    const waker = createWaker({ extension: "x", inbox });
    for (const key of ["1", "2"]) await tx((t) => waker.wake(t, { key, thread, data: {} } as never));
    const session = (await tx((t) => sessions.resolve(t, "gitlab:git.example.com:g/p:mr:7"))).sessionId;
    for (const noteId of [1, 2]) await tx((t) => inbox.add(t, { source: "gitlab", dedupeKey: `${noteId}`, sessionId: session, kind: GITLAB_EVENT, payload: { project: "g/p", iid: 7, noteId } }));
    const seen: unknown[] = [];
    const notes = [1, 2].map((id) => ({ id, body: "@moose fix it", system: false, author: { id: 2, username: "dev" }, created_at: new Date().toISOString() }));
    const entry = createGitlabEntry({
      cfg: gitlabSchema.parse({ baseUrl: "https://git.example.com", projects: ["g/p"] }),
      secret: "s".repeat(32),
      db,
      inbox,
      sessions,
      outbox,
      log: quiet,
      api: {
        me: async () => ({ id: 1, username: "moose" }),
        member: async () => ({ state: "active", access_level: 30 }),
        async *discussions() {
          yield [{ id: "d", notes }];
        },
      } as never,
      fix: async () => `${seen.push(flow.getStore())}`,
    });
    const worker = new InboxWorker({ db, inbox, holder: "w", log: quiet, settleMs: 0, concurrency: 1, pollMs: 20 });
    workers.push(worker);
    worker.handle(wakeKind("x"), wakeHandler({ extension: "x", onWake: async () => void seen.push(flow.getStore()), outbox, sessions, goOn: async () => {}, team: async () => "T1" }));
    worker.handle(GITLAB_EVENT, entry.handler);
    worker.start();
    await idle();
    expect(seen.sort()).toEqual((await sql("SELECT id FROM inbox_events ORDER BY id::text")).map((r) => r.id).sort());
    expect(seen).toHaveLength(4);
  });

  it("gives a comment the flow of the merge request that Moose opened, and any other its own", async () => {
    const id = randomUUID();
    const session = (await tx((t) => sessions.resolve(t, "slack:T1:C1:1.1"))).sessionId;
    const made = await inFlow({ flowId: id }, () => tx((t) => new PgWorkspaceJobs().enqueue(t, job(session))));
    await sql(
      "INSERT INTO code_changes (session_id, job_id, repo, project, branch, target_branch, requester, instruction, reply_to, origin, mr_iid) VALUES ($1, $2, 'app', 'g/p', 'b', 'main', 'U1', 'x', '{}', '{}', 7)",
      [session, made.id],
    );
    const note = (n: number) => ({ id: n, body: "@moose why?", system: false, author: { id: 2, username: "dev" }, created_at: new Date(Date.now() - 5 * 60_000).toISOString() });
    const fetch: typeof globalThis.fetch = async (input) => {
      const path = new URL(String(input)).pathname.replace("/api/v4", "");
      const iid = /merge_requests\/(\d+)\/discussions$/.exec(path)?.[1];
      if (path === "/user") return Response.json({ id: 1, username: "moose" });
      if (path.includes("/members/")) return Response.json({ state: "active", access_level: 30 });
      if (path.endsWith("/merge_requests")) return Response.json([{ iid: 7 }, { iid: 8 }]);
      return iid ? Response.json([{ id: `d${iid}`, notes: [note(Number(iid))] }]) : new Response("{}", { status: 404 });
    };
    const entry = createGitlabEntry({
      cfg: gitlabSchema.parse({ baseUrl: "https://git.example.com", projects: ["g/p"] }),
      secret: "s".repeat(32),
      api: new GitlabApi({ baseUrl: "https://git.example.com", token: "tok", fetch }),
      db,
      inbox,
      sessions,
      outbox,
      recordFlow: mergeRequestFlow,
      log: quiet,
    });
    await entry.reconcile();
    const events = await sql("SELECT id, flow_id, payload->>'iid' AS iid FROM inbox_events ORDER BY iid");
    expect(events.map((e) => e.flow_id)).toEqual([id, events[1]!.id]);
    const worker = new InboxWorker({ db, inbox, holder: "w", log: quiet, settleMs: 0, concurrency: 1, pollMs: 20 });
    workers.push(worker);
    worker.handle(GITLAB_EVENT, entry.handler);
    worker.start();
    await idle();
    expect((await flows("reply_outbox")).sort()).toEqual([id, events[1]!.id].sort());
  });
});
