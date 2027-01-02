import { randomBytes } from "node:crypto";
import pg from "pg";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTicketType, type TicketParams } from "../src/actions/create-ticket.js";
import { ActionService } from "../src/actions/service.js";
import { acceptTicket, ticketRun } from "../src/actions/ticket-tool.js";
import type { ActionType } from "../src/actions/types.js";
import { AGENT_TIMER } from "../src/agents/deliveries.js";
import { actionsSchema } from "../src/config/actions.js";
import { createTicketSchema } from "../src/config/create-ticket.js";
import { migrate } from "../src/db/migrate.js";
import type { RunInput } from "../src/runs/types.js";
import { PgSessions } from "../src/sessions/pg.js";
import { fireDueTimers } from "../src/timers/index.js";
import type { Tx } from "../src/store/index.js";
import { PgTimers } from "../src/timers/store.js";
import { PgWriteControls } from "../src/write-controls/postgres.js";
import { PgIncidents } from "../src/triage/incidents.js";
import { BASE, FAKE_SLACK_SQL, pod, type PodOptions } from "./fixtures/inbox-pod.js";

// `run.completed` (docs/design/034 §4) from the post in Slack to what an agent does on it, on PostgreSQL (see
// test/database.test.ts). The order of conclusions: test/agent-subjects-postgres.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TS = "1796549775.000001";
const TS2 = "1796549776.000002";
const agent = (on: object, over: object = {}) => ({ description: "d", packs: ["q"], on: [{ event: "run.completed", ...on }], ...over });
const FALSE = { agent: "triage", "output.verdict": "false_positive", "alert.primary": true };
/** Waits, then replies. */
const LATER = { later: agent({ where: FALSE, channels: ["C1"], delayMinutes: 5 }, { reply: "thread" }) };
const isFull = (i: RunInput) => i.phase === "full";

