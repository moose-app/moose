import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import pg from "pg";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { paramsHash } from "../src/action-executor/protocol.js";
import { optionKey } from "../src/actions/card.js";
import { checkRoutes, createActions } from "../src/actions/index.js";
import { actionRoute } from "../src/actions/route.js";
import { ActionService, type ActionServiceOptions, type TypedProposal } from "../src/actions/service.js";
import { restartType, type ActionType, type Result } from "../src/actions/types.js";
import { Catalog } from "../src/catalog/catalog.js";
import { actionsSchema } from "../src/config/actions.js";
import { loadConfig } from "../src/config/index.js";
import { writeControlsSchema } from "../src/config/write-controls.js";
import { Database } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { Dedupe } from "../src/entries/dedupe.js";
import { createSlack } from "../src/entries/slack.js";
import { buildRoutes } from "../src/router/registry.js";
import { PgWriteControls } from "../src/write-controls/postgres.js";
import { WriteControlService } from "../src/write-controls/service.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const [OWNER, ALICE, BOB, MEMBER, ASKER, SRE] = ["U0OWNER", "U0ALICE", "U0BOB", "U0MEMBER", "U0ASKER", "U0SRE"];

// A made-up type: only its registration, nothing in src/actions/ knows it.
const ran = vi.fn(async (_p: { what: string; on: string[] }): Promise<Result> => ({ outcome: "succeeded", detail: "2 rows changed" }));
const change: ActionType<{ what: string; on: string[] }> = {
  name: "api_change",
  params: z.strictObject({ what: z.string(), on: z.array(z.string()) }),
  targets: (p) => p.on,
  scope: () => ({ environment: "production", production: true }),
  approvers: { from: "route" },
  card: (p) => ({
    title: "Change a record",
    facts: [
      ["Change", p.what],
      ["On", p.on.join(", ")],
    ],
  }),
  run: { by: "bot", do: ran },
  reactions: true,
};
const question: ActionType<{ clusters: string[] }> = {
  name: "pick_cluster",
  params: z.strictObject({ clusters: z.array(z.string()) }),
  targets: () => [],
  scope: () => ({ environment: "", production: false }),
  approvers: { from: "fixed", user: (_p, requester) => requester },
  card: () => ({ title: "Which cluster do you mean?", facts: [] }),
  run: { by: "nobody", options: (p) => p.clusters.map((c) => ({ value: c, label: c })) },
};
const types = [change, question];

const parsed = Catalog.from([
  {
    name: "c.yaml",
    text: `
default: { team: d, channels: [C0DEF], oncall: { name: d, url: "https://example.com/d" } }
services:
  - name: payment-api
    team: pay
    channels: [C0PAY]
    oncall: { name: pay on-call, slack: ${OWNER} }
    owners: [{ name: g, slack: S0OWNERS }]
    runtime: [{ cluster: prod-1, namespaces: [pay] }, { cluster: stage-1, namespaces: [pay] }]
`,
  },
]);
const catalog = {
  has: (n: string) => parsed.has(n),
  byService: (n: string) => parsed.byService(n),
  byRuntime: (c: string | undefined, n: string) => parsed.byRuntime(c, n),
  runtimeClusters: (n: string, s: string) => parsed.runtimeClusters(n, s),
};
const cfg = actionsSchema.parse({
  clusters: { "prod-1": { environment: "production", namespaces: ["pay"] }, "stage-1": { environment: "staging", namespaces: ["pay"] } },
});
const routes = () => ({
  "library-help": { actions: { api_change: { approvers: [ALICE] }, pick_cluster: {} } },
  "billing-help": { actions: { api_change: { approvers: [BOB, "S0BILLING"] } } },
});

const admin = process.env.MOOSE_TEST_DATABASE_URL;
async function sql(url: string, text: string) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query(text)).rows;
  } finally {
    await c.end();
  }
}

