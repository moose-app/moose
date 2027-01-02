import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTicketType, proposeTicket, ticketKey, ticketSettled, unmet, CREATE_TICKET, type TicketParams, type TicketProposal } from "../src/actions/create-ticket.js";
import { renderCard } from "../src/actions/card.js";
import { acceptTicket, ticketRun } from "../src/actions/ticket-tool.js";
import { KEPT } from "../src/agent/parts.js";
import type { CommandRun } from "../src/runs/types.js";
import { checkRoutes, createActions } from "../src/actions/index.js";
import { ActionService } from "../src/actions/service.js";
import { restartType, type ActionType } from "../src/actions/types.js";
import { actionsSchema } from "../src/config/actions.js";
import { createTicketIssues, createTicketSchema, type CreateTicketSettings } from "../src/config/create-ticket.js";
import { Database } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { HttpJiraClient } from "../src/integrations/jira.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { inFlow } from "../src/sessions/cause.js";
import { SessionLog } from "../src/sessions/log.js";
import { PgSessions } from "../src/sessions/pg.js";
import { Places } from "../src/sessions/places.js";
import { Tickets, type OnSettled } from "../src/tickets/index.js";
import { jiraReplySender } from "../src/replies/jira.js";
import { createGate, gateJira } from "../src/write-controls/gate.js";
import { PgWriteControls } from "../src/write-controls/postgres.js";
import { WriteControlService } from "../src/write-controls/service.js";
import type { Scope, StopLevel } from "../src/store/write-controls.js";
import { fakeJira } from "./fixtures/fake-jira.js";

