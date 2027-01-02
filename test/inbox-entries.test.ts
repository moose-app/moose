import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { migrate } from "../src/db/migrate.js";
import { Dedupe } from "../src/entries/dedupe.js";
import { MemoryArtifactStore } from "../src/artifacts/index.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { pino } from "pino";
import { PgInbox } from "../src/inbox/pg.js";
import { InboxWorker } from "../src/inbox/worker.js";
import { MemoryTriageState } from "../src/triage/state.js";
import { FAKE_SLACK_SQL, pod, type PodOptions } from "./fixtures/inbox-pod.js";

// Slack mentions and alerts through the inbox, sessions and reply outbox. Against a real PostgreSQL, as
// test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ALERT_TS = "1796549775.000001";

describe("inbox config", () => {
  const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" };
  it("is off by default and needs the database when on", () => {
    expect(loadConfig(env, () => "bot: { name: moose }").inbox).toMatchObject({ slack: false, triage: false });
    expect(() => loadConfig(env, () => "inbox: { triage: true }")).toThrow(/needs database/);
  });
});

describe.skipIf(!admin)("Slack through the inbox", { timeout: 30_000 }, () => {
  const name = `t_entries_${randomBytes(6).toString("hex")}`;
  let url: string;
  const pods: ReturnType<typeof pod>[] = [];
  const children: ChildProcess[] = [];

  async function sql(at: string, text: string) {
    const c = new pg.Client({ connectionString: at });
    await c.connect();
    try {
      return (await c.query(text)).rows;
    } finally {
      await c.end();
    }
  }
  const posts = () => sql(url, "SELECT thread_ts, text, metadata, edits, blocks::text AS blocks FROM fake_slack ORDER BY seq");
  const events = () => sql(url, "SELECT kind, state FROM inbox_events ORDER BY seq");
  const idle = () => expect.poll(async () => (await events()).filter((e) => e.state !== "done").length, { timeout: 15_000, interval: 50 }).toBe(0);
  /** Every event done or dead. */
  const idle2 = () => expect.poll(async () => (await events()).filter((e) => e.state === "queued" || e.state === "claimed").length, { timeout: 15_000, interval: 50 }).toBe(0);
  const start = (o: Partial<PodOptions> = {}) => {
    const p = pod({ url, name: `p${pods.length}`, ...o });
    pods.push(p);
    return p;
  };

  /** A Pod in a process of its own, to kill. */
  function child(mode: "hang" | "die-after-post", kind: "alert" | "mention") {
    const p = spawn(process.execPath, ["--import", "tsx", "test/fixtures/inbox-pod.ts", mode, kind], { env: { ...process.env, DATABASE_URL: url }, stdio: ["ignore", "pipe", "inherit"] });
    children.push(p);
    let out = "";
    p.stdout!.on("data", (d) => (out += d));
    const exited = new Promise((r) => p.once("exit", r));
    const line = (want: string) => expect.poll(() => out, { timeout: 15_000, interval: 20 }).toContain(`${want}\n`);
    return { p, line, exited };
  }

  beforeAll(async () => {
    await sql(admin!, `CREATE DATABASE ${name}`);
    const u = new URL(admin!);
    u.pathname = `/${name}`;
    url = u.href;
    await migrate({ url, log: { info: () => {} } });
    await sql(url, FAKE_SLACK_SQL);
  });
  beforeEach(() => sql(url, "TRUNCATE fake_slack, inbox_events, session_leases, reply_outbox"));
  afterEach(async () => {
    for (const p of children.splice(0)) p.kill("SIGKILL");
    await Promise.all(pods.splice(0).map((p) => p.stop()));
  });
  afterAll(() => sql(admin!, `DROP DATABASE ${name} WITH (FORCE)`));

  it("stores a mention before the ack and answers it once, within a second", async () => {
    const p = start();
    await sleep(300);
    const t = Date.now();
    expect(await p.mention("Ev1", "1796549775.000001", "hello")).toBe(true);
    expect((await events()).length).toBe(1);
    await expect.poll(async () => (await posts()).length, { interval: 10 }).toBe(1);
    expect(Date.now() - t).toBeLessThan(1000);
    await idle();
    // Slack sends it again.
    await p.mention("Ev1", "1796549775.000001", "hello");
    await sleep(300);
    const all = await posts();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ thread_ts: "1796549775.000001", text: "re: hello", metadata: { event_type: "moose_reply" } });
    expect(await sql(url, "SELECT key FROM session_keys")).toContainEqual({ key: "slack:T1:C1:1796549775.000001" });
  });

  it("stores no secret of a mention, DM or bot post, and shows none to a command", async () => {
    const token = `glpat-${"a1B2".repeat(6)}`;
    const commands: string[] = [];
    const p = start({ logged: true, command: async (text) => void commands.push(text) });
    await p.mention("Ev1", "1796549775.000001", `hello ${token}`);
    await p.send("Ev2", { type: "message", channel_type: "im", user: "U7", channel: "D1", ts: "1796549775.000002", text: `hi ${token}` });
    await p.send("Ev3", {
      type: "message",
      subtype: "bot_message",
      bot_id: "B9",
      channel: "C1",
      ts: "1796549775.000003",
      text: `*[obs]_DiskFull* ${token} is firing <https://o2.example.com/web/alerts?token=${token}|view>`,
    });
    await expect.poll(async () => (await events()).length).toBe(3);
    await idle();
    await expect.poll(async () => (await posts()).length).toBeGreaterThanOrEqual(2);
    const tables = await sql(url, "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'");
    const rows: string[] = [];
    for (const { t } of tables) rows.push(...(await sql(url, `SELECT t::text AS row FROM "${t}" t`)).map((r) => `${t}: ${r.row}`));
    expect(rows.filter((r) => r.includes("[REDACTED]")).length).toBeGreaterThanOrEqual(3);
    expect(rows.filter((r) => r.includes(token))).toEqual([]);
    expect(commands.sort()).toEqual(["hello [REDACTED]", "hi [REDACTED]"]);
    expect(p.routed.map((t) => t.text).sort()).toEqual(["hello [REDACTED]", "hi [REDACTED]"]);
  });

  it("passes a long key=value instruction on as typed", async () => {
    const text = "add KAFKA_CONSUMER_GROUP=billing-export-v2-prod to the chart";
    const commands: string[] = [];
    const p = start({ logged: true, command: async (t) => void commands.push(t) });
    await p.mention("Ev1", "1796549775.000001", text);
    await expect.poll(async () => (await posts()).length).toBe(1);
    expect(commands).toEqual([text]);
    expect(p.routed.map((t) => t.text)).toEqual([text]);
  });

  it("records a refusal once per thread and user, and only where a session is", async () => {
    const p = start({ allowedUsers: ["U1"] });
    const rows = () => sql(url, "SELECT state, skip, target->>'threadTs' AS thread FROM reply_outbox");
    await p.mention("Ev8", "1796549775.000008", "hello");
    expect(await rows()).toEqual([]);
    const thread = "1796549775.000009";
    await sql(url, `WITH s AS (INSERT INTO sessions (id) VALUES (gen_random_uuid()) RETURNING id) INSERT INTO session_keys (key, session_id) SELECT 'slack:T1:C1:${thread}', id FROM s`);
    await p.mention("Ev9", "1796549776.000001", "hello", thread);
    await p.mention("Ev10", "1796549776.000002", "again", thread);
    expect(await rows()).toEqual([{ state: "skipped", skip: "the allowlists refuse this user or channel", thread }]);
    expect(await posts()).toEqual([]);
    expect(p.routed).toEqual([]);
  });

  it("asks the allowlists again before a request that is handled again", async () => {
    const p = start();
    await p.mention("Ev1", "1796549900.000001", "slow");
    await expect.poll(() => p.routed.length).toBe(1);
    p.lose();
    const q = start({ allowedUsers: ["U1"] });
    await idle();
    await expect.poll(async () => (await posts()).map((x) => x.text)).toEqual([expect.stringContaining("no longer open to you")]);
    expect(q.routed).toEqual([]);
  });

  it("asks the allowlists again before the work of a triage command or follow-up that is handled again", async () => {
    const state = new MemoryTriageState();
    const p = start({ state, during: (i) => (i.phase === "followup" ? new Promise(() => {}) : Promise.resolve()) });
    await p.alert("Ev1", ALERT_TS);
    await idle();
    await p.mention("Ev2", "1796549900.000001", "why?", ALERT_TS);
    await expect.poll(async () => (await events()).at(-1)).toMatchObject({ kind: "triage.detached", state: "claimed" });
    await expect.poll(async () => (await posts()).length).toBe(2);
    p.lose();
    // The configuration of the next Pod has another user only.
    start({ state, allowedUsers: ["U1"] });
    await idle();
    await expect.poll(async () => (await posts()).map((x) => x.text)).toContainEqual(expect.stringContaining("no longer open to you"));
    expect((await posts()).map((x) => x.text).join()).not.toContain("answer to why?");
  });

  it("triages an alert with one reply, edited to the answer, with rating buttons and follow-ups", async () => {
    const p = start();
    await p.alert("Ev1", ALERT_TS);
    await idle();
    let all = await posts();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ thread_ts: ALERT_TS, metadata: { event_type: "moose_triage" } });
    expect(all[0]!.text).toContain("summary from full");
    expect(all[0]!.blocks).toContain("triage.rate.up");
    expect(await sql(url, "SELECT key FROM session_keys WHERE key LIKE 'alert:%'")).toHaveLength(1);

    await p.mention("Ev2", "1796549900.000001", "why?", ALERT_TS);
    await idle();
    all = await posts();
    expect(all).toHaveLength(2);
    expect(all[1]!.text).toContain("answer to why?");
  });

  it("posts one reply when the Pod is killed mid-triage", async () => {
    const c = child("hang", "alert");
    await c.line("running");
    c.p.kill("SIGKILL");
    await c.exited;
    start();
    await idle();
    const all = await posts();
    expect(all).toHaveLength(1);
    expect(all[0]!.text).toContain("summary from full");
  });

  it("posts one reply when the Pod dies between the post and its receipt", async () => {
    const c = child("die-after-post", "mention");
    await c.exited;
    expect(await posts()).toHaveLength(1);
    start();
    await idle();
    await expect.poll(async () => (await sql(url, "SELECT state FROM reply_outbox"))[0]?.state, { timeout: 10_000 }).toBe("sent");
    expect(await posts()).toHaveLength(1);
  });

  it("resumes a triage whose claim is still held, as with Redis", async () => {
    const state = new MemoryTriageState();
    const a = start({ mode: "hang", state });
    await a.alert("Ev1", ALERT_TS);
    await expect.poll(async () => (await posts()).length).toBe(1);
    await sleep(100);
    await pods.pop()!.stop();
    start({ state });
    await idle();
    const all = await posts();
    expect(all).toHaveLength(1);
    expect(all[0]!.text).toContain("summary from full");
  });

  for (const first of [false, true]) {
    it(`does not repeat an alert's reply when it moves ${first ? "off" : "onto"} the inbox`, async () => {
      const state = new MemoryTriageState();
      const dedupe = new Dedupe();
      const a = start({ on: first, state, dedupe });
      await a.alert("Ev1", ALERT_TS);
      await expect.poll(async () => (await posts())[0]?.text, { timeout: 10_000 }).toContain("summary from full");
      await idle();
      const b = start({ on: !first, state, dedupe });
      // The same event again, and the same post under another event.
      await b.alert("Ev1", ALERT_TS);
      await b.alert("Ev9", ALERT_TS);
      await sleep(500);
      await idle();
      expect(await posts()).toHaveLength(1);
    });
  }

  it("triages a text alert and a thread on request, each with one reply", async () => {
    const p = start();
    await p.text("Ev1", "1796549775.000010");
    await p.mention("Ev2", "1796549900.000001", "triage", "1796549700.000001");
    await idle();
    await p.text("Ev1", "1796549775.000010");
    await sleep(300);
    const all = await posts();
    expect(all.map((m) => m.thread_ts).sort()).toEqual(["1796549700.000001", "1796549775.000010"]);
    for (const m of all) expect(m.text).toContain("summary from full");
  });

  // The second title's cut at 200 characters halves the emoji.
  for (const [what, title] of [
    ["a NUL", "Disk\u0000Full"],
    ["half an emoji", `${"x".repeat(199)}🔥`],
  ] as const) {
    it(`triages a text alert that holds ${what}`, async () => {
      const p = start();
      await p.send("Ev1", { type: "message", subtype: "bot_message", bot_id: "B9", channel: "C1", ts: "1796549775.000020", text: `${title}\nfiring <https://o2.example.com/web/alerts|view>` });
      await expect.poll(async () => (await posts())[0]?.text, { timeout: 10_000 }).toContain("summary from full");
      await idle();
      expect(await events()).toEqual([{ kind: "triage.message", state: "done" }]);
      expect(await posts()).toHaveLength(1);
      expect((await posts())[0]).toMatchObject({ thread_ts: "1796549775.000020" });
    });
  }

  for (const [what, bad] of [
    ["a NUL", "\u0000"],
    ["half an emoji", "\ud83d"],
  ] as const) {
    it(`groups and triages an alert that holds ${what}`, async () => {
      await sql(url, "DELETE FROM alert_incidents");
      const p = start({ grouping: true });
      await p.alert("Ev1", ALERT_TS, { alert_id: `id${bad}`, alert_name: `Disk${bad}Full`, group_key: `pod=p${bad}`, group_labels: { [`pod${bad}`]: `p${bad}` } });
      await idle2();
      expect(await events()).toEqual([{ kind: "triage.alert", state: "done" }]);
      expect((await posts())[0]?.text).toContain("summary from full");
      expect(await sql(url, "SELECT alert->>'alertName' AS name, alert->'groupLabels' AS labels FROM alert_incident_members")).toEqual([
        { name: "Disk\ufffdFull", labels: { "pod\ufffd": "p\ufffd" } },
      ]);
    });
  }

  it("answers Slack over HTTP with 500 for a mention it could not store, 200 once stored", async () => {
    const u = new URL(url);
    u.port = "1";
    for (const [at, status] of [
      [u.href, 500],
      [url, 200],
    ] as const) {
      const p = pod({ url: at, name: "http" });
      const receiver = (p.app as unknown as { receiver: { start(port: number): Promise<Server>; stop(): Promise<void> } }).receiver;
      const server = await receiver.start(0);
      const body = JSON.stringify({
        type: "event_callback",
        team_id: "T1",
        event_id: `Ev${status}`,
        event: { type: "app_mention", user: "U7", channel: "C1", ts: "1796549775.000003", text: "<@UBOT1> hi" },
      });
      const at_ = String(Math.floor(Date.now() / 1000));
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/slack/events`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-slack-request-timestamp": at_, "x-slack-signature": `v0=${createHmac("sha256", "y").update(`v0:${at_}:${body}`).digest("hex")}` },
        body,
      });
      expect(res.status).toBe(status);
      await receiver.stop();
      await p.stop();
    }
  });

  /** The real outbox, whose `add` fails while `fails` says so. */
  const failing = (fails: (body: string, key: string) => boolean) => {
    const real = new PgReplyOutbox();
    const outbox = new PgReplyOutbox();
    outbox.add = (tx, r) => (fails(JSON.stringify(r.body), r.idempotencyKey) ? Promise.reject(new Error("outbox down")) : real.add(tx, r));
    return outbox;
  };
  const attempts = () => sql(url, "SELECT dedupe_key, state, attempts FROM inbox_events ORDER BY seq");

  it("answers a DM, and keeps the links in its replies openable", async () => {
    const p = start();
    const o2 = `https://o2.example.com/web/logs?org_identifier=default&stream=k8s_events&query=${Buffer.from("SELECT reason, count(*) FROM \"k8s_events\" WHERE pod = 'Collector-7f9' GROUP BY 1").toString("base64")}`;
    const drive = "https://docs.example.com/document/d/1aB3dE5gH7jK9mN1pQ3sT5vW7xY9zA2bC4eF6hI8/edit";
    // Put together here, so no scanner takes the source for a key.
    const secret = ["Zq8Rk2Lm9Xv4", "Tn7Yb3Wc6Pd1", "Fg5Hj0Ks8Lq2Mz4"].join("");
    await p.send("Ev1", { type: "message", channel_type: "im", user: "U7", channel: "D1", ts: "1796549775.000020", text: `${o2} <${drive}|doc> ${secret} xoxb-1234567890-abcdefghij` });
    await idle();
    await expect.poll(async () => (await posts()).length).toBe(1);
    const [reply] = await posts();
    expect(reply!.text).toContain(o2);
    expect(reply!.text).toContain(`<${drive}|doc>`);
    expect(reply!.text).not.toContain(secret);
    expect(reply!.text).not.toContain("xoxb-");
  });

  it("runs a mention again after its reply could not be written, without repeating the one before it", async () => {
    let failures = 1;
    const p = start({ outbox: failing((body) => body.includes("re: two") && failures-- > 0) });
    await p.mention("Ev1", "1796549776.000001", "one", "1796549775.000030");
    await p.mention("Ev2", "1796549776.000002", "two", "1796549775.000030");
    await idle();
    await expect.poll(async () => (await posts()).map((m) => m.text)).toEqual(["re: one", "re: two"]);
    expect((await attempts()).map((e) => e.attempts)).toEqual([1, 2]);
    expect(p.routed.map((t) => t.text)).toEqual(["one", "two", "two"]);
  });

  it("gives up a mention once, and answers the next one in the thread", async () => {
    const p = start({ outbox: failing((body) => body.includes("re: one")) });
    await p.mention("Ev1", "1796549776.000001", "one", "1796549775.000030");
    await p.mention("Ev2", "1796549776.000002", "two", "1796549775.000030");
    await expect.poll(async () => (await posts()).map((m) => m.text).sort(), { timeout: 15_000 }).toEqual(["Something went wrong handling that. It has been logged.", "re: two"]);
    expect((await attempts()).map((e) => [e.state, e.attempts])).toEqual([
      ["dead", 4],
      ["done", 1],
    ]);
  });

  for (const kind of ["alert", "text"] as const) {
    it(`says once that a dead ${kind} was not triaged, and \`triage again\` then runs`, async () => {
      const ts = "1796549775.000040";
      let down = true;
      const p = start({ outbox: failing((_, key) => down && key.startsWith("triage:")) });
      await (kind === "alert" ? p.alert("Ev1", ts) : p.text("Ev1", ts));
      await expect.poll(async () => (await posts()).map((m) => m.text), { timeout: 15_000 }).toEqual([expect.stringContaining("`triage again`")]);
      down = false;
      await p.mention("Ev2", "1796549900.000001", "triage again", ts);
      await idle2();
      const all = await posts();
      expect(all).toHaveLength(2);
      expect(all[1]!.text).toContain("summary from full");
    });
  }

  it("retries a failed read of a reply's state without running the event again", async () => {
    const real = new PgReplyOutbox();
    const outbox = new PgReplyOutbox();
    let failures = 2;
    outbox.list = (tx, id) => (failures-- > 0 ? Promise.reject(new Error("stall")) : real.list(tx, id));
    const p = start({ outbox });
    await p.alert("Ev1", ALERT_TS);
    await idle();
    expect((await attempts()).map((e) => e.attempts)).toEqual([1]);
    expect((await posts()).map((m) => m.text)).toEqual([expect.stringContaining("summary from full")]);
  });

  it("posts a new reply for a later triage of a thread, and leaves the old one", async () => {
    const thread = "1796549700.000001";
    const a = start();
    await a.mention("Ev1", "1796549900.000001", "triage", thread);
    await idle();
    await pods.pop()!.stop();
    // The triage state has forgotten the firing, as after its TTL.
    start();
    await pods[0]!.mention("Ev2", "1796549901.000001", "triage", thread);
    await idle();
    expect((await posts()).map((m) => [m.thread_ts, m.edits > 0])).toEqual([
      [thread, true],
      [thread, true],
    ]);
  });

  it("answers a thread while a triage a mention asked for is still running", async () => {
    const thread = "1796549700.000002";
    const p = start({ mode: "hang" });
    await p.mention("Ev1", "1796549900.000001", "look into this", thread);
    await expect.poll(async () => (await posts()).length).toBe(1);
    await p.mention("Ev2", "1796549901.000001", "hello", thread);
    await expect.poll(async () => (await posts()).map((m) => m.text)).toContain("re: hello");
  });

  it("does not make mentions wait for alerts that hold every alert session", async () => {
    const p = start({ mode: "hang", concurrency: 1 });
    await p.alert("Ev1", ALERT_TS);
    await expect.poll(async () => (await posts()).length).toBe(1);
    await p.mention("Ev3", "1796549901.000002", "hello");
    await expect.poll(async () => (await posts()).some((m) => m.thread_ts === "1796549901.000002")).toBe(true);
  });

  it("has the run record written before the final reply goes out", async () => {
    const store = new MemoryArtifactStore();
    const p = start({ store, stuckAtFinal: true });
    await p.alert("Ev1", ALERT_TS);
    await expect.poll(async () => JSON.stringify(await store.list("triage/"))).toContain("run.json");
  });

  for (const [metadata, says] of [
    [true, 0],
    [false, 1],
  ] as const) {
    it(`${metadata ? "keeps quiet" : "says triage is unavailable"} when a post's text event is not stored and its metadata event ${metadata ? "is" : "never comes"}`, async () => {
      await sql(url, "CREATE FUNCTION no_text() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'no'; END $$");
      await sql(url, "CREATE TRIGGER no_text BEFORE INSERT ON inbox_events FOR EACH ROW WHEN (NEW.kind = 'triage.message') EXECUTE FUNCTION no_text()");
      try {
        const p = start();
        const ts = "1796549775.000050";
        expect(await p.text("Ev1", ts)).toBe(true);
        if (metadata) await p.alert("Ev2", ts);
        await sleep(1500);
        expect((await posts()).filter((m) => m.text.includes("temporarily unavailable"))).toHaveLength(says);
      } finally {
        await sql(url, "DROP FUNCTION no_text CASCADE");
      }
    });
  }

  it("answers `stop` at once, and stores no event for it", async () => {
    const p = start({ command: async (text) => (text.startsWith("stop") ? "stopped" : undefined) });
    await p.mention("Ev1", "1796549901.000001", "stop");
    await expect.poll(async () => (await posts()).map((m) => m.text)).toEqual(["stopped"]);
    expect(await events()).toEqual([]);
  });

  it("tells a triage asked by mention and given up to use `triage again`", async () => {
    const p = start({ outbox: failing((_, key) => key.startsWith("triage:")) });
    await p.mention("Ev1", "1796549900.000001", "triage", "1796549700.000004");
    await expect.poll(async () => (await posts()).map((m) => m.text), { timeout: 15_000 }).toEqual([expect.stringContaining("`triage again`")]);
  });

  const second = { group_key: "g2", firing_started_at: 1796549784980630 };

  it("triages a burst once, and gives the other thread a short reply", async () => {
    const p = start({ burst: { windowSec: 5, quietSec: 1 } });
    await p.alert("Ev1", ALERT_TS);
    await p.alert("Ev2", "1796549785.000001", second);
    await expect.poll(async () => (await posts()).map((m) => m.thread_ts).sort(), { timeout: 15_000 }).toEqual([ALERT_TS, "1796549785.000001"]);
    await expect.poll(async () => (await posts()).filter((m) => m.text.includes("summary from full")).map((m) => m.thread_ts), { timeout: 15_000 }).toEqual([ALERT_TS]);
  });

  /** A burst led by a firing that never gathers it. */
  const otherLeads = (state: MemoryTriageState, alertKey: string) => state.joinBurst(alertKey, { firing: "other", channel: "C1", groupKey: "x", labels: {} }, 60_000);
  const BURST_KEY = "https://o2.example.com|default/a1";

  it("triages a burst member alone when its leader never gathers, after its event is done", async () => {
    const real = globalThis.setTimeout;
    // The member's fallback wait: the window and a minute.
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void, ms?: number) => real(f, ms === 67_000 ? 500 : ms)) as never);
    try {
      const state = new MemoryTriageState();
      await otherLeads(state, BURST_KEY);
      const p = start({ state, burst: { windowSec: 7, quietSec: 1 } });
      await p.alert("Ev1", ALERT_TS);
      await expect.poll(async () => (await posts()).map((m) => m.text), { timeout: 15_000 }).toEqual([expect.stringContaining("summary from full")]);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps a resumed leader on its own burst", async () => {
    const state = new MemoryTriageState();
    const burst = { windowSec: 1, quietSec: 0.2 };
    const a = start({ state, burst, mode: "hang" });
    await a.alert("Ev1", ALERT_TS);
    await expect.poll(async () => (await posts()).length).toBe(1);
    // The window passes, and another firing opens the alert's next burst.
    await sleep(1500);
    await otherLeads(state, BURST_KEY);
    await pods.pop()!.stop();
    start({ state, burst });
    await expect.poll(async () => (await posts()).map((m) => m.text), { timeout: 15_000 }).toEqual([expect.stringContaining("summary from full")]);
  });

  it("adds its counters into another worker's metrics, one series each", async () => {
    const p = start();
    await p.mention("Ev1", "1796549901.000001", "hello");
    await idle();
    const other = new InboxWorker({ db: p.db, inbox: new PgInbox(), holder: "other", log: pino({ level: "silent" }), concurrency: 1, settleMs: 0 });
    const count = () => other.render([p.durable.worker]).filter((l) => l.startsWith("moose_inbox_wait_seconds_count"));
    await expect.poll(count).toEqual(["moose_inbox_wait_seconds_count 1"]);
  });

  it("says triage is unavailable, once, when the database is down, and leaves a mention for Slack to resend", async () => {
    const u = new URL(url);
    u.port = "1";
    const p = pod({ url: u.href, name: "down" });
    // The fake Slack is in the database that is down: watch the direct post instead.
    const notices: { thread_ts?: string; text: string }[] = [];
    await expect(p.mention("Ev2", "1796549775.000002", "hello")).rejects.toThrow(/not stored/);
    expect(p.routed).toHaveLength(0);
    p.onPost((a) => notices.push(a));
    expect(await p.alert("Ev1", ALERT_TS)).toBe(true);
    expect(await p.alert("Ev3", ALERT_TS)).toBe(true);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ thread_ts: ALERT_TS, text: expect.stringContaining("temporarily unavailable") });
    await p.stop();
  });
});