describe("routes and registered types", () => {
  it("stops startup where nobody would be named, or an entry would be ignored", () => {
    const all = [restartType, ...types];
    const bad = (r: object, why: string) => expect(() => checkRoutes(r as never, all)).toThrow(why);
    bad({ x: { actions: { api_change: {} } } }, "needs approvers");
    bad({ x: { actions: { pick_cluster: { approvers: [ALICE] } } } }, "fixed");
    bad({ x: { actions: { nothing: {} } } }, "no such action type");
    bad({ x: { actions: { restart_deployment: {} } } }, "only the routes");
    checkRoutes({ triage: { actions: { restart_deployment: {} } }, ...routes() } as never, all);
    // Checked even when actions are otherwise off.
    const off = { actions: actionsSchema.parse({}), routes: { x: { actions: { api_change: {} } } } } as never;
    expect(() =>
      createActions({
        cfg: off,
        db: undefined,
        writeControls: undefined,
        catalog: undefined,
        slack: () => undefined as never,
        log: quiet as never,
        verify: { reader: () => undefined, hub: () => undefined },
      }),
    ).toThrow("no such action type");
  });

  it("refuses a route the router's model could use to pick the approvers", () => {
    const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f", DB: "postgres://x" };
    const route = (name: string, more: string) => `  ${name}: { description: d, packs: [p], actions: { api_change: { approvers: [U0ALICE] } }${more} }\n`;
    const load = (r: string) => () => loadConfig(env, () => `database: { urlFromEnv: DB }\nskillPacks: { packs: [p] }\nroutes:\n${r}`);
    expect(load(route("a", ""))).toThrow("needs allowedChannels");
    expect(load(route("a", ", allowedChannels: [C1], ephemeral: true"))).toThrow("ephemeral route cannot propose");
    expect(load(route("a", ", allowedChannels: [C1]") + route("b", ", allowedChannels: [C1, C2]"))).toThrow("only one route of a channel");
    expect(load(route("a", ", allowedChannels: [C1]") + route("b", ", allowedChannels: [C2]"))).not.toThrow();
    expect(load("  session: { actions: { api_change: {} } }\n")).toThrow("built-in route");
    expect(load("  triage: { actions: { restart_deployment: {} } }\n")).toThrow("needs actions.clusters");
  });
});

