import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { toToolDeclaration } from "@earendil-works/pi-ai";
import pg from "pg";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryArtifactStore } from "../src/artifacts/index.js";
import { loadConfig } from "../src/config/index.js";
import { Database } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { inboxRun, Interrupted, type InboxRun } from "../src/inbox/context.js";
import type { RunHandle, SubmitOptions, SubmitResult } from "../src/runs/manager.js";
import { submitOutputTool } from "../src/runs/output.js";
import type { Investigator } from "../src/investigate/access.js";
import type { RunInput, RunObserver, RunResult } from "../src/runs/types.js";
import { attach } from "../src/sessions/attach.js";
import { cause, inFlow, type Cause } from "../src/sessions/cause.js";
import { SessionLog, type RunsMode } from "../src/sessions/log.js";
import { PgSessions } from "../src/sessions/pg.js";
import { Places } from "../src/sessions/places.js";
import type { AlertEvent } from "../src/triage/event.js";
import { firingKey } from "../src/triage/event.js";
import { related } from "../src/triage/group.js";
import { primaryClaim, PgIncidents, type Incidents } from "../src/triage/incidents.js";
import type { TriageOutput } from "../src/triage/output.js";
import type { Rendered } from "../src/triage/render.js";
import { MERGE_COMMAND, recordKey, SPLIT_COMMAND, TriageService, type TriageSlack } from "../src/triage/service.js";
import type { SlackMessageLike } from "../src/triage/slack.js";
import { MemoryTriageState } from "../src/triage/state.js";

const T0 = 1_796_549_000_000_000;
let n = 0;
const event = (name: string, labels: Record<string, string>, at = 0, over: Partial<AlertEvent> = {}): AlertEvent => ({
  identity: "o2",
  channel: "C1",
  ts: `1796549000.${String(++n).padStart(6, "0")}`,
  org: "default",
  alertId: `id-${name}`,
  alertName: name,
  groupKey: Object.values(labels).join(",") || name,
  groupLabels: labels,
  firingStartedAt: T0 + at * 1_000_000,
  status: "firing",
  priority: 3,
  refireCount: 0,
  baseUrl: "https://o2.example.com",
  edited: false,
  ...over,
});

describe("related", () => {
  const g = { windowSec: 900, parents: [] };
  const a = event("A", { cluster: "c1", namespace: "x" });

  it("needs one platform, one org, onsets within the window and a shared identity", () => {
    expect(related(a, event("B", { cluster: "c1" }), g)).toBe(true);
    expect(related(a, event("B", { cluster: "c1" }, 901), g)).toBe(false);
    expect(related(a, event("B", { cluster: "c1" }, 0, { org: "other" }), g)).toBe(false);
    expect(related(a, event("B", { cluster: "c2" }), g)).toBe(false);
    expect(related(a, event("B", { pod: "p" }), g)).toBe(false);
    expect(related(event("A", {}), event("B", {}), g)).toBe(false);
    expect(related(a, event("B", { cluster: "c1" }, 0, { identity: "text" }), g)).toBe(false);
    expect(related(a, event("B", { cluster: "c1" }, 0, { channel: "C2" }), g)).toBe(false);
  });

  it("does not take one host name in two clusters or datacentres for one host", () => {
    for (const where of ["cluster", "dc"]) {
      expect(related(event("A", { node: "n1", [where]: "x" }), event("B", { node: "n1", [where]: "y" }), g)).toBe(false);
      expect(related(event("A", { node: "n1", [where]: "x" }), event("B", { node: "n1" }), g)).toBe(true);
    }
  });

  it("keeps a service or namespace out of a cluster incident whose primary names none", () => {
    const wide = event("Capacity", { cluster: "c1" });
    expect(related(wide, event("B", { cluster: "c1", service: "payment-api" }), g)).toBe(false);
    expect(related(wide, event("B", { cluster: "c1", namespace: "pay" }), g)).toBe(false);
  });

  it("does not merge a shared cluster whose services or namespaces differ, and asks the catalog for the service", () => {
    expect(related(a, event("B", { cluster: "c1", namespace: "y" }), g)).toBe(false);
    const service = (e: AlertEvent) => ({ A: "one", B: "two" })[e.alertName];
    expect(related(a, event("B", { cluster: "c1" }), g, service)).toBe(false);
  });

  // The acceptance replay: code's incidents against a person's labels. MOOSE_INCIDENT_REPLAY replays another file.
  it("groups a replay as it is labelled", () => {
    const replay = JSON.parse(readFileSync(process.env.MOOSE_INCIDENT_REPLAY ?? new URL("fixtures/incident-replay.json", import.meta.url), "utf8")) as {
      parents: { parent: string; children: string[]; on: string }[];
      alerts: { at: number; name: string; incident: string; labels: Record<string, string> }[];
    };
    const primaries: { event: AlertEvent; incident: string }[] = [];
    const placed = replay.alerts.map((x) => {
      const e = event(x.name, x.labels, x.at);
      let p = primaries.find((q) => related(q.event, e, { windowSec: 900, parents: replay.parents }));
      if (!p) primaries.push((p = { event: e, incident: x.incident }));
      return { labelled: x.incident, got: primaries.indexOf(p) };
    });
    const pairs = placed.flatMap((a, i) => placed.slice(i + 1).map((b) => ({ should: a.labelled === b.labelled, did: a.got === b.got })));
    const falseMerges = pairs.filter((p) => p.did && !p.should).length;
    const missed = pairs.filter((p) => p.should && !p.did).length;
    expect({ falseMerges, missed, incidents: primaries.length }).toEqual({ falseMerges: 0, missed: 0, incidents: new Set(placed.map((p) => p.labelled)).size });
  });
});

it("reads split and merge commands, and nothing longer", () => {
  expect(SPLIT_COMMAND.test(" split ")).toBe(true);
  expect(SPLIT_COMMAND.test("split the difference for me")).toBe(false);
  expect(MERGE_COMMAND.exec("merge <https://x.slack.com/archives/C123/p1796549000000100>")?.slice(1, 4)).toEqual(["C123", "1796549000", "000100"]);
  expect(MERGE_COMMAND.test("merge the PR")).toBe(false);
});