const platforms = [{ baseUrl: "https://o2.example.com", orgs: { prod: "o2", stage: "o2" } }];
const alert = { baseUrl: "https://o2.example.com", org: "prod", alertName: "[c1]_DiskFull" };
const digest = `sha256:${"a".repeat(64)}`;
const settings = (over: Record<string, unknown> = {}): CreateTicketSettings => createTicketSchema.parse({ project: "OPS", labels: ["alert-rule"], mode: "auto", maxPerDay: 5, ...over });
const passed = (event = "E1", over: Partial<CommandRun> = {}): CommandRun => ({
  pack: "p",
  digest,
  argv: ["replay", "check"],
  exitCode: 0,
  stdout: `working\n{"check":"passed","event":"${event}"}\n`,
  ...over,
});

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

  it("says that `stop actions` does not hold a ticket", () => {
    const log = { info: () => {}, warn: () => {}, error: () => {} };
    const writes = new WriteControlService({ cfg: { sre: ["U1"], onCall: [], nonProdClusters: [], freezes: [] }, db: undefined as never, controls: undefined as never, post: async () => {}, log });
    const type = createTicketType({ agents: {} } as never) as ActionType;
    createActions({
      cfg: { routes: {}, actions: { clusters: {} }, writeControls: { sre: [] } } as never,
      types: [type],
      db: undefined,
      writeControls: { controls: undefined as never, service: writes },
      catalog: undefined,
      slack: () => undefined as never,
      log: log as never,
      verify: {} as never,
    });
    expect(writes.note({ level: "actions", scope: {} })).toContain("`create_ticket`");
    expect(writes.note({ level: "actions", scope: { actionType: "create_ticket" } })).toContain("use `stop writes`");
  });

  it("does not render an approver that nobody is", () => {
    const a = { state: "approved", expired: true, approver: null, requester: "a", evidence: [], reason: "r", id: "i", paramsHash: "h", environment: "", cluster: "" } as never;
    const card = JSON.stringify(renderCard(a, { card: { title: "t", facts: [] }, by: "queue", approvers: "" }));
    expect(card).toContain("Expired before it ran");
    expect(card).not.toContain("Approved by");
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
    const ruled = ticketKey("x", [{ id: "subject", orgs: ["prod"], names: ["[c1]_{rule}"] }], { id: "E", alert });
    expect(ticketKey("x", [], { id: "E", subject: "DiskFull" })).not.toBe(ruled);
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
  /** Slack's next refusals, of a post and of an update. */
  let refusals: { post?: string; update?: string };
  /** A user group's members; throws while unreadable. */
  let members: () => Promise<string[]>;
  const slack = (error: string | undefined) => {
    if (error) throw Object.assign(new Error(error), { code: "slack_webapi_platform_error", data: { error } });
  };
  beforeEach(async () => {
    await sql("TRUNCATE actions, action_audit, tickets, ticket_keys, reply_outbox, write_controls CASCADE");
    jira = await fakeJira("cloud");
    agents = { a: settings(), b: settings() };
    gone = undefined;
    cards = [];
    refusals = {};
    members = async () => [];
  });
  afterEach(() => jira.close());

  /** A Pod. */
  const pod = (replica = 0, slow = 0, between?: () => Promise<void>, says?: string) => {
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
    if (says) run.prepare = async (p, id) => prepare(p, id).then((commit) => async (tx) => ({ ...(await commit(tx)), detail: says }));
    const post = async (_c: string, _t: string | undefined, card: { blocks: unknown[] }) => (slack(refusals.post), cards.push(JSON.stringify(card.blocks)), `${cards.length}.0`);
    service = new ActionService({
      cfg: actionsSchema.parse({}),
      db,
      controls,
      exemptions: undefined as never,
      catalog: undefined as never,
      cards: { post, update: async (_c, _t, card) => (slack(refusals.update), void cards.push(JSON.stringify(card.blocks))), notice: async () => {} },
      groupMembers: () => members(),
      auditors: ["U0SRE"],
      log,
      sessionLog: new SessionLog({ db, places: new Places({ slack: () => undefined, log }), log }),
      types: [type as ActionType],
      routes: Object.fromEntries(Object.entries(agents).map(([n, s]) => [n, { actions: { create_ticket: { mode: s.mode, approvers: s.approvers } } }])),
    });
    return { db, service, tickets, settling: () => settling };
  };

  let threads = 0;
  /** A new event each time: the same one proposes once. */
  let events = 0;
  const proposal = (over: Partial<TicketProposal> = {}): TicketProposal => {
    const agent = over.agent ?? "a";
    return {
      agent,
      settings: agents[agent]!,
      platforms,
      event: { id: `E${++events}`, alert },
      summary: "The rule is at fault",
      description: "It fires on nothing.",
      commands: [],
      channel: "C1",
      threadTs: `${++threads}.0`,
      ...over,
    };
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

  it("keeps a secret in the alert's name, the text and a queue's detail out of the records, cards and Jira", async () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    const event = { id: "E0", alert: { ...alert, alertName: `Disk ${canary}` } };
    const one = pod(0, 0, undefined, `waits ${canary}`);
    expect(await proposeTicket(one.service, proposal({ event, summary: `rule ${canary}`, description: `seen ${canary}` }))).toMatchObject({ ok: true });
    await one.service.runQueued();
    const [waiting] = await actions();
    expect(waiting).toMatchObject({ state: "waiting" });
    await one.db.transaction((tx) => one.service.settle(tx, waiting!.ticket_id, { outcome: "failed", detail: `refused ${canary}` }));
    expect(await states()).toEqual(["failed"]);
    await work();
    expect(jira.issues).toHaveLength(1);
    const rows = await sql("SELECT a::text AS row FROM actions a UNION ALL SELECT u::text FROM action_audit u UNION ALL SELECT t::text FROM tickets t UNION ALL SELECT k::text FROM ticket_keys k");
    const out = JSON.stringify([rows, cards, jira.issues]);
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain(canary);
  });

  it("refuses an alert of an unknown platform, a missing check and a long text, and records nothing", async () => {
    agents.a = settings({ requires: [{ pack: "p", digest, argv: ["replay", "check"] }] });
    const event = { id: "E1", alert };
    const refused = async (over: Partial<TicketProposal>) => expect(await proposeTicket(pod().service, proposal({ event, ...over }))).toMatchObject({ ok: false });
    await refused({ commands: [] });
    await refused({ commands: [passed("E2")] });
    await refused({ commands: [passed("E1", { exitCode: 2 })] });
    await refused({ commands: [passed()], event: { id: "E1", alert: { ...alert, baseUrl: "https://evil.example.com" } } });
    await refused({ commands: [passed()], description: "x".repeat(2001) });
    expect(await states()).toEqual([]);
    expect(await proposeTicket(pod().service, proposal({ event, commands: [passed()] }))).toMatchObject({ ok: true });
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

  it("files nothing that a person approved once the mode is shadow", async () => {
    agents.a = settings({ mode: "ask", approvers: ["U0ALICE"] });
    const p = await proposeTicket(pod().service, proposal());
    if (!p.ok) throw new Error(p.message);
    await pod().service.approve(p.action.id, p.action.paramsHash, "U0ALICE", "C1");
    agents.a = settings({ mode: "shadow", approvers: ["U0ALICE"] });
    await work();
    expect(await states()).toEqual(["void"]);
    expect(await details()).toContain("its mode is shadow now");
    expect(jira.writes).toBe(0);
  });

  it("returns the first proposal for an event that is retried with other words, until that one is voided", async () => {
    agents.a = settings({ mode: "ask", approvers: ["U0ALICE"] });
    const event = { id: "E1", alert };
    const propose = (summary: string) => proposeTicket(pod().service, proposal({ event, summary }));
    const first = await propose("one");
    if (!first.ok) throw new Error(first.message);
    expect(await propose("two")).toMatchObject({ ok: true, existing: true, action: { id: first.action.id } });
    await pod().service.reject(first.action.id, first.action.paramsHash, "U0ALICE", "C1");
    const posted = cards.length;
    expect(await propose("three")).toMatchObject({ ok: true, existing: true, action: { state: "rejected" } });
    expect([cards.length, (await states()).length]).toEqual([posted, 1]);
    await sql("UPDATE actions SET state = 'void'");
    expect(await propose("four")).toMatchObject({ ok: true, existing: false });
    // Another agent's and another event's are their own.
    expect(await proposeTicket(pod().service, proposal({ event, agent: "b" }))).toMatchObject({ ok: true, existing: false });
    expect(await proposeTicket(pod().service, proposal())).toMatchObject({ ok: true, existing: false });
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

  it("names the ticket in every action about it, also once it is filed", async () => {
    await file();
    await file();
    await file();
    close("Won't Do", 0);
    await file();
    const all = await actions();
    expect(all.map((a) => a.state)).toEqual(["succeeded", "succeeded", "succeeded", "succeeded"]);
    expect(new Set(all.map((a) => a.ticket_id))).toEqual(new Set([all[0]!.ticket_id]));
    expect(all[0]!.ticket_id).toBeTruthy();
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
    await dbs[0].transaction(async (tx) => {
      await (await import("../src/actions/store.js")).PgActions.prototype.claimDue(tx, [CREATE_TICKET], 60_000);
    });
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

  const stopWrites = (scope: Scope = {}, level: StopLevel = "writes") => dbs[0].transaction((tx) => controls.stop(tx, { level, scope, actor: "U1", reason: "r" }));
  const resume = (stopId: string) => dbs[0].transaction((tx) => controls.resume(tx, { stopId, actor: "U1", reason: "r" }));
  const dueAll = async () => {
    await sql("UPDATE actions SET due_at = clock_timestamp(), card_claimed_at = NULL WHERE due_at IS NOT NULL");
    await sql("UPDATE tickets SET due_at = clock_timestamp() WHERE due_at IS NOT NULL");
  };
  const waiting = async () => (await sql("SELECT count(*)::int AS n FROM actions WHERE due_at IS NOT NULL"))[0].n;
  const other = (alertName: string) => ({ event: { id: alertName, alert: { ...alert, alertName } } });

  it.each(["create_ticket", "ticket"])("holds queued tickets and comments under a stop of %s", async (actionType) => {
    await file();
    await file();
    expect(await comments()).toHaveLength(1);
    await proposeTicket(pod().service, proposal(other("x")));
    while (await pod().service.runQueued());
    const id = await stopWrites({ actionType });
    await work();
    expect(jira.issues).toHaveLength(1);
    const api = gateJira(new HttpJiraClient(jira.settings), createGate(dbs[0], controls, log));
    const [row] = await dbs[0].transaction((tx) => new PgReplyOutbox().claim(tx, { holder: "h", ttlMs: 60_000, limit: 1 }));
    await expect(jiraReplySender(api).send(row!.reply)).rejects.toMatchObject({ outcome: "held" });
    // A proposal waits too.
    await proposeTicket(pod().service, proposal(other("y")));
    await work();
    expect((await states()).at(-1)).toBe("approved");
    await resume(id);
    await dueAll();
    await work();
    expect(jira.issues).toHaveLength(3);
  });

  it("voids an approval under a stop of ticket", async () => {
    agents.a = settings({ mode: "ask", approvers: ["U0ALICE"] });
    const p = await proposeTicket(pod().service, proposal());
    if (!p.ok) throw new Error(p.message);
    await pod().service.approve(p.action.id, p.action.paramsHash, "U0ALICE", "C1");
    await resume(await stopWrites({ actionType: "ticket" }));
    await work();
    expect(await states()).toEqual(["void"]);
    expect(jira.writes).toBe(0);
  });

  it("files no held auto ticket once a person cancelled what asked for it", async () => {
    const id = await stopWrites();
    const flows = [randomUUID(), randomUUID()];
    for (const [i, flowId] of flows.entries()) await inFlow({ flowId }, () => proposeTicket(pod().service, proposal(other(`[c1]_Rule${i}`))));
    await work();
    await sql("INSERT INTO run_stops (flow_id, event, session_id, stopped_by) VALUES ($1, 'e', gen_random_uuid(), 'slack:U1')", [flows[0]]);
    await resume(id);
    await dueAll();
    await work();
    expect(await states()).toEqual(["void", "succeeded"]);
    expect(jira.issues).toHaveLength(1);
    expect(await details()).toContain("a person cancelled what asked for it");
  });

  it("finds a held auto ticket by itself once its run has ended, for an admin", async () => {
    const id = await stopWrites();
    const db = dbs[0];
    const sessionLog = new SessionLog({ db, places: new Places({ slack: () => undefined, log }), log });
    await inFlow({ flowId: randomUUID() }, () => proposeTicket(pod().service, proposal({ threadTs: "900.1" })));
    await work();
    const key = "slack:T1:C1:900.1";
    await db.transaction((tx) => new PgSessions().resolve(tx, key));
    const cancel = (admin: boolean) => db.transaction((tx) => sessionLog.cancel(tx, { key, user: "U1", admin, event: "c", visibility: { kind: "org" } }));
    expect(await cancel(false)).toEqual({ stopped: 0, others: true });
    expect(await cancel(true)).toEqual({ stopped: 1, others: false });
    await resume(id);
    await dueAll();
    await work();
    expect(await states()).toEqual(["void"]);
    expect(jira.issues).toHaveLength(0);
  });

  it("keeps a held auto ticket past its expiry, and files it after", async () => {
    const id = await stopWrites();
    await proposeTicket(pod().service, proposal());
    await work();
    await sql("ALTER TABLE actions DISABLE TRIGGER USER");
    await sql("UPDATE actions SET expires_at = clock_timestamp() - interval '1 minute'").finally(() => sql("ALTER TABLE actions ENABLE TRIGGER USER"));
    await pod().service.sweep();
    expect(await states()).toEqual(["approved"]);
    await resume(id);
    await dueAll();
    await work();
    expect(await states()).toEqual(["succeeded"]);
    expect(jira.issues).toHaveLength(1);
  });

  const age = async (column: "decided_at" | "expires_at", to: string) => {
    await sql("ALTER TABLE actions DISABLE TRIGGER USER");
    await sql(`UPDATE actions SET ${column} = ${to}`).finally(() => sql("ALTER TABLE actions ENABLE TRIGGER USER"));
  };

  it("writes a held action's card once, and tries it less often the longer it waits", async () => {
    await stopWrites();
    await proposeTicket(pod().service, proposal());
    const p = pod();
    refusals.update = "ratelimited";
    refusals.post = "ratelimited";
    await work(p);
    expect(cards).toEqual([]);
    delete refusals.update;
    delete refusals.post;
    await dueAll();
    await work(p);
    expect(cards.at(-1)).toContain("Held");
    const written = cards.length;
    await age("decided_at", "clock_timestamp() - interval '1 day'");
    await dueAll();
    await work(p);
    expect(cards).toHaveLength(written);
    const [{ wait }] = await sql("SELECT extract(epoch FROM due_at - clock_timestamp())::int AS wait FROM actions");
    expect(wait).toBeGreaterThan(14 * 60);
    expect(wait).toBeLessThanOrEqual(15 * 60);
  });

  it("tries a card Slack will never take once while the action is held", async () => {
    await stopWrites();
    await proposeTicket(pod().service, proposal());
    const p = pod();
    refusals.post = "not_in_channel";
    await work(p);
    delete refusals.post;
    await dueAll();
    await work(p);
    expect(cards).toEqual([]);
  });

  it("records no `held` for an action that ended while its approvers were read", async () => {
    agents.a = settings({ mode: "ask", approvers: ["S0GROUP"] });
    members = async () => ["U0ALICE"];
    const asked = await proposeTicket(pod().service, proposal());
    if (!asked.ok) throw new Error(asked.message);
    expect(await pod().service.approve(asked.action.id, asked.action.paramsHash, "U0ALICE", "C1")).toMatchObject({ ok: true });
    members = async () => {
      await age("expires_at", "clock_timestamp() - interval '1 minute'");
      await pod().service.sweep();
      throw new Error("ratelimited");
    };
    await pod().service.runQueued();
    expect(await states()).toEqual(["expired"]);
    expect(await sql("SELECT 1 FROM action_audit WHERE event = 'held'")).toEqual([]);
  });

  it("voids an action whose parameters it cannot read and has no card, and is done with it", async () => {
    await proposeTicket(pod().service, proposal());
    await sql("ALTER TABLE actions DISABLE TRIGGER USER");
    await sql(`UPDATE actions SET params = '{"old": true}'`).finally(() => sql("ALTER TABLE actions ENABLE TRIGGER USER"));
    await work();
    expect(await states()).toEqual(["void"]);
    expect(await waiting()).toBe(0);
  });

  it("takes an issue Jira answers 403 for as not visible", async () => {
    await file();
    jira.searchStatus = 403;
    await file();
    expect(await states()).toEqual(["succeeded", "succeeded"]);
    expect(await details()).toContain("not filed: OPS-1 was closed or is gone");
  });

  it("retries a 403 that every request gets, and records nothing as declined", async () => {
    await file();
    jira.forbidden = true;
    await file();
    expect(await states()).toEqual(["succeeded", "approved"]);
    expect(await sql("SELECT declined_at FROM ticket_keys")).toEqual([{ declined_at: null }]);
  });

  it("voids a pending action that has no card to post, as it says", async () => {
    agents.a = settings({ mode: "ask", approvers: ["U0ALICE"] });
    const p = await proposeTicket(pod().service, proposal({ runCall: "r1" }));
    if (!p.ok) throw new Error(p.message);
    await sql("ALTER TABLE actions DISABLE TRIGGER USER");
    await sql(`UPDATE actions SET params = '{"old": true}', card_ts = NULL, card_claimed_at = NULL`).finally(() => sql("ALTER TABLE actions ENABLE TRIGGER USER"));
    const again = await pod().service.proposeAction({
      type: CREATE_TICKET,
      params: { agent: "a", event: "E1", about: "a", project: "OPS", labels: [], summary: "s", description: "d" },
      route: "a",
      requester: "a",
      reason: "r",
      channel: "C1",
      runCall: "r1",
    });
    expect(again).toMatchObject({ ok: false, message: expect.stringContaining("void") });
    expect(await states()).toEqual(["void"]);
  });

  it("does not back off an approved ask action, which expires", async () => {
    agents.a = settings({ mode: "ask", approvers: ["S0GROUP"] });
    members = async () => ["U0ALICE"];
    const p = await proposeTicket(pod().service, proposal());
    if (!p.ok) throw new Error(p.message);
    await pod().service.approve(p.action.id, p.action.paramsHash, "U0ALICE", "C1");
    await age("decided_at", "clock_timestamp() - interval '1 day'");
    members = async () => {
      throw new Error("ratelimited");
    };
    await pod().service.runQueued();
    const [{ wait }] = await sql("SELECT extract(epoch FROM due_at - clock_timestamp())::int AS wait FROM actions");
    expect(wait).toBeLessThanOrEqual(60);
  });

  it("proposes through the agent's tool only after the required command passed, and counts both", async () => {
    agents.a = settings({ mode: "shadow", requires: [{ pack: "p", digest, argv: ["replay", "check"] }] });
    const { service } = pod();
    const run = {
      agent: "a",
      event: { name: "alert.posted", key: "E1", data: { alert: { identity: "o2", url: alert.baseUrl, org: "prod", name: alert.alertName } } } as never,
      channel: "C1",
      threadTs: "9.0",
      overturned: () => {},
    };
    const of = () => ticketRun(() => service, { agents, platforms, log: { info: () => {} } }, run);
    const first = of();
    const call = (r: ReturnType<typeof of>, earlier: { name: string; args: unknown; isError: boolean; kept?: never }[] = []) =>
      r.runTools!({ softDeadline: 0, earlier })[0]!.execute("t1", { summary: "s", description: "d" });
    const refused = async (why: string) => expect(await call(first)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(why) }] });
    await refused("has not run");
    first.commandRan!("c1", passed("E1", { argv: ["replay", "plan"] }));
    await refused("has not run");
    first.commandRan!("c2", passed("E1", { exitCode: 1 }));
    await refused("did not pass");
    first.commandRan!("c3", passed("E1", { argv: ["replay", "check", "--help"], stdout: "usage" }));
    await refused("did not pass");
    first.commandRan!("c4", passed("E2"));
    await refused("did not pass");
    expect(await states()).toEqual([]);
    first.commandRan!("c5", passed("E1"));
    // A run that goes on in another Pod gets the records back.
    const second = of();
    second.keep!.restore(["c1", "c2", "c3", "c4", "c5"].map((c) => first.keep!.save(c)!));
    const made = await call(second);
    expect(made).toMatchObject({ content: [{ text: expect.stringContaining("nothing will be filed") }] });
    expect(await states()).toEqual(["shadow"]);
    expect(await call(second)).toMatchObject({ isError: true, content: [{ text: "One proposal a run." }] });
    expect(service.metrics().filter((l) => !l.startsWith("#"))).toEqual([
      'moose_actions_total{type="create_ticket",mode="shadow",outcome="refused"} 5',
      'moose_actions_total{type="create_ticket",mode="shadow",outcome="proposed"} 1',
    ]);
  });

  it("counts commands in the order they ran, whatever their call ids", async () => {
    agents.a = settings({ mode: "shadow", requires: [{ pack: "p", digest, argv: ["replay", "check"] }] });
    const run = {
      agent: "a",
      event: { key: "E1", data: { alert: { identity: "o2", url: alert.baseUrl, org: "prod", name: alert.alertName } } } as never,
      channel: "C1",
      threadTs: "9.0",
      overturned: () => {},
    };
    const of = () => ticketRun(() => pod().service, { agents, platforms, log: { info: () => {} } }, run);
    const first = of();
    const saved: unknown[] = [];
    const ran = (id: string, command?: CommandRun) => {
      if (command) first.commandRan!(id, command);
      const kept = first.keep!.save(id);
      if (kept) saved.push(kept);
    };
    ran("call_0", passed("E1", { argv: ["other"] }));
    ran("call_1", passed("E1"));
    ran("call_0", passed("E1", { exitCode: 1 }));
    // Another tool's call with the id of the passed one saves nothing.
    ran("call_1");
    expect(saved).toHaveLength(3);
    const second = of();
    second.keep!.restore(saved as never);
    for (const r of [first, second])
      expect(await r.runTools!({ softDeadline: 0 })[0]!.execute("t1", { summary: "s", description: "d" })).toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining("did not pass") }],
      });
  });

  it("keeps that its conclusion was overturned, for a run that goes on", async () => {
    let overturned = 0;
    const run = {
      agent: "a",
      event: { key: "E1", data: { alert: { url: alert.baseUrl, org: alert.org, name: alert.alertName } } } as never,
      channel: "C1",
      threadTs: "9.0",
      overturned: () => {
        overturned++;
      },
    };
    const service = { count: () => {}, proposeAction: async () => ({ ok: false, message: "No proposal: overturned.", overturned: true }) };
    agents.a = settings({ mode: "shadow" });
    const tool = ticketRun(() => service as never, { agents, platforms, log: { info: () => {} } }, run).runTools!({ softDeadline: 0 })[0]!;
    expect((await tool.execute("t1", { summary: "s", description: "d" })).details).toEqual({ [KEPT]: { overturned: true } });
    expect(overturned).toBe(1);
  });

  it("proposes again once a stop has voided the card of the same event, resumed or not", async () => {
    agents.a = settings({ mode: "ask", approvers: ["U0ALICE"] });
    const event = { id: "E-again", alert };
    expect(await proposeTicket(pod().service, proposal({ event }))).toMatchObject({ ok: true, existing: false });
    const id = await dbs[0].transaction((tx) => controls.stop(tx, { level: "writes", scope: {}, actor: "U1", reason: "r" }));
    await dbs[0].transaction((tx) => controls.resume(tx, { stopId: id, actor: "U1", reason: "r" }));
    expect(await proposeTicket(pod().service, proposal({ event, summary: "Said differently" }))).toMatchObject({ ok: true, existing: false });
    expect(await states()).toEqual(["void", "pending"]);
  });

  it("says again that its conclusion was overturned when the run goes on", () => {
    let overturned = 0;
    const run = {
      agent: "a",
      event: { key: "E1", data: {} } as never,
      channel: "C1",
      threadTs: "9.0",
      overturned: () => {
        overturned++;
      },
    };
    const earlier = [{ name: "propose_ticket", args: {}, isError: true, kept: { overturned: true } }];
    ticketRun(() => undefined, { agents, platforms, log: { info: () => {} } }, run).runTools!({ softDeadline: 0, earlier });
    expect(overturned).toBe(1);
  });

  it("keeps where its alert is from, and accepts only while that is configured", async () => {
    agents.a = settings({ mode: "shadow" });
    await proposeTicket(pod().service, proposal());
    const [{ params }] = await sql("SELECT params FROM actions");
    expect(params.alert).toEqual({ baseUrl: alert.baseUrl, org: "prod" });
    const deliveries = { toActOn: async () => ({}) as never };
    const why = (of: TicketProposal["platforms"]) => acceptTicket(deliveries, of)(undefined as never, params);
    expect(await why(platforms)).toBeUndefined();
    expect(await why([])).toContain("not configured");
    expect(await why([{ baseUrl: alert.baseUrl, orgs: { stage: "o2" } }])).toContain("not configured");
  });

  it("names no alert for a triage that someone asked for on a thread", async () => {
    const run = {
      agent: "a",
      event: { key: "E1", data: { alert: { identity: "request", url: alert.baseUrl, org: "prod", name: "thread" } } } as never,
      channel: "C1",
      threadTs: "9.0",
      overturned: () => {},
    };
    const tool = ticketRun(() => pod().service, { agents, platforms, log: { info: () => {} } }, run).runTools!({ softDeadline: 0 })[0]!;
    expect(await tool.execute("t1", { summary: "s", description: "d" })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("names nothing") }] });
  });

  it("takes a redacted secret at the end of a line and in an alert name, and refuses a raw one", async () => {
    expect(await proposeTicket(pod().service, proposal({ description: "password=hunter2hunter2\nThe rule fires on nothing.\ntoken=abc\nxyz123" }))).toMatchObject({ ok: true });
    expect(await proposeTicket(pod().service, proposal({ event: { id: "E2", alert: { ...alert, alertName: "Fails password=hunter2hunter2" } } }))).toMatchObject({ ok: true });
    await work();
    expect(jira.issues).toHaveLength(2);
    expect(JSON.stringify(jira.issues.map((i) => i.fields))).not.toContain("hunter2");
    const [stored] = await sql("SELECT params FROM actions LIMIT 1");
    for (const description of ["password=hunter2hunter2\nmore", "token: hunter2hunter2"]) {
      const r = await pod().service.proposeAction({ type: CREATE_TICKET, params: { ...stored.params, description }, route: "a", requester: "a", reason: "r", channel: "C1" });
      expect(r).toMatchObject({ ok: false, message: expect.stringContaining("secret") });
    }
  });

  it("rewrites the card again after Slack did not take it", async () => {
    await proposeTicket(pod().service, proposal());
    while (await pod().service.runQueued());
    await dueAll();
    await pod().service.runQueued();
    while (await pod().tickets.runDue());
    refusals.update = "ratelimited";
    await dueAll();
    await work();
    expect(await waiting()).toBe(1);
    delete refusals.update;
    await dueAll();
    await work();
    expect(await waiting()).toBe(0);
    expect(cards.at(-1)).toContain("filed as OPS-1");
  });

  it("gives up on a card Slack will never take, and only then", async () => {
    refusals.post = "ratelimited";
    await file();
    expect(await waiting()).toBe(1);
    refusals.post = "not_in_channel";
    await dueAll();
    await work();
    expect(await waiting()).toBe(0);
    expect(jira.issues).toHaveLength(1);
  });

  it("joins a ticket whose answer was lost and is still searched for", async () => {
    agents.a = settings({ maxPerDay: 1 });
    jira.faults.push("lost");
    await proposeTicket(pod().service, proposal());
    while (await pod().service.runQueued());
    await pod().tickets.runDue();
    await proposeTicket(pod().service, proposal());
    while (await pod().service.runQueued());
    expect(await states()).toEqual(["waiting", "waiting"]);
    await dueAll();
    await work();
    expect(await states()).toEqual(["succeeded", "succeeded"]);
    expect(jira.issues).toHaveLength(1);
  });

  it("says a ticket is unknown, files no other for its key, and names the SREs who can resolve it", async () => {
    jira.lag = true;
    jira.faults.push("lost");
    await file();
    await sql("UPDATE tickets SET lost_at = lost_at - interval '2 hours'");
    await dueAll();
    await work();
    expect(await states()).toEqual(["unknown"]);
    await file();
    expect(await states()).toEqual(["unknown", "failed"]);
    expect(await details()).toContain("an earlier try may have created an issue");
    expect(jira.issues).toHaveLength(1);
    const [a] = await sql("SELECT id FROM actions WHERE state = 'unknown'");
    expect(await pod().service.resolve("U0BOB", a.id, "failed", "looked")).toMatchObject({ ok: false, message: "Only the SREs <@U0SRE> can resolve this." });
    expect(await pod().service.resolve("U0SRE", a.id, "failed", "looked")).toMatchObject({ ok: true });
  });

  it("does not count a ticket an agent only joined", async () => {
    agents.b = settings({ maxPerDay: 1 });
    await proposeTicket(pod().service, proposal());
    await proposeTicket(pod().service, proposal({ agent: "b", settings: settings({ about: "a" }) }));
    await work();
    await file({ agent: "b", ...other("z") });
    expect(jira.issues).toHaveLength(2);
  });

  it("runs bot actions between the queue's, however long the queue goes on", async () => {
    const { service } = pod();
    let turns = 0;
    service.runOne = async () => (turns++, false);
    service.runQueued = async () => (await new Promise((r) => setTimeout(r, 5)), turns < 3);
    service.start();
    await vi.waitFor(() => expect(turns).toBeGreaterThanOrEqual(3)).finally(() => service.stop());
  });

  it("records that it waits while the approver's group cannot be read", async () => {
    agents.a = settings({ mode: "ask", approvers: ["S0OPS"] });
    members = async () => ["U0ALICE"];
    const p = await proposeTicket(pod().service, proposal());
    if (!p.ok) throw new Error(p.message);
    await pod().service.approve(p.action.id, p.action.paramsHash, "U0ALICE", "C1");
    members = async () => Promise.reject(new Error("missing_scope"));
    await work();
    await dueAll();
    await work();
    expect(await sql("SELECT 1 FROM action_audit WHERE event = 'held'")).toHaveLength(1);
    expect(cards.at(-1)).toContain("could not be read");
  });

  it("refuses text that does not fit a card once escaped, with what to do", async () => {
    const r = await proposeTicket(pod().service, proposal({ description: ">".repeat(1900) }));
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining("shorten the description by") });
  });

  it("answers a call made again with the action it made, whatever has happened since", async () => {
    const p = proposal({ runCall: "run-1:call-1" });
    const first = await proposeTicket(pod().service, p);
    await work();
    gone = "the conclusion was overturned";
    await stopWrites();
    expect(await proposeTicket(pod().service, p)).toMatchObject({ ok: true, existing: true, action: { id: first.ok && first.action.id } });
  });
});
