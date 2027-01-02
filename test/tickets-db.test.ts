import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Database } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { HttpJiraClient, type JiraApi, type JiraPart } from "../src/integrations/jira.js";
import { replyDelivery } from "../src/replies/delivery.js";
import { jiraReplySender, jiraTarget } from "../src/replies/jira.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { flow, inFlow } from "../src/sessions/cause.js";
import { Tickets, type OnSettled, type Settled, type TicketsOptions } from "../src/tickets/index.js";
import type { NewTicket } from "../src/tickets/store.js";
import { createGate, gateJira } from "../src/write-controls/gate.js";
import { PgWriteControls } from "../src/write-controls/postgres.js";
import { fakeJira, TOKEN } from "./fixtures/fake-jira.js";

// Issues and comments that Moose writes to Jira without a click (docs/design/032 §4, §6): a real PostgreSQL, as in
// test/database.test.ts, and a Jira that fails in every way.
const admin = process.env.MOOSE_TEST_DATABASE_URL;

describe.skipIf(!admin).each(["cloud", "datacenter"] as const)("writes to Jira %s", { timeout: 30_000 }, (flavor) => {
  const name = `tk_${randomBytes(6).toString("hex")}`;
  const url = Object.assign(new URL(admin ?? "postgres://x"), { pathname: `/${name}` }).href;
  const logged: string[] = [];
  const say = (o: unknown, m?: string) => void logged.push(`${JSON.stringify(o)} ${m}`);
  const log = { info: say, warn: say, error: say };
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
    // Two replicas.
    dbs = [0, 1].map(() => new Database({ url, poolSize: 8, queryTimeoutMs: 5000, log })) as [Database, Database];
  });
  afterAll(async () => {
    await Promise.all((dbs ?? []).map((d) => d.close()));
    await client?.end();
    await adminSql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });
  beforeEach(async () => {
    logged.length = 0;
    await sql("TRUNCATE tickets, reply_outbox, write_controls");
    jira = await fakeJira(flavor);
  });
  afterEach(async () => {
    expect(logged.join("\n")).not.toContain(TOKEN);
    expect(logged.join("\n")).not.toContain(Buffer.from(`bot@example.com:${TOKEN}`).toString("base64"));
    await jira.close();
  });

  const controls = new PgWriteControls([{ name: "all", start: new Date(0), end: new Date(Date.now() + 1e9), scope: {} }]);
  const api = (): JiraApi => gateJira(new HttpJiraClient(jira.settings), createGate(dbs[0], controls, log));
  const stop = () => dbs[0].transaction((tx) => controls.stop(tx, { level: "writes", scope: {}, actor: "U1", reason: "r" }));
  const resume = (stopId: string) => dbs[0].transaction((tx) => controls.resume(tx, { stopId, actor: "U1", reason: "r" }));

  describe("an issue", () => {
    const outcomes: Settled[] = [];
    beforeEach(() => void (outcomes.length = 0));
    const settled: OnSettled = async (_tx, s) => void outcomes.push(s);
    const worker = (o: Partial<TicketsOptions> = {}, replica = 0) => new Tickets({ db: dbs[replica]!, jira: api(), log, settled: { test: settled }, ...o });
    const ticket = (over: Partial<NewTicket> = {}): NewTicket => ({
      source: "test",
      key: "k",
      project: "OPS",
      type: "Task",
      summary: "Fix the rule",
      description: [{ md: "## Goal" }, { text: "words" }],
      labels: ["alert-rule"],
      ...over,
    });
    const request = (over: Partial<NewTicket> = {}, perDay = 5, replica = 0) => dbs[replica]!.transaction((tx) => worker({}, replica).request(tx, ticket(over), perDay));
    const rows = () => sql("SELECT * FROM tickets ORDER BY created_at");
    const row = async () => (await rows())[0]!;
    /** As if this much time had passed. */
    const pass = (interval: string) =>
      sql(
        `UPDATE tickets SET due_at = due_at - $1::interval, since = since - $1::interval, called_at = called_at - $1::interval, lost_at = lost_at - $1::interval, settled_at = settled_at - $1::interval`,
        [interval],
      );

    it("is created with its label, told to the caller in one transaction, and never again", async () => {
      const queued = await request();
      expect(queued).toMatchObject({ outcome: "queued" });
      expect(await request()).toMatchObject({ outcome: "waiting" });
      expect(jira.writes).toBe(0);
      // The caller's transaction fails after it: the outcome is saved with it, or not at all.
      let fail = true;
      const w = worker({
        settled: {
          test: async (tx, s) => {
            if (fail) {
              fail = false;
              throw new Error("deadlock");
            }
            await settled(tx, s);
          },
        },
      });
      expect(await w.runDue()).toBe(true);
      const { id } = await row();
      expect(jira.issues).toMatchObject([{ fields: { project: { key: "OPS" }, issuetype: { name: "Task" }, summary: "Fix the rule", labels: ["alert-rule", `moose-ref-${id}`] } }]);
      expect(await row()).toMatchObject({ state: "created", issue_id: "10001", issue_key: "OPS-1", due_at: null, lease: null, summary: "", description: [], tenant_id: "0" });
      expect(outcomes).toEqual([{ id, label: `moose-ref-${id}`, state: "created", issue: { id: "10001", key: "OPS-1" } }]);
      expect(await request()).toEqual({ outcome: "created", id, issue: { id: "10001", key: "OPS-1" } });
      expect(await w.runDue()).toBe(false);
      expect(jira.writes).toBe(1);
    });

    it("is one per key, also for keys that look the same once redacted", async () => {
      const keys = ["o2/default/token: expired_soon", "o2/default/token: missing_scope"];
      for (const key of keys) expect(await request({ key })).toMatchObject({ outcome: "queued" });
      for (const key of keys) expect(await request({ key })).toMatchObject({ outcome: "waiting" });
      const [a, b] = await rows();
      expect(a!.key).toBe(b!.key);
      expect(a!.key).not.toContain("expired_soon");
    });

    it("is written and told of in the flow that first asked", async () => {
      const [first, later] = [randomUUID(), randomUUID()];
      await inFlow({ flowId: first }, () => request());
      await sql("UPDATE tickets SET state = 'failed'");
      await inFlow({ flowId: later }, () => request());
      const seen: unknown[] = [];
      expect(await worker({ settled: { test: async () => void seen.push(flow.getStore()) } }).runDue()).toBe(true);
      expect(seen).toEqual([first]);
      expect((await row())!.flow_id).toBe(first);
    });

    it("has a failure to save its outcome logged in its flow", async () => {
      const flowId = randomUUID();
      await inFlow({ flowId }, () => request());
      const seen: unknown[] = [];
      const broken = async () => {
        throw new Error("down");
      };
      await worker({ settled: { test: broken }, log: { info: () => {}, warn: () => {}, error: (_: unknown, msg: string) => void seen.push([msg, flow.getStore()]) } as never }).runDue();
      expect(seen).toEqual([[expect.stringContaining("outcome not saved"), flowId]]);
    });

    it("is left to a replica that can tell its caller", async () => {
      await request();
      expect(await worker({ settled: { other: settled } }).runDue()).toBe(false);
      expect(await worker({ settled: {} }).runDue()).toBe(false);
      expect(await row()).toMatchObject({ state: "pending", tries: 0 });
    });

    it("has a summary within Jira's limit in UTF-16 units", async () => {
      await request({ summary: `a${"\u{1f98c}".repeat(300)}` });
      const { summary } = await row();
      expect(summary.length).toBeLessThanOrEqual(255);
      expect(summary.isWellFormed()).toBe(true);
      expect(summary.endsWith("\u{1f98c}…")).toBe(true);
    });

    it("waits a day at most, however long Jira asks for", async () => {
      const huge: JiraApi = {
        ...api(),
        create: async () =>
          Promise.reject(
            await new HttpJiraClient(jira.settings, async () => new Response("", { status: 429, headers: { "retry-after": "1000000000000000" } }))
              .create({ project: "OPS", type: "Task", summary: "s", description: "d", labels: [] })
              .catch((e: unknown) => e),
          ),
      };
      await request();
      await worker({ jira: huge }).runDue();
      expect(await row()).toMatchObject({ state: "pending" });
      expect((await row()).due_at.getTime()).toBeLessThan(Date.now() + 25 * 3600_000);
    });

    it("waits while Jira's certificate is not trusted", async () => {
      const untrusted = new HttpJiraClient(jira.settings, async () => Promise.reject(new TypeError("fetch failed", { cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } })));
      await request();
      await worker({ jira: untrusted }).runDue();
      expect(await row()).toMatchObject({ state: "pending", lost_at: null, error: expect.stringContaining("SELF_SIGNED") });
    });

    it("is not asked for when the caller's transaction fails", async () => {
      await expect(
        dbs[0].transaction(async (tx) => {
          await worker().request(tx, ticket(), 5);
          throw new Error("no");
        }),
      ).rejects.toThrow("no");
      expect(await rows()).toEqual([]);
    });

    it("is one, with two replicas asking and working at once", async () => {
      const asked = await Promise.all([0, 1, 0, 1].map((r) => request({}, 5, r)));
      expect(asked.map((a) => a.outcome).sort()).toEqual(["queued", "waiting", "waiting", "waiting"]);
      for (let i = 0; i < 6; i++) await request({ key: `k${i}` }, 50);
      await Promise.all([0, 1, 0, 1].map((r) => worker({}, r).runDue()));
      expect(jira.issues).toHaveLength(7);
      expect(new Set(jira.issues.map((i) => i.fields.labels![1])).size).toBe(7);
    });

    it.each(["lost", "hang"] as const)("is found by its label after an answer that is %s, however late the index is", async (fault) => {
      jira.faults = [fault];
      jira.lag = true;
      await request();
      await worker().runDue();
      expect(await row()).toMatchObject({ state: "unknown", settled_at: null });
      await pass("1 minute");
      await worker().runDue();
      expect(await row()).toMatchObject({ state: "unknown", settled_at: null });
      expect(await request()).toMatchObject({ outcome: "unknown" });
      jira.issues[0]!.hidden = false;
      // A clone by a person has the label too.
      jira.issues.unshift({ ...jira.issues[0]!, id: "1", key: "OPS-99", creator: "eve" });
      await pass("1 minute");
      await worker().runDue();
      expect(await row()).toMatchObject({ state: "created", issue_key: "OPS-1", lost_at: null });
      expect(outcomes).toHaveLength(1);
      expect(jira.writes).toBe(1);
    });

    it.each([500, 503, "drop"] as const)("ends unknown after %s and an hour of searching, and only a request a day later creates it", async (fault) => {
      jira.faults = [fault];
      await request();
      await worker().runDue();
      await pass("59 minutes");
      await worker().runDue();
      expect((await row()).settled_at).toBeNull();
      // A search that fails proves nothing.
      jira.searchStatus = 503;
      await pass("5 hours");
      await worker().runDue();
      expect((await row()).settled_at).toBeNull();
      jira.searchStatus = 200;
      await pass("5 hours");
      await worker().runDue();
      expect(outcomes).toMatchObject([{ state: "unknown", label: `moose-ref-${(await row()).id}`, error: expect.stringContaining("not found") }]);
      expect(await worker().runDue()).toBe(false);
      await pass("23 hours");
      expect(await request()).toMatchObject({ outcome: "unknown" });
      await pass("2 hours");
      expect(await request({ summary: "New text" })).toMatchObject({ outcome: "queued" });
      const before = jira.searches.length;
      await worker().runDue();
      expect(jira.searches).toHaveLength(before + 1);
      expect(jira.issues).toMatchObject([{ fields: { summary: "New text" } }]);
      expect(await row()).toMatchObject({ state: "created" });
      expect(jira.writes).toBe(2);
    });

    it("is adopted, not created, when the search a day later finds it", async () => {
      jira.faults = ["lost"];
      jira.lag = true;
      await request();
      await worker().runDue();
      await pass("2 hours");
      await worker().runDue();
      expect(outcomes).toMatchObject([{ state: "unknown" }]);
      jira.issues[0]!.hidden = false;
      await pass("25 hours");
      await request();
      // That search has to succeed.
      jira.searchStatus = 500;
      await worker().runDue();
      expect(await row()).toMatchObject({ state: "pending" });
      jira.searchStatus = 200;
      await pass("1 hour");
      await worker().runDue();
      expect(await row()).toMatchObject({ state: "created", issue_key: "OPS-1" });
      expect(jira.writes).toBe(1);
    });

    it("is one after a crash before the call, or between the call and its record", async () => {
      await request();
      // Dies with the row leased, before the call.
      const dead = new Error("crash");
      const dying = (create: JiraApi["create"]) => {
        const db = { transaction: vi.fn(dbs[0].transaction.bind(dbs[0])) };
        const w = worker({
          db: db as unknown as Database,
          jira: {
            ...api(),
            create: async (i) => {
              try {
                return await create(i);
              } finally {
                db.transaction.mockRejectedValue(dead);
              }
            },
          },
        });
        return w;
      };
      vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true, advanceTimeDelta: 1000 });
      try {
        await dying(api().create).runDue();
      } finally {
        vi.useRealTimers();
      }
      expect(await row()).toMatchObject({ state: "creating" });
      expect(jira.issues).toHaveLength(1);
      // Its lease holds.
      expect(await worker({}, 1).runDue()).toBe(false);
      await pass("3 minutes");
      await worker({}, 1).runDue();
      expect(await row()).toMatchObject({ state: "created", issue_key: "OPS-1" });

      await request({ key: "k2" });
      await sql("UPDATE tickets SET state = 'creating', lease = gen_random_uuid(), due_at = now() - interval '1 second' WHERE key = 'k2'");
      await worker({}, 1).runDue();
      expect((await rows())[1]).toMatchObject({ state: "unknown", settled_at: null });
      expect(jira.writes).toBe(1);
    });

    it("waits as long as Jira says after a 429, and is given up after a day of them", async () => {
      jira.faults = [{ status: 429, headers: { "retry-after": "1800" } }, 429, 429];
      await request();
      await worker().runDue();
      expect(await row()).toMatchObject({ state: "pending", lost_at: null, error: expect.stringContaining("429") });
      await pass("29 minutes");
      expect(await worker().runDue()).toBe(false);
      await pass("2 minutes");
      expect(await worker().runDue()).toBe(true);
      await pass("25 hours");
      await worker().runDue();
      expect(outcomes).toMatchObject([{ state: "failed", error: expect.stringContaining("429") }]);
      expect(jira.issues).toEqual([]);
      // The next request tries again.
      expect(await request()).toMatchObject({ outcome: "queued" });
      await worker().runDue();
      expect(jira.issues).toHaveLength(1);
    });

    it.each([400, 403, 404])("fails at once on a %s, with Jira's reason", async (status) => {
      jira.faults = [status];
      await request();
      await worker().runDue();
      expect(outcomes).toMatchObject([{ state: "failed", error: expect.stringContaining(`Jira answered ${status}: no: `) }]);
      expect(outcomes[0]!.error).not.toContain(TOKEN);
      expect(logged.join()).toContain(`Jira answered ${status}`);
    });

    it("waits while Jira refuses the token or no connection, and then is created", async () => {
      const gone = await fakeJira(flavor);
      await gone.close();
      await request();
      for (const wrong of [{ token: "old" }, { baseUrl: gone.settings.baseUrl }]) {
        await worker({ jira: new HttpJiraClient({ ...jira.settings, ...wrong }) }).runDue();
        expect(await row()).toMatchObject({ state: "pending", lost_at: null });
        await pass("1 hour");
      }
      expect(logged.join()).toContain("Jira answered 401");
      expect(logged.join()).toContain("ECONNREFUSED");
      await worker().runDue();
      expect(await row()).toMatchObject({ state: "created" });
    });

    it("waits out a stop of any length without a try used up, but not a freeze", async () => {
      const id = await stop();
      await request();
      for (let i = 0; i < 3; i++) {
        await worker().runDue();
        expect(await row()).toMatchObject({ state: "pending", tries: 0, lost_at: null, error: expect.stringContaining("stopped: writes") });
        await pass("2 days");
      }
      expect(jira.writes).toBe(0);
      await worker().runDue();
      await resume(id);
      await pass("2 minutes");
      // The day of tries starts at the end of the stop. The freeze of `controls` is still on.
      jira.faults = [429];
      await worker().runDue();
      expect(await row()).toMatchObject({ state: "pending" });
      await pass("1 hour");
      await worker().runDue();
      expect(jira.issues).toHaveLength(1);
      expect(outcomes).toMatchObject([{ state: "created" }]);
    });

    it("counts a day's issues across replicas, those that wait too, and each source by itself", async () => {
      const asked = await Promise.all([0, 1, 0, 1, 0, 1].map((r, i) => request({ key: `k${i}` }, 2, r)));
      expect(asked.filter((a) => a.outcome === "queued")).toHaveLength(2);
      expect(asked.filter((a) => a.outcome === "over_limit")).toHaveLength(4);
      expect(await rows()).toHaveLength(2);
      expect(await request({ source: "other" }, 1)).toMatchObject({ outcome: "queued" });
      // Asked for days ago, and still to be created: under a stop they would pile up.
      await pass("3 days");
      expect(await request({ key: "new" }, 2)).toEqual({ outcome: "over_limit" });
      await worker().runDue();
      expect(await request({ key: "new" }, 2)).toEqual({ outcome: "over_limit" });
      await pass("25 hours");
      expect(await request({ key: "new" }, 2)).toMatchObject({ outcome: "queued" });
      // One that failed made no issue.
      jira.faults = [400];
      await worker().runDue();
      expect(await request({ key: "new2" }, 1)).toMatchObject({ outcome: "queued" });
    });

    it("ends the call under way before `stop` resolves", async () => {
      jira.faults = ["hang"];
      await request();
      const p = worker().start(10);
      await vi.waitFor(() => expect(jira.writes).toBe(1));
      await p.stop();
      expect(await row()).toMatchObject({ state: "unknown", lease: null });
    });

    it("starts no creation while stopping, once the search has ended", async () => {
      await request();
      await sql("UPDATE tickets SET lost_at = now()");
      let stopping = false;
      const jiraApi: JiraApi = { ...api(), findByLabel: async () => void (stopping = true) };
      await worker({ jira: jiraApi }).runDue(() => stopping);
      expect(await row()).toMatchObject({ state: "pending", lost_at: expect.any(Date), lease: null });
      expect(jira.writes).toBe(0);
      await worker().runDue();
      expect(await row()).toMatchObject({ state: "created" });
    });

    it("is searched for again a minute after a search that failed, however many went before", async () => {
      await request();
      await sql("UPDATE tickets SET state = 'unknown', lost_at = now(), tries = 9");
      jira.searchStatus = 503;
      await worker().runDue();
      expect((await row()).due_at.getTime()).toBeLessThan(Date.now() + 61_000);
    });

    it("has an error without a credential that Jira's answer cuts off", async () => {
      const echo = `${"x ".repeat(140)}${TOKEN}`;
      const client = new HttpJiraClient(jira.settings, async () => new Response(echo, { status: 502 }));
      await request();
      await worker({ jira: client }).runDue();
      expect((await row()).error).toContain("Jira answered 502");
      expect((await row()).error).not.toContain(TOKEN.slice(0, 6));
    });

    it("stores the text redacted, whatever is in it", async () => {
      const secret = ["abcd1234", "efgh5678", "ijkl"].join("");
      await request({ key: "k\0", summary: `a\nb token=${secret} ${"x".repeat(300)}`, description: [{ text: `token=${secret} \0 \ud800` }, { md: `password=${secret}` }] });
      const r = await row();
      expect(JSON.stringify(r)).not.toContain(secret);
      expect(r.summary).toMatch(/^a b token=\[REDACTED\]/);
      expect(r.summary).toHaveLength(255);
      await worker().runDue();
      expect(await row()).toMatchObject({ state: "created" });
      expect(JSON.stringify(jira.issues)).not.toContain(secret);
      expect((await request({ key: "k\0" })).outcome).toBe("created");
    });
  });

  describe("a comment", () => {
    const outbox = new PgReplyOutbox();
    const session = randomUUID();
    const add = (parts: JiraPart[] = [{ text: "done" }], key: string = randomUUID(), issue = "10001") =>
      dbs[0].transaction((tx) => outbox.add(tx, { idempotencyKey: key, sessionId: session, target: jiraTarget(issue), body: { parts } }));
    const deliver = async (replica = 0, over: Partial<PgReplyOutbox> = {}) => {
      const d = replyDelivery({ db: dbs[replica]!, outbox: Object.assign(new PgReplyOutbox(), over), senders: { jira: jiraReplySender(api()) }, holder: `w${replica}`, log, laneGapMs: 0, heldMs: 0 });
      await (
        await d.tick()
      ).done;
    };
    const replies = () => dbs[0].transaction((tx) => outbox.list(tx, session));
    const lapse = () => sql("UPDATE reply_outbox SET expires_at = now() - interval '1 second', retry_at = NULL");
    const comments = () => jira.issues[0]!.comments;
    beforeEach(() => void jira.add([]));

    it("is posted once with two replicas, and ends in its reference", async () => {
      await add();
      await Promise.all([deliver(0), deliver(1)]);
      expect(comments()).toHaveLength(1);
      expect(await replies()).toMatchObject([{ state: "sent", receipt: { ts: "1" } }]);
      const page = await api().comments("10001", 0);
      expect(page.comments[0]).toMatchObject({ author: "bot", end: expect.stringMatching(/^moose-ref-[0-9a-f]{32}$/) });
    });

    it.each(["lost", "hang", "crash"] as const)("is found on a later page after %s, and not taken from someone else", async (how) => {
      jira.pageSize = 2;
      const key = randomUUID();
      await add(undefined, key);
      if (how !== "crash") jira.faults = [how];
      await deliver(0, how === "crash" ? { sent: async () => Promise.reject(new Error("crash")) } : {});
      expect(await replies()).toMatchObject([{ state: "sending" }]);
      const mine = comments()[0]!;
      // Someone else's with the same marker, and Moose's own that only quotes it.
      const quote = JSON.parse(JSON.stringify(mine.body).replace(/moose-ref-[0-9a-f]+/, "$& was here")) as unknown;
      comments().splice(0, 1, { id: "91", author: "eve", body: mine.body }, { id: "92", author: "bot", body: quote }, { id: "93", author: "bot", body: "x" }, { ...mine, id: "94" });
      await lapse();
      await deliver(1);
      expect(comments()).toHaveLength(4);
      expect(await replies()).toMatchObject([{ state: "sent", receipt: { ts: "94" } }]);
    });

    it("is posted after an answer that was lost, once the search shows that it is not there", async () => {
      jira.faults = [500];
      await add();
      await deliver();
      comments().push({ id: "9", author: "eve", body: "moose-ref-0" });
      await lapse();
      await deliver();
      expect(comments()).toHaveLength(2);
      expect(jira.writes).toBe(2);
    });

    it("waits on a 429 and a 401, and fails on a 400, 403 or 404", async () => {
      jira.faults = [429, 401];
      await add();
      await deliver();
      expect(await replies()).toMatchObject([{ state: "pending", attempts: 0 }]);
      await lapse();
      await deliver();
      expect(await replies()).toMatchObject([{ state: "pending", attempts: 1 }]);
      await lapse();
      await deliver();
      expect(comments()).toHaveLength(1);
      jira.faults = [400, 403];
      for (const issue of ["10001", "10001", "404"]) {
        await add(undefined, undefined, issue);
        await deliver();
      }
      expect((await replies()).slice(1)).toMatchObject([400, 403, 404].map((s) => ({ state: "failed", error: expect.stringContaining(`Jira answered ${s}`) })));
      expect(logged.join()).toContain("Jira answered 404");
    });

    it("waits out a stop without using up attempts or its day, and a freeze does not hold it", async () => {
      const id = await stop();
      await add();
      await sql("UPDATE reply_outbox SET created_at = now() - interval '3 days'");
      for (let i = 0; i < 25; i++) await deliver();
      expect(await replies()).toMatchObject([{ state: "pending", attempts: 0, error: expect.stringContaining("stopped: writes") }]);
      await resume(id);
      jira.faults = [429];
      await deliver();
      expect(await replies()).toMatchObject([{ state: "pending" }]);
      await lapse();
      await deliver();
      expect(await replies()).toMatchObject([{ state: "sent" }]);
      expect(jira.writes).toBe(2);
    });

    it("comes after an older one that a stop held too", async () => {
      const id = await stop();
      await add([{ text: "first" }]);
      const d = replyDelivery({ db: dbs[0], outbox, senders: { jira: jiraReplySender(api()) }, holder: "p", log, heldMs: 600 });
      const tick = async () => (await d.tick()).done;
      await tick();
      await new Promise((r) => setTimeout(r, 300));
      await add([{ text: "second" }]);
      await tick();
      // The first is held once more, so by itself it would be due after the second.
      await new Promise((r) => setTimeout(r, 350));
      await tick();
      await resume(id);
      await vi.waitFor(
        async () => {
          await tick();
          expect(comments()).toHaveLength(2);
        },
        { timeout: 5000 },
      );
      expect(JSON.stringify(comments()[0]!.body)).toContain("first");
    });

    it("is not given up on a 429 after a stop of over a day, also behind an older one", async () => {
      const id = await stop();
      await add([{ text: "first" }]);
      await add([{ text: "second" }]);
      await sql("UPDATE reply_outbox SET created_at = now() - interval '25 hours'");
      const d = replyDelivery({ db: dbs[0], outbox, senders: { jira: jiraReplySender(api()) }, holder: "p", log, heldMs: 100 });
      const tick = async () => (await d.tick()).done;
      await tick();
      await resume(id);
      await vi.waitFor(
        async () => {
          await tick();
          expect(comments()).toHaveLength(1);
          jira.faults = [429];
        },
        { timeout: 5000 },
      );
      await vi.waitFor(
        async () => {
          await tick();
          expect(jira.faults).toEqual([]);
        },
        { timeout: 5000 },
      );
      expect((await replies()).map((x) => x.state).sort()).toEqual(["pending", "sent"]);
    });

    it("does not wait for another issue's backlog", async () => {
      const other = jira.add([]);
      for (let i = 0; i < 5; i++) await add();
      await add(undefined, undefined, other.id);
      await deliver();
      expect(other.comments).toHaveLength(1);
    });

    it("refuses a target or body it cannot post", async () => {
      await dbs[0].transaction((tx) => outbox.add(tx, { idempotencyKey: "a", sessionId: session, target: { kind: "jira", issueId: "10001" }, body: { parts: [{ text: "x" }] } }));
      await dbs[0].transaction((tx) => outbox.add(tx, { idempotencyKey: "b", sessionId: session, target: jiraTarget("../x"), body: { parts: [{ text: "x" }] } }));
      await dbs[0].transaction((tx) => outbox.add(tx, { idempotencyKey: "c", sessionId: session, target: jiraTarget("10001"), body: { text: "x" } }));
      await deliver();
      expect((await replies()).map((r) => r.state)).toEqual(["failed", "failed", "failed"]);
      expect(jira.writes).toBe(0);
    });
  });
});