describe.skipIf(!admin)("run.completed", { timeout: 40_000 }, () => {
  const name = `t_completed_${randomBytes(6).toString("hex")}`;
  let url: string;
  let lines: { msg: string; level: number }[] = [];
  const log = pino({ level: "info" }, { write: (l: string) => void lines.push(JSON.parse(l)) });
  const pods: ReturnType<typeof pod>[] = [];
  async function sql(text: string, values: unknown[] = [], at = url): Promise<Record<string, any>[]> {
    const c = new pg.Client({ connectionString: at });
    await c.connect();
    return (await c.query(text, values).finally(() => c.end())).rows;
  }
  beforeAll(async () => {
    await sql(`CREATE DATABASE ${name}`, [], admin!);
    url = Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
    await migrate({ url, log: { info: () => {} } });
    await sql(FAKE_SLACK_SQL);
  });
  beforeEach(async () => {
    lines = [];
    await sql(
      "TRUNCATE fake_slack, inbox_events, timers, agent_subjects, wrong_answers, session_entries, session_leases, session_erasures, actions, action_audit, reply_outbox, agents, agent_runs, runs, sessions, alert_incidents, alert_incident_members, triage_firings, triage_threads CASCADE",
    );
  });
  afterEach(async () => void (await Promise.all(pods.splice(0).map((p) => p.stop()))));
  afterAll(() => sql(`DROP DATABASE ${name} WITH (FORCE)`, [], admin!));

  const startPod = (o: Partial<PodOptions> = {}) => {
    const p = pod({ url, name: `p${pods.length}`, log, logged: true, ...o });
    pods.push(p);
    return p;
  };
  /** A triage whose full runs answer these verdicts in order, the last one for good. */
  const verdicts = (...of: string[]): Partial<PodOptions> => ({ says: (i) => ({ verdict: (isFull(i) && of.length > 1 ? of.shift() : of[0]) as "real" }) });
  const alert = (p: ReturnType<typeof pod>, ts = TS, channel = "C1", over: object = {}) =>
    p.send(`Ev-${channel}-${ts}`, {
      type: "message_metadata_posted",
      channel_id: channel,
      message_ts: ts,
      user_id: "UO2",
      metadata: {
        event_type: "o2_alert",
        event_payload: {
          v: 1,
          org: "default",
          alert_id: "a1",
          alert_name: "X",
          group_key: "g",
          group_labels: { host: "h1" },
          firing_started_at: 1796549774980630,
          status: "firing",
          priority: 3,
          refire_count: 0,
          base_url: BASE,
          ...over,
        },
      },
    });
  const idle = async () => {
    const open = async () => (await sql("SELECT 1 FROM inbox_events WHERE state IN ('queued', 'claimed')")).length;
    await expect.poll(async () => [await open(), (await sleep(150), await open())], { timeout: 20_000, interval: 50 }).toEqual([0, 0]);
  };
  const timers = async () => (await sql("SELECT state FROM timers ORDER BY due_at")).map((t) => t.state);
  /** The table takes no row at the first `times` tries. */
  const failing = async (table: string, times: number) => {
    await sql("CREATE SEQUENCE IF NOT EXISTS tries");
    await sql("ALTER SEQUENCE tries RESTART");
    await sql(`CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF nextval('tries') <= ${times} THEN RAISE EXCEPTION 'away'; END IF; RETURN NEW; END $$`);
    await sql(`CREATE TRIGGER refuse BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse()`);
  };
  afterEach(() => sql("DROP FUNCTION IF EXISTS refuse CASCADE"));
  const fire = async (...of: ReturnType<typeof pod>[]) => {
    await sql("UPDATE timers SET due_at = now() - interval '1 second' WHERE state = 'pending'");
    await Promise.all(of.map((p) => fireDueTimers({ db: p.db, timers: new PgTimers(), handlers: { [AGENT_TIMER]: p.deliveries.delayed }, log })));
    await idle();
  };
  const given = (...of: ReturnType<typeof pod>[]) =>
    of
      .flatMap((p) => p.inputs)
      .filter((i) => i.source === "event")
      .map((i) => i.event as Record<string, any>);
  const outcomes = (p: ReturnType<typeof pod>) =>
    p.deliveries
      .render()
      .slice(2)
      .map((l) => /agent="([\w-]+)".*outcome="(\w+)"/.exec(l)!.slice(1).join(" "));
  const answers = async () => (await sql("SELECT channel || '/' || thread_ts AS at FROM fake_slack WHERE text LIKE 'answer to An event%'")).map((r) => r.at);
  const stored = async () => JSON.stringify([await sql("SELECT * FROM inbox_events WHERE source = 'agent'"), await sql("SELECT * FROM agent_subjects"), await sql("SELECT * FROM timers")]);

  describe.each([false, true])("of a triage (its state in PostgreSQL: %s)", (triageRows) => {
    const start = (o: Partial<PodOptions>) => startPod({ triageRows, ...o });
    it("starts an agent once after the delay, whichever Pod fires it, with what it said", async () => {
      const [a, b] = [start({ agents: LATER, grouping: true, ...verdicts("false_positive") }), start({ agents: LATER, grouping: true, ...verdicts("false_positive") })];
      await alert(a);
      await idle();
      expect(await timers()).toEqual(["pending"]);
      expect(given(a, b)).toEqual([]);
      await fire(a, b);
      await fire(a, b);
      expect(given(a, b)).toEqual([
        {
          id: expect.stringMatching(/^run\.completed:triage:run\d+$/),
          name: "run.completed",
          at: expect.any(String),
          channel: "C1",
          thread: TS,
          agent: "triage",
          run: expect.stringMatching(/^run\d+$/),
          state: "done",
          complete: true,
          output: expect.objectContaining({ verdict: "false_positive", summary: "summary from full" }),
          alert: { identity: "o2", org: "default", name: "X", priority: 3, id: "a1", group: "g", labels: { host: "h1" }, firingStartedAt: "2026-12-06T09:36:14.980Z", url: BASE, primary: true },
        },
      ]);
      expect(await answers()).toEqual([`C1/${TS}`]);
      const flows = await sql("SELECT DISTINCT flow_id FROM (SELECT flow_id FROM inbox_events UNION ALL SELECT flow_id FROM timers UNION ALL SELECT flow_id FROM runs) f");
      expect(flows).toEqual([{ flow_id: (await sql("SELECT id FROM inbox_events WHERE kind = 'triage.alert'"))[0]!.id }]);
    });

    it("sends none for a first look, nor for a triage without an answer", async () => {
      const p = start({ agents: { any: agent({}) }, fails: isFull });
      await alert(p);
      await idle();
      expect(p.inputs.map((i) => i.phase)).toEqual(["first_look", "full"]);
      expect(await stored()).toBe("[[],[],[]]");
    });

    it.each([
      ["contradicts", "real", 0],
      ["confirms", "false_positive", 1],
    ])("whose incident's update %s it: %s", async (_, verdict, runs) => {
      const p = start({ agents: LATER, grouping: true, ...verdicts("false_positive", verdict) });
      await alert(p);
      await idle();
      const [before] = await sql("SELECT due_at FROM timers");
      await alert(p, TS2, "C1", { alert_id: "a2", alert_name: "Y" });
      await idle();
      expect(p.inputs.filter(isFull)).toHaveLength(2);
      expect(await sql("SELECT due_at, state FROM timers")).toEqual([{ ...before, state: runs ? "pending" : "cancelled" }]);
      await fire(p);
      expect(given(p)).toHaveLength(runs);
      if (!runs) expect(outcomes(p)).toEqual(["later overturned"]);
      // The newest of the two that agree, still about the first alert.
      else expect(given(p)[0]).toMatchObject({ thread: TS, run: p.inputs.filter(isFull).length ? `run${p.inputs.findLastIndex(isFull) + 1}` : "", alert: { name: "X" } });
    });

    it("of an incident's update is in the flow of the first alert", async () => {
      const p = start({ agents: LATER, grouping: true, ...verdicts("real", "false_positive") });
      await alert(p);
      await idle();
      await alert(p, TS2, "C1", { alert_id: "a2", alert_name: "Y" });
      await idle();
      expect(await sql("SELECT flow_id FROM timers")).toEqual(await sql("SELECT flow_id FROM inbox_events WHERE kind = 'triage.alert' ORDER BY created_at LIMIT 1"));
    });

    it("is no follow-up's answer, which leaves the wait as it is", async () => {
      const p = start({ agents: { ...LATER, any: agent({}) }, ...verdicts("false_positive") });
      await alert(p);
      await idle();
      const before = await stored();
      const asked = p.inputs.length;
      await p.mention("EvWhy", "1796549790.000001", "why?", TS);
      await expect.poll(() => p.inputs.length, { timeout: 10_000 }).toBe(asked + 1);
      await idle();
      expect(p.inputs.at(-1)).toMatchObject({ source: "triage" });
      expect(await stored()).toBe(before);
    });

    it.each([
      ["an alert", null],
      ["a person", "U7"],
    ])("is %s's to stop, as what led to it, while it waits and while it runs", async (_, by) => {
      const now = { later: agent({ where: FALSE, channels: ["C1"] }, { reply: "thread" }) };
      // The Pod has not loaded the agent's pack: the delivery waits.
      const p = start({ agents: now, grouping: true, remembers: true, loaded: [], ...(by ? verdicts("real", "false_positive") : verdicts("false_positive")) });
      await alert(p);
      if (by) {
        await expect.poll(() => p.inputs.filter(isFull).length, { timeout: 10_000 }).toBe(1);
        await expect.poll(async () => (await sql("SELECT 1 FROM inbox_events WHERE state IN ('queued', 'claimed')")).length, { timeout: 10_000 }).toBe(0);
        await p.mention("EvAgain", "1796549790.000001", "triage again", TS);
      }
      const waits = () => sql("SELECT s.given->>'by' AS by FROM inbox_events e JOIN agent_subjects s ON s.delivery = e.dedupe_key WHERE e.kind LIKE 'agent.subject:%' AND e.state = 'queued'");
      await expect.poll(waits, { timeout: 10_000 }).toEqual([{ by }]);
      await expect.poll(async () => (await sql("SELECT 1 FROM inbox_events WHERE state = 'claimed'")).length, { timeout: 10_000 }).toBe(0);
      const cancel = (user: string) => p.db.transaction((tx) => p.sessionLog.cancel(tx, { key: `slack:T1:C1:${TS}`, user, admin: false, event: `c-${user}`, visibility: { kind: "org" } }));
      if (by) expect(await cancel("U8")).toEqual({ stopped: 0, others: true });
      // A Pod that has it runs it, in the name of whoever asked.
      const b = start({ agents: now, grouping: true, remembers: true });
      await idle();
      expect(given(b)).toHaveLength(1);
      expect(await sql("SELECT asked_by FROM runs WHERE route = 'later'")).toEqual([{ asked_by: by }]);
    });

    it.each([false, true])("is another person's to stop once their conclusion has taken the delivery over, cancelled before: %s", async (before) => {
      const now = { later: agent({ where: FALSE, channels: ["C1"] }, { reply: "thread" }) };
      const p = start({ agents: now, grouping: true, remembers: true, loaded: [], ...verdicts("false_positive") });
      const by = async () => (await sql("SELECT given->>'by' AS by FROM agent_subjects"))[0]?.by;
      await alert(p);
      await expect.poll(by, { timeout: 10_000 }).toBeNull();
      await expect.poll(async () => (await sql("SELECT 1 FROM inbox_events WHERE state = 'queued' AND kind LIKE 'agent.subject:%'")).length, { timeout: 10_000 }).toBe(1);
      const cancel = (user: string, event = `c-${user}`) => p.db.transaction((tx) => p.sessionLog.cancel(tx, { key: `slack:T1:C1:${TS}`, user, admin: false, event, visibility: { kind: "org" } }));
      await expect.poll(async () => (await sql("SELECT 1 FROM inbox_events WHERE state = 'claimed'")).length, { timeout: 10_000 }).toBe(0);
      if (before) {
        expect(await cancel("U8", "first")).toEqual({ stopped: 1, others: false });
        expect(await cancel("U8", "again")).toEqual({ stopped: 0, others: false });
      }
      await p.mention("EvAgain", "1796549790.000001", "triage again", TS);
      await expect.poll(by, { timeout: 10_000 }).toBe("U7");
      await expect.poll(async () => (await sql("SELECT 1 FROM inbox_events WHERE state = 'claimed'")).length, { timeout: 10_000 }).toBe(0);
      expect(await cancel("U8")).toEqual({ stopped: 0, others: true });
      expect(await cancel("U7")).toEqual({ stopped: 1, others: false });
      // Once it is no longer the subject's, it is nobody's concern.
      await sql("DELETE FROM run_stops");
      await sql("UPDATE agent_subjects SET delivery = NULL");
      expect(await cancel("U8")).toEqual({ stopped: 0, others: false });
    });

    it("leaves its subject open when a person stops the answer before it is posted", async () => {
      const p = start({ agents: { later: agent({ where: FALSE, channels: ["C1"] }, { reply: "thread" }) }, grouping: true, ...verdicts("false_positive") });
      const finish = p.sessionLog.finish.bind(p.sessionLog);
      p.sessionLog.finish = async (...a) => {
        const r = await finish(...a);
        if (a[0]?.spec.route === "later")
          await sql("INSERT INTO run_stops (flow_id, event, session_id, stopped_by) SELECT flow_id, 'c', gen_random_uuid(), 'slack:U7' FROM runs WHERE route = 'later'");
        return r;
      };
      await alert(p);
      await idle();
      expect(outcomes(p)).toEqual(["later cancelled"]);
      expect(await answers()).toEqual([]);
      const subjects = JSON.stringify(await sql("SELECT * FROM agent_subjects"));
      expect(subjects).toContain("false_positive");
      expect(subjects).not.toContain('"ended":true');
    });

    it("is an admin's to stop when an older version did not store who asked", async () => {
      const agents = { any: agent({}) };
      const p = start({ agents, loaded: [], ...verdicts("false_positive") });
      await alert(p);
      await expect.poll(async () => (await sql("SELECT 1 FROM inbox_events WHERE source = 'agent' AND state = 'queued'")).length, { timeout: 10_000 }).toBe(1);
      await sql("UPDATE inbox_events SET payload = (payload::jsonb - 'for')::json WHERE source = 'agent'");
      await sql("UPDATE agent_subjects SET given = given - 'by'");
      start({ agents });
      await idle();
      expect(await sql("SELECT asked_by FROM runs WHERE route = 'any'")).toEqual([{ asked_by: "" }]);
    });

    it("is overruled by `triage again`, which an update of the first does not undo", async () => {
      const p = start({ agents: LATER, grouping: true, remembers: true, ...verdicts("false_positive", "real", "false_positive") });
      await alert(p);
      await idle();
      await p.mention("EvAgain", "1796549790.000001", "triage again", TS);
      await idle();
      expect(await timers()).toEqual(["cancelled"]);
      await alert(p, TS2, "C1", { alert_id: "a2", alert_name: "Y" });
      await idle();
      expect(p.inputs.filter(isFull)).toHaveLength(3);
      expect(await timers()).toEqual(["cancelled"]);
    });

    it("refuses a proposal on a conclusion that no longer holds, also after an approval, and then leaves the alert open", async () => {
      const settings = { mode: "ask" as const, approvers: ["U0ALICE"] };
      const agents = { filing: agent({ where: FALSE, channels: ["C1"] }, { actions: { create_ticket: { project: "OPS", ...settings } } }) };
      const ticket = createTicketSchema.parse({ project: "OPS", ...settings });
      let service: ActionService;
      let gone = true;
      const results: string[] = [];
      const p = start({
        agents,
        remembers: true,
        ...verdicts("false_positive", "false_positive", "real"),
        actions: (run) => ticketRun(() => service, { agents: { filing: ticket }, platforms: [{ baseUrl: BASE, orgs: { default: "o2" } }], log }, run),
        during: async (input) => {
          const tool = input.runTools?.({ softDeadline: 0 })[0];
          if (tool) results.push(((await tool.execute("t1", { summary: "s", description: "d" })).content[0] as { text: string }).text);
        },
      });
      const accept = acceptTicket(p.deliveries, [{ baseUrl: BASE, orgs: { default: "o2" } }]);
      const type = createTicketType({
        agents: { filing: ticket },
        accept: async (tx: Tx, params: TicketParams) => (gone ? "the conclusion it rests on no longer holds" : accept(tx, params)),
      } as never);
      service = new ActionService({
        cfg: actionsSchema.parse({}),
        db: p.db,
        controls: new PgWriteControls([]),
        exemptions: undefined as never,
        catalog: undefined as never,
        cards: { post: async () => "1.0", update: async () => {}, notice: async () => {} },
        groupMembers: async () => [],
        auditors: [],
        log,
        types: [type as ActionType],
        routes: { filing: { actions: { create_ticket: settings } } },
      });
      await alert(p);
      await idle();
      expect(results).toEqual([expect.stringContaining("no longer holds")]);
      // The subject is open: the same answer to `triage again` starts the agent again.
      gone = false;
      await p.mention("EvAgain", "1796549790.000001", "triage again", TS);
      await idle();
      expect(results.at(-1)).toContain("awaiting approval");
      // The run's proposal stood, so the subject is closed; a contradiction still voids the approval.
      await p.mention("EvThird", "1796549791.000001", "triage again", TS);
      await idle();
      expect(results).toHaveLength(2);
      const [a] = await sql("SELECT id, params_hash FROM actions");
      expect(await service.approve(a!.id, a!.params_hash, "U0ALICE", "C1")).toMatchObject({ ok: false, message: expect.stringContaining("no longer holds") });
      expect(await sql("SELECT state FROM actions")).toEqual([{ state: "void" }]);
    });

    it("starts nothing once its alert was merged into another's incident during the delay", async () => {
      const p = start({ agents: LATER, grouping: true, ...verdicts("false_positive") });
      await alert(p);
      await alert(p, TS2, "C1", { alert_id: "a2", group_labels: { host: "other" }, firing_started_at: 1796540000000000 });
      await idle();
      expect(await timers()).toEqual(["pending", "pending"]);
      const incidents = new PgIncidents(p.db, new PgSessions());
      const of = async (id: string) => (await incidents.find((await sql("SELECT firing FROM alert_incident_members WHERE alert->>'alertId' = $1", [id]))[0]!.firing))!.id;
      await incidents.merge(await of("a1"), await of("a2"));
      await fire(p);
      expect(given(p).map((e) => e.alert.id)).toEqual(["a2"]);
      expect(outcomes(p).sort()).toEqual(["later done", "later overturned"]);
    });

    it.each(["down", "real", "wrong", "up", "normal"])("rated %s during the delay", async (rating) => {
      await failing("wrong_answers", 1);
      const p = start({ agents: LATER, ...verdicts("false_positive") });
      await alert(p);
      await idle();
      const record = (await sql("SELECT given->'event'->'about'->>'answer' AS a FROM agent_subjects"))[0]!.a;
      await p.triage.onRate(`${record}|${rating}`, "U1", { channel: "C1" });
      await p.triage.drain(2000);
      await fire(p);
      expect(given(p)).toHaveLength(["up", "normal"].includes(rating) ? 1 : 0);
    });

    it.each([
      ["during", ["C9", "C1"]],
      ["after", ["C9", "C1"]],
      ["after", ["C1", "C9"]],
    ])("replies in the listed channel when the other gets its post %s the triage", async (when, [first, second]) => {
      let go!: () => void;
      const held = new Promise<void>((r) => (go = r));
      const p = start({ agents: LATER, triageChannels: ["C1", "C9"], ...(when === "during" && { during: (i) => (isFull(i) ? held : Promise.resolve()) }), ...verdicts("false_positive") });
      await alert(p, TS, first);
      if (when === "after") await idle();
      else await expect.poll(() => p.inputs.length).toBe(2);
      await alert(p, TS2, second);
      if (when === "during") await expect.poll(async () => (await sql("SELECT 1 FROM inbox_events WHERE kind = 'triage.alert' AND state = 'done'")).length).toBe(1);
      go();
      await idle();
      expect(await timers()).toEqual(["pending"]);
      await fire(p);
      expect(await answers()).toEqual([`C1/${first === "C1" ? TS : TS2}`]);
    });

    it("stays in the thread it was first shown in when another one joins", async () => {
      const p = start({ agents: { any: agent({ delayMinutes: 5 }, { reply: "thread" }) }, triageChannels: ["C1", "C9"], ...verdicts("real") });
      await alert(p);
      await idle();
      await alert(p, TS2, "C9");
      await idle();
      await fire(p);
      expect(await answers()).toEqual([`C1/${TS}`]);
    });

    it("starts nothing from a group DM, whatever the configuration", async () => {
      const p = start({ agents: { any: agent({}) }, allowPrivateChannels: true, channelKind: async () => "dm", ...verdicts("real") });
      await alert(p);
      await idle();
      expect(await stored()).toBe("[[],[],[]]");
      expect(outcomes(p)).toEqual(["any private_channel"]);
    });

    it("starts nothing from a channel that is not listed", async () => {
      const p = start({ agents: LATER, triageChannels: ["C1", "C9"], ...verdicts("false_positive") });
      await alert(p, TS, "C9");
      await idle();
      expect(await stored()).toBe("[[],[],[]]");
    });

    it("keeps nothing of a private channel, and stops at a deletion there all the same", async () => {
      const p = start({ agents: LATER, triageChannels: ["C1", "P1"], privateChannels: ["P1"], ...verdicts("false_positive") });
      await alert(p, "1796549775.777777", "P1");
      await idle();
      expect(await stored()).toBe("[[],[],[]]");
      await alert(p, TS2);
      await idle();
      expect(await timers()).toEqual(["pending"]);
      expect(await stored()).toContain(TS2);
      expect(await stored()).not.toMatch(/P1|777777/);
      // By the alert too: a thread may not be in its session yet.
      expect((await sql("SELECT given->'keys' AS keys FROM agent_subjects"))[0]!.keys).toContainEqual(expect.stringMatching(/^alert:/));
      const sessionId = (await sql("SELECT session_id FROM session_keys WHERE key LIKE '%P1%'"))[0]!.session_id;
      await p.db.transaction((tx) => p.sessionLog.erase(tx, { sessionId, actor: "slack:U1", may: () => true, mayStop: () => true, event: "00000000-0000-4000-8000-000000000001" }));
      await fire(p);
      expect(given(p)).toEqual([]);
      expect(outcomes(p)).toEqual(["later deleted"]);
    });

    it("is sent again while the database is away, and triage answers meanwhile", async () => {
      await failing("agent_subjects", 2);
      const p = start({ agents: LATER, ...verdicts("false_positive") });
      await alert(p);
      await idle();
      expect(await timers()).toEqual(["pending"]);
      expect((await sql("SELECT text FROM fake_slack"))[0]!.text).toContain("summary from full");
      expect(lines.filter((l) => /^event not stored/.test(l.msg)).map((l) => l.msg)).toEqual(Array(2).fill("event not stored; trying again"));
    });

    it("answers also when the event is never stored", async () => {
      await failing("agent_subjects", 9);
      const p = start({ agents: LATER, ...verdicts("false_positive") });
      await alert(p);
      await idle();
      expect((await sql("SELECT text FROM fake_slack"))[0]!.text).toContain("summary from full");
      expect(lines.filter((l) => l.level === 50).map((l) => l.msg)).toEqual(["event not stored: no agent gets it"]);
    });

    it("says that it is not complete when a cluster went unread, and hides secrets", async () => {
      const p = start({ agents: { any: agent({}) }, says: () => ({ cause: `token ghp_${"a1B2".repeat(9)}` }) });
      const { agentEvents } = await import("../src/triage/agent-events.js");
      const event = {
        identity: "o2",
        channel: "C1",
        ts: TS,
        org: "default",
        alertId: "a",
        alertName: "N",
        groupKey: "g",
        groupLabels: {},
        firingStartedAt: 1796549774980630,
        status: "firing",
        priority: null,
        refireCount: 0,
        baseUrl: BASE,
        edited: false,
      } as const;
      const out = { verdict: "real", cause: `ghp_${"a1B2".repeat(9)}` } as never;
      await agentEvents(p.deliveries).concluded({ event, record: "r", out, unread: true, run: { id: "x", state: "budget_exhausted", endedAt: 1 } });
      // What an older version kept names no run.
      await agentEvents(p.deliveries).concluded({ event: { ...event, alertId: "b" }, record: "r2", out, unread: true });
      await idle();
      expect(given(p)).toEqual([expect.objectContaining({ complete: false, state: "budget_exhausted", alert: expect.objectContaining({ primary: true }) })]);
      expect(await stored()).not.toContain("a1B2");
    });
  });

  describe("of a route or an agent", () => {
    const start = startPod;
    const AFTER = { after: agent({ where: { agent: "kb" } }) };
    const ask = async (p: ReturnType<typeof pod>, channel = "C1", ts = TS) => {
      await p.mention(`Ev${ts}`, ts, "ask about it", undefined, channel);
      await idle();
    };
    const answered = async () => (await sql("SELECT 1 FROM fake_slack WHERE text LIKE 'answer to%'")).length;

    it.each([true, false])("follows a route's answer (session log: %s)", async (logged) => {
      const p = start({ agents: AFTER, logged });
      await ask(p);
      expect(given(p)).toEqual([
        {
          id: `run.completed:slack:Ev${TS}:answer`,
          name: "run.completed",
          at: expect.any(String),
          channel: "C1",
          thread: TS,
          agent: "kb",
          run: "run1",
          state: "done",
          event: { name: "slack.mention", id: `slack:Ev${TS}` },
        },
      ]);
      expect(await stored()).not.toContain("answer to");
      const flows = await sql("SELECT DISTINCT flow_id FROM inbox_events");
      expect(flows).toHaveLength(1);
    });

    it("follows a route that answers without the inbox", async () => {
      const p = start({ agents: AFTER, direct: true });
      await p.mention("Ev1", TS, "ask about it");
      await expect.poll(() => given(p).length, { timeout: 10_000 }).toBe(1);
      expect(given(p)[0]).toMatchObject({ id: "run.completed:run1", thread: TS, event: { name: "slack.mention" } });
      expect(given(p)[0]!.event).not.toHaveProperty("id");
    });

    it("is stored with the result, or neither is", async () => {
      await failing("timers", 9);
      const p = start({ agents: { after: agent({ where: { agent: "kb" }, delayMinutes: 5 }) } });
      await ask(p);
      expect(await answered()).toBe(1);
      expect(await sql("SELECT 1 FROM session_entries WHERE kind = 'result'")).toEqual([]);
      expect(lines.map((l) => l.msg)).toContain("event not stored: no agent gets it");
    });

    it("reaches the agent when the Pod is lost right after the result", async () => {
      const lost = start({ agents: AFTER, loaded: [], runs: "resume", diesAfter: (e) => e.kind === "result" });
      await lost.mention("Ev1", TS, "ask about it");
      await expect.poll(async () => (await sql("SELECT 1 FROM session_entries WHERE kind = 'result'")).length).toBe(1);
      expect(await answered()).toBe(0);
      expect(await sql("SELECT kind FROM inbox_events WHERE source = 'agent'")).toEqual([{ kind: "agent:after" }]);
      const next = start({ agents: AFTER, runs: "resume" });
      await idle();
      expect(given(next)).toHaveLength(1);
      expect(await answered()).toBe(1);
    });

    it.each<[string, Partial<PodOptions>, (p: ReturnType<typeof pod>) => Promise<unknown>]>([
      ["in a private channel", { privateChannels: ["P1"] }, (p) => ask(p, "P1")],
      ["for the asker alone", { ephemeral: true }, (p) => ask(p)],
      ["in a DM", { allowPrivateChannels: true }, (p) => p.send("Ev1", { type: "message", channel_type: "im", user: "U7", channel: "D1", ts: TS, text: "ask about it" }).then(idle)],
      ["in a group DM", { allowPrivateChannels: true, channelKind: async () => "dm" }, (p) => ask(p)],
      ["in a place that Slack does not describe", { allowPrivateChannels: true, channelKind: async () => "unknown" }, (p) => ask(p)],
      ["that says nothing", { answers: () => " " }, (p) => ask(p)],
      ["without an answer", { fails: (i) => i.source === "slack" }, (p) => ask(p)],
    ])("stores nothing of a route's run %s", async (_, o, go) => {
      for (const logged of [true, false]) {
        const p = start({ agents: AFTER, logged, ...o });
        await go(p);
        expect(p.inputs.map((i) => i.source)).toEqual(["slack"]);
        expect(await stored()).toBe("[[],[],[]]");
        await p.stop();
        pods.pop();
        await sql("TRUNCATE inbox_events, session_leases, sessions, runs CASCADE");
      }
    });

    it("goes from agent to agent in one flow, to depth 3, and to none that the chain has passed", async () => {
      const chain = {
        a: { ...agent({}), on: [{ event: "alert.posted" }, { event: "run.completed", where: { agent: "b" } }] },
        b: agent({ where: { agent: "a", "alert.org": "default" } }),
        c: agent({ where: { agent: "b" } }),
        d: agent({ where: { agent: "c" } }),
        all: agent({}),
      };
      const p = start({ agents: chain, noTriage: true, subscribed: 4 });
      await alert(p, TS, "C2");
      await idle();
      const ran = p.inputs
        .filter((i) => i.source === "event")
        .map((i) => `${i.userLabel} after ${(i.event as { agent?: string }).agent ?? "the alert"}`)
        .sort();
      expect(ran).toEqual(["a after the alert", "all after a", "all after b", "b after a", "c after b"]);
      const b = given(p).find((e) => e.agent === "a")!;
      expect(b).toMatchObject({ event: { name: "alert.posted", id: `alert.posted:C2:${TS}` }, alert: { name: "X" } });
      expect(await sql("SELECT DISTINCT flow_id FROM inbox_events")).toHaveLength(1);
    });

    it("claims nothing about the incident in an agent's own event", async () => {
      const p = start({ agents: { one: agent({ where: FALSE }), two: agent({ where: { agent: "one" } }) }, ...verdicts("false_positive") });
      await alert(p);
      await idle();
      expect(p.inputs.filter((i) => i.source === "event").map((i) => i.userLabel)).toEqual(["one", "two"]);
      expect(given(p)[1]!.alert).not.toHaveProperty("primary");
      expect(given(p)[1]).not.toHaveProperty("complete");
    });

    it.each([true, false])("sends none for a run that was contradicted meanwhile (session log: %s)", async (logged) => {
      const agents = { one: agent({ where: FALSE }), two: agent({ where: { agent: "one" } }) };
      const p = start({
        agents,
        logged,
        during: async (i) => {
          if (i.userLabel === "one") await p.deliveries.ratedWrong((await sql("SELECT given->'event'->'about'->>'answer' AS a FROM agent_subjects"))[0]!.a);
        },
        ...verdicts("false_positive"),
      });
      await alert(p);
      await idle();
      expect(p.inputs.filter((i) => i.source === "event").map((i) => i.userLabel)).toEqual(["one"]);
      expect(outcomes(p)).toEqual(["one overturned"]);
    });

    it.each(["none", "thread"])("follows an agent that says nothing only if that is for the record alone (reply: %s)", async (reply) => {
      const p = start({ agents: { one: { ...agent({}, { reply }), on: [{ event: "alert.posted" }] }, two: agent({ where: { agent: "one" } }) }, noTriage: true, answers: () => "" });
      await alert(p, TS, "C2");
      await idle();
      expect(given(p).filter((e) => e.agent === "one")).toHaveLength(reply === "none" ? 1 : 0);
    });

    it("follows one in a private channel with slack.allowPrivateChannels", async () => {
      const p = start({ agents: AFTER, privateChannels: ["P1"], allowPrivateChannels: true });
      await ask(p, "P1");
      expect(given(p)).toMatchObject([{ channel: "P1" }]);
    });

    it("says what was not stored when the Pod stops", async () => {
      let know!: (kind: "public") => void;
      const known = new Promise<"public">((r) => (know = r));
      const p = start({ agents: AFTER, direct: true, channelKind: () => known });
      const handled = p.mention("Ev1", TS, "ask about it");
      await expect.poll(answered).toBe(1);
      await handled;
      p.deliveries.unfinished();
      expect(lines.map((l) => l.msg)).toContain("event may not be stored: this Pod stopped");
      know("public");
      await p.deliveries.settled();
      expect(await stored()).toBe("[[],[],[]]");
      const said = lines.length;
      // A run that ends only now.
      await p.mention("Ev2", TS2, "ask about it");
      expect(lines.slice(said).map((l) => l.msg)).toEqual(["event not stored before this Pod stopped"]);
    });

    it("claims no loss of what is being stored when the Pod stops", async () => {
      const p = start({ agents: { after: agent({ where: { agent: "kb" }, delayMinutes: 5 }) }, direct: true });
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      await c.query("BEGIN; LOCK TABLE timers, wrong_answers IN SHARE MODE");
      const handled = Promise.all([p.mention("Ev1", TS, "ask about it"), p.deliveries.ratedWrong("a1")]);
      await expect.poll(async () => (await sql("SELECT 1 FROM pg_locks WHERE NOT granted AND relation IN ('timers'::regclass, 'wrong_answers'::regclass)")).length, { interval: 20 }).toBe(2);
      p.deliveries.unfinished();
      await c.query("COMMIT");
      await c.end();
      await handled;
      await p.deliveries.settled();
      expect(await timers()).toEqual(["pending"]);
      expect(lines.map((l) => l.msg).sort()).toEqual(["event may not be stored: this Pod stopped", "rating may not be stored: this Pod stopped"]);
    });

    it("stops trying when the Pod stops", async () => {
      let asked = 0;
      const p = start({
        agents: AFTER,
        direct: true,
        sendRetryMs: Array(20).fill(300),
        channelKind: async () => {
          asked++;
          throw new Error("away");
        },
      });
      const handled = p.mention("Ev1", TS, "ask about it");
      await expect.poll(() => asked).toBeGreaterThan(1);
      p.deliveries.unfinished();
      const before = asked;
      await p.deliveries.settled();
      await handled;
      await sleep(700);
      expect(asked).toBe(before);
    });

    it("gives up in time also when Slack never answers", async () => {
      const p = start({ agents: AFTER, direct: true, channelKind: () => new Promise(() => {}) });
      await p.mention("Ev1", TS, "ask about it");
      await expect.poll(() => lines.map((l) => l.msg), { timeout: 8_000 }).toContain("event not stored: no agent gets it");
    });

    describe.each(["fails", "hangs"])("while Slack's channel lookup %s", (how) => {
      let back = false;
      let know: ((kind: "public") => void)[] = [];
      beforeEach(() => void ((back = false), (know = [])));
      const away = {
        sendRetryMs: Array(200).fill(100),
        channelKind: () => (back ? Promise.resolve("public" as const) : how === "fails" ? Promise.reject(new Error("away")) : new Promise<"public">((r) => void know.push(r))),
      };
      const comesBack = () => void ((back = true), know.forEach((r) => r("public")));

      it.each([true, false])("answers a thread's next question soon, and sends the event once Slack is back (session log: %s)", async (logged) => {
        const p = start({ agents: AFTER, logged, ...away });
        await p.mention("Ev1", TS, "ask about it");
        await p.mention("Ev2", TS2, "ask once more", TS);
        await expect.poll(answered, { timeout: 9_000 }).toBe(2);
        expect(await stored()).toBe("[[],[],[]]");
        comesBack();
        await expect
          .poll(
            () =>
              given(p)
                .map((e) => e.event.id)
                .sort(),
            { timeout: 10_000 },
          )
          .toEqual(["slack:Ev1", "slack:Ev2"]);
        // Each in the flow of what was asked, whose own event ended long before.
        const flows = async (source: string, id: string) => (await sql(`SELECT ${id} AS id FROM inbox_events WHERE source = $1 ORDER BY 1`, [source])).map((r) => r.id);
        expect(await flows("agent", "flow_id")).toEqual(await flows("slack", "id"));
      });

      it("frees an agent's slot", async () => {
        // With private channels too an alert's own event needs no lookup, so the run starts.
        const p = start({
          agents: { one: { ...agent({}), on: [{ event: "alert.posted" }] }, two: agent({ where: { agent: "one" } }) },
          noTriage: true,
          subscribed: 1,
          allowPrivateChannels: true,
          ...away,
        });
        await alert(p, TS, "C2");
        await alert(p, TS2, "C2");
        await expect.poll(() => p.inputs.length, { timeout: 9_000 }).toBe(2);
        expect(p.inputs.map((i) => i.userLabel)).toEqual(["one", "one"]);
        comesBack();
        await expect.poll(() => p.inputs.slice(2).map((i) => i.userLabel), { timeout: 15_000 }).toEqual(["two", "two"]);
      });
    });

    it("waits for Slack to say what the channel is, and sends it then", async () => {
      let asked = 0;
      const p = start({
        agents: AFTER,
        channelKind: async () => {
          if (++asked < 4) throw new Error("slow");
          return "public";
        },
      });
      await ask(p);
      expect(given(p)).toHaveLength(1);
    });
  });

  it("changes nothing without agents", async () => {
    const p = startPod(verdicts("false_positive"));
    await alert(p);
    await p.mention("Ev2", TS2, "ask about it");
    await idle();
    expect(p.inputs.map((i) => i.source)).toEqual(expect.arrayContaining(["triage", "slack"]));
    expect(await stored()).toBe("[[],[],[]]");
  });
});
