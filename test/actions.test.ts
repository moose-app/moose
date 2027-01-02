import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KEPT, mayRepeat, type EarlierCall } from "../src/agent/parts.js";
import { createActions } from "../src/actions/index.js";
import { CHANGED, NO_VERSION, UNRECORDED } from "../src/action-executor/protocol.js";
import { actionRoute, parseActionCommand, renderLog, TRIGGERS } from "../src/actions/route.js";
import { ActionService, type ActionServiceOptions } from "../src/actions/service.js";
import { PgActions, type Action } from "../src/actions/store.js";
import { resolveTarget } from "../src/actions/targets.js";
import { proposeTool } from "../src/actions/tool.js";
import { Catalog } from "../src/catalog/catalog.js";
import { actionsSchema } from "../src/config/actions.js";
import { loadConfig } from "../src/config/index.js";
import { writeControlsSchema } from "../src/config/write-controls.js";
import { Database } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { PgWriteControls } from "../src/write-controls/postgres.js";
import { WriteControlService } from "../src/write-controls/service.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const [OWNER, ONCALL, MEMBER, OTHER, SRE] = ["U0OWNER", "U0ONCALL", "U0MEMBER", "U0OTHER", "U0SRE"];

const parsed = Catalog.from([
  {
    name: "c.yaml",
    text: `
default: { team: d, channels: [C0DEF], oncall: { name: d, url: "https://example.com/d" } }
services:
  - name: payment-api
    team: pay
    channels: [C0PAY]
    oncall: { name: pay on-call, slack: ${ONCALL} }
    owners: [{ name: o, slack: ${OWNER} }, { name: g, slack: S0GROUP }]
    runtime: [{ cluster: prod-1, namespaces: [pay] }]
  - name: web
    team: web
    channels: [C0WEB]
    oncall: { name: web on-call, slack: ${OTHER} }
    runtime: [{ cluster: prod-1, namespaces: [web] }, { cluster: stage-1, namespaces: [web] }]
  - name: batch
    team: batch
    channels: [C0BATCH]
    oncall: { name: batch rota, url: "https://example.com/rota" }
    runtime: [{ cluster: prod-1, namespaces: [jobs] }]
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
  clusters: { "prod-1": { environment: "production", namespaces: ["pay", "web", "jobs"] }, "stage-1": { environment: "staging", namespaces: ["web"] } },
});

describe("action targets and commands", () => {
  const resolve = (t: Parameters<typeof resolveTarget>[1]) => resolveTarget({ actions: cfg, catalog }, t);

  it("takes the cluster from the catalog or the labels, and asks when they are missing or disagree", () => {
    expect(resolve({ namespace: "pay", name: "payment-api" })).toMatchObject({ ok: true, cluster: "prod-1", service: "payment-api", environment: "production" });
    expect(resolve({ namespace: "web", name: "web" })).toMatchObject({ ok: false, clusters: ["prod-1", "stage-1"] });
    expect(resolve({ namespace: "web", name: "web", labelled: ["stage-1", "stage-1"] })).toMatchObject({ ok: true, cluster: "stage-1" });
    expect(resolve({ namespace: "web", name: "web", labelled: ["stage-1", "prod-1"] })).toMatchObject({ ok: false });
    // The label disagrees with the catalog: a person chooses.
    expect(resolve({ namespace: "pay", name: "payment-api", labelled: ["stage-1"] })).toMatchObject({ ok: false, clusters: ["prod-1"] });
    expect(resolve({ namespace: "pay", name: "payment-api", labelled: ["stage-1"], chosen: "prod-1" })).toMatchObject({ ok: true });
    expect(resolve({ namespace: "web", name: "web", chosen: "other-1" })).toMatchObject({ ok: false });
    expect(resolve({ namespace: "kube-system", name: "dns" })).toMatchObject({ ok: false, clusters: [] });
  });

  it("does not look up a Deployment name that is no service, so it logs no catalog gap", () => {
    const byService = vi.fn(catalog.byService);
    expect(resolveTarget({ actions: cfg, catalog: { ...catalog, byService } }, { namespace: "pay", name: "payment-worker" })).toMatchObject({ ok: true, service: "payment-api" });
    expect(byService).not.toHaveBeenCalled();
  });

  it("reads a long message that only resembles a command at once", () => {
    const hostile = `restart ${"a=b=c ".repeat(40)}`;
    const from = performance.now();
    expect(TRIGGERS.some((r) => r.test(hostile))).toBe(false);
    expect(parseActionCommand(`restart${" ".repeat(40_000)}x`)).toBeUndefined();
    expect(performance.now() - from).toBeLessThan(500);
  });

  it("reads a typed reason as it was written, not as Slack encodes it", () => {
    expect(parseActionCommand("restart namespace=pay deployment=a reason=p99 &gt; 2s, see <https://example.com/d?a=1&amp;b=2|the board>")).toMatchObject({
      reason: "p99 > 2s, see the board",
    });
  });

  it("reads the commands, and nothing else", () => {
    const said = (t: string) => TRIGGERS.some((r) => r.test(t));
    for (const t of ["restart the pipeline please", "action items from this thread?", "can you restart deployment=x"]) expect(said(t), t).toBe(false);
    expect(parseActionCommand("restart cluster=prod-1 namespace=pay deployment=payment-api reason=it = stuck.")).toEqual({
      do: "restart",
      cluster: "prod-1",
      namespace: "pay",
      deployment: "payment-api",
      reason: "it = stuck.",
    });
    expect(parseActionCommand("restart namespace=pay")).toBeUndefined();
    expect(parseActionCommand("restart namespace=pay deployment=a all=true")).toBeUndefined();
    expect(parseActionCommand("action log user=<@U0OWNER> cluster=prod-1")).toEqual({ do: "log", user: "U0OWNER", cluster: "prod-1" });
    expect(parseActionCommand("action resolve abc failed reason=no restart seen")).toEqual({ do: "resolve", id: "abc", outcome: "failed", reason: "no restart seen" });
    expect(parseActionCommand("action resolve abc maybe")).toBeUndefined();
  });
});

const task = (text: string, more: Record<string, unknown> = {}) => ({ text, actor: { id: OWNER }, reply: { kind: "slack" as const, channel: "C1", threadTs: "1.0" }, ...more }) as never;
const context = { messages: [], alertRoot: false } as never;

function routed(configured = true, service: Record<string, unknown> | null = {}) {
  const said: string[] = [];
  const fake = service && {
    propose: vi.fn(async () => ({ ok: true, existing: false, action: { id: "a1" } })),
    approve: vi.fn(async () => ({ ok: true, message: "Approved." })),
    reject: vi.fn(async () => ({ ok: false, message: "no" })),
    exempt: vi.fn(async () => ({ ok: true, message: "exempt" })),
    resolve: vi.fn(async () => ({ ok: true, message: "resolved" })),
    tell: vi.fn(async () => {}),
    ...service,
  };
  const notifier = {
    reply: async (_t: unknown, text: string) => void said.push(text),
    ephemeral: async (_t: unknown, _u: string, text: string) => void said.push(text),
    react: async () => {},
  };
  return { said, fake, route: actionRoute(() => fake as unknown as ActionService, notifier, configured) };
}

describe("the action route", () => {
  it("proposes in a channel only", async () => {
    const { route, fake, said } = routed();
    await route.run(task("restart namespace=pay deployment=payment-api", { dm: true }), context);
    expect(said).toEqual([expect.stringContaining("Ask in a channel")]);
    expect(fake!.propose).not.toHaveBeenCalled();
    await route.run(task("restart namespace=pay deployment=payment-api"), context);
    expect(fake!.propose).toHaveBeenCalledWith(expect.objectContaining({ requester: OWNER, channel: "C1", threadTs: "1.0" }));
  });

  it("ties a restart typed in an alert thread to that alert", async () => {
    const { route, fake } = routed();
    const payload = {
      v: 1,
      org: "default",
      alert_id: "a1",
      alert_name: "Errors",
      group_key: "service=api",
      group_labels: { service: "api" },
      firing_started_at: 1,
      status: "firing",
      priority: 2,
      refire_count: 0,
      base_url: "https://o2.example.com",
    };
    const root = { ts: "1.0", metadata: { event_type: "o2_alert", event_payload: payload } };
    await route.run(task("restart namespace=pay deployment=payment-api"), { messages: [root], alertRoot: true } as never);
    expect(fake!.propose).toHaveBeenCalledWith(expect.objectContaining({ alert: { org: "default", baseUrl: "https://o2.example.com", alertId: "a1", name: "Errors", groups: [{ service: "api" }] } }));
  });

  it("takes exempt and resolve from a person only", async () => {
    const { route, fake, said } = routed();
    for (const text of ["action exempt a1 reason=x", "action resolve a1 failed reason=x"]) await route.run(task(text, { viaApp: true }), context);
    expect(said).toHaveLength(2);
    expect(fake!.exempt).not.toHaveBeenCalled();
    expect(fake!.resolve).not.toHaveBeenCalled();
    await route.run(task("action exempt a1 reason=x"), context);
    expect(fake!.exempt).toHaveBeenCalledWith(OWNER, "a1", "x");
  });

  it("passes a click's id and hash, and tells a refusal to the clicker", async () => {
    const { route, fake } = routed();
    const click = { value: "a1|h1", actor: { id: OWNER }, channel: "C1" };
    await route.onAction!({ ...click, id: "approve" });
    expect(fake!.approve).toHaveBeenCalledWith("a1", "h1", OWNER, "C1");
    expect(fake!.tell).not.toHaveBeenCalled();
    await route.onAction!({ ...click, id: "reject" });
    expect(fake!.tell).toHaveBeenCalledWith("a1", OWNER, "no");
  });

  it("says actions are unavailable when they are configured and could not start", async () => {
    const { route, said } = routed(true, null);
    expect(route.available({} as never)).toBe(true);
    await route.run(task("restart namespace=pay deployment=payment-api"), context);
    await route.onAction!({ id: "approve", value: "a1|h1", actor: { id: OWNER }, channel: "C1" });
    expect(said).toEqual([expect.stringContaining("unavailable"), expect.stringContaining("unavailable")]);
    expect(routed(false, null).route.available({} as never)).toBe(false);

    const error = vi.fn();
    const config = { actions: cfg, writeControls: { sre: [] } } as never;
    expect(
      createActions({
        cfg: config,
        db: {} as never,
        writeControls: {} as never,
        catalog: undefined,
        slack: () => undefined as never,
        log: { error } as never,
        verify: { reader: () => undefined, hub: () => undefined },
      }),
    ).toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ catalog: false }), expect.stringContaining("off"));
  });
});

describe("propose_restart", () => {
  const observed = { id: "E1", server: "o2", tool: "SearchSQL", args: {} };
  const claimed = { id: "E2", server: "peer:payments", tool: "qa", args: {}, trust: "agent" as const };
  const setup = () => {
    const propose = vi.fn(async (_p: unknown) => ({ ok: true, existing: false, action: { id: "a1", cluster: "prod-1" } }));
    const ledger = { get: (id: string) => [observed, claimed].find((e) => e.id === id) };
    const tool = proposeTool({ propose } as unknown as ActionService, { channel: "C1", threadTs: "1.0", requester: "triage", clusters: ["prod-1"], ledger: ledger as never });
    const call = async (evidence: string[]) => (await tool.execute("c", { namespace: "pay", deployment: "payment-api", reason: "stuck", evidence })) as { isError?: boolean };
    return { propose, tool, call };
  };

  it("needs evidence Moose observed: a peer agent's claim alone is not enough", async () => {
    const { propose, call } = setup();
    expect((await call(["E9"])).isError).toBe(true);
    expect((await call(["E2"])).isError).toBe(true);
    expect(propose).not.toHaveBeenCalled();
    expect((await call(["E2", "E1"])).isError).toBeUndefined();
    expect(propose).toHaveBeenCalledWith(expect.objectContaining({ requester: "triage", labelled: ["prod-1"], channel: "C1", threadTs: "1.0" }));
  });

  it("shows of a reason only what may be shown", async () => {
    const propose = vi.fn(async (_p: unknown) => ({ ok: true, existing: false, action: { id: "a1", cluster: "prod-1" } }));
    const tool = proposeTool({ propose } as unknown as ActionService, {
      channel: "C1",
      threadTs: "1.0",
      requester: "triage",
      clusters: ["prod-1"],
      ledger: { get: () => observed },
      clean: (t) => t.replace("copied", ""),
    });
    await tool.execute("c", { namespace: "pay", deployment: "payment-api", reason: "stuck copied", evidence: ["E1"] });
    expect(propose).toHaveBeenCalledWith(expect.objectContaining({ reason: "stuck " }));
  });

  it("passes the alert under triage with the proposal", async () => {
    const propose = vi.fn(async (_p: unknown) => ({ ok: true, existing: false, action: { id: "a1", cluster: "prod-1" } }));
    const alert = { org: "default", baseUrl: "https://o2.example.com", alertId: "a1", name: "Errors", groups: [{}] };
    const tool = proposeTool({ propose } as unknown as ActionService, { channel: "C1", threadTs: "1.0", requester: "triage", clusters: [], alert, ledger: { get: () => observed } as never });
    await tool.execute("c", { namespace: "pay", deployment: "payment-api", reason: "stuck", evidence: ["E1"] });
    expect(propose).toHaveBeenCalledWith(expect.objectContaining({ alert }));
  });

  it("runs one call at a time, twice a run at most", async () => {
    const { propose, tool, call } = setup();
    expect(tool.executionMode).toBe("sequential");
    await call(["E1"]);
    await call(["E1"]);
    expect((await call(["E1"])).isError).toBe(true);
    expect(propose).toHaveBeenCalledTimes(2);
  });

  it("may be made again, counts earlier calls and keeps what it made", async () => {
    const propose = vi.fn(async (p: { runCall?: string }) =>
      p.runCall === "call:4" ? { ok: false, message: "no" } : { ok: true, existing: false, action: { id: "a1", cluster: "prod-1", state: "pending" } },
    );
    const observed = { id: "E1", server: "o2", tool: "SearchSQL", args: {} };
    const earlier: EarlierCall[] = [
      { name: "propose_restart", args: {}, isError: false, kept: { action: "a1" } },
      { name: "propose_restart", args: {}, isError: true, kept: {} },
      { name: "search", args: {}, isError: false },
    ];
    const tool = proposeTool(
      { propose } as unknown as ActionService,
      { channel: "C1", threadTs: "1.0", requester: "triage", clusters: ["prod-1"], ledger: { get: () => observed } as never },
      { earlier, runCall: (id) => `call:${id}` },
    );
    expect(mayRepeat(tool, {})).toBe(true);
    // The two earlier calls already used the budget of two.
    expect(await tool.execute("3", { namespace: "pay", deployment: "payment-api", reason: "stuck", evidence: ["E1"] })).toMatchObject({ isError: true });
    expect(propose).not.toHaveBeenCalled();

    const fresh = proposeTool(
      { propose } as unknown as ActionService,
      { channel: "C1", threadTs: "1.0", requester: "triage", clusters: ["prod-1"], ledger: { get: () => observed } as never },
      { earlier: earlier.slice(2), runCall: (id) => `call:${id}` },
    );
    const made = await fresh.execute("3", { namespace: "pay", deployment: "payment-api", reason: "stuck", evidence: ["E1"] });
    expect(made.details).toEqual({ [KEPT]: { action: "a1" } });
    expect(propose).toHaveBeenCalledWith(expect.objectContaining({ runCall: "call:3" }));
    const refused = await fresh.execute("4", { namespace: "pay", deployment: "payment-api", reason: "stuck", evidence: ["E1"] });
    expect(refused).toMatchObject({ isError: true, details: { [KEPT]: {} } });

    // Made again after the action had ended.
    propose.mockResolvedValueOnce({ ok: true, existing: true, action: { id: "a1", cluster: "prod-1", state: "rejected" } });
    const again = proposeTool(
      { propose } as unknown as ActionService,
      { channel: "C1", threadTs: "1.0", requester: "triage", clusters: ["prod-1"], ledger: { get: () => observed } as never },
      { runCall: (id) => id },
    );
    expect((await again.execute("3", { namespace: "pay", deployment: "payment-api", reason: "stuck", evidence: ["E1"] })).content).toEqual([
      { type: "text", text: "Already proposed: action a1 on cluster prod-1, rejected." },
    ]);
  });
});

describe("the executors' keys in the config", () => {
  const [KEY_A, KEY_B] = ["a".repeat(40), "b".repeat(40)];
  const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f", DB: "postgres://x", A_KEY: KEY_A, A_NEXT: KEY_B, R_KEY: "r".repeat(40) };
  const yaml = (more = "") => `
database: { urlFromEnv: DB }
catalog: { path: c.yaml }
clusterReaders: { clusters: { cluster-a: { keyFromEnv: R_KEY } } }
actions: { clusters: { cluster-a: { environment: staging, namespaces: [pay], executor: { keyFromEnv: A_KEY, nextKeyFromEnv: A_NEXT } }, cluster-b: { environment: staging, namespaces: [pay] } } }
${more}`;
  const load = (over: Record<string, string> = {}, text = yaml()) => loadConfig({ ...env, ...over }, () => text);

  it("reads the current and next key of each cluster with an executor", () => {
    expect(load().secrets.executorKeys).toEqual({ "cluster-a": [KEY_A, KEY_B] });
  });

  it("stops startup on a missing, short or shared key", () => {
    expect(() => load({ A_KEY: "" })).toThrow("actions.clusters.cluster-a: missing required env var A_KEY");
    expect(() => load({ A_KEY: "short" })).toThrow("at least 32");
    expect(() => load({ A_KEY: env.R_KEY })).toThrow("another caller's");
  });

  it("keeps the relay port off the Slack port with only an executor on it", () => {
    const alone = yaml(`peerRelay: { port: 3000 }`).replace(/^clusterReaders.*$/m, "");
    expect(() => load({}, alone)).toThrow("must differ from slack.port");
  });
});

// Against a real PostgreSQL, as test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;

describe.skipIf(!admin)("action proposals on PostgreSQL", () => {
  const name = `act_${randomBytes(6).toString("hex")}`;
  const url = () => Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
  let db: Database;
  let cards: { ts: string; blocks: string }[];
  let notices: string[];

  async function sql(text: string, at = url()) {
    const c = new pg.Client({ connectionString: at });
    await c.connect();
    try {
      return (await c.query(text)).rows;
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    await sql(`CREATE DATABASE ${name}`, admin!);
    await migrate({ url: url(), log: quiet });
    db = new Database({ url: url(), poolSize: 8, queryTimeoutMs: 5000, log: quiet });
  });
  afterAll(async () => {
    await db?.close();
    await sql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`, admin!);
  });
  beforeEach(async () => {
    await sql("TRUNCATE actions, action_audit, write_controls CASCADE");
    cards = [];
    notices = [];
  });

  function make(
    freezes: unknown[] = [],
    over: {
      cards?: Partial<ActionServiceOptions["cards"]>;
      store?: PgActions;
      groupMembers?: ActionServiceOptions["groupMembers"];
      groupMembersNow?: ActionServiceOptions["groupMembers"];
      log?: ActionServiceOptions["log"];
      catalog?: ActionServiceOptions["catalog"];
    } = {},
  ) {
    const wc = writeControlsSchema.parse({ sre: [SRE, "U0SRE2"], onCall: [ONCALL, OTHER], freezes });
    const controls = new PgWriteControls(wc.freezes);
    const control = new WriteControlService({ cfg: wc, db, controls, post: async () => {}, log: quiet });
    const options: ActionServiceOptions = {
      cfg,
      db,
      controls,
      exemptions: control,
      catalog: over.catalog ?? catalog,
      cards: {
        post: async (_c, _t, card) => {
          cards.push({ ts: String(cards.length + 1), blocks: JSON.stringify(card.blocks) });
          return String(cards.length);
        },
        update: async (_c, ts, card) => void (cards[Number(ts) - 1]!.blocks = JSON.stringify(card.blocks)),
        notice: async (_c, _t, _u, text) => void notices.push(text),
        ...over.cards,
      },
      groupMembers: over.groupMembers ?? (async () => [MEMBER]),
      ...(over.groupMembersNow && { groupMembersNow: over.groupMembersNow }),
      auditors: wc.sre,
      log: over.log ?? quiet,
      ...(over.store && { store: over.store }),
    };
    return { service: new ActionService(options), control };
  }
  const propose = async (s: ActionService, requester = OWNER, thread = "1.0") => {
    const p = await s.propose({ namespace: "pay", name: "payment-api", requester, reason: "stuck", channel: "C1", threadTs: thread });
    if (!p.ok) throw new Error(p.message);
    return p.action;
  };
  const events = async (id: string) => (await sql(`SELECT event FROM action_audit WHERE action_id = '${id}' ORDER BY seq`)).map((r) => r.event);
  const state = async (id: string) => (await sql(`SELECT state FROM actions WHERE id = '${id}'`))[0]!.state;

  it("lets the service's owners, on-call and group members approve, and nobody else", async () => {
    const { service } = make();
    for (const user of [OWNER, ONCALL, MEMBER]) {
      const a = await propose(service, "triage", user);
      expect(await service.approve(a.id, a.paramsHash, user, "C1")).toMatchObject({ ok: true });
    }
    const a = await propose(service, OTHER);
    // Asking for it does not let them.
    expect(await service.approve(a.id, a.paramsHash, OTHER, "C1")).toMatchObject({ ok: false });
    expect(await service.approve(a.id, a.paramsHash, SRE, "C1")).toMatchObject({ ok: false });
    expect(await state(a.id)).toBe("pending");
    expect(await service.reject(a.id, a.paramsHash, OTHER, "C1")).toMatchObject({ ok: true });
  });

  it("proposes on the cluster a person typed, where the catalog lists several", async () => {
    const { service } = make();
    const web = { namespace: "web", name: "web", requester: OTHER, reason: "", channel: "C1", threadTs: "1.0" };
    expect(await service.propose(web)).toMatchObject({ ok: false });
    expect(await service.propose({ ...web, cluster: "stage-1" })).toMatchObject({ ok: true, action: { cluster: "stage-1", environment: "staging" } });
  });

  it("refuses other parameters, a replay, a double click and an expired proposal", async () => {
    const { service } = make();
    const a = await propose(service);
    const b = await propose(service, OWNER, "2.0");
    await expect(sql(`UPDATE actions SET name = 'other' WHERE id = '${a.id}'`)).rejects.toThrow("cannot change");
    expect(await service.approve(a.id, "0".repeat(32), OWNER, "C1")).toMatchObject({ ok: false });
    expect(await service.approve(a.id, a.paramsHash, OWNER, "C2")).toMatchObject({ ok: false });
    expect(await service.approve("not-an-id", a.paramsHash, OWNER, "C1")).toMatchObject({ ok: false });
    const both = await Promise.all([service.approve(a.id, a.paramsHash, OWNER, "C1"), service.approve(a.id, a.paramsHash, ONCALL, "C1")]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect((await service.approve(a.id, a.paramsHash, OWNER, "C1")).message).toContain("approved already");

    await sql(`ALTER TABLE actions DISABLE TRIGGER actions_fixed; UPDATE actions SET expires_at = now() WHERE id = '${b.id}'; ALTER TABLE actions ENABLE TRIGGER actions_fixed`);
    expect((await service.approve(b.id, b.paramsHash, OWNER, "C1")).message).toContain("expired");
    expect(await state(b.id)).toBe("expired");
  });

  it("hands an approved action to one executor, once, and makes the same target wait", async () => {
    const one = make().service;
    const two = make().service;
    const a = await propose(one);
    const b = await propose(one, OWNER, "2.0");
    await Promise.all([one.approve(a.id, a.paramsHash, OWNER, "C1"), two.approve(a.id, a.paramsHash, OWNER, "C1")]);
    await one.approve(b.id, b.paramsHash, OWNER, "C1");
    expect(cards[1]!.blocks).toContain(`action \`${a.id}\` on the same Deployment is approved`);

    expect(await one.claim("stage-1", "x")).toBeUndefined();
    const claims = await Promise.all([one.claim("prod-1", "x"), two.claim("prod-1", "y")]);
    const got = claims.filter(Boolean);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ id: a.id, approver: OWNER, paramsHash: a.paramsHash, namespace: "pay", name: "payment-api" });
    const executor = claims[0] ? "x" : "y";
    expect(await one.finish(a.id, "nobody", "succeeded")).toBe(false);
    expect(await one.finish(a.id, executor, "unknown", "connection lost")).toBe(true);
    // Unknown keeps the lock until a person says.
    expect(await two.claim("prod-1", "y")).toBeUndefined();
    expect(cards[1]!.blocks).toContain("locked until a person checks it");
    expect((await one.resolve(OTHER, a.id, "succeeded", "checked")).ok).toBe(false);
    expect((await one.resolve(OWNER, a.id, "succeeded", "new pods are up")).ok).toBe(true);
    expect(await two.claim("prod-1", "y")).toMatchObject({ id: b.id });

    expect(await events(a.id)).toEqual(["proposed", "approved", "refused", "claimed", "unknown", "resolved"]);
    const log = await one.audit(SRE, { actionId: a.id, limit: 10 });
    expect((log as { selfApproved: boolean | null; event: string }[]).find((e) => e.event === "approved")?.selfApproved).toBe(true);
    for (const f of [{ user: OWNER }, { cluster: "prod-1" }, { service: "payment-api" }]) expect(((await one.audit(SRE, { ...f, limit: 50 })) as unknown[]).length).toBeGreaterThan(5);
    expect(await one.audit(OWNER, { limit: 1 })).toMatchObject({ ok: false });
  });

  it("does nothing it cannot record", async () => {
    const { service } = make();
    const a = await propose(service);
    const trap =
      "CREATE FUNCTION trap() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no audit'; END $$; CREATE TRIGGER trap BEFORE INSERT ON action_audit FOR EACH ROW EXECUTE FUNCTION trap()";
    const untrap = "DROP TRIGGER trap ON action_audit; DROP FUNCTION trap";
    await sql(trap);
    await expect(service.approve(a.id, a.paramsHash, OWNER, "C1")).rejects.toThrow("no audit");
    await expect(propose(service, OWNER, "9.0")).rejects.toThrow("no audit");
    await sql(untrap);
    expect(await state(a.id)).toBe("pending");
    expect(await sql("SELECT 1 FROM actions")).toHaveLength(1);
    await service.approve(a.id, a.paramsHash, OWNER, "C1");
    await sql(trap);
    await expect(service.claim("prod-1", "x")).rejects.toThrow("no audit");
    await sql(untrap);
    expect(await state(a.id)).toBe("approved");
  });

  it("voids what a stop passed over, resumed or not, and refuses new proposals under one", async () => {
    const { service, control } = make();
    const pending = await propose(service);
    const approved = await propose(service, OWNER, "2.0");
    await service.approve(approved.id, approved.paramsHash, OWNER, "C1");
    const stop = await control.stop(SRE, { level: "actions", scope: { cluster: "prod-1" }, reason: "incident" });
    await expect(propose(service, OWNER, "3.0")).rejects.toThrow("stopped");
    await control.resume(SRE, stop, "over");
    await control.resume("U0SRE2", stop, "over");
    expect((await service.approve(pending.id, pending.paramsHash, OWNER, "C1")).ok).toBe(false);
    expect(await service.claim("prod-1", "x")).toBeUndefined();
    expect([await state(pending.id), await state(approved.id)]).toEqual(["void", "void"]);
  });

  it("holds an approved action during a freeze until another on-call exempts it", async () => {
    const { service } = make([{ name: "release", start: "2000-01-01T00:00", end: "2999-01-01T00:00", timeZone: "UTC" }]);
    const a = await propose(service, ONCALL);
    await service.approve(a.id, a.paramsHash, ONCALL, "C1");
    expect(cards[0]!.blocks).toContain("change freeze");
    expect(await service.claim("prod-1", "x")).toBeUndefined();
    expect((await service.exempt(ONCALL, a.id, "urgent")).ok).toBe(false);
    expect((await service.exempt(OWNER, a.id, "urgent")).ok).toBe(false);
    expect((await service.exempt(OTHER, a.id, "")).ok).toBe(false);
    expect((await service.exempt(OTHER, a.id, "users are down")).ok).toBe(true);
    expect(await service.claim("prod-1", "x")).toMatchObject({ id: a.id });
    expect(await events(a.id)).toContain("exempted");
  });

  it("keeps a secret in a reason, its evidence and a result out of the records and cards", async () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    const { service } = make([{ name: "release", start: "2000-01-01T00:00", end: "2999-01-01T00:00", timeZone: "UTC" }]);
    const evidence = [{ id: "E1", label: `log ${canary}`, query: `match_all('${canary}')` }];
    const p = await service.propose({ namespace: "pay", name: "payment-api", requester: ONCALL, reason: `stuck ${canary}`, evidence, channel: "C1", threadTs: "1.0" });
    if (!p.ok) throw new Error(p.message);
    const { id, paramsHash } = p.action;
    expect((await service.approve(id, paramsHash, ONCALL, "C1")).ok).toBe(true);
    expect((await service.exempt(OTHER, id, `urgent ${canary}`)).ok).toBe(true);
    expect(await service.claim("prod-1", "x")).toMatchObject({ id });
    expect(await service.finish(id, "x", "unknown", `lost ${canary}`)).toBe(true);
    expect((await service.resolve(OWNER, id, "succeeded", `checked ${canary}`)).ok).toBe(true);
    expect(await events(id)).toEqual(["proposed", "approved", "exempted", "claimed", "unknown", "resolved"]);
    const rows = await sql("SELECT a::text AS row FROM actions a UNION ALL SELECT u::text FROM action_audit u UNION ALL SELECT w::text FROM write_controls w");
    const out = JSON.stringify([rows, cards, notices]);
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain(canary);
  });

  const card = (a: Action) => cards[Number(a.cardTs) - 1]!.blocks;
  const fresh = async (id: string) => (await db.transaction((tx) => new PgActions().get(tx, id)))!;
  const post: ActionServiceOptions["cards"]["post"] = async (_c, _t, c) => String(cards.push({ ts: String(cards.length + 1), blocks: JSON.stringify(c.blocks) }));
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const expire = (id: string) => sql(`ALTER TABLE actions DISABLE TRIGGER actions_fixed; UPDATE actions SET expires_at = now() WHERE id = '${id}'; ALTER TABLE actions ENABLE TRIGGER actions_fixed`);

  it("keeps the other cards of a Deployment current, naming only what runs first", async () => {
    const { service } = make();
    const a = await propose(service);
    const b = await propose(service, OWNER, "2.0");
    const [ca, cb] = [() => card({ ...a, cardTs: "1" }), () => card({ ...b, cardTs: "2" })];
    await service.approve(a.id, a.paramsHash, OWNER, "C1");
    expect(cb()).toContain(`action \`${a.id}\` on the same Deployment is approved`);
    await service.approve(b.id, b.paramsHash, OWNER, "C1");
    // B was approved later: A waits for nothing.
    expect(ca()).not.toContain(":lock:");
    const c = await propose(service, OWNER, "3.0");
    await expire(a.id);
    await service.claim("prod-1", "x");
    expect(cb()).not.toContain(":lock:");
    expect(card(await fresh(c.id))).toContain(`action \`${b.id}\` on the same Deployment is running`);
  });

  it("makes one action and one card of the same proposal made twice at once", async () => {
    class Slow extends PgActions {
      override async open(...args: Parameters<PgActions["open"]>) {
        const found = await super.open(...args);
        await pause(100);
        return found;
      }
    }
    const over = { store: new Slow(), cards: { post: async (...args: Parameters<typeof post>) => (await pause(200), post(...args)) } };
    const got = await Promise.all([propose(make([], over).service), propose(make([], over).service)]);
    expect(new Set(got.map((a) => a.id)).size).toBe(1);
    expect(await sql("SELECT 1 FROM actions")).toHaveLength(1);
    expect(cards).toHaveLength(1);
  });

  it("voids a proposal whose card could not be posted, so asking again starts over", async () => {
    let fail = true;
    const { service } = make([], { cards: { post: async (...args) => (fail ? Promise.reject(new Error("slack down")) : post(...args)) } });
    const ask = { namespace: "pay", name: "payment-api", requester: OWNER, reason: "stuck", channel: "C1" };
    expect(await service.propose({ ...ask, threadTs: "1.0" })).toMatchObject({ ok: false });
    fail = false;
    expect(await service.propose({ ...ask, threadTs: "2.0" })).toMatchObject({ ok: true, existing: false });
    expect((await sql("SELECT state FROM actions ORDER BY created_at")).map((r) => r.state)).toEqual(["void", "pending"]);
  });

  it("replaces a proposal that a resumed stop passed over", async () => {
    const { service, control } = make();
    const a = await propose(service);
    const stop = await control.stop(SRE, { level: "actions", scope: { cluster: "prod-1" }, reason: "incident" });
    await control.resume(SRE, stop, "over");
    await control.resume("U0SRE2", stop, "over");
    const b = await propose(service);
    expect(b.id).not.toBe(a.id);
    expect(await state(a.id)).toBe("void");
    expect(cards[0]!.blocks).toContain("Void");
  });

  it("exempts the action however its id is typed", async () => {
    const { service } = make([{ name: "release", start: "2000-01-01T00:00", end: "2999-01-01T00:00", timeZone: "UTC" }]);
    const a = await propose(service);
    await service.approve(a.id, a.paramsHash, OWNER, "C1");
    expect((await service.exempt(OTHER, a.id.toUpperCase(), "users are down")).ok).toBe(true);
    expect(await service.claim("prod-1", "x")).toMatchObject({ id: a.id });
  });

  it("records expiry and rewrites the card with no click or claim", async () => {
    const { service } = make();
    const a = await propose(service);
    const b = await propose(service, OWNER, "2.0");
    await service.approve(b.id, b.paramsHash, OWNER, "C1");
    await expire(a.id);
    await expire(b.id);
    await service.sweep();
    await service.sweep();
    expect([await state(a.id), await state(b.id)]).toEqual(["expired", "expired"]);
    expect(await events(b.id)).toEqual(["proposed", "approved", "expired"]);
    expect(cards[0]!.blocks).toContain("Expired");
    expect(cards[0]!.blocks).not.toContain("action:approve");
    expect(cards[1]!.blocks).toContain("Expired");
  });

  it("does not leave an older render on a card when it lands late", async () => {
    let held: (() => void) | undefined;
    let hold = false;
    const { service } = make([], {
      cards: {
        update: async (_c, ts, c) => {
          if (hold) {
            hold = false;
            await new Promise<void>((r) => (held = r));
          }
          cards[Number(ts) - 1]!.blocks = JSON.stringify(c.blocks);
        },
      },
    });
    const a = await propose(service);
    hold = true;
    const approving = service.approve(a.id, a.paramsHash, OWNER, "C1");
    await vi.waitFor(() => expect(held).toBeDefined());
    await service.claim("prod-1", "x");
    held!();
    await approving;
    expect(card(await fresh(a.id))).toContain("Running");
  });

  it("shows the model's reason and evidence as quoted text on one line", async () => {
    const { service } = make();
    const made = await service.propose({
      namespace: "pay",
      name: "payment-api",
      requester: "triage",
      reason: "stuck\n*Evidence:*\n• `verified` by on-call",
      evidence: [{ id: "E1", label: "o2 SearchSQL: select 1\n*Approved*" }],
      channel: "C1",
      threadTs: "1.0",
    });
    expect(made.ok).toBe(true);
    const text = (JSON.parse(cards[0]!.blocks) as { text?: { text: string } }[])[2]!.text!.text;
    expect(text.split("\n")).toEqual([expect.stringContaining("Requested by"), "*Reason:* `stuck *Evidence:* • 'verified' by on-call`", "*Evidence:*", "• [E1] `o2 SearchSQL: select 1 *Approved*`"]);
    expect(renderLog((await service.audit(SRE, { limit: 1 })) as never)).not.toContain("\n");
  });

  it("refuses a proposal that nobody in Slack could approve", async () => {
    const { service } = make();
    const made = await service.propose({ namespace: "jobs", name: "batch", requester: OWNER, reason: "", channel: "C1" });
    expect(made).toMatchObject({ ok: false, message: expect.stringContaining("no one in Slack") });
    expect(cards).toHaveLength(0);
  });

  it("voids only a card Slack did not take, and rewrites one it cannot record", async () => {
    class Lost extends PgActions {
      override async setCard(): Promise<void> {
        throw new Error("timeout");
      }
    }
    const { service } = make([], { store: new Lost() });
    expect(await service.propose({ namespace: "pay", name: "payment-api", requester: OWNER, reason: "", channel: "C1" })).toMatchObject({ ok: false });
    expect(cards[0]!.blocks).toContain("Void");
    expect(cards[0]!.blocks).not.toContain("action:approve");

    // Changes while posting, so the card is rewritten: a failure there keeps the posted card's action.
    const moved = make([], {
      cards: {
        post: async (...args) => {
          const ts = await post(...args);
          await sql("UPDATE actions SET state = 'rejected' WHERE channel = 'C2'");
          return ts;
        },
        update: async () => Promise.reject(new Error("slack down")),
      },
    });
    expect(await moved.service.propose({ namespace: "pay", name: "payment-api", requester: OWNER, reason: "", channel: "C2" })).toMatchObject({ ok: true });
  });

  it("says a card another request is still posting is being posted", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const { service } = make([], { cards: { post: async (...args) => (await held, post(...args)) } });
    const first = propose(service);
    await vi.waitFor(async () => expect((await sql("SELECT card_claimed_at FROM actions"))[0]?.card_claimed_at).toBeTruthy());
    const second = await service.propose({ namespace: "pay", name: "payment-api", requester: OWNER, reason: "stuck", channel: "C1", threadTs: "1.0" });
    expect(second).toMatchObject({ ok: true, existing: true, posting: true });
    release();
    await first;
  });

  it("is one action when asked again after approval or while it runs", async () => {
    const { service } = make();
    const a = await propose(service);
    await service.approve(a.id, a.paramsHash, OWNER, "C1");
    expect((await propose(service)).id).toBe(a.id);
    await service.claim("prod-1", "x");
    expect((await propose(service)).id).toBe(a.id);
    expect(cards).toHaveLength(1);
  });

  it("returns the action a run call made, whatever its state, and never makes a second", async () => {
    const { service } = make();
    const ask = { namespace: "pay", name: "payment-api", requester: OWNER, reason: "stuck", channel: "C1", threadTs: "1.0", runCall: "run:1" };
    const first = await service.propose(ask);
    if (!first.ok) throw new Error(first.message);
    expect(first.existing).toBe(false);
    const again = await service.propose(ask);
    expect(again).toMatchObject({ ok: true, existing: true, action: { id: first.action.id } });
    expect(await sql("SELECT 1 FROM actions")).toHaveLength(1);
    expect(cards).toHaveLength(1);

    // Rejected: the same call still returns it; without its runCall the budget would allow a new one.
    await service.reject(first.action.id, first.action.paramsHash, OWNER, "C1");
    expect(await state(first.action.id)).toBe("rejected");
    expect(await service.propose(ask)).toMatchObject({ ok: true, existing: true, action: { id: first.action.id } });
    expect(await sql("SELECT 1 FROM actions")).toHaveLength(1);
    const other = await service.propose({ ...ask, runCall: "run:2" });
    expect(other).toMatchObject({ ok: true, existing: false });
    expect(other.ok && other.action.id).not.toBe(first.action.id);
    expect((await service.propose({ ...ask, threadTs: "2.0", runCall: "run:3" })).ok).toBe(true);
    expect(await sql("SELECT 1 FROM actions")).toHaveLength(3);
  });

  it("counts the proposals earlier calls of the run made", async () => {
    const { service } = make();
    const earlier: EarlierCall[] = [
      { name: "propose_restart", args: {}, isError: false, kept: { action: "a1" } },
      { name: "propose_restart", args: {}, isError: true, kept: {} },
    ];
    const observed = { id: "E1", server: "o2", tool: "SearchSQL", args: {} };
    const tool = proposeTool(service, { channel: "C1", threadTs: "1.0", requester: OWNER, clusters: ["prod-1"], ledger: { get: () => observed } as never }, { earlier });
    expect(await tool.execute("c", { namespace: "pay", deployment: "payment-api", reason: "stuck", evidence: ["E1"] })).toMatchObject({ isError: true });
    expect(await sql("SELECT 1 FROM actions")).toHaveLength(0);
  });

  it("does not name a freeze-held action ahead of an exempt one", async () => {
    const { service } = make([{ name: "release", start: "2000-01-01T00:00", end: "2999-01-01T00:00", timeZone: "UTC" }]);
    const a = await propose(service);
    const b = await propose(service, OWNER, "2.0");
    await service.approve(a.id, a.paramsHash, OWNER, "C1");
    await service.approve(b.id, b.paramsHash, OWNER, "C1");
    await service.exempt(OTHER, b.id, "users are down");
    expect(card(await fresh(b.id))).not.toContain(":lock:");
    expect(card(await fresh(a.id))).toContain(`action \`${b.id}\` on the same Deployment is approved`);
  });

  it("holds what an executor never reported on as unknown, and hands it out to nobody again", async () => {
    const { service } = make();
    const a = await propose(service);
    await service.approve(a.id, a.paramsHash, OWNER, "C1");
    await service.claim("prod-1", "x");
    await service.sweep();
    expect(await state(a.id)).toBe("executing");
    await sql(`UPDATE actions SET claimed_at = now() - interval '11 minutes' WHERE id = '${a.id}'`);
    await service.sweep();
    expect(await state(a.id)).toBe("unknown");
    expect(await service.claim("prod-1", "x")).toBeUndefined();
    expect(await service.finish(a.id, "x", "succeeded")).toBe(false);
    expect(card(await fresh(a.id))).toContain("Result unknown");
    expect(await events(a.id)).toEqual(["proposed", "approved", "claimed", "unknown"]);
  });

  it("claims nothing when the stop switch cannot be read", async () => {
    const { service } = make();
    const a = await propose(service);
    await service.approve(a.id, a.paramsHash, OWNER, "C1");
    await sql("ALTER TABLE write_controls RENAME TO write_controls_away");
    try {
      await expect(service.claim("prod-1", "x")).rejects.toThrow();
    } finally {
      await sql("ALTER TABLE write_controls_away RENAME TO write_controls");
    }
    expect(await state(a.id)).toBe("approved");
  });

  const CHECKS = { checksVersion: true };
  const V1 = "1".repeat(64);
  const approved = async (s: ActionService, user = OWNER, thread = "1.0") => {
    const a = await propose(s, OWNER, thread);
    expect(await s.approve(a.id, a.paramsHash, user, "C1")).toMatchObject({ ok: true });
    return a;
  };
  const older = (id: string) =>
    sql(`ALTER TABLE actions DISABLE TRIGGER actions_fixed; UPDATE actions SET created_at = created_at - interval '3 minutes' WHERE id = '${id}'; ALTER TABLE actions ENABLE TRIGGER actions_fixed`);

  it("records a proposal's version once, and hands it to an executor that checks it", async () => {
    const { service } = make();
    const a = await propose(service);
    expect(await service.inspect("prod-1")).toEqual([{ id: a.id, namespace: "pay", name: "payment-api" }]);
    expect(await service.inspect("stage-1")).toEqual([]);
    expect(await service.recordVersion(a.id, "stage-1", "x", V1)).toBe(false);
    expect(await service.recordVersion(a.id, "prod-1", "x", V1)).toBe(true);
    expect(await service.recordVersion(a.id, "prod-1", "x", "2".repeat(64))).toBe(false);
    await expect(sql(`UPDATE actions SET target_version = 'other' WHERE id = '${a.id}'`)).rejects.toThrow("cannot change");
    expect(await service.inspect("prod-1")).toEqual([]);
    await service.approve(a.id, a.paramsHash, OWNER, "C1");
    expect(await service.claim("prod-1", "x", CHECKS)).toMatchObject({ id: a.id, version: V1 });
    expect(await events(a.id)).toEqual(["proposed", "recorded", "approved", "claimed"]);
  });

  it("voids an action whose Deployment changed, saying so on the card, and takes a new proposal", async () => {
    const { service } = make();
    const a = await approved(service);
    await service.recordVersion(a.id, "prod-1", "x", V1);
    await service.claim("prod-1", "x", CHECKS);
    expect(await service.finish(a.id, "x", "failed", `${CHANGED}; propose it again`)).toBe(true);
    expect(await state(a.id)).toBe("void");
    expect(card(await fresh(a.id))).toContain("version changed since it was proposed");
    expect((await propose(service)).id).not.toBe(a.id);
  });

  it("waits for the version, then hands out what never got one for the executor to say why", async () => {
    const { service } = make();
    const a = await approved(service);
    expect(await service.claim("prod-1", "x", CHECKS)).toBeUndefined();
    expect(await state(a.id)).toBe("approved");
    // Proposed before the upgrade, or never recorded: too late to record.
    await older(a.id);
    expect(await service.inspect("prod-1")).toEqual([]);
    expect(await service.recordVersion(a.id, "prod-1", "x", V1)).toBe(false);
    expect(await service.claim("prod-1", "x", CHECKS)).toMatchObject({ id: a.id, version: NO_VERSION });
    await service.finish(a.id, "x", "failed", "refused by the executor: that namespace is not allowed here");
    expect(await state(a.id)).toBe("failed");
    expect(card(await fresh(a.id))).toContain("that namespace is not allowed here");

    const b = await approved(service, OWNER, "2.0");
    await older(b.id);
    await service.claim("prod-1", "x", CHECKS);
    await service.finish(b.id, "x", "failed", `${UNRECORDED}; propose it again`);
    expect(await state(b.id)).toBe("void");
    expect(card(await fresh(b.id))).toContain("version was not recorded");
  });

  it("keeps restarts running with an older executor, but runs no recorded version unchecked", async () => {
    const { service } = make();
    const a = await approved(service);
    await older(a.id);
    const got = await service.claim("prod-1", "x");
    expect(got).toMatchObject({ id: a.id });
    expect(got).not.toHaveProperty("version");
    expect(String((await sql(`SELECT detail FROM action_audit WHERE action_id = '${a.id}' AND event = 'claimed'`))[0]!.detail)).toContain("not checked");
    await service.finish(a.id, "x", "succeeded");

    const b = await approved(service, OWNER, "2.0");
    await service.recordVersion(b.id, "prod-1", "x", V1);
    expect(await service.claim("prod-1", "x")).toBeUndefined();
    expect(await state(b.id)).toBe("void");
  });

  it("voids an approval whose approver is no longer an owner or on-call", async () => {
    let members = [MEMBER];
    let owners = true;
    const { service } = make([], {
      groupMembers: async () => members,
      catalog: { ...catalog, byService: (n) => (owners ? catalog.byService(n) : catalog.byService("web")) },
    });
    const byGroup = await approved(service, MEMBER);
    members = [];
    expect(await service.claim("prod-1", "x")).toBeUndefined();
    expect(await state(byGroup.id)).toBe("void");
    expect(card(await fresh(byGroup.id))).toContain("no longer an owner or on-call");

    const byName = await approved(service, OWNER, "2.0");
    owners = false;
    expect(await service.claim("prod-1", "x")).toBeUndefined();
    expect(await state(byName.id)).toBe("void");
  });

  it("holds, and voids nothing, while the approver's group cannot be read", async () => {
    let read: () => Promise<string[]> = async () => [MEMBER];
    const warn = vi.fn();
    const { service } = make([], { groupMembers: () => read(), log: { ...quiet, warn } });
    const a = await approved(service, MEMBER);
    read = () => Promise.reject(new Error("ratelimited"));
    expect(await service.claim("prod-1", "x")).toBeUndefined();
    // Slack that does not answer: the claim does not wait for it.
    let giveUp!: () => void;
    read = () => new Promise((_, reject) => (giveUp = () => reject(new Error("timeout"))));
    expect(await service.claim("prod-1", "x")).toBeUndefined();
    // As the client does in the end.
    giveUp();
    expect(await state(a.id)).toBe("approved");
    expect(card(await fresh(a.id))).toContain("Held earlier");
    expect((await events(a.id)).filter((e) => e === "held")).toHaveLength(1);
    expect(warn.mock.calls.filter(([o]) => o.actionId === a.id)).toHaveLength(1);
    read = async () => [MEMBER];
    expect(await service.claim("prod-1", "x")).toMatchObject({ id: a.id });
    expect(card(await fresh(a.id))).not.toContain("Held earlier");
  }, 15_000);

  /** `catalog`, with these user groups as a service's only owners. */
  const owned = (service: string, ...groups: string[]): ActionServiceOptions["catalog"] => ({
    ...catalog,
    byService: (n) => {
      const found = catalog.byService(n);
      return n === service && found.matched ? { ...found, owner: { ...found.owner, owners: groups.map((slack) => ({ name: slack, slack })) } } : found;
    },
  });

  it("reads a hanging group once at a time, and lets it starve no other action", async () => {
    let asked = 0;
    let hang = false;
    const now = async (group: string) => {
      if (hang && group === "S0GROUP") return (asked++, new Promise<string[]>(() => {}));
      await pause(100);
      return [MEMBER];
    };
    const { service } = make([], { groupMembersNow: now, catalog: owned("web", "S0WEB") });
    const held = await approved(service, MEMBER);
    // Its approver too is known only through a group, one that answers.
    const other = await service.propose({ namespace: "web", name: "web", cluster: "prod-1", requester: OTHER, reason: "", channel: "C1", threadTs: "2.0" });
    if (!other.ok) throw new Error(other.message);
    expect(await service.approve(other.action.id, other.action.paramsHash, MEMBER, "C1")).toMatchObject({ ok: true });
    hang = true;
    expect(await service.claim("prod-1", "x")).toMatchObject({ id: other.action.id });
    expect(await service.claim("prod-1", "x")).toBeUndefined();
    expect(asked).toBe(1);
    expect(await state(held.id)).toBe("approved");
  }, 15_000);

  it("takes one group's yes without waiting for another", async () => {
    let hang = false;
    const now = async (group: string) => (hang && group === "S0SLOW" ? new Promise<string[]>(() => {}) : [MEMBER]);
    const { service } = make([], { groupMembersNow: now, catalog: owned("payment-api", "S0SLOW", "S0GROUP") });
    const a = await approved(service, MEMBER);
    hang = true;
    expect(await service.claim("prod-1", "x")).toMatchObject({ id: a.id });
  });

  it("writes no held entry for an approver it had no time left to check", async () => {
    let slow = false;
    class Slow extends PgActions {
      override async approved(...args: Parameters<PgActions["approved"]>) {
        const found = await super.approved(...args);
        if (slow) await pause(3200);
        return found;
      }
    }
    const { service } = make([], { store: new Slow(), groupMembersNow: async () => (await pause(50), [MEMBER]) });
    const a = await approved(service, MEMBER);
    slow = true;
    expect(await service.claim("prod-1", "x")).toBeUndefined();
    expect(await events(a.id)).not.toContain("held");
    // One the catalog names needs no time.
    const b = await approved(service, OWNER, "2.0");
    expect(await service.claim("prod-1", "x")).toMatchObject({ id: b.id });
    slow = false;
    await service.finish(b.id, "x", "succeeded");
    expect(await service.claim("prod-1", "x")).toMatchObject({ id: a.id });
  }, 20_000);

  it("says on a card resolved as failed what the person saw", async () => {
    const { service } = make();
    const a = await approved(service);
    await service.claim("prod-1", "x");
    await service.finish(a.id, "x", "unknown", "connection lost");
    expect((await service.resolve(OWNER, a.id, "failed", "the old Pods still run")).ok).toBe(true);
    expect(card(await fresh(a.id))).toContain("failed: the old Pods still run");
  });

  it("reads a claim's user groups through `groups`", async () => {
    const reads = () => vi.fn(async () => ({ users: [MEMBER] }));
    const [patient, quick] = [reads(), reads()];
    const slack = (list: ReturnType<typeof reads>) => ({ chat: { postMessage: async () => ({ ts: "1" }), update: async () => {}, postEphemeral: async () => {} }, usergroups: { users: { list } } });
    const wc = writeControlsSchema.parse({ sre: [SRE, "U0SRE2"] });
    const controls = new PgWriteControls(wc.freezes);
    const made = createActions({
      cfg: { actions: cfg, writeControls: wc } as never,
      db,
      writeControls: { controls, service: new WriteControlService({ cfg: wc, db, controls, post: async () => {}, log: quiet }) },
      catalog: catalog as never,
      slack: () => slack(patient),
      groups: () => slack(quick),
      log: quiet as never,
      verify: { reader: () => undefined, hub: () => undefined },
    })!;
    const a = await approved(made.service, MEMBER);
    expect([patient.mock.calls.length, quick.mock.calls.length]).toEqual([1, 0]);
    expect(await made.service.claim("prod-1", "x")).toMatchObject({ id: a.id });
    expect([patient.mock.calls.length, quick.mock.calls.length]).toEqual([1, 1]);
  });

  it("shows what a claim voided before a later step failed", async () => {
    const { service } = make();
    const a = await approved(service);
    await service.recordVersion(a.id, "prod-1", "x", V1);
    const b = await propose(service, OWNER, "2.0");
    await service.approve(b.id, b.paramsHash, OWNER, "C1");
    await sql(
      "CREATE FUNCTION trap() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event = 'claimed' THEN RAISE EXCEPTION 'no audit'; END IF; RETURN NEW; END $$; CREATE TRIGGER trap BEFORE INSERT ON action_audit FOR EACH ROW EXECUTE FUNCTION trap()",
    );
    try {
      await expect(service.claim("prod-1", "x")).rejects.toThrow("no audit");
    } finally {
      await sql("DROP TRIGGER trap ON action_audit; DROP FUNCTION trap");
    }
    expect(await state(a.id)).toBe("void");
    expect(card(await fresh(a.id))).toContain("Void");
  });

  it("lets the app account add audit rows and never change them", async () => {
    const role = `t_app_${randomBytes(6).toString("hex")}`;
    const revoke = readFileSync("migrations/20261227060000_action_proposals.sql", "utf8")
      .match(/DO \$\$\nBEGIN\n  IF EXISTS[\s\S]*\$\$;/)![0]
      .replaceAll("moose_app", role);
    await sql(`CREATE ROLE ${role}; GRANT SELECT, INSERT, UPDATE, DELETE ON actions, action_audit TO ${role}; ${revoke}`);
    try {
      for (const change of ["UPDATE action_audit SET actor = 'x'", "DELETE FROM action_audit", "DELETE FROM actions"]) {
        await expect(sql(`SET ROLE ${role}; ${change}`)).rejects.toThrow("permission denied");
      }
    } finally {
      await sql(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
  });
});
