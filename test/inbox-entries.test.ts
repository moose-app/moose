import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { migrate } from "../src/db/migrate.js";
import { Dedupe } from "../src/entries/dedupe.js";
import { MemoryTriageState } from "../src/triage/state.js";
import { FAKE_SLACK_SQL, pod, type PodOptions } from "./fixtures/inbox-pod.js";

// Slack mentions and alerts through the inbox, sessions and reply outbox. Against a real PostgreSQL, as
// test/database.test.ts.
const admin = process.env.NEOTAGS_TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ALERT_TS = "1796549775.000001";

describe("inbox config", () => {
  const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", NEOTAGS_CONFIG: "f" };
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

  it("triages an alert with one reply, edited to the answer, with rating buttons and follow-ups", async () => {
    const p = start();
    await p.alert("Ev1", ALERT_TS);
    await idle();
    let all = await posts();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ thread_ts: ALERT_TS, metadata: { event_type: "neotags_triage" } });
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

  it("answers Slack over HTTP with 500 for a mention it could not store, 200 once stored", async () => {
    const u = new URL(url);
    u.port = "1";
    for (const [at, status] of [[u.href, 500], [url, 200]] as const) {
      const p = pod({ url: at, name: "http" });
      const receiver = (p.app as unknown as { receiver: { start(port: number): Promise<Server>; stop(): Promise<void> } }).receiver;
      const server = await receiver.start(0);
      const body = JSON.stringify({ type: "event_callback", team_id: "T1", event_id: `Ev${status}`, event: { type: "app_mention", user: "U7", channel: "C1", ts: "1796549775.000003", text: "<@UBOT1> hi" } });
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