// Against a real PostgreSQL, as test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const cfgYaml = (grouping: string, burst: string) => `
mcp: { servers: [ { name: o2, url: http://o2.test/mcp, allowTools: [SearchSQL] } ] }
skillPacks: { packs: [p] }
o2Gateway: { enabled: true }
agent: { entries: { triage: [p] } }
database: { urlFromEnv: DATABASE_URL }
triage:
  enabled: true
  channels: [C1]
  platforms: [ { baseUrl: https://o2.example.com, orgs: { default: o2 } } ]
  burst: ${burst}
  grouping: ${grouping}
`;
const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", O2_AGENT_API_KEY: "k", MOOSE_CONFIG: "f", DATABASE_URL: "postgres://x" };
const config = (grouping = "{ enabled: true }", burst = "{ quietSec: 0 }") => loadConfig(env, () => cfgYaml(grouping, burst));

const out: TriageOutput = { verdict: "real", confidence: "high", urgency: "watch", state: "s", summary: "[E1]", problem: "p", cause: "c", impact: "i", actions: [], evidence: [], revision: "kept" };

function fakeRuns(fail: (input: RunInput) => boolean = () => false) {
  const inputs: RunInput[] = [];
  return {
    inputs,
    submit(input: RunInput, observer: RunObserver = {}): SubmitResult {
      inputs.push(input);
      input.annotateTool?.({ id: "q", name: "o2__SearchSQL", args: {}, isError: false });
      observer.toolEnd?.({ id: "q", name: "o2__SearchSQL", isError: false, output: "1 row" });
      const failed = fail(input);
      const result: RunResult = {
        id: `r${inputs.length}`,
        sessionId: input.sessionId,
        state: failed ? "failed" : "done",
        answer: "",
        ...(!failed && { output: out }),
        steps: 1,
        toolCalls: 1,
        usage: { inputTokens: 1, outputTokens: 1 },
        durationMs: 1000,
      };
      return { ok: true, run: { id: result.id, sessionId: input.sessionId, state: "done", result: Promise.resolve(result) } as unknown as RunHandle };
    },
  };
}

const BOT = "UBOT1";
/** Handles an inbox event: `work` and what it leaves in the background. */
async function handled(at: Cause, work: () => Promise<unknown>, write: InboxRun["write"], more: Partial<InboxRun> = {}) {
  const run: InboxRun = { owner: "Ev1", team: "T1", signal: new AbortController().signal, write, replies: 0, pending: new Set(), ...more };
  await cause.run(at, () => inboxRun.run(run, work));
  return { run, done: async () => void (await Promise.allSettled([...run.pending])) };
}
const eventOf = (key: string, keys: string[] = []): Cause => ({ keys, at: new Date().toISOString(), event: { id: randomUUID(), key } });
const ctx = (i: RunInput) => i.context as { alert: { name: string }; groups?: unknown[]; incident?: unknown[]; previous_conclusion?: unknown };
/** Holds run number `n` (from 1) until released. */
function hold(runs: ReturnType<typeof fakeRuns>, n: number) {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const submit = runs.submit.bind(runs);
  runs.submit = (input, observer) => {
    const r = submit(input, observer);
    if (r.ok && runs.inputs.length === n) {
      const result = r.run.result;
      (r.run as { result: Promise<RunResult> }).result = held.then(() => result);
    }
    return r;
  };
  return () => release();
}

/** One read of an incident fails, by id or by firing: the next, after `skip` good ones. */
function failNextRead(incidents: PgIncidents, skip = 0) {
  let left = skip;
  let down = true;
  for (const name of ["get", "find"] as const) {
    const read = incidents[name].bind(incidents);
    incidents[name] = (key) => (down && left-- <= 0 ? ((down = false), Promise.reject(new Error("down"))) : read(key));
  }
}

function fakeSlack() {
  const posts: (Omit<SlackMessageLike, "blocks"> & { channel: string; blocks: unknown[] })[] = [];
  const notices: string[] = [];
  const slack: TriageSlack = {
    async reply(channel, threadTs, m: Rendered, metadata) {
      const ts = `1796550000.${String(posts.length).padStart(6, "0")}`;
      posts.push({ channel, ts, thread_ts: threadTs, user: BOT, text: m.text, blocks: m.blocks, metadata });
      return ts;
    },
    async update(channel, ts, m, metadata) {
      Object.assign(
        posts.find((p) => p.channel === channel && p.ts === ts)!,
        { text: m.text, blocks: m.blocks, ...(metadata && { metadata }) },
      );
    },
    async message() {
      return { text: "alert" };
    },
    async thread(channel, ts) {
      return [{ ts }, ...posts.filter((p) => p.channel === channel && p.thread_ts === ts)] as SlackMessageLike[];
    },
    async replies() {
      return [];
    },
    async permalink(channel, ts) {
      return `https://x.slack.com/archives/${channel}/p${ts.replace(".", "")}`;
    },
    async notice(_c, _t, _u, text) {
      notices.push(text);
    },
  };
  /** The bot's replies in an alert's thread. */
  const thread = (e: AlertEvent) => posts.filter((p) => p.thread_ts === e.ts).map((p) => `${p.text}\n${JSON.stringify(p.blocks)}`);
  return { slack, posts, notices, thread };
}
const buttons = (s: string) => [...s.matchAll(/"value":"([0-9a-f-]{36})"/g)].map((m) => m[1]!);

describe.skipIf(!admin)("incidents on PostgreSQL", () => {
  const name = `inc_${randomBytes(6).toString("hex")}`;
  const url = () => Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
  let db: Database;

  async function sql(at: string, text: string) {
    const c = new pg.Client({ connectionString: at });
    await c.connect();
    try {
      return await c.query(text);
    } finally {
      await c.end();
    }
  }
  beforeAll(async () => {
    await sql(admin!, `CREATE DATABASE ${name}`);
    await migrate({ url: url(), log: quiet });
    db = new Database({ url: url(), poolSize: 8, queryTimeoutMs: 5000, log: quiet });
  });
  afterAll(async () => {
    await db?.close();
    await sql(admin!, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });
  beforeEach(() => sql(url(), "DELETE FROM alert_incidents"));

  function service(runs = fakeRuns(), cfg = config(), o: { state?: MemoryTriageState; incidents?: Incidents; store?: MemoryArtifactStore; sessionLog?: SessionLog; code?: Investigator } = {}) {
    const slack = fakeSlack();
    const state = o.state ?? new MemoryTriageState();
    const incidents = o.incidents ?? new PgIncidents(db, new PgSessions());
    const t = new TriageService({
      cfg,
      runs,
      slack: slack.slack,
      state,
      incidents,
      ...(o.store && { store: o.store }),
      ...(o.code && { code: o.code }),
      sessionLog: o.sessionLog,
      log: pino({ level: "silent" }),
    });
    const fire = async (e: AlertEvent) => {
      await t.onAlert(e);
      expect(await t.drain(5000)).toBe(true);
    };
    const command = async (e: AlertEvent, group: { op: "split" } | { op: "merge"; channel: string; threadTs: string }) => {
      await t.onCommand({ channel: "C1", threadTs: e.ts, ts: "1796560000.000000", user: "U1", again: false, botUserId: BOT, group });
      expect(await t.drain(5000)).toBe(true);
    };
    return { t, runs, ...slack, fire, command, state, incidents };
  }
  const incidents = async () => (await sql(url(), "SELECT count(*)::int AS n FROM alert_incidents")).rows[0].n as number;

  it("keeps the mark of a conclusion that read code when it is brought up to date, and gives its reasoning in full only where the code may be read", async () => {
    for (const may of [true, false]) {
      await sql(url(), "DELETE FROM alert_incidents");
      const runs = fakeRuns();
      const submit = runs.submit.bind(runs);
      // The full run reads code; the one that brings the conclusion up to date does not.
      runs.submit = (input, observer) => {
        const r = submit(input, observer);
        if (r.ok && input.phase === "full") {
          if (runs.inputs.length === 2) {
            input.annotateTool?.({ id: "c", name: "code_read", args: {}, isError: false });
            observer?.toolEnd?.({ id: "c", name: "code_read", isError: false, output: "x", data: { repos: ["payment-api"], label: "a.go:1 @ 1", url: "https://gitlab.example.com/a" } });
          }
          const result = r.run.result;
          (r.run as { result: Promise<RunResult> }).result = result.then((x) => ({
            ...x,
            output: { ...out, detail: "in full", summary: "[E2]", cause: "[E2]", evidence: [{ id: "E2", label: "l" }] },
          }));
        }
        return r;
      };
      const code: Investigator = { readable: () => may, open: async () => ({ tools: () => [], notes: ["NOTE ON CODE"], offline: false }) };
      const s = service(runs, config(), { code });
      const [a, b] = [event("NodeDown", { host: "h1" }), event("DiskFull", { host: "h1" }, 30)];
      await s.fire(a);
      await s.fire(b);
      const update = runs.inputs[2]!;
      expect(update.confidential).toBe(true);
      expect(update.notes).toContain("NOTE ON CODE");
      expect(ctx(update).previous_conclusion).toMatchObject({ verdict: "real", evidence: may ? [{ id: "E2", label: "a.go:1 @ 1" }] : [] });
      expect(JSON.stringify(ctx(update).previous_conclusion).includes("in full")).toBe(may);
      // It cites code alone, hidden from the update or not.
      expect((await s.state.memory(firingKey(a)))!.answer!.confidence).toBe("low");
      const memory = (await s.state.memory(firingKey(a)))!;
      expect(memory.code).toEqual(["payment-api"]);
      // Kept for a follow-up that may read it, under its number.
      expect(memory.evidence.map((x) => [x.id, x.tool])).toContainEqual(["E2", "code_read"]);
      expect(new Set(memory.evidence.map((x) => x.id)).size).toBe(memory.evidence.length);
      // The list of the incident's alerts is in the reply for other channels too.
      const { code: elsewhere, rendered } = (await s.state.snapshot(firingKey(a)))!;
      expect(JSON.stringify(rendered)).toContain("DiskFull");
      if (may) expect(JSON.stringify(elsewhere!.rendered)).toContain("DiskFull");
      expect(JSON.stringify(rendered)).not.toContain("Source code not read");
    }
  });

  it("asks for source code with the channels of every thread of every alert in the incident", async () => {
    const asked: string[][] = [];
    const code: Investigator = { readable: () => true, open: async (q) => (asked.push([...q.channels].sort()), undefined) };
    const s = service(fakeRuns(), config(), { code });
    const [a, b] = [event("NodeDown", { host: "h1" }), event("DiskFull", { host: "h1" }, 30)];
    await s.fire(a);
    await s.state.join(firingKey(b), { channel: "C2", ts: "1796549999.000001" });
    await s.fire(b);
    expect(asked).toEqual([["C1"], ["C1", "C2"]]);
  });

  it("answers a later alert of an incident in the first one's reply, and announces an urgent one there", async () => {
    const s = service();
    const [a, b] = [event("NodeDown", { host: "h1" }), event("DiskFull", { host: "h1" }, 30, { priority: 1 })];
    await s.fire(a);
    await s.fire(b);
    // The primary's one triage reply, updated, and one new message for the P1.
    expect(s.thread(a)).toHaveLength(2);
    expect(s.thread(a)[0]).toContain("Incident: 2 alerts in one triage");
    expect(s.thread(a)[0]).toContain("DiskFull");
    expect(s.thread(a)[1]).toContain("P1 alert joined this incident");
    expect(s.thread(b)).toHaveLength(1);
    expect(s.thread(b)[0]).toContain("Grouped with");
    // Two runs for the first alert, one to bring its conclusion up to date, none of the second's own.
    expect(s.runs.inputs.map((i) => i.phase)).toEqual(["first_look", "full", "full"]);
    expect(s.runs.inputs[2]!.context).toMatchObject({ incident: [{ name: "DiskFull" }], previous_conclusion: { verdict: "real" } });
    const { rows } = await sql(url(), "SELECT count(DISTINCT session_id)::int AS sessions, count(*)::int AS keys FROM session_keys WHERE key LIKE 'alert:default:default/id-%'");
    expect(rows[0]).toEqual({ sessions: 1, keys: 2 });
  });

  it("brings an incident's conclusion up to date on the chain of its most urgent alert's priority", async () => {
    const llm = `  chainByPriority: { "1": asked, "3": premium }
  requestedChain: asked
llm:
  baseUrl: http://gw.test/v1
  models:
    flash: { id: flash-model }
  chains:
    agent: [{ model: flash }]
    job: [{ model: flash }]
    gate: [{ model: flash }]
    summary: [{ model: flash }]
    premium: [{ model: flash }]
    asked: [{ model: flash }]
`;
    const s = service(
      fakeRuns(),
      loadConfig(env, () => cfgYaml("{ enabled: true }", "{ quietSec: 0 }") + llm),
    );
    await s.fire(event("NodeDown", { host: "h1" }));
    await s.fire(event("DiskFull", { host: "h1" }, 30, { priority: 1 }));
    expect(s.runs.inputs.map((i) => i.chain)).toEqual(["premium", "premium", "asked"]);
    expect(ctx(s.runs.inputs[2]!).previous_conclusion).toBeDefined();
  });

  it("runs the full run on the chain of a more urgent alert that joined during the first look", async () => {
    const llm = `  chainByPriority: { "1": premium }
llm:
  baseUrl: http://gw.test/v1
  models:
    flash: { id: flash-model }
  chains:
    agent: [{ model: flash }]
    job: [{ model: flash }]
    gate: [{ model: flash }]
    summary: [{ model: flash }]
    premium: [{ model: flash }]
`;
    const runs = fakeRuns();
    const release = hold(runs, 1);
    const s = service(
      runs,
      loadConfig(env, () => cfgYaml("{ enabled: true }", "{ quietSec: 0 }") + llm),
    );
    const b = event("DiskFull", { host: "h11" }, 30, { priority: 1 });
    await s.t.onAlert(event("NodeDown", { host: "h11" }));
    await expect.poll(() => runs.inputs.length).toBe(1);
    await s.t.onAlert(b);
    await expect.poll(() => s.thread(b)[0]).toContain("Grouped with");
    release();
    expect(await s.t.drain(5000)).toBe(true);
    expect(runs.inputs.map((i) => [i.phase, i.chain])).toEqual([
      ["first_look", undefined],
      ["full", "premium"],
    ]);
  });

  it("takes a firing's key from the session its inbox event made, and leaves that session's other keys", async () => {
    const s = service();
    const [a, b] = [event("A1", { host: "h8" }), event("B1", { host: "h8" }, 30)];
    const key = (e: AlertEvent) => `alert:default:default/${e.alertId}/${e.groupKey}/${e.firingStartedAt}`;
    const sessions = new PgSessions();
    for (const e of [a, b]) await db.transaction((tx) => attach(tx, sessions, [key(e), `slack:T:C1:${e.ts}`]));
    await s.fire(a);
    await s.fire(b);
    expect(s.thread(b)[0]).toContain("Grouped with");
    const at = (k: string) => db.transaction((tx) => sessions.find(tx, k));
    expect(await at(key(b))).toBe(await at(key(a)));
    expect(await at(`slack:T:C1:${b.ts}`)).not.toBe(await at(key(a)));
  });

  it("splits a member into a triage of its own, restores the primary's, and does not group that rule there again", async () => {
    const s = service();
    const [a, b] = [event("A2", { host: "h2" }), event("B2", { host: "h2" }, 30)];
    await s.fire(a);
    await s.fire(b);
    const [id] = buttons(s.thread(b)[0]!);
    expect(await s.t.onSplit(id!, "U1", { channel: "C1" })).toContain("Split out B2");
    expect(await s.t.drain(5000)).toBe(true);
    expect(s.thread(b)).toHaveLength(1);
    expect(s.thread(b)[0]).toContain("triage.rate.up");
    expect(s.thread(a)[0]).not.toContain("in one triage");
    expect(s.runs.inputs.filter((i) => i.phase === "full")).toHaveLength(4);
    expect(await incidents()).toBe(2);
    // A later firing of B's rule joins B's own incident, never A's again.
    const again = event("B2", { host: "h2" }, 120, { groupKey: "again" });
    await s.fire(again);
    expect(s.thread(again)[0]).toContain("B2>");
    expect(await s.t.onSplit(id!, "U1", { channel: "C1" })).toContain("isn't grouped");
  });

  it("answers a split without the secret in the alert's name", async () => {
    const s = service();
    const token = `ghp_${"a1B2".repeat(9)}`;
    const [a, b] = [event("A9", { host: "h9" }), event("B9", { host: "h9" }, 30, { alertName: `NodePoolCRUDLatencyBudgetFastBurn ${token}` })];
    await s.fire(a);
    await s.fire(b);
    const [id] = buttons(s.thread(b)[0]!);
    expect(await s.t.onSplit(id!, "U1", { channel: "C1" })).toContain("Split out NodePoolCRUDLatencyBudgetFastBurn [REDACTED]");
    expect(await s.t.drain(5000)).toBe(true);
  });

  it("reports a merge without the secret in the alert's name", async () => {
    const s = service();
    const token = `ghp_${"a1B2".repeat(9)}`;
    const [a, b] = [event("A8", { host: "h8" }, 0, { alertName: `NodePoolCRUDLatencyBudgetFastBurn ${token}` }), event("B8", { host: "h7" }, 30)];
    await s.fire(a);
    await s.fire(b);
    await s.command(b, { op: "merge", channel: "C1", threadTs: a.ts });
    expect(s.notices.at(-1)).toContain("Merged into the incident of NodePoolCRUDLatencyBudgetFastBurn [REDACTED]");
    expect(await s.t.drain(5000)).toBe(true);
  });

  it("merges two incidents and splits them by command", async () => {
    const s = service();
    const [a, b] = [event("A3", { host: "h3" }), event("B3", { host: "h4" }, 30)];
    await s.fire(a);
    await s.fire(b);
    await s.command(b, { op: "merge", channel: "C1", threadTs: a.ts });
    expect(s.notices.at(-1)).toContain("Merged into the incident of A3");
    expect(s.thread(b)[0]).toContain("Grouped with");
    expect(s.thread(a)[0]).toContain("in one triage");
    expect(await incidents()).toBe(1);
    await s.command(a, { op: "split" });
    expect(s.notices.at(-1)).toContain("This thread has the incident's triage");
    await s.command(b, { op: "split" });
    expect(s.thread(b)[0]).toContain("triage.rate.up");
    expect(await incidents()).toBe(2);
  });

  it("stops running again past maxUpdates, and still lists who joined", async () => {
    const s = service(fakeRuns(), config("{ enabled: true, maxUpdates: 0 }"));
    const a = event("A4", { host: "h5" });
    await s.fire(a);
    await s.fire(event("B4", { host: "h5" }, 30));
    expect(s.runs.inputs).toHaveLength(2);
    expect(s.thread(a)[0]).toContain("B4");
  });

  it("triages a member alone when the incident's triage got no answer", async () => {
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const runs = fakeRuns((i) => i.context !== undefined && (i.context as { alert: { name: string } }).alert.name === "A5");
    const submit = runs.submit.bind(runs);
    runs.submit = (input, observer) => {
      const r = submit(input, observer);
      if (r.ok && runs.inputs.length === 1) {
        const result = r.run.result;
        (r.run as { result: Promise<RunResult> }).result = held.then(() => result);
      }
      return r;
    };
    const s = service(runs);
    const [a, b] = [event("A5", { host: "h6" }), event("B5", { host: "h6" }, 30)];
    await s.t.onAlert(a);
    await expect.poll(() => runs.inputs.length).toBe(1);
    await s.t.onAlert(b);
    await expect.poll(() => s.thread(b)[0]).toContain("Grouped with");
    release();
    await expect.poll(() => s.thread(b)[0]).toContain("triage.rate.up");
    expect(await s.t.drain(5000)).toBe(true);
  });

  it("never groups a burst of several: each of its groups is in its runs", async () => {
    const s = service(fakeRuns(), config("{ enabled: true }", "{ quietSec: 0.2 }"));
    await s.fire(event("Lead", { host: "h9" }));
    const [x, y] = [event("Multi", { host: "h9" }, 30), event("Multi", { host: "h10" }, 30)];
    await s.t.onAlert(x);
    await s.t.onAlert(y);
    expect(await s.t.drain(5000)).toBe(true);
    expect(s.thread(x)[0]).not.toContain("Grouped with");
    expect(ctx(s.runs.inputs.at(-1)!).groups).toHaveLength(2);
  });

  it("updates a conclusion that only a first look reached", async () => {
    // The first alert's full run fails: its first look stays.
    const runs = fakeRuns((i) => i.phase === "full" && !ctx(i).previous_conclusion);
    const release = hold(runs, 1);
    const s = service(runs);
    const [a, b] = [event("A7", { host: "h11" }), event("B7", { host: "h11" }, 30)];
    await s.t.onAlert(a);
    await expect.poll(() => runs.inputs.length).toBe(1);
    await s.t.onAlert(b);
    await expect.poll(() => s.thread(b)[0]).toContain("Grouped with");
    release();
    expect(await s.t.drain(5000)).toBe(true);
    expect(runs.inputs.map((i) => i.phase)).toEqual(["first_look", "full", "full"]);
    expect(ctx(runs.inputs[2]!).incident).toHaveLength(1);
  });

  it("says what the conclusion doesn't cover when an update gets no answer, and tries again at the next change", async () => {
    let failing = true;
    const s = service(fakeRuns((i) => failing && !!ctx(i).previous_conclusion));
    const [a, b] = [event("A8", { host: "h12" }), event("B8", { host: "h12" }, 30)];
    await s.fire(a);
    await s.fire(b);
    expect(s.thread(a)[0]).toContain("not covered by the conclusion above");
    expect(s.runs.inputs).toHaveLength(3);
    failing = false;
    await s.fire(event("C8", { host: "h12" }, 60));
    expect(s.thread(a)[0]).not.toContain("not covered");
  });

  it("refuses a merge while an update is under way, so the update never overwrites it", async () => {
    const runs = fakeRuns();
    const release = hold(runs, 5);
    const s = service(runs);
    const [a, b] = [event("A9", { host: "h13" }), event("B9", { host: "h14" })];
    await s.fire(a);
    await s.fire(b);
    await s.t.onAlert(event("C9", { host: "h13" }, 30));
    await expect.poll(() => runs.inputs.length).toBe(5);
    await s.t.onCommand({ channel: "C1", threadTs: a.ts, ts: "1796560000.000000", user: "U1", again: false, botUserId: BOT, group: { op: "merge", channel: "C1", threadTs: b.ts } });
    expect(s.notices.at(-1)).toContain("being updated");
    expect(await incidents()).toBe(2);
    release();
    expect(await s.t.drain(5000)).toBe(true);
  });

  it("keeps a claim for its owner alone until that owner releases it", async () => {
    const store = new PgIncidents(db, new PgSessions());
    const e = event("Claim", { host: "h15" });
    const { member } = await store.join({ firing: "claim/1", alert: e }, () => false, 1);
    const id = member.incidentId;
    await store.release(id, primaryClaim("claim/1"));
    expect(await store.claim(id, "one", 60_000)).toBe(true);
    expect(await store.claim(id, "two", 60_000)).toBe(false);
    expect(await store.claim(id, "one", 60_000)).toBe(true);
    await store.release(id, "two");
    expect(await store.claim(id, "two", 60_000)).toBe(false);
    await store.release(id, "one");
    expect(await store.claim(id, "two", 60_000)).toBe(true);
  });

  it("looks again for an alert that joined while it was letting go of the claim", async () => {
    const s = service(fakeRuns(), config("{ enabled: true, maxUpdates: 0 }"));
    const [a, b, c] = [event("A10", { host: "h16" }), event("B10", { host: "h16" }, 30), event("C10", { host: "h16" }, 60)];
    await s.fire(a);
    const release = s.incidents.release.bind(s.incidents);
    let late = true;
    s.incidents.release = async (id, owner) => {
      if (late && !owner.startsWith("primary:")) {
        late = false;
        await s.t.onAlert(c);
        await expect.poll(() => s.thread(c)[0]).toContain("Grouped with");
        await new Promise((r) => setTimeout(r, 200));
      }
      return release(id, owner);
    };
    await s.t.onAlert(b);
    await expect.poll(() => s.thread(a)[0]).toContain("C10");
    expect(await s.t.drain(5000)).toBe(true);
  });

  it("adds an update to the triage's record instead of replacing it", async () => {
    const store = new MemoryArtifactStore();
    const s = service(fakeRuns(), config(), { store });
    const a = event("A11", { host: "h17" });
    await s.fire(a);
    await s.fire(event("B11", { host: "h17" }, 30));
    const record = JSON.parse((await store.get(`${recordKey(a)}/run.json`))!.body.toString()) as Record<string, unknown> & { phases: object };
    expect(record).toMatchObject({ threads: [expect.anything()], startedAt: expect.any(String), incident: [expect.any(String)], superseded: [expect.anything()] });
    expect(Object.keys(record.phases)).toEqual(["firstLook", "full"]);
  });

  it("keeps a member grouped when the incident can't be read after the join", async () => {
    const incidents = new PgIncidents(db, new PgSessions());
    const s = service(fakeRuns(), config(), { incidents });
    const [a, b] = [event("A12", { host: "h18" }), event("B12", { host: "h18" }, 30)];
    await s.fire(a);
    failNextRead(incidents);
    await s.t.onAlert(b);
    await s.t.drain(5000);
    expect(s.thread(b)[0]).toContain("Grouped with");
    expect(s.runs.inputs.filter((i) => ctx(i).alert.name === "B12")).toEqual([]);
  });

  it("still brings the conclusion up to date when the incident couldn't be read for the full run", async () => {
    const runs = fakeRuns();
    const release = hold(runs, 1);
    const incidents = new PgIncidents(db, new PgSessions());
    const s = service(runs, config(), { incidents });
    const [a, b] = [event("A15", { host: "h22" }), event("B15", { host: "h22" }, 30)];
    await s.t.onAlert(a);
    await expect.poll(() => runs.inputs.length).toBe(1);
    await s.t.onAlert(b);
    await expect.poll(() => s.thread(b)[0]).toContain("Grouped with");
    await new Promise((r) => setTimeout(r, 200));
    // The first look's list reads it; the read after that is the full run's.
    failNextRead(incidents, 1);
    release();
    expect(await s.t.drain(5000)).toBe(true);
    expect(runs.inputs.filter((i) => ctx(i).previous_conclusion)).toHaveLength(1);
  });

  it("keeps a rule split from an incident apart from the one that takes it over", async () => {
    const s = service();
    const [a, b, c] = [event("A13", { host: "h19" }), event("B13", { host: "h19" }, 30), event("C13", { host: "h20" })];
    await s.fire(a);
    await s.fire(b);
    await s.fire(c);
    await s.command(b, { op: "split" });
    await s.command(a, { op: "merge", channel: "C1", threadTs: c.ts });
    const again = event("B13", { host: "h20" }, 60);
    await s.fire(again);
    expect(s.thread(again)[0]).not.toContain("Grouped with C13");
  });

  it("splits after a restart lost the replies' state, and refuses only an incident past a day", async () => {
    const s = service();
    const [a, b, c] = [event("A14", { host: "h21" }), event("B14", { host: "h21" }, 30), event("C14", { host: "h21" }, 40)];
    for (const e of [a, b, c]) await s.fire(e);
    const later = service(fakeRuns(), config(), { incidents: s.incidents });
    expect(await later.t.onSplit(buttons(s.thread(b)[0]!)[0]!, "U1", { channel: "C1" })).toContain("state was lost");
    expect(await later.t.drain(5000)).toBe(true);
    expect(later.thread(b)[0]).toContain("triage.rate.up");
    await sql(url(), "UPDATE alert_incidents SET created_at = now() - interval '25 hours'");
    expect(await later.t.onSplit(buttons(s.thread(c)[0]!)[0]!, "U1", { channel: "C1" })).toContain("too old to split");
  });

  describe("with the session log", () => {
    const silent = pino({ level: "silent" });
    const key = (e: AlertEvent) => `alert:default:default/${e.alertId}/${e.groupKey}/${e.firingStartedAt}`;
    const logged = (runs = fakeRuns(), mode: RunsMode = "off", cfg = config()) => {
      const slack = { channel: async (id: string) => ({ id, name: id, kind: "public" as const }), botWorkspace: async () => ({ teamId: "T1" }) };
      const sessionLog = new SessionLog({ db, places: new Places({ slack: () => slack, log: silent }), log: silent, runs: mode, key: "k".repeat(32) });
      const s = service(runs, cfg, { sessionLog });
      /** An alert whose inbox event made its session. */
      const arrive = async (e: AlertEvent) => {
        await db.transaction((tx) => attach(tx, new PgSessions(), [key(e), `slack:T1:C1:${e.ts}`]));
        await s.t.onAlert(e);
      };
      const erase = (e: AlertEvent) =>
        db.transaction(async (tx) => sessionLog.erase(tx, { sessionId: (await new PgSessions().find(tx, key(e)))!, actor: "slack:U1", may: () => true, mayStop: () => true, event: `delete-${e.ts}` }));
      return { ...s, arrive, erase, drain: async () => expect(await s.t.drain(5000)).toBe(true) };
    };

    it("starts nothing from an incident whose content was deleted: a later alert leads its own, a split one leaves it as it is", async () => {
      const s = logged();
      const [a, b, c] = [event("A40", { host: "h40" }), event("B40", { host: "h40" }, 30), event("C40", { host: "h40" }, 60)];
      await s.arrive(a);
      await s.drain();
      await s.arrive(b);
      await s.drain();
      expect(s.thread(b)[0]).toContain("Grouped with");
      expect(await s.erase(a)).toEqual({ entries: 3 });
      const before = s.runs.inputs.length;
      await s.arrive(c);
      await s.drain();
      expect(s.thread(c)[0]).toContain("triage.rate.up");
      expect(s.runs.inputs.slice(before).map((i) => [ctx(i).alert.name, i.phase])).toEqual([
        ["C40", "first_look"],
        ["C40", "full"],
      ]);
      await s.command(c, { op: "merge", channel: "C1", threadTs: a.ts });
      expect(s.notices.at(-1)).toContain("stored content was deleted");
      await s.command(b, { op: "split" });
      expect(s.thread(b)[0]).toContain("triage.rate.up");
      expect(s.runs.inputs.slice(before + 2).map((i) => ctx(i).alert.name)).toEqual(["B40", "B40"]);
      // Both runs count from the command, under both of the alert's keys: a deletion after it reaches either.
      const { rows } = await sql(url(), `SELECT DISTINCT asked_at, keys FROM runs WHERE '${key(b)}' = ANY(keys)`);
      expect(rows).toEqual([{ asked_at: expect.any(Date), keys: [`slack:T1:C1:${b.ts}`, key(b)] }]);
      expect(rows[0].asked_at.getTime()).toBeGreaterThan(Number(b.ts) * 1000 + 60_000);
    });

    it("triages an alert on its own that joined before its incident's flow was stopped", async () => {
      const s = logged(fakeRuns(), "off", config("{ enabled: true }", "{ quietSec: 0.4 }"));
      const [a, b] = [event("A42", { host: "h42" }), event("B42", { host: "h42" }, 30)];
      const flowId = randomUUID();
      await inFlow({ flowId }, () => s.arrive(a));
      await s.drain();
      const before = s.runs.inputs.length;
      await inFlow({ flowId: randomUUID() }, () => s.arrive(b));
      await expect.poll(() => s.thread(b)[0]).toContain("Grouped with");
      // While the update waits for more alerts.
      await sql(url(), `INSERT INTO run_stops (flow_id, event, session_id, stopped_by) VALUES ('${flowId}', 'e', gen_random_uuid(), 'slack:U1')`);
      await s.drain();
      expect(s.runs.inputs.slice(before).map((i) => [ctx(i).alert.name, i.phase])).toEqual([
        ["B42", "first_look"],
        ["B42", "full"],
      ]);
      expect(s.thread(b)[0]).toContain("triage.rate.up");
    });

    it("lets no alert join an incident whose flow a person stopped: it is triaged on its own", async () => {
      const s = logged();
      const [a, b] = [event("A41", { host: "h41" }), event("B41", { host: "h41" }, 30)];
      const flowId = randomUUID();
      await inFlow({ flowId }, () => s.arrive(a));
      await s.drain();
      await sql(url(), `INSERT INTO run_stops (flow_id, event, session_id, stopped_by) VALUES ('${flowId}', 'e', gen_random_uuid(), 'slack:U1')`);
      const before = s.runs.inputs.length;
      await inFlow({ flowId: randomUUID() }, () => s.arrive(b));
      await s.drain();
      expect(s.thread(b)[0]).toContain("triage.rate.up");
      expect(s.runs.inputs.slice(before).map((i) => [ctx(i).alert.name, i.phase])).toEqual([
        ["B41", "first_look"],
        ["B41", "full"],
      ]);
      await s.command(b, { op: "merge", channel: "C1", threadTs: a.ts });
      expect(s.notices.at(-1)).toContain("triage was cancelled");
    });

    /** Runs that store a first message, as real ones do. `ends` may hold a run, or end it as its Pod stops. */
    const stored = (ends: (input: RunInput) => Promise<"interrupted" | undefined>) => {
      const runs = fakeRuns();
      const submit = runs.submit.bind(runs);
      /** Those that went on. */
      const went: string[] = [];
      runs.submit = (input, observer, o?: SubmitOptions) => {
        const r = submit(input, observer);
        if (!r.ok || !o?.journal) return r;
        const { journal } = o;
        if (journal.before) went.push(input.phase!);
        const toolsAdded = input.outputSchema ? [toToolDeclaration(submitOutputTool(input.outputSchema, () => {}))] : [];
        const result = (async (): Promise<RunResult> => {
          if (!journal.before)
            await journal.add(
              { message: { role: "user", content: "q", timestamp: 0 }, turn: 1 },
              { activeMs: 1, begin: { system: { role: "system", content: "s", timestamp: 0, toolsAdded }, versions: {} } },
            );
          return (await ends(input)) ? { ...(await r.run.result), state: "cancelled", errorType: "interrupted" } : r.run.result;
        })();
        return { ok: true, run: { ...r.run, result } as RunHandle };
      };
      return { runs, went };
    };

    it.each(["cut", "ended"])("triages an alert that joined before the full run was %s with its Pod, once it is handled again", async (how) => {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let lost = false;
      const { runs, went } = stored(async (input) => {
        if (input.phase !== "full" || lost) return undefined;
        await held;
        return how === "cut" ? ((lost = true), "interrupted") : undefined;
      });
      const s = logged(runs, "resume");
      const remember = s.state.remember.bind(s.state);
      const [a, b] = [event("A42", { host: "h42" }), event("B42", { host: "h42" }, 30)];
      const at = eventOf(`Ev-${how}`, [key(a), `slack:T1:C1:${a.ts}`]);
      const first = await handled(
        at,
        () => s.arrive(a),
        (fn) => db.transaction(fn),
      );
      // Lost between the run's end and the reply.
      s.state.remember = async (...x) => {
        if (how === "cut" || lost) return remember(...x);
        lost = true;
        throw (first.run.failed = new Interrupted("the Pod is lost"));
      };
      await expect.poll(() => runs.inputs.length).toBe(2);
      await s.arrive(b);
      await expect.poll(() => s.thread(b)[0]).toContain("Grouped with");
      release();
      await first.done();
      expect(first.run.failed).toBeInstanceOf(Interrupted);
      await (
        await handled(
          at,
          () => s.arrive(a),
          (fn) => db.transaction(fn),
        )
      ).done();
      await s.drain();
      expect(went).toEqual(how === "cut" ? ["full"] : []);
      // The full run knew nothing of the second alert, so an update sees to it.
      expect(ctx(runs.inputs.at(-1)!)).toMatchObject({ incident: [{ name: "B42" }], previous_conclusion: { verdict: "real" } });
      expect(runs.inputs.filter((i) => ctx(i).previous_conclusion)).toHaveLength(1);
      expect(runs.inputs.filter((i) => i.phase === "first_look")).toHaveLength(1);
    });

    it("begins the full run anew when a triage that is handled again leads other groups than before", async () => {
      let lost = false;
      const { runs, went } = stored(async (input) => (input.phase === "full" && !lost ? ((lost = true), "interrupted") : undefined));
      const cfg = config("{ enabled: false }", "{ quietSec: 0.3, windowSec: 5 }");
      const a = event("A43", { host: "h43" });
      const at = eventOf("Ev-groups", [key(a), `slack:T1:C1:${a.ts}`]);
      const one = logged(runs, "resume", cfg);
      const first = await handled(
        at,
        () => one.arrive(a),
        (fn) => db.transaction(fn),
      );
      await one.arrive(event("A43", { host: "h46" }, 3));
      await first.done();
      expect(first.run.failed).toBeInstanceOf(Interrupted);
      // Without Redis the next Pod has no burst of it: another group of the alert joins the one it opens.
      const two = logged(runs, "resume", cfg);
      const again = await handled(
        at,
        () => two.arrive(a),
        (fn) => db.transaction(fn),
      );
      await two.arrive(event("A43", { host: "h44" }, 5));
      await again.done();
      await two.drain();
      expect(went).toEqual([]);
      expect(runs.inputs.map((i) => [i.phase, ctx(i).groups?.length])).toEqual([
        ["first_look", 2],
        ["full", 2],
        ["full", 2],
      ]);
      expect(runs.inputs[1]!.notes!.join()).not.toContain("The first look saw");
      expect(runs.inputs[2]!.notes!.join()).toContain("The first look saw 1 of these groups");
    });

    it("asks a follow-up anew when its thread has another triage by the time it is handled again", async () => {
      let lost = false;
      const { runs, went } = stored(async (input) => (input.phase === "followup" && !lost ? ((lost = true), "interrupted") : undefined));
      const s = logged(runs, "resume");
      const a = event("A44", { host: "h45" });
      await s.arrive(a);
      await s.drain();
      const at = eventOf("Ev-why", [`slack:T1:C1:${a.ts}`]);
      const ask = async () => {
        const h = await handled(
          at,
          () => s.t.onFollowUp({ channel: "C1", threadTs: a.ts, ts: "1796560000.000001", user: "U1", text: "why?", botUserId: BOT }),
          (fn) => db.transaction(fn),
        );
        await h.done();
        return h.run;
      };
      expect((await ask()).failed).toBeInstanceOf(Interrupted);
      await s.t.onCommand({ channel: "C1", threadTs: a.ts, ts: "1796560000.000002", user: "U1", again: true, botUserId: BOT });
      await s.drain();
      expect((await ask()).failed).toBeUndefined();
      expect(went).toEqual([]);
      expect(runs.inputs.filter((i) => i.phase === "followup")).toHaveLength(2);
    });

    it('does not leave a follow-up at "looking into it" when its thread\'s new triage goes on by the time it is handled again', async () => {
      let lost = false;
      const { runs } = stored(async (input) => (input.phase === "followup" && !lost ? ((lost = true), "interrupted") : undefined));
      const s = logged(runs, "resume");
      const a = event("A45", { host: "h47" });
      await s.arrive(a);
      await s.drain();
      const at = eventOf("Ev-wait", [`slack:T1:C1:${a.ts}`]);
      const ask = async () =>
        (
          await handled(
            at,
            () => s.t.onFollowUp({ channel: "C1", threadTs: a.ts, ts: "1796560000.000001", user: "U1", text: "why?", botUserId: BOT }),
            (fn) => db.transaction(fn),
          )
        ).done();
      await ask();
      expect(s.thread(a)[1]).toMatch(/looking into/i);
      const release = hold(runs, runs.inputs.length + 1);
      await s.t.onCommand({ channel: "C1", threadTs: a.ts, ts: "1796560000.000002", user: "U1", again: true, botUserId: BOT });
      await expect.poll(() => s.thread(a)).toHaveLength(3);
      await ask();
      expect(s.thread(a)[1]).toContain("still triaging");
      expect(s.notices).toEqual([]);
      release();
      await s.drain();
    });

    it("stops the triage of an incident whose content is deleted, and says so in each of its alerts' threads", async () => {
      const runs = fakeRuns();
      const release = hold(runs, 1);
      const s = logged(runs);
      const [a, b] = [event("A41", { host: "h41" }), event("B41", { host: "h41" }, 30)];
      await s.arrive(a);
      await expect.poll(() => runs.inputs.length).toBe(1);
      await s.arrive(b);
      await expect.poll(() => s.thread(b)[0]).toContain("Grouped with");
      await s.erase(a);
      release();
      await s.drain();
      for (const e of [a, b]) {
        expect(s.thread(e)).toHaveLength(1);
        expect(s.thread(e)[0]).toContain("The triage was stopped");
      }
      expect(runs.inputs).toHaveLength(1);
    });
  });

  it.each(["refused", "interrupted"])("ends the triage of a split alert with its first look when the full run is %s as the Pod stops: its command does not start it again", async (how) => {
    const runs = fakeRuns();
    const submit = runs.submit.bind(runs);
    const s = service(runs);
    const [a, b] = [event("A25", { host: `h34${how}` }), event("B25", { host: `h34${how}` }, 30)];
    await s.fire(a);
    await s.fire(b);
    runs.submit = (input, observer) => {
      if (input.phase === "full" && how === "refused") return { ok: false, code: "shutting_down", message: "restarting" };
      const r = submit(input, observer);
      if (r.ok && input.phase === "full") Object.assign(r.run, { result: r.run.result.then(({ output: _output, ...x }) => ({ ...x, state: "cancelled", errorType: "interrupted" })) });
      return r;
    };
    const command = { channel: "C1", threadTs: b.ts, ts: "1796560000.000000", user: "U1", again: false, botUserId: BOT, group: { op: "split" as const } };
    const h = await handled(
      eventOf(`Ev-split-${how}`),
      () => s.t.onCommand(command),
      (fn) => db.transaction(fn),
    );
    await h.done();
    expect(await s.t.drain(5000)).toBe(true);
    expect(h.run.failed).toBeUndefined();
    expect(s.thread(b)[0]).toContain("triage.rate.up");
  });

  it("keeps the incident of a triage that is interrupted, for when its event is handled again", async () => {
    const runs = fakeRuns();
    const release = hold(runs, 1);
    const submit = runs.submit.bind(runs);
    runs.submit = (input, observer) => {
      const r = submit(input, observer);
      if (r.ok && runs.inputs.length === 1) Object.assign(r.run, { result: r.run.result.then((x) => ({ ...x, state: "cancelled", errorType: "interrupted" })) });
      return r;
    };
    const s = service(runs);
    const [a, b] = [event("A24", { host: "h33" }), event("B24", { host: "h33" }, 30)];
    const at = eventOf("Ev1");
    const handle = () =>
      handled(
        at,
        () => s.t.onAlert(a),
        (fn) => db.transaction(fn),
      );
    const first = await handle();
    await expect.poll(() => runs.inputs.length).toBe(1);
    await s.t.onAlert(b);
    await expect.poll(() => s.thread(b)[0]).toContain("Grouped with");
    release();
    await first.done();
    expect(first.run.failed).toBeInstanceOf(Interrupted);
    expect(runs.inputs).toHaveLength(1);
    // Another Pod looks for what a lost one left.
    expect(await s.incidents.stranded()).toEqual({ disband: [], refresh: [] });
    const again = await handle();
    await again.done();
    expect(await s.t.drain(5000)).toBe(true);
    expect(again.run.failed).toBeUndefined();
    expect(runs.inputs.map((i) => [ctx(i).alert.name, i.phase])).toEqual([
      ["A24", "first_look"],
      ["A24", "first_look"],
      ["A24", "full"],
    ]);
    expect(s.thread(a)).toHaveLength(1);
    expect(s.thread(a)[0]).toContain("B24");
  });

  it("does not join an incident whose reply a restart lost, and joins a newer one", async () => {
    const s = service();
    await s.fire(event("A22", { host: "h31" }));
    const later = service(fakeRuns(), config(), { incidents: s.incidents });
    const [b, c] = [event("B22", { host: "h31" }, 30), event("C22", { host: "h31" }, 60)];
    await later.fire(b);
    expect(later.thread(b)[0]).toContain("triage.rate.up");
    await later.fire(c);
    expect(later.thread(c)[0]).toContain("Grouped with");
    expect(later.thread(b)[0]).toContain("C22");
  });

  it("stops giving alerts to a dead primary's incident and triages its members alone", async () => {
    const runs = fakeRuns();
    const release = hold(runs, 1);
    const s = service(runs);
    const [a, b, c] = [event("A16", { host: "h23" }), event("B16", { host: "h23" }, 30), event("C16", { host: "h23" }, 60)];
    await s.t.onAlert(a);
    await expect.poll(() => runs.inputs.length).toBe(1);
    await s.t.onAlert(b);
    await expect.poll(() => s.thread(b)[0]).toContain("Grouped with");
    // A live primary keeps its members.
    await s.t.sweep();
    expect(await incidents()).toBe(1);
    // As if its Pod had died.
    await sql(url(), "UPDATE alert_incidents SET claimed_until = now() - interval '1 second'");
    await s.t.onAlert(c);
    await expect.poll(() => s.thread(c)[0]).toContain("triage.rate.up");
    expect(s.thread(c)[0]).not.toContain("Grouped with");
    await s.t.sweep();
    await expect.poll(() => s.thread(b)[0]).toContain("triage.rate.up");
    release();
    expect(await s.t.drain(5000)).toBe(true);
  });

  it("finishes the edit of an editor that died", async () => {
    let failing = true;
    const s = service(fakeRuns((i) => failing && !!ctx(i).previous_conclusion));
    const a = event("A20", { host: "h29" });
    await s.fire(a);
    await s.fire(event("B20", { host: "h29" }, 30));
    failing = false;
    // Past a day, left alone.
    await sql(url(), "UPDATE alert_incidents SET claimed_by = 'gone', claimed_until = now() - interval '1 second', created_at = now() - interval '25 hours'");
    // drain() stopped this service's own sweeper: another Pod's, sharing its state.
    const other = service(s.runs, config(), { state: s.state as MemoryTriageState, incidents: s.incidents });
    await other.t.sweep();
    expect(s.runs.inputs).toHaveLength(3);
    await sql(url(), "UPDATE alert_incidents SET created_at = now()");
    await other.t.sweep();
    expect(s.runs.inputs).toHaveLength(4);
  });

  it("leaves a triage cut short by shutdown to another Pod, which triages the members", async () => {
    const runs = fakeRuns((i) => ctx(i).alert.name === "A21");
    const release = hold(runs, 1);
    const s = service(runs);
    const [a, b] = [event("A21", { host: "h30" }), event("B21", { host: "h30" }, 30)];
    await s.t.onAlert(a);
    await expect.poll(() => runs.inputs.length).toBe(1);
    await s.t.onAlert(b);
    await expect.poll(() => s.thread(b)[0]).toContain("Grouped with");
    const drained = s.t.drain(5000);
    release();
    expect(await drained).toBe(true);
    expect(s.thread(b)[0]).toContain("Grouped with");
    const other = service(fakeRuns(), config(), { incidents: s.incidents });
    await other.t.sweep();
    await expect.poll(() => other.thread(b)[0]).toContain("triage.rate.up");
    expect(await other.t.drain(5000)).toBe(true);
  });

  it("keeps a primary's burst open until the full run", async () => {
    const runs = fakeRuns();
    const release = hold(runs, 1);
    const s = service(runs, config("{ enabled: true }", "{ quietSec: 0.1 }"));
    const [x, y] = [event("Storm", { host: "h24" }), event("Storm", { host: "h25" }, 30)];
    await s.t.onAlert(x);
    await expect.poll(() => runs.inputs.length).toBe(1);
    await s.t.onAlert(y);
    release();
    expect(await s.t.drain(5000)).toBe(true);
    expect(runs.inputs.map((i) => i.phase)).toEqual(["first_look", "full"]);
    expect(ctx(runs.inputs[1]!).groups).toHaveLength(2);
  });

  it("does not count an update that was never submitted", async () => {
    const runs = fakeRuns();
    let refusing = true;
    const submit = runs.submit.bind(runs);
    runs.submit = (input, observer) => (refusing && ctx(input).previous_conclusion ? { ok: false, code: "shutting_down", message: "no" } : submit(input, observer));
    const s = service(runs, config("{ enabled: true, maxUpdates: 1 }"));
    const a = event("A17", { host: "h26" });
    await s.fire(a);
    await s.fire(event("B17", { host: "h26" }, 30));
    refusing = false;
    await s.fire(event("C17", { host: "h26" }, 60));
    expect(s.thread(a)[0]).not.toContain("not covered");
  });

  it("redoes the incident's update when a finished alert's inbox event runs again", async () => {
    let failing = true;
    const s = service(fakeRuns((i) => failing && !!ctx(i).previous_conclusion));
    const [a, b] = [event("A18", { host: "h27" }), event("B18", { host: "h27" }, 30)];
    await s.fire(a);
    const run = () => inboxRun.run({ owner: "event-b", team: "T", signal: new AbortController().signal, write: async () => undefined as never, replies: 0, pending: new Set() }, () => s.fire(b));
    await run();
    expect(s.thread(a)[0]).toContain("not covered");
    failing = false;
    await run();
    expect(s.thread(a)[0]).not.toContain("not covered");
  });

  it("leaves no claim behind when a renewal is in flight as the edit ends", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const runs = fakeRuns();
      const release = hold(runs, 3);
      const store = new PgIncidents(db, new PgSessions());
      const s = service(runs, config(), { incidents: store });
      await s.fire(event("A19", { host: "h28" }));
      await s.t.onAlert(event("B19", { host: "h28" }, 30));
      await expect.poll(() => runs.inputs.length).toBe(3);
      let open = () => {};
      const gate = new Promise<void>((r) => (open = r));
      const claim = store.claim.bind(store);
      store.claim = async (...args) => (await gate, claim(...args));
      await vi.advanceTimersByTimeAsync(20_000);
      release();
      await new Promise((r) => setTimeout(r, 200));
      open();
      expect(await s.t.drain(5000)).toBe(true);
      await new Promise((r) => setTimeout(r, 200));
      expect((await sql(url(), "SELECT claimed_by FROM alert_incidents")).rows).toEqual([{ claimed_by: null }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("triages each alert alone with grouping off", async () => {
    const s = service(fakeRuns(), config("{}"));
    await s.fire(event("A6", { host: "h7" }));
    await s.fire(event("B6", { host: "h7" }, 30));
    expect(s.runs.inputs).toHaveLength(4);
    expect(await incidents()).toBe(0);
  });
});
