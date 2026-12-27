import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseActionCommand, TRIGGERS } from "../src/actions/route.js";
import { ActionService, type ActionServiceOptions } from "../src/actions/service.js";
import { resolveTarget } from "../src/actions/targets.js";
import { Catalog } from "../src/catalog/catalog.js";
import { actionsSchema } from "../src/config/actions.js";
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
`,
  },
]);
const catalog = {
  byService: (n: string) => parsed.byService(n),
  byRuntime: (c: string | undefined, n: string) => parsed.byRuntime(c, n),
  runtimeClusters: (n: string, s: string) => parsed.runtimeClusters(n, s),
};
const cfg = actionsSchema.parse({
  clusters: { "prod-1": { environment: "production", namespaces: ["pay", "web"] }, "stage-1": { environment: "staging", namespaces: ["web"] } },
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

  it("reads the commands, and nothing else", () => {
    const said = (t: string) => TRIGGERS.some((r) => r.test(t));
    for (const t of ["restart the pipeline please", "action items from this thread?", "can you restart deployment=x"]) expect(said(t), t).toBe(false);
    expect(parseActionCommand("restart cluster=prod-1 namespace=pay deployment=payment-api reason=it = stuck.")).toEqual({
      do: "restart", cluster: "prod-1", namespace: "pay", deployment: "payment-api", reason: "it = stuck.",
    });
    expect(parseActionCommand("restart namespace=pay")).toBeUndefined();
    expect(parseActionCommand("restart namespace=pay deployment=a all=true")).toBeUndefined();
    expect(parseActionCommand("action log user=<@U0OWNER> cluster=prod-1")).toEqual({ do: "log", user: "U0OWNER", cluster: "prod-1" });
    expect(parseActionCommand("action resolve abc failed reason=no restart seen")).toEqual({ do: "resolve", id: "abc", outcome: "failed", reason: "no restart seen" });
    expect(parseActionCommand("action resolve abc maybe")).toBeUndefined();
  });
});

// Against a real PostgreSQL, as test/database.test.ts.
const admin = process.env.NEOTAGS_TEST_DATABASE_URL;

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

  function make(freezes: unknown[] = []) {
    const wc = writeControlsSchema.parse({ sre: [SRE, "U0SRE2"], onCall: [ONCALL, OTHER], freezes });
    const controls = new PgWriteControls(wc.freezes);
    const control = new WriteControlService({ cfg: wc, db, controls, post: async () => {}, log: quiet });
    const options: ActionServiceOptions = {
      cfg,
      db,
      controls,
      exemptions: control,
      catalog,
      cards: {
        post: async (_c, _t, card) => {
          cards.push({ ts: String(cards.length + 1), blocks: JSON.stringify(card.blocks) });
          return String(cards.length);
        },
        update: async (_c, ts, card) => void (cards[Number(ts) - 1]!.blocks = JSON.stringify(card.blocks)),
        notice: async (_c, _t, _u, text) => void notices.push(text),
      },
      groupMembers: async () => [MEMBER],
      auditors: wc.sre,
      log: quiet,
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
    for (const f of [{ user: OWNER }, { cluster: "prod-1" }, { service: "payment-api" }]) expect((await one.audit(SRE, { ...f, limit: 50 }) as unknown[]).length).toBeGreaterThan(5);
    expect(await one.audit(OWNER, { limit: 1 })).toMatchObject({ ok: false });
  });

  it("does nothing it cannot record", async () => {
    const { service } = make();
    const a = await propose(service);
    const trap = "CREATE FUNCTION trap() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no audit'; END $$; CREATE TRIGGER trap BEFORE INSERT ON action_audit FOR EACH ROW EXECUTE FUNCTION trap()";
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
});
