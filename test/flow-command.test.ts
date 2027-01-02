import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import formatsPlugin from "ajv-formats";
import pg from "pg";
import { parse } from "yaml";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { jobPlaceOf } from "../src/app/session-log.js";
import { openedRequests } from "../src/code-changes/store.js";
import { Database, pgTx } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { createPortServer, type PortServer } from "../src/entries/http.js";
import type { SlackReader } from "../src/integrations/slack.js";
import { PgInbox } from "../src/inbox/index.js";
import { flowRoute } from "../src/router/routes.js";
import { cause, inFlow } from "../src/sessions/cause.js";
import { askedFor, createFlows, FLOW_TRIGGERS, FLOW_USAGE, searched } from "../src/sessions/flow-command.js";
import { FlowQuery, STUCK_SQL } from "../src/sessions/flows.js";
import { PgSessions } from "../src/sessions/pg.js";
import { Places } from "../src/sessions/places.js";
import { sessionKey } from "../src/store/sessions.js";
import type { Task } from "../src/task.js";
import { createTasksApi } from "../src/tasks/api.js";

// `flow` and `moose_flows_stuck` (docs/design/034-platform-boundaries.md §4). Needs MOOSE_TEST_DATABASE_URL.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const TS = "1796549775.000001";
const GITLAB = "https://gitlab.example.com";
const hosts = { gitlab: { baseUrl: GITLAB }, github: { webUrl: "https://github.example.com" } };
const ask = (text: string, over: Partial<Task> = {}): Task => ({
  id: "e",
  source: "slack",
  actor: { id: "U1" },
  text,
  reply: { kind: "slack", channel: "C1", threadTs: TS },
  thread: { ts: TS },
  ...over,
});

describe("what `flow` asks for", () => {
  const of = (text: string, over: Partial<Task> = {}) => askedFor(ask(text, over), hosts);
  const re = new RegExp(`^\\s*(?:${FLOW_TRIGGERS[0]})[\\s.!?]*$`, "i");
  it("is the thread, an id, a ticket or a merge request", () => {
    const id = randomUUID();
    expect(of("flow")).toEqual({ thread: { channel: "C1", ts: TS } });
    expect(of(`flow ${id.toUpperCase()}`)).toEqual({ flow: id });
    expect(of("Flow ops-12?")).toEqual({ ticket: "OPS-12" });
    expect(of(`flow <${GITLAB}/a/b/c/-/merge_requests/7/diffs|a/b/c!7>`)).toEqual({ request: { provider: "gitlab", host: "gitlab.example.com", project: "a/b/c", iid: 7 } });
    expect(of("flow <https://github.example.com/o/r/pull/7>")).toEqual({ request: { provider: "github", host: "github.example.com", project: "o/r", iid: 7 } });
    expect(of("flow <https://other.example.com/o/r/pull/7>")).toBeUndefined();
    expect(of(`flow <${GITLAB}/a/b/-/merge_requests/${"9".repeat(50)}>`)).toBeUndefined();
    expect(of("flow", { thread: undefined } as never)).toBeUndefined();
  });

  it("leaves any other text to the model, in linear time", () => {
    for (const text of ["flow", "flow OPS-1", `flow ${randomUUID()}.`, `flow <${GITLAB}/a/b/-/merge_requests/7>`]) expect([text, re.test(text)]).toEqual([text, true]);
    for (const text of ["flow is broken", "flow logs", "flow a/b!7", "flowchart", "flow OPS-1 please", "flow <https://example.com/docs>"]) expect([text, re.test(text)]).toEqual([text, false]);
    for (const long of ["a-".repeat(100_000), " ".repeat(100_000), `<${"a".repeat(100_000)}`, `<${"/pull/1".repeat(30_000)}`, `<${GITLAB}/${"a/-/merge_requests/1".repeat(10_000)}x>`]) {
      const t = performance.now();
      re.test(`flow ${long}~`);
      of(`flow ${long}~`);
      of(`flow ${long}`);
      expect(performance.now() - t).toBeLessThan(500);
    }
  });

  it("is the same in plain text, and a Slack thread's link", () => {
    const id = randomUUID();
    const request = { provider: "gitlab", host: "gitlab.example.com", project: "a/b", iid: 7 };
    const thread = { thread: { channel: "C1", ts: TS } };
    for (const [text, asked] of [
      [` ${id.toUpperCase()} `, { flow: id }],
      ["ops-12", { ticket: "OPS-12" }],
      [`${GITLAB}/a/b/-/merge_requests/7/diffs`, { request }],
      ["https://github.example.com/o/r/pull/7", { request: { provider: "github", host: "github.example.com", project: "o/r", iid: 7 } }],
      ["https://acme.slack.com/archives/C1/p1796549775000001", thread],
      [`https://acme.slack.com/archives/C1/p1796549799000009?thread_ts=${TS}&cid=C1`, thread],
      ...["", "flow", "ops", "OPS-1 x", `${GITLAB}/a\0/b/-/merge_requests/7`, "https://example.com/a/b/-/merge_requests/7", "https://slack.example.com/archives/C1/p1796549775000001"].map(
        (t) => [t, undefined] as const,
      ),
    ] as const)
      expect([text, searched(text, hosts)]).toEqual([text, asked]);
    for (const long of ["a-".repeat(100_000), `${GITLAB}/${"a/-/merge_requests/1".repeat(10_000)}x`, `https://acme.slack.com/archives/C${"1".repeat(100_000)}`]) {
      const t = performance.now();
      searched(long, hosts);
      expect(performance.now() - t).toBeLessThan(500);
    }
  });

  it("says that it needs a database", async () => {
    const said: unknown[] = [];
    const say = async (...a: unknown[]) => void said.push(a);
    await flowRoute(() => undefined, { ephemeral: say, reply: say } as never).run(ask("flow"), {} as never);
    expect(JSON.stringify(said)).toContain("needs the database");
  });
});

