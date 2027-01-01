import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTicketType, proposeTicket, ticketKey, ticketSettled, unmet, CREATE_TICKET, type CommandRun, type TicketParams, type TicketProposal } from "../src/actions/create-ticket.js";
import { checkRoutes } from "../src/actions/index.js";
import { ActionService } from "../src/actions/service.js";
import { restartType, type ActionType } from "../src/actions/types.js";
import { actionsSchema } from "../src/config/actions.js";
import { createTicketIssues, createTicketSchema, type CreateTicketSettings } from "../src/config/create-ticket.js";
import { Database } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { HttpJiraClient } from "../src/integrations/jira.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { Tickets, type OnSettled } from "../src/tickets/index.js";
import { createGate, gateJira } from "../src/write-controls/gate.js";
import { PgWriteControls } from "../src/write-controls/postgres.js";
import { fakeJira } from "./fixtures/fake-jira.js";

const platforms = [{ baseUrl: "https://o2.example.com", orgs: { prod: "o2", stage: "o2" } }];
const alert = { baseUrl: "https://o2.example.com", org: "prod", alertName: "[c1]_DiskFull" };
const digest = `sha256:${"a".repeat(64)}`;
const settings = (over: Record<string, unknown> = {}): CreateTicketSettings => createTicketSchema.parse({ project: "OPS", labels: ["alert-rule"], mode: "auto", maxPerDay: 5, ...over });
const passed = (event = "E1", over: Partial<CommandRun> = {}): CommandRun => ({ pack: "p", digest, argv: ["replay", "check"], exitCode: 0, stdout: `working\n{"check":"passed","event":"${event}"}\n`, ...over });