describe("the reaction event", () => {
  it("passes a thumbs-up or check-mark from an allowed user, and nothing else", async () => {
    const config = loadConfig({ SLACK_BOT_TOKEN: "xoxb-1", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => "slack:\n  port: 0\n  allowedChannels: [C1]\n");
    const handleAction = vi.fn(async () => undefined);
    // Bolt asks Slack who it is when the app is built; it takes fetch then.
    const real = globalThis.fetch;
    globalThis.fetch = async () => Response.json({ ok: true, user_id: "UBOT1", bot_id: "B1", team_id: "T1" });
    const g = createSlack(config, pino({ level: "silent" }), () => ({ handleAction }) as never, new Dedupe());
    let n = 0;
    const react = (reaction: string, channel = "C1", item = "message") =>
      g.app.processEvent({
        body: { type: "event_callback", team_id: "T1", event_id: `Ev${++n}`, event: { type: "reaction_added", user: "U1", reaction, item: { type: item, channel, ts: "5.0" } } },
        ack: async () => {},
      } as never);
    // Not listened for until a type takes reactions.
    await react("+1");
    expect(handleAction).not.toHaveBeenCalled();
    g.takeReactions();
    for (const name of ["+1", "thumbsup::skin-tone-3", "white_check_mark"]) await react(name);
    await react("-1");
    await react("+1", "C2");
    await react("+1", "C1", "file");
    globalThis.fetch = real;
    expect(handleAction.mock.calls).toEqual(Array(3).fill(["action:reaction", "5.0", { id: "U1" }, "C1"]));
  });

  it("is silent for the route when actions are unavailable", async () => {
    const ephemeral = vi.fn();
    const route = actionRoute(() => undefined, { ephemeral } as never, true);
    await route.onAction!({ id: "reaction", value: "5.0", actor: { id: "U1" }, channel: "C1" });
    expect(ephemeral).not.toHaveBeenCalled();
  });
});

describe.skipIf(!admin)("action types on PostgreSQL", () => {
  const name = `actt_${randomBytes(6).toString("hex")}`;
  const url = Object.assign(new URL(admin ?? "postgres://x/y"), { pathname: `/${name}` }).href;
  let db: Database;
  let cards: string[];
  let notices: string[];

  beforeAll(async () => {
    await sql(admin!, `CREATE DATABASE ${name}`);
    await migrate({ url, log: quiet });
    db = new Database({ url, poolSize: 8, queryTimeoutMs: 5000, log: quiet });
  });
  afterAll(async () => {
    await db?.close();
    await sql(admin!, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });
  beforeEach(async () => {
    await sql(url, "TRUNCATE actions, action_audit, write_controls CASCADE");
    cards = [];
    notices = [];
    ran.mockClear();
  });

  function make(over: Partial<ActionServiceOptions> = {}) {
    const wc = writeControlsSchema.parse({ sre: [SRE, "U0SRE2"] });
    const controls = new PgWriteControls(wc.freezes);
    const control = new WriteControlService({ cfg: wc, db, controls, post: async () => {}, log: quiet });
    const service = new ActionService({
      cfg,
      db,
      controls,
      exemptions: control,
      catalog,
      types,
      routes: routes(),
      cards: {
        post: async (_c, _t, card) => String(cards.push(JSON.stringify(card.blocks))),
        update: async (_c, ts, card) => void (cards[Number(ts) - 1] = JSON.stringify(card.blocks)),
        notice: async (_c, _t, _u, text) => void notices.push(text),
      },
      groupMembers: async (group) => (group === "S0OWNERS" ? [MEMBER] : ["U0BILL"]),
      auditors: wc.sre,
      log: quiet,
      ...over,
    });
    return { service, control };
  }
  const propose = async (s: ActionService, more: Partial<TypedProposal> = {}) => {
    const p = await s.proposeAction({
      type: "api_change",
      params: { what: "rename", on: ["a", "b"] },
      route: "library-help",
      requester: ASKER,
      reason: "asked",
      channel: "C1",
      threadTs: "1.0",
      ...more,
    });
    if (!p.ok) throw new Error(p.message);
    return p.action;
  };
  const row = async (id: string) => (await sql(url, `SELECT * FROM actions WHERE id = '${id}'`))[0]!;
  const audit = async (id: string) => await sql(url, `SELECT event, actor, self_approved, detail FROM action_audit WHERE action_id = '${id}' ORDER BY seq`);
  /** The message ts of the card posted last. */
  const ts = () => String(cards.length);

  it("takes a second type from proposal to result", async () => {
    const { service } = make();
    const a = await propose(service);
    expect(cards[0]).toContain(`Awaiting approval by <@${ALICE}>`);
    expect(cards[0]).toContain("*Change:* `rename`");
    expect((await service.approve(a.id, a.paramsHash, ALICE, "C1")).ok).toBe(true);
    expect(cards[0]).toContain("Not run yet.");
    expect(await service.runOne()).toBe(true);
    expect(await service.runOne()).toBe(false);
    expect(ran).toHaveBeenCalledExactlyOnceWith({ what: "rename", on: ["a", "b"] }, expect.objectContaining({ actionId: a.id }));
    expect((await row(a.id)).state).toBe("succeeded");
    expect(cards[0]).toContain("Done. Approved by");
    expect(cards[0]).toContain("2 rows changed");
    expect((await audit(a.id)).map((e) => e.event)).toEqual(["proposed", "approved", "claimed", "succeeded"]);
    expect(await service.audit(SRE, { actionId: a.id, limit: 10 })).toMatchObject([{ namespace: "", name: "", type: "api_change" }, {}, {}, {}]);
  });

  it("hands nothing of another type to a cluster's executor, of this version or the one before", async () => {
    const { service } = make();
    const a = await propose(service);
    await service.approve(a.id, a.paramsHash, ALICE, "C1");
    expect(await service.claim("prod-1", "x")).toBeUndefined();
    expect(await service.claim("", "x")).toBeUndefined();
    // The version before claims by cluster alone, and no other type can name one.
    for (const cluster of ["prod-1", "stage-1"]) expect(await sql(url, `SELECT id FROM actions WHERE cluster = '${cluster}' AND state = 'approved'`)).toEqual([]);
    await expect(
      sql(
        url,
        "INSERT INTO actions (type, cluster, params_hash, service, environment, requester, reason, evidence, channel, expires_at) VALUES ('api_change', 'prod-1', 'h', '', '', 'u', 'r', '[]', 'C', now())",
      ),
    ).rejects.toThrow("actions_queue_check");
  });

  it("keeps each route's approvers to what that route proposed", async () => {
    const { service } = make();
    const library = await propose(service);
    const billing = await propose(service, { route: "billing-help", channel: "C2" });
    expect(billing.id).not.toBe(library.id);
    for (const [a, other] of [
      [library, BOB],
      [billing, ALICE],
    ] as const) {
      expect((await service.approve(a.id, a.paramsHash, other, a.channel)).ok).toBe(false);
      expect((await service.reject(a.id, a.paramsHash, other, a.channel)).ok).toBe(false);
    }
    expect((await service.approve(billing.id, billing.paramsHash, "U0BILL", "C2")).ok).toBe(true);
    expect((await service.cancel(billing.id, billing.paramsHash, ALICE, "C2")).ok).toBe(false);
    await service.runOne();
    await sql(url, `UPDATE actions SET state = 'unknown' WHERE id = '${billing.id}'`);
    expect((await service.resolve(ALICE, billing.id, "failed", "saw")).ok).toBe(false);
    expect((await service.resolve(SRE, billing.id, "failed", "saw")).ok).toBe(false);
    expect((await service.resolve(BOB, billing.id, "failed", "saw")).ok).toBe(true);
    // The route is gone: nobody approves, and an SRE frees a lock.
    const gone = make({ routes: {} }).service;
    expect((await gone.approve(library.id, library.paramsHash, ALICE, "C1")).ok).toBe(false);
    await sql(url, `UPDATE actions SET state = 'unknown' WHERE id = '${library.id}'`);
    expect((await gone.resolve(SRE, library.id, "failed", "saw")).ok).toBe(true);
  });

  it("reads the approvers when someone answers and when it runs", async () => {
    const a = await propose(make().service);
    const removed = make({ routes: { "library-help": { actions: { api_change: { approvers: [BOB] } } } } }).service;
    expect((await removed.approve(a.id, a.paramsHash, ALICE, "C1")).ok).toBe(false);
    await make().service.approve(a.id, a.paramsHash, ALICE, "C1");
    expect(await removed.runOne()).toBe(false);
    expect((await row(a.id)).state).toBe("void");
    expect(ran).not.toHaveBeenCalled();
  });

  it("counts a listed person's reaction, and never one that was refused", async () => {
    const { service } = make();
    const a = await propose(service);
    await service.react("C1", "999", ALICE);
    await service.react("C2", ts(), ALICE);
    await service.react("C1", ts(), BOB);
    await service.react("C1", ts(), BOB);
    expect((await row(a.id)).state).toBe("pending");
    expect(await service.runOne()).toBe(false);
    expect(notices).toEqual([`Only <@${ALICE}> can approve this.`]);
    expect((await audit(a.id)).map((e) => e.event)).toEqual(["proposed", "refused"]);
    // After they join the list, that person uses the button.
    const joined = make({ routes: { "library-help": { actions: { api_change: { approvers: [ALICE, BOB] } } } } }).service;
    await joined.react("C1", ts(), BOB);
    expect((await row(a.id)).state).toBe("pending");
    await service.react("C1", ts(), ALICE);
    expect((await row(a.id)).state).toBe("approved");
    expect((await audit(a.id)).at(-1)).toMatchObject({ event: "approved", detail: "by reaction", self_approved: false });
  });

  it("runs once when a reaction and a click come at once, on two Pods", async () => {
    const [one, two] = [make().service, make().service];
    const a = await propose(one);
    await Promise.all([one.react("C1", ts(), ALICE), two.approve(a.id, a.paramsHash, ALICE, "C1")]);
    await Promise.all([one.runOne(), two.runOne()]);
    expect(ran).toHaveBeenCalledOnce();
    expect((await audit(a.id)).filter((e) => e.event === "approved" || e.event === "claimed").map((e) => e.event)).toEqual(["approved", "claimed"]);
  });

  it("records no refusal for a reaction whose user group cannot be read", async () => {
    const down = make({ groupMembers: async () => Promise.reject(new Error("429")) }).service;
    const a = await propose(down, { route: "billing-help" });
    await down.react("C1", ts(), "U0BILL");
    expect(notices).toEqual([expect.stringContaining("Use the Approve button")]);
    await make().service.react("C1", ts(), "U0BILL");
    expect((await row(a.id)).state).toBe("approved");
  });

  it("asks the requester alone, and ends with their choice", async () => {
    const { service } = make();
    const a = await propose(service, { type: "pick_cluster", params: { clusters: ["one", "two"] } });
    expect(cards[0]).toContain(`an answer from <@${ASKER}>`);
    expect(cards[0]).toContain("action:choose-1");
    await service.react("C1", ts(), ASKER);
    expect((await service.choose(a.id, a.paramsHash, optionKey("two"), ALICE, "C1")).ok).toBe(false);
    expect((await service.approve(a.id, a.paramsHash, ASKER, "C1")).ok).toBe(false);
    expect((await service.choose(a.id, a.paramsHash, optionKey("three"), ASKER, "C1")).ok).toBe(false);
    const route = actionRoute(() => service, { ephemeral: vi.fn() } as never, false);
    await route.onAction!({ id: "choose-1", value: `${a.id}|${a.paramsHash}|${optionKey("two")}`, actor: { id: ASKER }, channel: "C1" });
    expect(await row(a.id)).toMatchObject({ state: "succeeded", choice: "two", approver: ASKER });
    expect(cards[0]).toContain("answered `two`");
    expect((await audit(a.id)).at(-1)).toMatchObject({ event: "succeeded", detail: "choice: two", self_approved: true });
    await expect(sql(url, `UPDATE actions SET choice = 'one' WHERE id = '${a.id}'`)).rejects.toThrow("cannot change");
  });

  it("lets a route only narrow who approves a production restart", async () => {
    const named = (approvers: string[]) => make({ routes: { action: { actions: { restart_deployment: { approvers } } } } }).service;
    const restart = async (s: ActionService, cluster: string, thread: string) => {
      const p = await s.propose({ namespace: "pay", name: "payment-api", cluster, requester: ASKER, reason: "stuck", channel: "C1", threadTs: thread });
      if (!p.ok) throw new Error(p.message);
      return p.action;
    };
    const s = named([ALICE, MEMBER]);
    const prod = await restart(s, "prod-1", "1.0");
    expect(cards[0]).toContain(`<@${ALICE}> <@${MEMBER}> (only as an owner or on-call of *payment-api*)`);
    // Listed, but no owner; an owner, but not listed.
    for (const user of [ALICE, OWNER]) expect((await s.approve(prod.id, prod.paramsHash, user, "C1")).ok, user).toBe(false);
    expect((await s.approve(prod.id, prod.paramsHash, MEMBER, "C1")).ok).toBe(true);
    // Narrowed away before it ran.
    expect(await named([ALICE]).claim("prod-1", "x")).toBeUndefined();
    expect((await row(prod.id)).state).toBe("void");
    // Outside production the route's list stands alone.
    const staging = await restart(s, "stage-1", "2.0");
    expect((await s.approve(staging.id, staging.paramsHash, OWNER, "C1")).ok).toBe(false);
    expect((await s.approve(staging.id, staging.paramsHash, ALICE, "C1")).ok).toBe(true);
  });

  it("runs nothing under a stop of writes, and one action per target", async () => {
    const { service, control } = make();
    const a = await propose(service);
    const b = await propose(service, { params: { what: "other", on: ["b", "c"] } });
    await service.approve(a.id, a.paramsHash, ALICE, "C1");
    await service.approve(b.id, b.paramsHash, ALICE, "C1");
    let release!: (r: Result) => void;
    ran.mockImplementationOnce(() => new Promise((r) => (release = r)));
    const first = service.runOne();
    await vi.waitFor(() => expect(ran).toHaveBeenCalledOnce());
    expect(await make().service.runOne()).toBe(false);
    release({ outcome: "succeeded" });
    await first;
    await control.stop(SRE, { level: "writes", scope: {}, reason: "incident" });
    expect(await service.runOne()).toBe(false);
    expect((await row(b.id)).state).toBe("void");
    expect(ran).toHaveBeenCalledOnce();
  });

  it("calls an error unknown, and lets an approval be cancelled before it runs", async () => {
    const { service } = make();
    const a = await propose(service);
    await service.approve(a.id, a.paramsHash, ALICE, "C1");
    ran.mockRejectedValueOnce(new Error("timeout"));
    await service.runOne();
    expect((await row(a.id)).state).toBe("unknown");
    expect(cards[0]).toContain("Result unknown");
    await service.resolve(ALICE, a.id, "failed", "not changed");

    const b = await propose(service, { threadTs: "2.0" });
    await service.approve(b.id, b.paramsHash, ALICE, "C1");
    expect(cards[1]).toContain("action:cancel");
    expect((await service.cancel(b.id, b.paramsHash, ASKER, "C1")).ok).toBe(true);
    expect(await service.runOne()).toBe(false);
    expect((await row(b.id)).state).toBe("void");
  });

  const restart = async (s: ActionService) => {
    const p = await s.propose({ namespace: "pay", name: "payment-api", cluster: "prod-1", requester: ASKER, reason: "stuck", channel: "C1", threadTs: "1.0" });
    if (!p.ok) throw new Error(p.message);
    await sql(url, `UPDATE actions SET state = 'unknown' WHERE id = '${p.action.id}'`);
    return p.action.id;
  };
  const narrowed = (approvers: string[]) => ({ action: { actions: { restart_deployment: { approvers } } } });

  it.each([
    ["one list, whose group cannot be read", undefined, true],
    ["two lists, where the owners' group cannot be read", [ALICE], true],
    ["two lists that share no one", [ALICE], false],
  ])("lets an SRE free a restart that nobody may be able to resolve: %s", async (_name, route, unread) => {
    const groupMembers = async (): Promise<string[]> => (unread ? Promise.reject(new Error("no such group")) : [MEMBER]);
    const { service } = make({ groupMembers, ...(route && { routes: narrowed(route) }) });
    const id = await restart(service);
    expect((await service.resolve(BOB, id, "failed", "saw")).ok).toBe(false);
    expect((await service.resolve(SRE, id, "failed", "saw")).ok).toBe(true);
  });

  it("gives an SRE nothing where an approver of both lists can be read", async () => {
    const { service } = make({ routes: narrowed([MEMBER]) });
    const id = await restart(service);
    expect((await service.resolve(SRE, id, "failed", "saw")).ok).toBe(false);
    expect((await service.resolve(MEMBER, id, "failed", "saw")).ok).toBe(true);
  });

  it("asks each requester their own question", async () => {
    const { service } = make();
    const ask = { type: "pick_cluster", params: { clusters: ["one", "two"] } };
    const mine = await propose(service, ask);
    const theirs = await propose(service, { ...ask, requester: BOB });
    expect(theirs.id).not.toBe(mine.id);
    expect(cards).toHaveLength(2);
    expect((await propose(service, ask)).id).toBe(mine.id);
    expect((await service.choose(theirs.id, theirs.paramsHash, optionKey("one"), BOB, "C1")).ok).toBe(true);
  });

  it("records the option clicked, however the options are ordered by then", async () => {
    const { service } = make();
    const a = await propose(service, { type: "pick_cluster", params: { clusters: ["one", "two"] } });
    const value = (JSON.parse(cards[0]!) as { elements?: { value: string }[] }[]).at(-1)!.elements![0]!.value;
    const reversed: typeof question = { ...question, run: { by: "nobody", options: (p) => p.clusters.map((c) => ({ value: c, label: c })).reverse() } };
    const route = actionRoute(() => make({ types: [reversed] }).service, { ephemeral: vi.fn() } as never, false);
    await route.onAction!({ id: "choose-0", value, actor: { id: ASKER }, channel: "C1" });
    expect(await row(a.id)).toMatchObject({ state: "succeeded", choice: "one" });
  });

  it("refuses a number that stands under a secret's name", async () => {
    const pin: ActionType = { ...change, name: "set_pin", params: z.strictObject({ password: z.number() }), targets: () => [] };
    const { service } = make({ types: [pin], routes: { "library-help": { actions: { set_pin: { approvers: [ALICE] } } } } });
    const r = await service.proposeAction({ type: "set_pin", params: { password: 12345678 }, route: "library-help", requester: ASKER, reason: "r", channel: "C1" });
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining("secret") });
  });

  it("holds a production action of the bot's under a default stop, and warns for the others", async () => {
    const { service, control } = make();
    const a = await propose(service);
    await service.approve(a.id, a.paramsHash, ALICE, "C1");
    await control.stop(SRE, { level: "actions", scope: {}, reason: "incident" });
    expect(await service.runOne()).toBe(false);
    expect((await row(a.id)).state).toBe("void");
    expect(ran).not.toHaveBeenCalled();
    expect(await service.proposeAction({ type: "api_change", params: { what: "x", on: [] }, route: "library-help", requester: ASKER, reason: "r", channel: "C1" })).toMatchObject({ ok: false });

    const staging: typeof change = { ...change, scope: () => ({ environment: "staging", production: false }) };
    const other = make({ types: [staging] }).service;
    const b = await propose(other, { threadTs: "2.0" });
    await other.approve(b.id, b.paramsHash, ALICE, "C1");
    expect(await other.runOne()).toBe(true);
    expect((await row(b.id)).state).toBe("succeeded");
  });

  it("knows a registered type in a stop's scope", () => {
    const { control } = make();
    const wc = { sre: [SRE] };
    const service = new WriteControlService({
      cfg: writeControlsSchema.parse(wc),
      db,
      controls: new PgWriteControls([]),
      post: async () => {},
      log: quiet,
      known: () => ({ actionType: ["restart_deployment"] }),
    });
    createActions({
      cfg: { actions: actionsSchema.parse({}), routes: {}, writeControls: wc } as never,
      types,
      db: undefined,
      writeControls: { service, controls: {} as never },
      catalog: undefined,
      slack: () => undefined as never,
      log: quiet as never,
      verify: { reader: () => undefined, hub: () => undefined },
    });
    expect(service.warning({ level: "writes", scope: { actionType: "api_change" } })).toBeUndefined();
    expect(service.warning({ level: "writes", scope: { actionType: "api_chnge" } })).toContain("unknown action");
    for (const scope of [{}, { actionType: "api_change" }]) {
      expect(service.note({ level: "actions", scope })).toContain("only the production actions of `api_change`");
      // The stop did what was typed: a warning would say it may not have.
      expect(service.warning({ level: "actions", scope })).toBeUndefined();
    }
    expect(service.note({ level: "writes", scope: {} })).toBeUndefined();
    expect(service.note({ level: "actions", scope: { actionType: "pick_cluster" } })).toBeUndefined();
    expect(service.note({ level: "actions", scope: { actionType: "restart_deployment" } })).toBeUndefined();
    expect(control.note({ level: "actions", scope: {} })).toBeUndefined();
  });

  it("claims nothing once stopped, even with a claim under way", async () => {
    let stopped: Promise<void> | undefined;
    const { service } = make({ groupMembersNow: async () => ((stopped = service.stop()), ["U0BILL"]) });
    const a = await propose(service, { route: "billing-help" });
    await service.approve(a.id, a.paramsHash, "U0BILL", "C1");
    expect(await service.runOne()).toBe(false);
    expect(stopped).toBeDefined();
    expect(ran).not.toHaveBeenCalled();
    expect((await row(a.id)).state).toBe("approved");
    expect(await make().service.runOne()).toBe(true);
  });

  it("stops without waiting for a sweep under way", async () => {
    let hang = false;
    let release: (() => void) | undefined;
    const { service } = make({ cards: { post: async () => "1", update: async () => (hang ? new Promise<void>((r) => (release = r)) : undefined), notice: async () => {} } });
    const a = await propose(service);
    await service.approve(a.id, a.paramsHash, ALICE, "C1");
    // Never heard of again: the sweep ends it and rewrites its card.
    await sql(url, `UPDATE actions SET state = 'executing', executor = 'bot', claimed_at = now() - interval '11 minutes' WHERE id = '${a.id}'`);
    hang = true;
    service.start(500);
    await vi.waitFor(() => expect(release).toBeDefined());
    await service.stop();
    let swept = false;
    void service.swept.then(() => (swept = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(swept).toBe(false);
    hang = false;
    release!();
    await service.swept;
  });

  it("serves the typed commands with registered types and no cluster", async () => {
    const wc = writeControlsSchema.parse({ sre: [SRE] });
    const controls = new PgWriteControls([]);
    const said: string[] = [];
    const config = { actions: actionsSchema.parse({}), routes: routes(), writeControls: wc, mcp: undefined };
    const actions = createActions({
      cfg: config as never,
      types,
      db,
      writeControls: { controls, service: new WriteControlService({ cfg: wc, db, controls, post: async () => {}, log: quiet }) },
      catalog: undefined,
      slack: () => ({ chat: { postMessage: async () => ({ ts: "1" }), update: async () => {} } }) as never,
      log: quiet as never,
      verify: { reader: () => undefined, hub: () => undefined },
    })!;
    const route = buildRoutes({
      cfg: { ...config, routes: {} } as never,
      skills: [],
      notifier: { ephemeral: async (_t: unknown, _u: unknown, text: string) => void said.push(text) } as never,
      log: quiet as never,
      actions: () => actions.service,
      context: () => undefined,
    } as never).find((r) => r.name === "action")!;
    expect(route.available({} as never)).toBe(true);
    expect(route.description).toContain("action resolve");
    expect(route.description).not.toMatch(/restart|exempt/i);
    expect(actionRoute(() => undefined, {} as never, true).description).toMatch(/restarting a Deployment.*`restart /);
    const a = await propose(actions.service);
    await sql(url, `UPDATE actions SET state = 'unknown' WHERE id = '${a.id}'`);
    const type = (text: string, user: string) => route.run({ text, actor: { id: user }, reply: { kind: "slack", channel: "C1" } } as never, {} as never);
    await type(`action resolve ${a.id} failed reason=nothing changed`, ALICE);
    await type("action log", SRE);
    await type("restart namespace=pay deployment=payment-api", ALICE);
    await type("action nonsense", ALICE);
    expect(said).toEqual([
      expect.stringContaining("Recorded as failed"),
      expect.stringContaining("*resolved*"),
      expect.stringContaining("not configured"),
      expect.stringMatching(/^Usage: `action resolve/),
    ]);
  });

  it("calls an action of the bot's unknown when it does not end in time, or is never heard of again", async () => {
    const { service } = make();
    const [a, b] = [await propose(service), await propose(service, { params: { what: "other", on: ["z"] } })];
    await service.approve(a.id, a.paramsHash, ALICE, "C1");
    ran.mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      const first = service.runOne();
      await vi.waitFor(() => expect(ran).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      await first;
    } finally {
      vi.useRealTimers();
    }
    expect((await row(a.id)).state).toBe("unknown");
    expect((await audit(a.id)).at(-1)).toMatchObject({ event: "unknown", detail: "it did not end in time" });

    // The Pod died: the sweep says so, and a result that comes after it is not taken.
    await service.approve(b.id, b.paramsHash, ALICE, "C1");
    await sql(url, `UPDATE actions SET state = 'executing', executor = 'bot', claimed_at = now() - interval '11 minutes' WHERE id = '${b.id}'`);
    await service.sweep();
    expect((await row(b.id)).state).toBe("unknown");
    expect(await service.finish(b.id, "bot", "succeeded")).toBe(false);
    expect(await service.runOne()).toBe(false);
  });

  it("refuses what it cannot show, and secrets, and what the route may not propose", async () => {
    const { service } = make();
    const ask = { type: "api_change", route: "library-help", requester: ASKER, reason: "r", channel: "C1" };
    const refused = async (more: object) => expect(await service.proposeAction({ ...ask, params: { what: "x", on: [] }, ...more })).toMatchObject({ ok: false });
    await refused({ params: { what: "x".repeat(4000), on: [] } });
    await refused({ params: { what: `token xoxb-${"1".repeat(12)}-${"a".repeat(24)}`, on: [] } });
    await refused({ params: { what: "x", on: [], extra: 1 } });
    await refused({ route: "triage" });
    await refused({ type: "restart_deployment" });
    expect(cards).toHaveLength(0);
    await propose(service, { params: { what: "a‮b\nc", on: [] } });
    expect(cards[0]).toContain("a\\\\u{202e}b c");
  });
});