describe.skipIf(!admin)("where a flow stands, on PostgreSQL", { timeout: 30_000 }, () => {
  const name = `t_flows_${randomBytes(6).toString("hex")}`;
  let db: Database;
  const sql = async (text: string, values: unknown[] = []) => (await db.transaction((t) => pgTx(t).query(text, values))).rows as Record<string, any>[];
  async function server(text: string) {
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    await c.query(text).finally(() => c.end());
  }
  const projects: Record<string, string> = { "grp/open": "internal", "grp/secret": "private", "grp/public": "public" };
  const slack = {
    userIdentity: async (id: string) => ({ bot: false, deleted: false, guest: id === "UGUEST", stranger: false }),
    botWorkspace: async () => (workspace ? { teamId: "T1" } : Promise.reject(new Error("slack is away"))),
    channel: async (id: string) => {
      if (id === "CBROKEN") throw new Error("slack is away");
      return { id, name: id, kind: id.startsWith("CPRIVATE") ? "private" : id.startsWith("D") ? "dm" : "public", shared: id === "CSHARED" };
    },
  } as unknown as SlackReader;
  let flows: ReturnType<typeof createFlows>;
  let port: PortServer;
  let workspace = true;
  let approvers = "<@UOWNER>";
  const KEY = "k".repeat(40);
  const api = async (about: string | undefined, o: { key?: string; method?: string; path?: string } = {}) => {
    const at = `http://127.0.0.1:${(port.server.address() as { port: number }).port}/api/v1/flows${o.path ?? ""}${about === undefined ? "" : `?${new URLSearchParams({ about })}`}`;
    const res = await fetch(at, { method: o.method ?? "GET", headers: { authorization: `Bearer ${o.key ?? KEY}` } });
    return { status: res.status, body: (await res.json()) as any };
  };
  const say = (text = "flow", over: Partial<Task> = {}) => flows.run(ask(text, over), slack);
  const PTS = "9.000009";
  const inPrivate = { reply: { kind: "slack" as const, channel: "CPRIVATE", threadTs: PTS }, thread: { ts: PTS } };
  const NONE = "I know of no flow";

  beforeAll(async () => {
    await server(`CREATE DATABASE ${name}`);
    const url = Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
    await migrate({ url, log: quiet });
    db = new Database({ url, poolSize: 4, queryTimeoutMs: 5000, log: quiet });
    const gitlab = { project: async (p: string) => ({ visibility: projects[p], merge_requests_access_level: "enabled" }) };
    flows = createFlows({
      db,
      places: new Places({ slack: () => slack, gitlab: gitlab as never, log: quiet as never }),
      jobPlace: jobPlaceOf({ gitlab: { baseUrl: GITLAB }, codeChanges: { repos: { app: { project: "grp/open" } } } } as never),
      opened: openedRequests,
      approvers: () => approvers,
      cfg: { identity: { emailDomains: [] }, gitlab: { baseUrl: GITLAB } },
      log: quiet,
    });
    const tasksApi = createTasksApi({ keys: { console: [KEY] }, cfg: {} as never, db, tasks: {} as never, flows, log: quiet });
    port = createPortServer({ routes: { "/api/v1/": tasksApi.route }, log: quiet, name: "test" });
    await port.listen(0, "127.0.0.1");
  });
  beforeEach(
    async () =>
      void (await sql(
        "TRUNCATE inbox_events, session_leases, runs, actions, action_audit, workspace_jobs, timers, tickets, reply_outbox, a2a_tasks, code_changes, sessions, session_keys, session_entries, agent_subjects CASCADE",
      )),
  );
  afterAll(async () => {
    await port?.close(10);
    await flows?.stop();
    await db?.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });

  const ago = (s: string) => `now() - interval '${s}'`;
  async function insert(table: string, row: Record<string, unknown>, at: Record<string, string> = {}) {
    const keys = Object.keys(row);
    const values = keys.map((k) => (row[k] && typeof row[k] === "object" && !Array.isArray(row[k]) ? JSON.stringify(row[k]) : row[k]));
    const [r] = await sql(`INSERT INTO ${table} (${[...keys, ...Object.keys(at)]}) VALUES (${[...keys.map((_, i) => `$${i + 1}`), ...Object.values(at)]}) RETURNING *`, values);
    return r!;
  }
  const at = (s: string) => ({ created_at: ago(s), changed_at: ago(s) });
  /** A flow's first event; done unless said otherwise. */
  async function event(row: Record<string, unknown> = {}, when = "60 minutes", times: Record<string, string> = {}, channel = "C1", ts = TS) {
    const id = randomUUID();
    await insert(
      "inbox_events",
      {
        id,
        flow_id: id,
        source: "slack",
        dedupe_key: id,
        session_id: `alert:${channel}:${ts}`,
        kind: "triage.alert",
        payload: { alert: { channel, ts, title: "SECRET-TITLE" }, team: "T1" },
        state: "done",
        epoch: 1,
        ...row,
      },
      { ...at(when), ...times },
    );
    return id;
  }
  const delivery = (flow: string, agent: string, when: string, row: Record<string, unknown> = {}) =>
    insert(
      "inbox_events",
      {
        source: "agent",
        dedupe_key: randomUUID(),
        session_id: `agent:${agent}:x`,
        kind: `agent:${agent}`,
        payload: { event: { channel: "C1", threadTs: TS, text: "SECRET-EVENT" }, team: "T1" },
        state: "done",
        epoch: 1,
        flow_id: flow,
        ...row,
      },
      at(when),
    );
  const run = (flow: string | null, row: Record<string, unknown> = {}, when = "50 minutes", channel = "C1", ts = TS) =>
    insert(
      "runs",
      { flow_id: flow, origin: randomUUID(), keys: [sessionKey.slack("T1", channel, ts)], work: "chat", route: "kb", state: "done", ...row },
      { asked_at: ago(when), created_at: ago(when), ended_at: ["running", "waiting", "queued"].includes(String(row.state)) ? "NULL" : ago(when) },
    );
  const action = (flow: string | null, row: Record<string, unknown> = {}, times: Record<string, string> = {}, when = "40 minutes") =>
    insert(
      "actions",
      {
        flow_id: flow,
        type: "restart_deployment",
        cluster: "c",
        namespace: "n",
        name: randomUUID(),
        params_hash: randomUUID(),
        service: "s",
        environment: "production",
        requester: "U1",
        reason: "SECRET-REASON",
        evidence: "{}",
        channel: "C1",
        thread_ts: TS,
        state: "pending",
        ...row,
      },
      { created_at: ago(when), expires_at: "now() + interval '20 minutes'", ...times },
    );
  const session = async (key: string) => (await db.transaction((t) => new PgSessions().resolve(t, key))).sessionId;
  const change = (session_id: unknown, channel: string, when: string) =>
    insert(
      "code_changes",
      {
        session_id,
        repo: "app",
        project: "grp/open",
        branch: randomUUID(),
        target_branch: "main",
        requester: "U1",
        instruction: "SECRET-I",
        state: "closed",
        reply_to: "{}",
        origin: { kind: "slack", team: "T1", channel, threadTs: TS },
      },
      { created_at: ago(when) },
    );
  /** With the change it is for, asked for in `origin`; null: a later job of the one before. */
  const job = async (flow: string | null, row: Record<string, unknown> = {}, when = "30 minutes", times: Record<string, string> = {}, origin: string | null = "C1") => {
    const session_id = row.session_id ?? (await session(sessionKey.slack("T1", "C1", TS)));
    if (origin && (row.kind ?? "code") === "code") await change(session_id, origin, when);
    return insert(
      "workspace_jobs",
      { flow_id: flow, idempotency_key: randomUUID(), session_id, kind: "code", spec: { repo: "app", baseCommit: "c", prompt: "SECRET-PROMPT" }, state: "succeeded", ...row },
      { ...at(when), ...times },
    );
  };
  const ticket = (flow: string | null, row: Record<string, unknown> = {}, times: Record<string, string> = {}) =>
    insert(
      "tickets",
      { flow_id: flow, source: "s", key: "k", key_hash: randomUUID(), state: "created", project: "OPS", issue_type: "Task", labels: [], summary: "SECRET-SUMMARY", description: "[]", ...row },
      { created_at: ago("35 minutes"), since: ago("35 minutes"), ...times },
    );
  const asksFor = (flow: string, t: Record<string, any>, row: Record<string, unknown> = {}) =>
    action(flow, { type: "create_ticket", cluster: "", namespace: null, name: null, state: "succeeded", ticket_id: t.id, ...row }, {}, "36 minutes");
  const timer = (flow: string | null, due: string) =>
    insert(
      "timers",
      { flow_id: flow, key: randomUUID(), session_id: "s", purpose: "agent", data: { kind: "agent:fixer", payload: { event: { channel: "C1", threadTs: TS, text: "SECRET-EVENT" }, team: "T1" } } },
      { due_at: due, changed_at: ago("20 minutes") },
    );
  const reply = (flow: string | null, row: Record<string, unknown> = {}, when = "30 minutes", times: Record<string, string> = {}) =>
    insert(
      "reply_outbox",
      { flow_id: flow, idempotency_key: randomUUID(), session_id: "s", target: { kind: "slack", team: "T1", channel: "C1", threadTs: TS }, body: { text: "SECRET-REPLY" }, state: "sent", ...row },
      { ...at(when), ...times },
    );
  const peer = (flow: string, deadline: string) =>
    insert(
      "a2a_tasks",
      { id: randomUUID(), flow_id: flow, agent: "peer", task_id: "t", thread: { channel: "C1", threadTs: TS }, lang: "en" },
      { deadline_at: deadline, created_at: ago("40 minutes") },
    );
  const step = (a: Record<string, any>, event: string, detail: string) =>
    insert("action_audit", { action_id: a.id, event, actor: "x", requester: "U1", type: "t", cluster: "c", service: "s", params_hash: "h", evidence: "{}", detail });
  const STOPPED = "stopped: writes, everything";
  /** The flows that the runbook's queries find. */
  const runbook = async () => {
    const queries = /To find the flows[^]*?```sql\n([^]*?)```/
      .exec(readFileSync("docs/database.md", "utf8"))![1]!
      .split(/;\n/)
      .filter((q) => q.trim());
    return (await Promise.all(queries.map((q) => sql(q)))).flat();
  };
  const counted = async () => Object.fromEntries((await sql(STUCK_SQL)).map((r) => [r.reason, r.n]));

  it("lists each step of three agents in order and names the one it waits for", async () => {
    const f = await event();
    await run(f, { route: "triage", work: "triage" });
    const t = await ticket(f, { issue_key: "OPS-1" });
    await asksFor(f, t);
    await delivery(f, "filer", "34 minutes");
    await job(f);
    // What a label on the ticket would bring: no such event exists yet, only its flow.
    await inFlow({ flowId: f }, () =>
      db.transaction((tx) =>
        new PgInbox().add(tx, { source: "jira", dedupeKey: "label", sessionId: "agent:fixer:x", kind: "agent:fixer", payload: { event: { channel: "C1", threadTs: TS }, team: "T1" } }),
      ),
    );
    await sql(`UPDATE inbox_events SET state = 'done', epoch = 1, created_at = ${ago("25 minutes")} WHERE source = 'jira'`);
    await timer(f, "now() + interval '2 hours'");
    const text = await say();
    expect(text).toContain(`*Flow* \`${f}\`: waits for timer of agent fixer\n`);
    const order = ["event triage.alert", "run of triage", "action create_ticket for OPS-1", "ticket OPS-1", "agent filer", "code job in app", "agent fixer", "timer of agent fixer"];
    expect(
      text
        .split("\n")
        .filter((l) => /^\d+\./.test(l))
        .map((l) => l.replace(/^\d+\. /, "").split(": ")[0]),
    ).toEqual(order);
    expect(text).toMatch(/8\. timer of agent fixer: pending since .* UTC, waits until .* UTC/);
    expect(text).not.toContain("SECRET");
    expect(await say("flow OPS-1", { thread: undefined } as never)).toBe(text);
    expect(await say(`flow ${f}`)).toBe(text);
  });

  it("names people, a free slot, a turn, a ticket, another agent and an end", async () => {
    const f = await event();
    const a = await action(f);
    expect(await say()).toMatch(/action restart_deployment: pending since .*, waits for <@UOWNER> until /);
    await sql("UPDATE actions SET state = 'waiting' WHERE id = $1", [a.id]);
    expect(await say()).toContain("waits for its ticket");
    await sql("UPDATE actions SET state = 'succeeded' WHERE id = $1", [a.id]);
    expect(await say()).toContain("has ended");
    await job(f, { state: "queued" }, "2 minutes");
    expect(await say()).toMatch(/code job in app: queued since .*, waits for a free slot/);
    await peer(f, "now() + interval '1 hour'");
    expect(await say()).toMatch(/question to agent peer: waiting since .*, waits for the answer until /);
    await event({ state: "queued", session_id: "x", epoch: null }, "30 minutes");
    await insert("session_leases", { session_id: "x", epoch: 1, held: true }, { expires_at: "now() + interval '1 minute'" });
    expect(await say()).toContain("waits for what is before it in its thread");
    expect(await counted()).toEqual({});
  });

  // Each of §4's stuck cases.
  const lease = (id: string, expired: string) => insert("session_leases", { session_id: id, epoch: 1, held: true }, { expires_at: ago(expired) });
  const stuck: [string, string, (f: string) => Promise<unknown>, string?][] = [
    ["an unclaimed event", "unclaimed", () => event({ state: "queued", epoch: null }, "11 minutes")],
    ["an event whose lease ended", "lease_lost", async () => (await event({ state: "claimed", session_id: "y" }, "20 minutes"), lease("y", "11 minutes"))],
    ["a dead delivery", "dead", (f) => delivery(f, "one", "5 minutes", { state: "dead", last_error: "pack broken" }), "pack broken"],
    ["an unclaimed job", "unclaimed", (f) => job(f, { state: "queued" }, "11 minutes")],
    ["a job whose lease ended", "lease_lost", (f) => job(f, { state: "running" }, "25 minutes", { lease_expires_at: ago("11 minutes") })],
    ["a failed job", "failed", (f) => job(f, { state: "failed", result: { status: "failed", reason: "tests failed" } }), "tests failed"],
    ["a failed run", "failed", (f) => run(f, { state: "failed" })],
    ["a failed run that an unrelated step follows", "failed", async (f) => (await run(f, { state: "failed" }), run(f, {}, "20 minutes"), reply(f), job(f))],
    ["a failed job that one of another kind follows", "failed", async (f) => (await job(f, { state: "failed" }), job(f, { kind: "command" }, "20 minutes"))],
    [
      "an unknown action",
      "unknown",
      async (f) => {
        const a = await action(f, { state: "unknown" });
        await step(a, "unknown", "timed out");
      },
      "timed out",
    ],
    ["an approved action without an approver", "unclaimed", (f) => action(f, { state: "approved" }, { decided_at: ago("11 minutes") })],
    ["an action whose executor is gone", "lease_lost", (f) => action(f, { state: "executing" }, { claimed_at: ago("11 minutes") })],
    [
      "a held action that nobody took after the resume",
      "unclaimed",
      async (f) => step(await action(f, { state: "approved" }, { decided_at: ago("2 hours"), due_at: ago("11 minutes") }), "held", STOPPED),
    ],
    [
      "a held action past its expiry",
      "unclaimed",
      async (f) => step(await action(f, { state: "approved", approver: "U2" }, { decided_at: ago("2 hours"), expires_at: ago("11 minutes") }), "approved", "held: freeze"),
    ],
    [
      "an exempted action",
      "unclaimed",
      async (f) => {
        const a = await action(f, { state: "approved", approver: "U2" }, { decided_at: ago("11 minutes") });
        await step(a, "approved", "held: freeze");
        await step(a, "exempted", "urgent");
      },
    ],
    ["a pending action past its expiry", "unclaimed", (f) => action(f, {}, { expires_at: ago("11 minutes") })],
    ["a job queued for days", "unclaimed", (f) => job(f, { state: "queued" }, "3 days")],
    ["a reply that nobody sends", "unclaimed", (f) => reply(f, { state: "pending" }, "3 days")],
    ["a reply whose sender is gone", "lease_lost", (f) => reply(f, { state: "sending" }, "3 days", { expires_at: ago("11 minutes") })],
    ["a ticket that nobody creates", "unclaimed", (f) => ticket(f, { state: "pending" }, { due_at: ago("11 minutes") })],
    ["a ticket whose creator is gone", "lease_lost", (f) => ticket(f, { state: "creating" }, { due_at: ago("11 minutes") })],
    ["a lost ticket that nobody searches for", "unclaimed", async (f) => asksFor(f, await ticket(f, { state: "unknown" }, { due_at: ago("11 minutes") }), { state: "waiting" })],
    ["an unknown ticket", "unknown", async (f) => asksFor(f, await ticket(f, { state: "unknown", error: "jira timed out" }, { settled_at: ago("5 minutes") }), { state: "waiting" }), "jira timed out"],
    ["a timer that did not fire", "unclaimed", (f) => timer(f, ago("11 minutes"))],
    ["an unknown reply", "unknown", (f) => reply(f, { state: "unknown", error: "no answer" }), "no answer"],
    ["a failed reply", "failed", (f) => reply(f, { state: "failed", error: "no channel" }), "no channel"],
    ["a question to an agent past its deadline", "unclaimed", (f) => peer(f, ago("11 minutes"))],
  ];
  it.each(stuck)("finds %s, in the answer and the metric", async (_, reason, make, error) => {
    await make(await event());
    const text = await say();
    expect(text).toContain("*is stuck* at ");
    const rows = await runbook();
    const found = [...new Set(rows.map((r) => r.flow_id as string))];
    expect(found).toHaveLength(1);
    expect(await say(`flow ${found[0]}`)).toContain("*is stuck* at ");
    // Without a flow id, its thread is where to ask.
    for (const r of rows) {
      expect(r.id).toBeTruthy();
      const keys = "session_id" in r ? await sql("SELECT key FROM session_keys WHERE session_id::text = $1", [r.session_id]) : [];
      if (!("asked_in" in r) || r.asked_in) expect(JSON.stringify([r, keys])).toMatch(new RegExp(`C1.*${TS}`));
    }
    if (error) expect(text).toContain(`; \`${error}\``);
    expect(await counted()).toEqual({ [reason]: 1 });
  });

  const fine: [string, (f: string) => Promise<unknown>][] = [
    ["a failed run that was run again", async (f) => (await run(f, { state: "failed", event_id: f }), run(f, { event_id: f }, "45 minutes"))],
    [
      "a failed run whose event is tried again",
      async () => {
        const g = await event({ state: "queued", epoch: null }, "2 minutes", { not_before: "now() + interval '1 minute'" });
        await run(g, { state: "failed", event_id: g }, "1 minute");
      },
    ],
    ["a failed job that was done again", async (f) => (await job(f, { state: "failed" }), job(f, {}, "20 minutes"))],
    [
      "a failed job whose end is being handled",
      async (f) => {
        const j = await job(f, { state: "failed" }, "1 minute");
        await insert("inbox_events", { source: "job", dedupe_key: j.id, session_id: "s", kind: "job_done", payload: { jobId: j.id }, flow_id: f });
      },
    ],
    ["an event that waits for its retry", () => event({ state: "queued", epoch: null }, "30 minutes", { not_before: "now() + interval '1 minute'" })],
    ["one whose retry has been due for a minute", () => event({ state: "queued", epoch: null }, "30 minutes", { not_before: ago("1 minute") })],
    ["an event whose lease has just ended", async () => (await event({ state: "claimed", session_id: "z" }, "20 minutes"), lease("z", "2 minutes"))],
    ["a job whose lease has just ended", (f) => job(f, { state: "running" }, "25 minutes", { lease_expires_at: ago("2 minutes") })],
    ["a shadow action", (f) => action(f, { state: "shadow" })],
    ["an action that waits for its ticket", (f) => action(f, { state: "waiting" })],
    ["an action that a stop holds", async (f) => step(await action(f, { state: "approved" }, { decided_at: ago("2 hours"), due_at: "now() + interval '5 minutes'" }), "held", STOPPED)],
    [
      "an action approved in a freeze",
      async (f) => {
        const a = await action(f, { state: "approved", approver: "U2" }, { decided_at: ago("2 hours") });
        await step(a, "approved", "by reaction; held: freeze");
        await step(a, "recorded", "Pod template x");
      },
    ],
    [
      "an action whose target is taken",
      async (f) => (
        await action(f, { state: "approved", approver: "U2", targets: ["t"] }, { decided_at: ago("15 minutes") }),
        action(f, { state: "executing", targets: ["t"] }, { claimed_at: ago("2 minutes") })
      ),
    ],
    [
      "a lost ticket that is searched for",
      async (f) => asksFor(f, await ticket(f, { state: "unknown", error: "jira timed out" }, { lost_at: ago("2 minutes"), due_at: "now() + interval '1 minute'" }), { state: "waiting" }),
    ],
    ["a ticket that waits for its next try", async (f) => asksFor(f, await ticket(f, { state: "pending" }, { due_at: "now() + interval '1 minute'" }))],
  ];
  it.each(fine)("does not call %s stuck", async (_, make) => {
    await make(await event());
    expect(await say()).not.toContain("stuck");
    expect(await counted()).toEqual({});
  });

  it("says what a held action and a lost ticket wait for", async () => {
    const f = await event();
    const t = await ticket(f, { state: "unknown", error: "jira timed out" }, { due_at: "now() + interval '1 minute'" });
    await asksFor(f, t, { state: "waiting" });
    expect(await say()).toMatch(/ticket in OPS: unknown since .*, waits until .* UTC; `jira timed out`/);
    const a = await action(f, { state: "approved" }, { decided_at: ago("2 hours"), due_at: "now() + interval '5 minutes'" });
    await step(a, "held", STOPPED);
    expect(await say()).toMatch(new RegExp(`action restart_deployment: approved since .*, waits for its next try or the end of what holds it; \`held earlier: ${STOPPED}\``));
    await sql("UPDATE actions SET approver = 'U2' WHERE id = $1", [a.id]);
    expect(await say()).toMatch(/waits for its next try or the end of what holds it, at most until .* UTC; /);
    // The stop may be over: stuck, its reason is still only what held it.
    await sql("UPDATE actions SET due_at = now() - interval '11 minutes' WHERE id = $1", [a.id]);
    expect(await say()).toMatch(new RegExp(`action restart_deployment: \\*stuck\\*, approved .*; \`held earlier: ${STOPPED}\``));
    await step(a, "approved", "by reaction; held: freeze");
    expect(await say()).toContain("; `held earlier: freeze`");
  });

  it.each([
    ["shadow", "has ended"],
    ["pending", "waits for <@UOWNER> until "],
    ["approved", "waits for a free slot"],
    ["waiting", "waits for its ticket"],
    ["rejected", "has ended"],
    ["expired", "has ended"],
    ["void", "has ended"],
    ["succeeded", "has ended"],
    ["failed", "has ended"],
    ["unknown", "*is stuck* at "],
  ])("says where a create_ticket action that is %s stands", async (state, says) => {
    const f = await event();
    await action(f, { type: "create_ticket", cluster: "", namespace: null, name: null, targets: [], state }, state === "approved" ? { decided_at: ago("1 second"), due_at: ago("1 second") } : {});
    expect(await say()).toContain(says);
  });

  it("does not promise a free slot to a queued action that was tried", async () => {
    const f = await event();
    const a = await action(
      f,
      { type: "create_ticket", cluster: "", namespace: null, name: null, targets: [], state: "approved" },
      { decided_at: ago("1 hour"), due_at: "now() + interval '1 minute'" },
    );
    expect(await say()).toContain("waits for its next try or the end of what holds it");
    await step(a, "held", STOPPED);
    expect(await say()).toContain(`waits for its next try or the end of what holds it; \`held earlier: ${STOPPED}\``);
    expect(await counted()).toEqual({});
  });

  it("keeps a merged session's job, and its end, as private as its thread", async () => {
    const sessions = await Promise.all([PTS, "9.1", "9.2"].map((ts) => session(sessionKey.slack("T1", "CPRIVATE", ts))));
    const f = randomUUID();
    const j = await job(f, { session_id: sessions[0] });
    await event({ source: "job", kind: "job_done", payload: { jobId: j.id }, flow_id: f });
    const none = await say(`flow ${randomUUID()}`);
    expect(await say(`flow ${f}`)).toBe(none);
    for (const i of [0, 1]) {
      await db.transaction((tx) => new PgSessions().merge(tx, { from: sessions[i]!, into: sessions[i + 1]!, confirmedBy: "U1" }));
      expect(await say(`flow ${f}`)).toBe(none);
      const inside = await say(`flow ${f}`, inPrivate);
      for (const what of ["code job in app", "event job_done"]) expect(inside).toContain(what);
    }
    // Without its thread, or without any key, nothing tells where it is.
    await session(sessionKey.gitlabMr("gitlab.example.com", "grp/open", 8));
    for (const table of ["workspace_jobs", "code_changes"]) await sql(`UPDATE ${table} SET session_id = (SELECT session_id FROM session_keys WHERE key LIKE 'gitlab%')`);
    expect(await say(`flow ${f}`)).toBe(none);
    await sql("UPDATE workspace_jobs SET session_id = $1, kind = 'review'", [randomUUID()]);
    expect(await say(`flow ${f}`)).toBe(none);
  });

  it("keeps a job queued during a merge as private as where it was asked for, after the undo", async () => {
    const [from, into] = [await session(sessionKey.slack("T1", "CPRIVATE", PTS)), await session(sessionKey.slack("T1", "C1", TS))];
    const [before, first, later, after, lost] = Array.from({ length: 5 }, () => randomUUID()) as [string, string, string, string, string];
    await job(before, {}, "50 minutes");
    const { mergeId } = await db.transaction((tx) => new PgSessions().merge(tx, { from, into, confirmedBy: "U1" }));
    const jobs = [await job(first, { session_id: into }, "40 minutes", {}, "CPRIVATE"), await job(later, { session_id: into }, "30 minutes", {}, null)];
    await event({ source: "job", kind: "job_done", payload: { jobId: jobs[0]!.id }, flow_id: first });
    await db.transaction((tx) => new PgSessions().unmerge(tx, { mergeId, actor: "U1" }));
    await job(after, {}, "20 minutes");
    // Of no known change.
    await job(lost, { spec: { repo: "app", project: "grp/open" } }, "60 minutes", {}, null);
    const none = await say(`flow ${randomUUID()}`);
    for (const f of [first, later, lost]) expect(await say(`flow ${f}`)).toBe(none);
    for (const f of [before, after]) expect(await say(`flow ${f}`)).toContain("code job in app");
    const text = await say();
    for (const f of [first, later, lost]) expect(text).not.toContain(f);
    expect(text).toContain("*Private steps*: ended");
    for (const f of [first, later]) expect(await say(`flow ${f}`, inPrivate)).toContain("code job in app");
  });

  it("keeps a delivery about a subject that is gone private", async () => {
    const f = randomUUID();
    await delivery(f, "noter", "30 minutes", { kind: "agent.subject:noter", payload: { event: { name: "run.completed" }, team: "T1", subject: "s1" } });
    expect(await say(`flow ${f}`)).toContain(NONE);
  });

  it("keeps a secret in a step's own words out of the answer", async () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    await run(null, { route: `kb ${canary}` });
    const text = await say();
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain(canary);
  });

  it("redacts an error before it cuts it", async () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    await event({ state: "dead", last_error: `${"x ".repeat(90)}${secret} \`b\` <!channel> ${"y".repeat(500)}` }, "5 minutes");
    const text = await say();
    expect(text).not.toContain("ghp_");
    expect(text).not.toContain("<!channel>");
    expect(text).toContain("…`");
    expect(text.length).toBeLessThan(600);
  });

  it("shows a private step only where its session may be read", async () => {
    const f = await event();
    await run(f, { state: "failed", route: "hidden-route" }, "5 minutes", "CPRIVATE", PTS);
    await run(f, { state: "running", route: "secret-route", private: true });
    const outside = await say();
    expect(outside).toContain("*is stuck* at a private step");
    expect(outside).toContain("• a private step, or several: stuck, running");
    expect(outside).not.toMatch(/hidden|secret-route|not tried again/);
    // Where that run was. What was for its asker alone stays so.
    const inside = await say("flow", inPrivate);
    expect(inside).toContain("run of hidden-route: *stuck*");
    expect(inside).toContain("event triage.alert");
    expect(inside).not.toContain("secret-route");
    expect(inside).toContain("a private step, or several: running");
  });

  it("does not confirm a flow of which nothing may be shown", async () => {
    const f = await event({}, "60 minutes", {}, "CPRIVATE", PTS);
    const t = await ticket(f, { issue_key: "SEC-1" });
    await asksFor(f, t, { channel: "CPRIVATE", thread_ts: PTS });
    const none = await say(`flow ${randomUUID()}`);
    expect(none).toContain(NONE);
    for (const q of [`flow ${f}`, "flow SEC-1", "flow SEC-2"]) expect(await say(q)).toBe(none);
    expect(await say("flow SEC-1", inPrivate)).toContain("ticket SEC-1");
    // A step that is visible does not tell that its flow has the ticket.
    await run(f);
    expect(await say("flow SEC-1")).toBe(none);
    expect(await say(`flow ${f}`)).not.toMatch(/SEC-1|ticket/);
  });

  it("gives a thread's private flows one line, without an id", async () => {
    const f = await event({ payload: { alert: { channel: "C1", ts: TS }, team: "T1" }, kind: "slack.task" });
    await run(f, { private: true, event_id: f, state: "running", route: "secret-route" });
    await run(randomUUID(), { private: true, route: "secret-route" });
    expect(await say()).toBe("*Private steps*: running, ended");
    expect(await say(`flow ${f}`)).toContain(NONE);
  });

  it("keeps private what it cannot place", async () => {
    await event({ kind: "other", payload: { channel: "C1", threadTs: TS } });
    expect(await say()).toBe("*Private steps*: ended");
    const f = await event({}, "60 minutes", {}, "CBROKEN", "8.000008");
    expect(await say(`flow ${f}`)).toContain(NONE);
  });

  it("answers company members, typed by themselves", async () => {
    await event();
    expect(await say("flow", { actor: { id: "UGUEST" } })).toContain("Only company members");
    expect(await say("flow", { viaApp: true })).toContain("typed by you");
    expect(await say("flow", { thread: undefined } as never)).toBe(FLOW_USAGE);
  });

  it("finds a merge request by its review, and by the job that opened it", async () => {
    const link = (project: string, iid: number) => `flow <${GITLAB}/${project}/-/merge_requests/${iid}>`;
    // A review has its merge request's own session, in no Slack thread.
    const s = await session(`${sessionKey.gitlabMr("gitlab.example.com", "grp/open", 3)}:review`);
    await job(randomUUID(), { session_id: s, kind: "review", spec: { project: "grp/open", iid: 3, context: "SECRET-CONTEXT" }, state: "running" }, "1 minute", {
      lease_expires_at: "now() + interval '1 minute'",
    });
    const review = await say(link("grp/open", 3));
    expect(review).toContain("review job grp/open!3: running");
    expect(review).toContain("No stored event has this id");
    const j = await job(await event());
    await insert("code_changes", {
      session_id: j.session_id,
      job_id: j.id,
      repo: "app",
      project: "grp/open",
      mr_iid: 4,
      branch: "b",
      target_branch: "main",
      requester: "U1",
      instruction: "SECRET-I",
      state: "open",
      reply_to: "{}",
      origin: "{}",
    });
    expect(await say(link("grp/open", 4))).toContain("code job in app, grp/open!4: succeeded");
    const hidden = await session(`${sessionKey.gitlabMr("gitlab.example.com", "grp/secret", 5)}:review`);
    await job(randomUUID(), { session_id: hidden, kind: "review", spec: { project: "grp/secret", iid: 5 } });
    expect(await say(link("grp/secret", 5))).toContain(NONE);
  });

  it("lists each flow of a thread, both ways of a shared ticket, and rows without an id", async () => {
    const [a, b] = [await event(), await event({ kind: "slack.task", payload: { task: { text: "triage again", reply: { channel: "C1", threadTs: TS } }, team: "T1" } }, "20 minutes")];
    const t = await ticket(a, { issue_key: "OPS-9" });
    for (const f of [a, b]) await asksFor(f, t);
    await run(null, { route: "old" });
    const text = await say();
    for (const f of [a, b]) {
      expect(text).toContain(`*Flow* \`${f}\``);
      expect(text).toContain(`Shares a ticket with flow \`${f}\``);
    }
    expect(text).toMatch(/\*Steps without a flow id\*.*\n.*not known.*\n1\. run of old/);
    expect(await say("flow OPS-9")).toContain(`*Flow* \`${b}\``);
    // The other flow's action in a private channel is not told.
    const u = await ticket(a, { issue_key: "OPS-10" });
    await asksFor(a, u);
    const hidden = randomUUID();
    await asksFor(hidden, u, { channel: "CPRIVATE" });
    expect(await say(`flow ${a}`)).not.toContain(hidden);
  });

  it("takes no question about flows for a flow", async () => {
    const question = (text: string, row: Record<string, unknown> = {}) =>
      event({ kind: "slack.task", payload: { task: { text, reply: { channel: "C1", threadTs: TS } }, team: "T1" }, ...row }, "30 minutes");
    const q = await question("flow", { state: "queued", epoch: null });
    await question("flow OPS-1?", { state: "dead" });
    await reply(q, { state: "failed" });
    expect(await say()).toContain(NONE);
    expect(await say(`flow ${q}`)).toContain(NONE);
    expect(await counted()).toEqual({});
    await question("flow logs are empty", { state: "dead" });
    expect(await counted()).toEqual({ dead: 1 });
  });

  const request = (row: Record<string, unknown> = {}, text = "where does this stand") =>
    event({ kind: "slack.task", payload: { task: { text, reply: { channel: "C1", threadTs: TS } }, team: "T1" }, ...row }, "30 minutes");

  it("leaves out the question being asked, in words of one's own", async () => {
    const f = await event();
    await run(f);
    const before = await say();
    for (const flow_id of [undefined, null]) {
      const q = await request({ state: "claimed", ...(flow_id === null && { flow_id }) });
      // As of an earlier try.
      if (flow_id !== null) await reply(q, { session_id: await session(sessionKey.slack("T1", "C1", TS)) });
      expect(await say()).toContain("event slack.task: *stuck*, claimed");
      expect(await cause.run({ keys: [], at: "", event: { id: q, key: "k" } }, () => say())).toBe(before);
      await sql("DELETE FROM inbox_events WHERE id = $1", [q]);
      await sql("TRUNCATE reply_outbox");
    }
    expect(before).toContain(f);
  });

  it("finds an agent's finished delivery in its event's thread, beside a private step too", async () => {
    const [f, g] = [randomUUID(), randomUUID()];
    await delivery(f, "noter", "30 minutes", { id: f });
    await delivery(g, "noter", "20 minutes", { id: g, state: "dead" });
    await run(f, { private: true, route: "secret-route" });
    await delivery(randomUUID(), "noter", "20 minutes", { payload: { event: { channel: "C2", threadTs: TS }, team: "T1" } });
    const text = await say();
    expect(text).toMatch(new RegExp(`\\*Flow\\* \`${f}\`: has ended\\n1\\. agent noter: done since .*\\n• a private step, or several: ended`));
    expect(text).toContain(`*Flow* \`${g}\`: *is stuck* at agent noter`);
    expect(text.match(/\*Flow\*/g)).toHaveLength(2);
    expect(text).not.toContain("secret-route");
    // By its id nothing of a private one is told.
    const hidden = randomUUID();
    await delivery(hidden, "noter", "20 minutes", { payload: { event: { channel: "CPRIVATE", threadTs: PTS }, team: "T1" } });
    expect(await say(`flow ${hidden}`)).toContain(NONE);
  });

  it("shows no error of a delivery about a subject, which may be from another place", async () => {
    const f = await event({ payload: { alert: { channel: "CPRIVATE", ts: PTS }, team: "T1" } });
    await delivery(f, "noter", "30 minutes", { kind: "agent.subject:noter", state: "dead", last_error: "PRIVATE-ERROR", payload: { event: { name: "run.completed" }, team: "T1", subject: "s1" } });
    await insert("agent_subjects", { agent: "noter", subject: "s1", given: { event: { channel: "C1", threadTs: TS }, team: "T1", keys: [] } });
    const text = await say(`flow ${f}`);
    expect(text).toContain("agent noter: *stuck*, dead");
    expect(text).not.toContain("PRIVATE-ERROR");
  });

  it("lists a flow for its delivery about a subject of the thread", async () => {
    const f = randomUUID();
    await delivery(f, "noter", "30 minutes", { kind: "agent.subject:noter", payload: { event: { name: "run.completed" }, team: "T1", subject: "s1" } });
    await insert("agent_subjects", { agent: "noter", subject: "s1", given: { event: { channel: "C1", threadTs: TS }, team: "T1", keys: [] } });
    // Its row alone does not tell the thread.
    expect(await say()).toContain(NONE);
    await run(f, { private: true });
    expect(await say()).toContain("1. agent noter: done");
  });

  it("finds an event in the thread's own session, whatever its state", async () => {
    for (const state of ["queued", "claimed", "done", "dead"])
      expect([state, (await request({ state }), await say()).includes(`event slack.task: *stuck*, ${state}`)]).toEqual([state, state !== "done"]);
    expect(await say()).toContain("Left out: 1 request that ended");
  });

  it("finds the events of a thread and of a merge request by an index", async () => {
    const asked: { text: string; values: unknown[] }[] = [];
    const transaction = (fn: (tx: never) => Promise<unknown>) =>
      db.transaction((tx) => {
        const t = pgTx(tx);
        const query = t.query.bind(t) as (text: string, values?: unknown[]) => Promise<never>;
        t.query = ((text: string, values: unknown[] = []) => (asked.push({ text, values }), query(text, values))) as never;
        return fn(tx as never);
      });
    const find = new FlowQuery({ db: { transaction } as never, places: new Places({ slack: () => slack, log: quiet as never }), jobPlace: () => undefined });
    await session(sessionKey.gitlabMr("gitlab.example.com", "grp/open", 3));
    await sql(
      "INSERT INTO inbox_events (source, dedupe_key, session_id, kind, payload, state) SELECT source, source || i, source || i, 'k', '{}', 'done' FROM generate_series(1, 1000) i, unnest(ARRAY['gitlab', 'agent', 'slack']) source",
    );
    await sql("ANALYZE inbox_events");
    await find.find({ thread: { channel: "C1", ts: TS } }, { team: "T1", channel: "C1" });
    await find.find({ request: { provider: "gitlab", host: "gitlab.example.com", project: "grp/open", iid: 3 } }, { team: "T1", channel: "C1" });
    const events = asked.filter((q) => q.text.includes("FROM inbox_events t WHERE"));
    expect(events).toHaveLength(6);
    await db.transaction(async (tx) => {
      // The table may be too small for an index to pay.
      await pgTx(tx).query("SET LOCAL enable_seqscan = off");
      for (const q of events)
        expect([q.text, JSON.stringify((await pgTx(tx).query(`EXPLAIN ${q.text}`, q.values)).rows)]).toEqual([
          q.text,
          expect.stringMatching(/(using|on) inbox_events_(open|finished|dead|delivery_thread)\b/),
        ]);
    });
  });

  it("keeps a request in its channel, without its error, unless a run says that it was not private", async () => {
    const q = await request({ state: "dead", last_error: "SECRET-ERROR" });
    const elsewhere = { reply: { kind: "slack" as const, channel: "C2", threadTs: "7.7" }, thread: { ts: "7.7" } };
    for (const text of [await say(), await say(`flow ${q}`)]) {
      expect(text).toContain("event slack.task: *stuck*, dead");
      expect(text).not.toContain("SECRET");
    }
    expect(await say(`flow ${q}`, elsewhere)).toBe(await say(`flow ${randomUUID()}`, elsewhere));
    await reply(q);
    expect(await say(`flow ${q}`, elsewhere)).toMatch(/\*is stuck\* at a private step\n1\. reply on slack: sent .*\n• a private step, or several: stuck$/);
    await run(q, { event_id: q });
    for (const at of [{}, elsewhere]) expect(await say(`flow ${q}`, at)).toContain("SECRET-ERROR");
    // A run that has waited has another event since, and tells all the same.
    const w = await request();
    await run(w, { event_id: randomUUID(), origin: `slack:${w}:answer`, waiting_for: { for: [], missing: [], without: [], at: new Date().toISOString() } });
    expect(await say(`flow ${w}`, elsewhere)).toContain("event slack.task: done");
  });

  const note = (project: string, when: string, row: Record<string, unknown> = {}) => event({ source: "gitlab", kind: "gitlab.note", payload: { project, iid: 3, noteId: 1 }, ...row }, when);
  const mrSession = (project: string) => session(sessionKey.gitlabMr("gitlab.example.com", project, 3));
  const said = (id: string, session_id: string, visibility: Record<string, unknown>) =>
    sql("INSERT INTO session_entries (session_id, kind, body, visibility, dedupe_key) SELECT $2, 'message', '{}', $3, source || ':' || dedupe_key FROM inbox_events WHERE id = $1", [
      id,
      session_id,
      JSON.stringify(visibility),
    ]);
  const onMr = (project: string, more: Record<string, unknown> = {}) => ({ kind: "gitlab", project, iid: 3, channel: `${project}!3`, ...more });

  it.each([
    ["public", "grp/public", true],
    ["internal", "grp/open", true],
    ["private", "grp/secret", false],
  ])("shows what is on a merge request of a %s project to those who may read it", async (kind, project, seen) => {
    const session_id = await mrSession(project);
    const link = `${GITLAB}/${project}/-/merge_requests/3`;
    const f = await note(project, "30 minutes", { session_id });
    await said(f, session_id, kind === "private" ? { kind: "place", place: `gitlab:gitlab.example.com:${project}` } : { kind: kind === "public" ? "public" : "org" });
    await reply(f, { session_id, target: onMr(project) });
    for (const text of [await say(`flow <${link}>`), await say(`flow ${f}`), await say(`flow ${f}`, inPrivate)]) {
      if (!seen) expect(text).toContain(NONE);
      else for (const what of ["event gitlab.note: done", `reply on gitlab ${project}!3: sent`]) expect(text).toContain(what);
    }
    const { body } = await api(link);
    expect(body.flows.map((x: any) => x.steps.map((s: any) => s.what))).toEqual(seen ? [["event gitlab.note", `reply on gitlab ${project}!3`]] : []);
  });

  it("keeps an internal note, and what may answer one, to the project's members", async () => {
    const session_id = await mrSession("grp/open");
    const notes = { internal: await note("grp/open", "30 minutes", { session_id }), untold: await note("grp/open", "29 minutes", { session_id }) };
    await said(notes.internal, session_id, { kind: "place", place: "gitlab:gitlab.example.com:grp/open#members" });
    await reply(notes.internal, { session_id, target: onMr("grp/open", { discussionId: "d" }) });
    // Left out: its target does not name the discussion.
    await reply(notes.internal, { session_id, target: onMr("grp/open"), state: "skipped", skip: "gave up on the comment" });
    const link = `${GITLAB}/grp/open/-/merge_requests/3`;
    for (const about of [link, ...Object.values(notes)]) {
      expect((await api(about)).body).toEqual({ flows: [], more: false });
      expect(await say(`flow ${about === link ? `<${link}>` : about}`)).toContain(NONE);
    }
    const spec = { project: "grp/open", iid: 3 };
    const on = "gitlab.example.com:grp/open!3";
    // By the key that each command gives its job.
    const fix = await session(sessionKey.slack("T1", "C1", TS));
    for (const [idempotency_key, row] of [
      [`ask:${on}:note:1`, { kind: "command", session_id, spec }],
      [`improve:${on}:note:1:en:d`, { kind: "review", session_id, spec }],
      [`review:${on}:sha:note:1`, { kind: "review", session_id, spec }],
      [`retry:${randomUUID()}`, { kind: "review", session_id, spec }],
      ["gitlab:gitlab.example.com:note:1", { kind: "code", session_id: fix }],
    ] as const) {
      const j = await job(notes.internal, { idempotency_key, ...row, state: "failed", result: { reason: "PRIVATE-ERROR" } });
      if (row.kind === "code") await sql("UPDATE code_changes SET job_id = $1, mr_iid = 3", [j.id]);
      await event({ source: "job", kind: "job_done", payload: { jobId: j.id }, flow_id: notes.internal }, "20 minutes");
      for (const about of [link, notes.internal]) {
        expect([idempotency_key, (await api(about)).body]).toEqual([idempotency_key, { flows: [], more: false }]);
        expect(await say(`flow ${about === link ? `<${link}>` : about}`)).toContain(NONE);
      }
      for (const table of ["workspace_jobs", "code_changes", "inbox_events WHERE kind = 'job_done'"]) await sql(`DELETE FROM ${table}`);
    }
    // What a push, a failed pipeline or a Slack thread asked for.
    for (const [idempotency_key, row, what] of [
      [`review:${on}:sha:auto:`, { kind: "review", session_id, spec }, "review job grp/open!3"],
      [`ci:${randomUUID()}:7`, { kind: "code", session_id: fix }, "code job in app, grp/open!3"],
      [`slack:T1:C1:${TS}`, { kind: "code", session_id: fix }, "code job in app, grp/open!3"],
    ] as const) {
      const f = randomUUID();
      const j = await job(f, { idempotency_key, ...row });
      if (row.kind === "code") await sql("UPDATE code_changes SET job_id = $1, mr_iid = 3", [j.id]);
      for (const about of [link, f]) expect((await api(about)).body.flows).toMatchObject([{ id: f, steps: [{ what }] }]);
      for (const table of ["workspace_jobs", "code_changes"]) await sql(`DELETE FROM ${table}`);
    }
    // Beside a comment that is the review's, they are a private step.
    await reply(notes.internal, { session_id, target: onMr("grp/open") });
    expect(await say(`flow <${link}>`)).toMatch(/1\. reply on gitlab grp\/open!3: sent .*\n• a private step, or several: ended$/);
  });

  it("names the stuck ticket of a waiting action without a flow id", async () => {
    const t = await ticket(null, { state: "unknown", error: "jira timed out" }, { settled_at: ago("5 minutes") });
    await asksFor(null as never, t, { state: "waiting" });
    expect(await counted()).toEqual({ unknown: 1 });
    expect(await say()).toMatch(/\*Steps without a flow id\*: \*is stuck\* at ticket in OPS\n/);
    // Asked for elsewhere, it is not this thread's.
    await sql("DELETE FROM actions");
    await asksFor(null as never, t, { state: "waiting", channel: "C2" });
    await run(null);
    expect(await say()).not.toContain("ticket in OPS");
  });

  it("says what a waiting run waits for, and which wait is due for 10 minutes", async () => {
    const f = await event();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const waitingFor = (list: unknown[]) => JSON.stringify({ for: list, missing: [], at: new Date().toISOString() });
    await run(f, { state: "waiting", waiting_for: { for: [{ kind: "timer", id: "t1", at: future }], missing: [], at: new Date().toISOString() } });
    const text = await say();
    expect(text).toMatch(/run of kb: waiting since \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC, waits until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    expect(text).toContain("waits for run of kb");
    // For an action's or coding job's outcome: no time.
    await sql("UPDATE runs SET waiting_for = $1::jsonb", [waitingFor([{ kind: "job", id: "j1" }])]);
    const outcome = await say();
    expect(outcome).toContain("run of kb: waiting since ");
    expect(outcome).toMatch(/, waits for an outcome$/m);
    expect(outcome).not.toContain("waits until");
    expect(await counted()).toEqual({});
    // Its timer due for 10 minutes: stuck, and its own timer row is not counted.
    await sql("UPDATE runs SET waiting_for = $1::jsonb", [waitingFor([{ kind: "timer", id: "t1", at: new Date(Date.now() - 11 * 60_000).toISOString() }])]);
    expect(await counted()).toEqual({ unclaimed: 1 });
    const stuck = await say();
    expect(stuck).toContain("*is stuck* at run of kb");
    expect(stuck).toMatch(/run of kb: \*stuck\*, waiting \(due for 10 minutes, and nobody has taken it\) since \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    expect(stuck).not.toMatch(/run of kb: \*stuck\*[^\n]*, waits/);
  });

  it("leaves out the timers that runs themselves wait for", async () => {
    const f = await event();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    await run(f, { state: "waiting", waiting_for: { for: [{ kind: "timer", id: "t1", at: future }], missing: [], at: new Date().toISOString() } });
    // A timer of a run, due for 20 minutes: its run waits until `future`, so it is not stuck and not listed.
    const own = await insert("timers", { flow_id: f, key: "run:c1", session_id: "run:c1", purpose: "run", data: {} }, { due_at: ago("20 minutes"), changed_at: ago("20 minutes") });
    expect(await counted()).toEqual({});
    const text = await say();
    expect(text).toContain("run of kb");
    expect(text).not.toContain("timer run");
    // A timer of another purpose is listed beside it.
    await sql("DELETE FROM timers WHERE id = $1", [own.id]);
    await timer(f, "now() + interval '1 hour'");
    const withAgent = await say();
    expect(withAgent).toMatch(/timer of agent fixer: pending since \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC, waits until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
  });

  describe("in the task API", () => {
    const spec = parse(readFileSync("docs/api/tasks.openapi.yaml", "utf8"));
    const ajv = new Ajv2020({ strict: false });
    (formatsPlugin as unknown as (a: Ajv2020) => void)(ajv);
    ajv.addSchema(spec, "api");
    const read = async (about: string) => {
      const res = await api(about);
      const validate = ajv.getSchema("api#/components/schemas/Flows")!;
      validate(res.body);
      expect([res.status, validate.errors ?? []]).toEqual([200, []]);
      return res.body;
    };
    const THREAD = "https://acme.slack.com/archives/C1/p1796549775000001";
    const nothing = { flows: [], more: false };

    it("answers an id, a ticket and a thread alike, each step with its state, error and what it waits for", async () => {
      const f = await event();
      await run(f);
      const t = await ticket(f, { issue_key: "OPS-1" });
      await asksFor(f, t);
      await action(f);
      const other = randomUUID();
      await asksFor(other, t);
      await job(f, { state: "failed", result: { status: "failed", reason: "tests <b>failed</b>" } });
      const body = await read(f);
      const time = expect.stringMatching(/^\d{4}-.*Z$/);
      expect(body).toEqual({
        more: false,
        flows: [
          {
            id: f,
            status: "stuck",
            private: [],
            noEvent: false,
            meets: [other],
            steps: [
              { what: "event triage.alert", state: "done", status: "ended", since: time },
              { what: "run of kb", state: "done", status: "ended", since: time },
              { what: "action restart_deployment", state: "pending", status: "waiting", since: time, waits: { for: "people", until: time } },
              { what: "action create_ticket for OPS-1", state: "succeeded", status: "ended", since: time },
              { what: "ticket OPS-1", state: "created", status: "ended", since: time },
              { what: "code job in app", state: "failed", status: "stuck", since: time, reason: "failed", error: "tests <b>failed</b>" },
            ],
          },
        ],
      });
      expect(JSON.stringify(body)).not.toMatch(/SECRET|UOWNER/);
      expect((await read("ops-1")).flows.find((x: any) => x.id === f)).toEqual(body.flows[0]);
      expect((await read(THREAD)).flows.find((x: any) => x.id === f)).toEqual(body.flows[0]);
      approvers = "an owner or on-call of payments";
      expect((await read(f)).flows[0].steps[2].waits.people).toBe(approvers);
      approvers = "<@UOWNER>";
    });

    it("tells the status alone of what not everyone may read", async () => {
      const f = await event();
      await run(f, { state: "failed", route: "hidden-route" }, "5 minutes", "CPRIVATE", PTS);
      await run(f, { state: "running", route: "secret-route", private: true });
      await action(f, { channel: "D1" });
      const body = await read(f);
      expect(body.flows).toMatchObject([{ id: f, status: "stuck", private: ["stuck", "running", "waiting"], steps: [{ what: "event triage.alert" }] }]);
      expect(JSON.stringify(body)).not.toMatch(/hidden|secret|restart_deployment/);
    });

    it("answers a flow of which nothing may be shown like one that is unknown", async () => {
      const unknown = await api(randomUUID());
      expect(unknown).toEqual({ status: 200, body: nothing });
      const places = [
        ["CPRIVATE", PTS],
        ["CSHARED", "8.000001"],
        ["D1", "8.000002"],
        ["CBROKEN", "8.000003"],
      ] as const;
      for (const [channel, ts] of places) {
        const f = await event({}, "60 minutes", {}, channel, ts);
        const t = await ticket(f, { issue_key: `SEC-${ts.length}` });
        await asksFor(f, t, { channel, thread_ts: ts });
        const [s, us] = ts.split(".");
        // In Slack its own thread says that there is a private step. Here the asker may not be in it.
        for (const about of [f, `SEC-${ts.length}`, `https://acme.slack.com/archives/${channel}/p${s}${us}`]) expect([about, await api(about)]).toEqual([about, unknown]);
        await sql("DELETE FROM actions");
        await sql("DELETE FROM tickets");
      }
      // An ephemeral run in a public thread, and a request without a run to tell.
      const e = await request({ state: "dead" });
      expect(await say()).toContain("event slack.task");
      expect([await api(e), await api(THREAD)]).toEqual([unknown, unknown]);
      await run(e, { event_id: e, private: true });
      expect([await api(e), await api(THREAD)]).toEqual([unknown, unknown]);
      await sql("UPDATE runs SET private = false");
      expect((await read(THREAD)).flows[0].steps.map((s: any) => s.what)).toEqual(["run of kb", "event slack.task"]);
      // Too many to read says nothing more.
      const many = randomUUID();
      await sql("INSERT INTO runs (flow_id, origin, keys, work, route, state, asked_at, private) SELECT $1, gen_random_uuid(), '{k}', 'chat', 'r', 'done', now(), true FROM generate_series(1, 400)", [
        many,
      ]);
      expect(await api(many)).toEqual(unknown);
    });

    it("says whether a waiting run waits for a timer or for an outcome", async () => {
      const f = await event();
      const future = new Date(Date.now() + 3_600_000).toISOString();
      const waitingFor = (list: unknown[]) => JSON.stringify({ for: list, missing: [], at: new Date().toISOString() });
      await run(f, { state: "waiting", waiting_for: { for: [{ kind: "timer", id: "t1", at: future }], missing: [], at: new Date().toISOString() } });
      const step = (await read(f)).flows[0].steps.find((s: any) => s.what === "run of kb");
      expect(step).toMatchObject({ what: "run of kb", state: "waiting", status: "waiting", waits: { for: "time", until: expect.stringMatching(/^\d{4}-.*Z$/) } });
      expect(Math.abs(Date.parse(step.waits.until) - Date.parse(future))).toBeLessThan(1000);
      await sql("UPDATE runs SET waiting_for = $1::jsonb", [waitingFor([{ kind: "action", id: "a1" }])]);
      const outcome = (await read(f)).flows[0].steps.find((s: any) => s.what === "run of kb");
      expect(outcome).toMatchObject({ what: "run of kb", state: "waiting", status: "waiting", waits: { for: "outcome" } });
      expect(outcome.waits).not.toHaveProperty("until");
    });

    it("has its neighbours' key, method and errors", async () => {
      expect(await api("OPS-1", { key: "x".repeat(40) })).toMatchObject({ status: 401, body: { detail: { code: "unauthorized" } } });
      expect(await api("OPS-1", { method: "POST" })).toMatchObject({ status: 405 });
      expect(await api(undefined, { path: `/${randomUUID()}` })).toMatchObject({ status: 404 });
      for (const about of [undefined, "", "why is it stuck", "x".repeat(3000)])
        expect(await api(about)).toMatchObject({ status: 400, body: { detail: { code: "bad_request", message: expect.stringMatching(/^(about: |give a flow id)/) } } });
      workspace = false;
      for (const about of [await event(), randomUUID()]) expect(await api(about)).toMatchObject({ status: 503, body: { detail: { code: "unavailable", message: expect.stringContaining("Slack") } } });
      workspace = true;
    });
  });

  it("says what it leaves out", async () => {
    await event();
    const f = await event();
    for (let i = 0; i < 15; i++) await run(f);
    await action(f);
    const text = await say();
    expect(text).toContain("Left out: 1 request that ended");
    expect(text).toContain("…and 5 more, those that have ended first");
    expect(text).toContain("action restart_deployment: pending");
  });

  it("counts a flow once for each reason, and what ended badly for a day", async () => {
    const f = await event();
    for (const kind of ["code", "command"]) await job(f, { state: "queued", kind }, "3 days");
    for (const when of ["25 hours", "23 hours"]) {
      await event({ state: "dead" }, when);
      await ticket(randomUUID(), { state: "unknown" }, { settled_at: ago(when) });
      await action(randomUUID(), { state: "unknown" }, {}, when);
      await run(randomUUID(), { state: "failed" }, when);
      await reply(randomUUID(), { state: "failed" }, when);
    }
    expect(await counted()).toEqual({ unclaimed: 1, dead: 1, unknown: 2, failed: 2 });
    for (let i = 0; i < 2; i++) await run(null, { state: "failed" });
    expect(await counted()).toMatchObject({ failed: 4 });
  });

  it("publishes every reason, and nothing while the database is away", async () => {
    await event({ state: "dead" }, "1 hour");
    const o = { places: {} as never, jobPlace: () => undefined, cfg: { identity: { emailDomains: [] } }, log: quiet };
    let [away, tried] = [false, 0];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = createFlows({ ...o, db: { transaction: async (fn: never) => (tried++, away ? Promise.reject(new Error("away")) : db.transaction(fn)) } as never });
    try {
      vi.advanceTimersByTime(1);
      await expect.poll(() => f.render().slice(2)).toEqual(["unclaimed", "lease_lost", "dead", "unknown", "failed"].map((r) => `moose_flows_stuck{reason="${r}"} ${r === "dead" ? 1 : 0}`));
      away = true;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tried).toBe(2);
      expect(f.render()).toEqual([]);
    } finally {
      vi.useRealTimers();
      await f.stop();
    }
  });
});