describe("create_ticket settings", () => {
  const agent = (over: Record<string, unknown> = {}, on: { channels?: string[] }[] = [{ channels: ["C1"] }]) => ({ on, actions: { create_ticket: settings(over) } });
  const issues = (agents: Record<string, ReturnType<typeof agent>>) => createTicketIssues({ agents, jira: { projects: ["OPS"] }, platforms }).map((i) => `${i.path.join(".")}: ${i.message}`);

  it("is shadow by default, and refuses what would leave a write unchecked", () => {
    expect(createTicketSchema.parse({ project: "OPS" })).toMatchObject({ mode: "shadow", maxPerDay: 1, again: { fixedResolutions: [], declinedDays: 90 } });
    expect(issues({ a: agent() })).toEqual([]);
    expect(issues({ a: agent({ mode: "ask" }) })[0]).toContain("approvers: is required with mode ask");
    expect(issues({ a: agent({}, [{ channels: ["C1"] }, {}]) })).toEqual(["agents.a.on.1.channels: is required with actions: a ticket has other readers than the channel"]);
    expect(issues({ a: agent({ project: "X" }) })[0]).toContain("not in jira.projects");
    expect(issues({ a: agent({ about: "x" }), b: agent({ about: "x" }) })).toEqual([]);
    expect(issues({ a: agent({ about: "x" }), b: agent({ about: "x", again: { declinedDays: 1 } }) })[0]).toContain("shares it");
    expect(issues({ a: agent({ key: { rules: [{ id: "r", orgs: ["nope"], names: ["{rule}"] }] } }) })[0]).toContain("not in the platform");
  });

  it("stops the start for auto on a restart, and for ask without approvers", () => {
    const type = createTicketType({ agents: {} } as never) as ActionType;
    expect(() => checkRoutes({ triage: { actions: { restart_deployment: { mode: "auto" } } } }, [restartType, type])).toThrow("needs a person");
    expect(() => checkRoutes({ a: { actions: { create_ticket: { mode: "ask" } } } }, [restartType, type])).toThrow("needs approvers");
    checkRoutes({ a: { actions: { create_ticket: {} } } }, [restartType, type]);
  });

  it("needs the latest check of the pack, as reviewed, to have passed for this event", () => {
    const requires = [{ pack: "p", digest, argv: ["replay", "check"] }];
    const why = (...c: CommandRun[]) => unmet(requires, c, "E1");
    expect(why(passed())).toBeUndefined();
    expect(why()).toContain("has not run");
    expect(why(passed("E1", { argv: ["replay", "plan"] }))).toContain("has not run");
    expect(why(passed("E1", { pack: "other" }))).toContain("has not run");
    expect(why(passed(), passed("E1", { exitCode: 1 }))).toContain("did not pass");
    expect(why(passed("E1", { argv: ["replay", "check", "--help"], stdout: "usage" }))).toContain("did not pass");
    expect(why(passed("E2"))).toContain("did not pass");
    expect(why(passed("E1", { stdout: '{"check":"passed","event":"E1"}\nfailed' }))).toContain("did not pass");
    expect(why(passed("E1", { stdout: "null" }))).toContain("did not pass");
    expect(why(passed("E1", { digest: `sha256:${"b".repeat(64)}` }))).toContain("has changed");
  });

  it("builds the key from the event, also from hostile names", () => {
    const rules = [{ id: "per-cluster", orgs: ["prod"], names: ["[*]_{rule}"] }];
    const key = (alertName: string, org = "prod", about = "x") => ticketKey(about, rules, { id: "E", alert: { ...alert, org, alertName } });
    expect(key("[c1]_DiskFull")).toBe(key("[c2]_DiskFull"));
    expect(key("[c1]_DiskFull")).not.toBe(key("[c1]_DiskFull", "prod", "y"));
    expect(key("DiskFull", "a/b")).not.toBe(key("b/DiskFull", "a"));
    expect(ticketKey("x", [], { id: "E" })).toBeUndefined();
    const started = Date.now();
    key(`[${"]_".repeat(500_000)}`);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

const admin = process.env.MOOSE_TEST_DATABASE_URL;

describe.skipIf(!admin)("create_ticket", { timeout: 30_000 }, () => {
  const name = `ct_${randomBytes(6).toString("hex")}`;
  const url = Object.assign(new URL(admin ?? "postgres://x"), { pathname: `/${name}` }).href;
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  const controls = new PgWriteControls([]);
  let client: pg.Client;
  let dbs: [Database, Database];
  let jira: Awaited<ReturnType<typeof fakeJira>>;
  const sql = async (text: string, values?: unknown[]) => (await client.query(text, values)).rows;
  const adminSql = async (text: string) => {
    const c = new pg.Client({ connectionString: admin! });
    await c.connect();
    await c.query(text).finally(() => c.end());
  };

  beforeAll(async () => {
    await adminSql(`CREATE DATABASE ${name}`);
    await migrate({ url, log });
    client = new pg.Client({ connectionString: url });
    await client.connect();
    dbs = [0, 1].map(() => new Database({ url, poolSize: 8, queryTimeoutMs: 10_000, log })) as [Database, Database];
  });
  afterAll(async () => {
    await Promise.all((dbs ?? []).map((d) => d.close()));
    await client?.end();
    await adminSql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });

  let agents: Record<string, CreateTicketSettings>;
  /** Why the write may not happen any more. */
  let gone: string | undefined;
  let cards: string[];
  beforeEach(async () => {
    await sql("TRUNCATE actions, action_audit, tickets, ticket_keys, reply_outbox, write_controls CASCADE");
    jira = await fakeJira("cloud");
    agents = { a: settings(), b: settings() };
    gone = undefined;
    cards = [];
  });
  afterEach(() => jira.close());

  /** A Pod. */
  const pod = (replica = 0, slow = 0, between?: () => Promise<void>) => {
    const db = dbs[replica]!;
    const api = gateJira(new HttpJiraClient(jira.settings), createGate(db, controls, log));
    let service: ActionService;
    let settling = 0;
    const settled: OnSettled = async (tx, s) => {
      // Holds the ticket's row meanwhile.
      settling++;
      await new Promise((r) => setTimeout(r, slow));
      await ticketSettled(() => service)(tx, s);
    };
    const tickets = new Tickets({ db, jira: api, log, settled: { create_ticket: settled } });
    const type = createTicketType({ db, tickets, jira: api, outbox: new PgReplyOutbox(), agents, accept: async () => gone });
    const run = type.run as Extract<typeof type.run, { by: "queue" }>;
    const prepare = run.prepare;
    if (between) run.prepare = async (p, id) => prepare(p, id).then(async (commit) => (await between(), commit));
    const post = async (_c: string, _t: string | undefined, card: { blocks: unknown[] }) => (cards.push(JSON.stringify(card.blocks)), `${cards.length}.0`);
    service = new ActionService({
      cfg: actionsSchema.parse({}),
      db,
      controls,
      exemptions: undefined as never,
      catalog: undefined as never,
      cards: { post, update: async (_c, _t, card) => void cards.push(JSON.stringify(card.blocks)), notice: async () => {} },
      groupMembers: async () => [],
      auditors: [],
      log,
      types: [type as ActionType],
      routes: Object.fromEntries(Object.entries(agents).map(([n, s]) => [n, { actions: { create_ticket: { mode: s.mode, approvers: s.approvers } } }])),
    });
    return { db, service, tickets, settling: () => settling };
  };

  let threads = 0;
  const proposal = (over: Partial<TicketProposal> = {}): TicketProposal => {
    const agent = over.agent ?? "a";
    return { agent, settings: agents[agent]!, platforms, event: { id: "E1", alert }, summary: "The rule is at fault", description: "It fires on nothing.", commands: [], channel: "C1", threadTs: `${++threads}.0`, ...over };
  };
  const actions = () => sql("SELECT state, ticket_id FROM actions ORDER BY created_at");
  const states = async () => (await actions()).map((a) => a.state);
  const details = async () => (await sql("SELECT detail FROM action_audit WHERE detail IS NOT NULL ORDER BY seq")).map((r) => r.detail).join("\n");
  /** Everything that is due, on one Pod. */
  const work = async (p = pod()) => {
    for (let i = 0; i < 3; i++) {
      while (await p.service.runQueued());
      while (await p.tickets.runDue());
    }
  };
  const file = async (over: Partial<TicketProposal> = {}) => {
    const r = await proposeTicket(pod().service, proposal(over));
    await work();
    return r;
  };
  const close = (resolution: string, agoMs: number) => (jira.issues.at(-1)!.closed = { resolution, at: new Date(Date.now() - agoMs) });
  const comments = () => sql("SELECT * FROM reply_outbox");

  it("records in shadow and does nothing", async () => {
    agents.a = settings({ mode: "shadow" });
    expect(await file()).toMatchObject({ ok: true });
    expect(await states()).toEqual(["shadow"]);
    expect([jira.writes, cards.length]).toEqual([0, 0]);
  });

  it("files one issue with the definition's project and labels, and says so", async () => {
    await file({ description: "password=hunter2hunter2 in the log" });
    expect(await states()).toEqual(["succeeded"]);
    expect(jira.issues).toHaveLength(1);
    expect(jira.issues[0]!.fields).toMatchObject({ project: { key: "OPS" }, labels: ["alert-rule", expect.stringMatching(/^moose-ref-/)] });
    expect(JSON.stringify(jira.issues[0]!.fields)).not.toContain("hunter2");
    expect(cards.at(-1)).toContain("filed as OPS-1");
    expect(cards.join()).not.toContain("action:cancel");
  });

  it("refuses an alert of an unknown platform, a missing check and a long text, and records nothing", async () => {
    agents.a = settings({ requires: [{ pack: "p", digest, argv: ["replay", "check"] }] });
    const refused = async (over: Partial<TicketProposal>) => expect(await proposeTicket(pod().service, proposal(over))).toMatchObject({ ok: false });
    await refused({ commands: [] });
    await refused({ commands: [passed("E2")] });
    await refused({ commands: [passed("E1", { exitCode: 2 })] });
    await refused({ commands: [passed()], event: { id: "E1", alert: { ...alert, baseUrl: "https://evil.example.com" } } });
    await refused({ commands: [passed()], description: "x".repeat(2001) });
    expect(await states()).toEqual([]);
    expect(await proposeTicket(pod().service, proposal({ commands: [passed()] }))).toMatchObject({ ok: true });
  });

  it("asks the approvers, and files only after their yes", async () => {
    agents.a = settings({ mode: "ask", approvers: ["U0ALICE"] });
    const p = await proposeTicket(pod().service, proposal());
    if (!p.ok) throw new Error(p.message);
    await work();
    expect(jira.writes).toBe(0);
    const { id, paramsHash } = p.action;
    expect(await pod().service.approve(id, paramsHash, "U0BOB", "C1")).toMatchObject({ ok: false });
    expect(await pod().service.approve(id, paramsHash, "U0ALICE", "C1")).toMatchObject({ ok: true });
    await work();
    expect(await states()).toEqual(["succeeded"]);
    expect(jira.issues).toHaveLength(1);
  });

  it("writes nothing once its ground is gone: at the proposal, the approval or the queueing", async () => {
    gone = "the conclusion was overturned";
    expect(await proposeTicket(pod().service, proposal())).toMatchObject({ ok: false });
    expect(await states()).toEqual([]);

    agents.a = settings({ mode: "ask", approvers: ["U0ALICE"] });
    gone = undefined;
    const asked = await proposeTicket(pod().service, proposal());
    if (!asked.ok) throw new Error(asked.message);
    gone = "the conclusion was overturned";
    expect(await pod().service.approve(asked.action.id, asked.action.paramsHash, "U0ALICE", "C1")).toMatchObject({ ok: false });

    agents.a = settings();
    gone = undefined;
    await proposeTicket(pod().service, proposal());
    gone = "the conclusion was overturned";
    await work();
    expect(await states()).toEqual(["void", "void"]);
    expect(await sql("SELECT 1 FROM tickets")).toEqual([]);
    expect(await details()).toContain("overturned");
  });

  it("holds under a stop and files after the resume; an approval does not survive one", async () => {
    const stop = () => dbs[0].transaction((tx) => controls.stop(tx, { level: "writes", scope: {}, actor: "U1", reason: "r" }));
    const resume = (stopId: string) => dbs[0].transaction((tx) => controls.resume(tx, { stopId, actor: "U1", reason: "r" }));
    const due = () => sql("UPDATE actions SET due_at = clock_timestamp() WHERE due_at IS NOT NULL");
    const id = await stop();
    expect(await proposeTicket(pod().service, proposal())).toMatchObject({ ok: true });
    await work();
    expect(await states()).toEqual(["approved"]);
    expect(jira.writes).toBe(0);
    expect(cards.join()).toContain("Held");
    await resume(id);
    await due();
    await work();
    expect(jira.issues).toHaveLength(1);

    agents.a = settings({ mode: "ask", approvers: ["U0ALICE"] });
    const p = await proposeTicket(pod().service, proposal({ event: { id: "E2", alert: { ...alert, alertName: "other" } } }));
    if (!p.ok) throw new Error(p.message);
    await pod().service.approve(p.action.id, p.action.paramsHash, "U0ALICE", "C1");
    await resume(await stop());
    await work();
    expect(await states()).toEqual(["succeeded", "void"]);
    expect(jira.issues).toHaveLength(1);
  });

  it("voids an auto action once the mode is no longer auto", async () => {
    await proposeTicket(pod().service, proposal());
    agents.a = settings({ mode: "shadow" });
    await work();
    expect(await states()).toEqual(["void"]);
    expect(jira.writes).toBe(0);
  });

  it("gives one ticket for two proposals at once, and both learn of it", async () => {
    const [x, y] = [pod(0), pod(1)];
    await Promise.all([proposeTicket(x.service, proposal()), proposeTicket(y.service, proposal({ agent: "b", settings: settings({ about: "a" }) }))]);
    await Promise.all([work(x), work(y)]);
    await sql("UPDATE actions SET due_at = clock_timestamp() WHERE due_at IS NOT NULL");
    await work();
    expect(jira.issues).toHaveLength(1);
    expect(await states()).toEqual(["succeeded", "succeeded"]);
    expect(await comments()).toEqual([]);
  });

  it("ends a proposal that finds a ticket being filed with that ticket's outcome", async () => {
    await proposeTicket(pod().service, proposal());
    await proposeTicket(pod().service, proposal());
    while (await pod().service.runQueued());
    expect(await states()).toEqual(["waiting", "waiting"]);
    jira.faults.push(400);
    await work();
    expect(await states()).toEqual(["failed", "failed"]);
  });

  it("gives agents with another `about` a ticket each", async () => {
    await file();
    await file({ agent: "b" });
    expect(jira.issues).toHaveLength(2);
  });

  it("comments on an open issue at most once a day, also for two at once", async () => {
    await file();
    const [x, y] = [pod(0), pod(1)];
    await Promise.all([proposeTicket(x.service, proposal()), proposeTicket(y.service, proposal())]);
    await Promise.all([work(x), work(y)]);
    await work();
    expect(await comments()).toHaveLength(1);
    expect(jira.issues).toHaveLength(1);
    await sql("UPDATE ticket_keys SET commented_at = commented_at - interval '25 hours'");
    await file();
    expect(await comments()).toHaveLength(2);
  });

  it("files again after a fix, linking the old issue, but not within a day of it", async () => {
    agents.a = settings({ again: { fixedResolutions: ["Done"] } });
    await file();
    close("Done", 3600_000);
    await file();
    expect(jira.issues).toHaveLength(1);
    close("Done", 25 * 3600_000);
    const [x, y] = [pod(0), pod(1)];
    await Promise.all([proposeTicket(x.service, proposal()), proposeTicket(y.service, proposal())]);
    await Promise.all([work(x), work(y)]);
    await work();
    expect(jira.issues).toHaveLength(2);
    expect(JSON.stringify(jira.issues[1]!.fields.description)).toContain("Filed before as OPS-1");
  });

  it("files nothing for declinedDays after an issue was closed otherwise or is gone", async () => {
    await file();
    close("Won't Do", 40 * 24 * 3600_000);
    await file();
    expect(jira.issues).toHaveLength(1);
    expect(await details()).toContain("not filed: OPS-1 was closed or is gone");
    await sql("UPDATE ticket_keys SET declined_at = declined_at - interval '91 days'");
    await file();
    expect(jira.issues).toHaveLength(2);
    jira.issues.length = 0;
    await file();
    expect(jira.issues).toHaveLength(0);
  });

  it("stops at maxPerDay, each agent by its own count", async () => {
    agents.a = settings({ maxPerDay: 1 });
    const other = (alertName: string) => ({ event: { id: alertName, alert: { ...alert, alertName } } });
    await Promise.all([proposeTicket(pod().service, proposal(other("x"))), proposeTicket(pod().service, proposal(other("y")))]);
    const [x, y] = [pod(0), pod(1)];
    await Promise.all([work(x), work(y)]);
    await work();
    expect(jira.issues).toHaveLength(1);
    expect((await states()).sort()).toEqual(["failed", "succeeded"]);
    expect(await details()).toContain("maxPerDay (1)");
    await file({ agent: "b", ...other("z") });
    expect(jira.issues).toHaveLength(2);
  });

  it("neither drops nor doubles when a Pod is lost, before or after it queued", async () => {
    await proposeTicket(pod().service, proposal());
    // Took the action and died.
    await dbs[0].transaction(async (tx) => void (await (await import("../src/actions/store.js")).PgActions.prototype.claimDue(tx, [CREATE_TICKET], 60_000)));
    await work(pod(1));
    expect(jira.writes).toBe(0);
    await sql("UPDATE actions SET due_at = clock_timestamp()");
    // Queued, and died before the ticket worker ran.
    await pod(0).service.runQueued();
    expect(await states()).toEqual(["waiting"]);
    await work(pod(1));
    expect(jira.issues).toHaveLength(1);
    expect(await states()).toEqual(["succeeded"]);
  });

  it("ends as failed when Jira refuses the issue, and is tried again while Jira cannot be read", async () => {
    jira.faults.push(400);
    await file();
    expect(await states()).toEqual(["failed"]);
    await file();
    expect(jira.issues).toHaveLength(1);
    jira.searchStatus = 503;
    await file();
    expect((await states()).at(-1)).toBe("approved");
    jira.searchStatus = 200;
    await sql("UPDATE actions SET due_at = clock_timestamp() WHERE state = 'approved'");
    await work();
    expect((await states()).at(-1)).toBe("succeeded");
  });

  it("does not deadlock when a proposal is queued while the same key's issue is settled", async () => {
    await proposeTicket(pod().service, proposal());
    while (await pod().service.runQueued());
    await proposeTicket(pod().service, proposal());
    const slow = pod(0, 500);
    let settled: Promise<boolean> | undefined;
    // Read already: the ticket worker now takes the row, and the queueing transaction follows.
    const queuing = pod(1, 0, async () => {
      if (settled) return;
      settled = slow.tickets.runDue();
      while (!slow.settling()) await new Promise((r) => setTimeout(r, 10));
    });
    await queuing.service.runQueued();
    expect(await settled).toBe(true);
    await work();
    // What was read before the row was settled is read again, not taken for a closed issue.
    expect(await sql("SELECT declined_at FROM ticket_keys")).toEqual([{ declined_at: null }]);
    expect(await states()).toEqual(["succeeded", "succeeded"]);
    expect(jira.issues).toHaveLength(1);
  });
});