describe.skipIf(!admin)("restarts from before the action types", () => {
  it("fills the rows that were there, and those of a Pod of the version before", async () => {
    const name = `actm_${randomBytes(6).toString("hex")}`;
    const url = Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
    const dir = mkdtempSync(join(tmpdir(), "moose-migrations-"));
    await sql(admin!, `CREATE DATABASE ${name}`);
    try {
      cpSync(MIGRATIONS_DIR, dir, { recursive: true, filter: (f) => !(basename(f) >= "20270107" && f.endsWith(".sql")) });
      await migrate({ url, dir, log: quiet });
      // As the version before writes it.
      const old = (evidence: string) =>
        sql(
          url,
          `INSERT INTO actions (type, cluster, namespace, name, params_hash, service, environment, requester, reason, evidence, channel, expires_at)
           VALUES ('restart_deployment', 'prod-1', 'pay', 'payment-api', '${paramsHash({ type: "restart_deployment", cluster: "prod-1", namespace: "pay", name: "payment-api" })}', 'payment-api', 'production', 'U1', 'r', '${evidence}', 'C1', now() + interval '1 hour')`,
        );
      await old("[]");
      await migrate({ url, log: quiet });
      await old('[{"id":"E1","label":"l"}]');
      const rows = await sql(url, "SELECT route, targets, production, params->>'name' AS n FROM actions ORDER BY created_at");
      const filled = { targets: ["cluster:prod-1/pay/payment-api"], production: true, n: "payment-api" };
      expect(rows).toEqual([
        { route: "action", ...filled },
        { route: "triage", ...filled },
      ]);

      // The row from before is approved and claimed as any other.
      const db = new Database({ url, poolSize: 2, queryTimeoutMs: 5000, log: quiet });
      const wc = writeControlsSchema.parse({});
      const service = new ActionService({
        cfg,
        db,
        controls: new PgWriteControls(wc.freezes),
        exemptions: {} as never,
        catalog,
        auditors: [],
        log: quiet,
        cards: { post: async () => "1", update: async () => {}, notice: async () => {} },
        groupMembers: async () => [],
      });
      try {
        const [first] = await sql(url, "SELECT id, params_hash FROM actions ORDER BY created_at LIMIT 1");
        expect(await service.approve(first!.id, first!.params_hash, OWNER, "C1")).toMatchObject({ ok: true });
        expect(await service.claim("prod-1", "x")).toMatchObject({ id: first!.id, name: "payment-api" });
      } finally {
        await db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await sql(admin!, `DROP DATABASE ${name} WITH (FORCE)`);
    }
  });
});
