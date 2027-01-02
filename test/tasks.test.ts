import { PgIdentities } from "../src/identity/store.js";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { Ajv2020 } from "ajv/dist/2020.js";
import formatsPlugin from "ajv-formats";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { loadConfig } from "../src/config/index.js";
import { Database, DatabaseUnavailable, pgTx } from "../src/db/index.js";
import { migrate, MIGRATIONS_DIR } from "../src/db/migrate.js";
import { createPortServer, type PortServer } from "../src/entries/http.js";
import { PgInbox } from "../src/inbox/pg.js";
import type { SlackIdentity } from "../src/integrations/slack.js";
import { PgWorkspaceJobs } from "../src/job-queue/pg-store.js";
import { PgReplyOutbox } from "../src/replies/store.js";
import { PgSessions } from "../src/sessions/pg.js";
import type { Audience } from "../src/sessions/visibility.js";
import type { Tx } from "../src/store/index.js";
import { sessionKey } from "../src/store/sessions.js";
import { Router } from "../src/router/index.js";
import { buildRoutes } from "../src/router/registry.js";
import { createTasksApi } from "../src/tasks/api.js";
import { TaskCommands } from "../src/tasks/commands.js";
import { nextFiring, routineSchedules } from "../src/tasks/schedules.js";
import { PgTasks, type Task } from "../src/tasks/store.js";
import { PgTimers } from "../src/timers/store.js";

it("gives a routine's next firing in its time zone, over DST changes too", () => {
  const at = (schedule: string, timeZone: string, now: string) => nextFiring({ schedule, timeZone }, Date.parse(now));
  expect(at("0 9 * * *", "Asia/Shanghai", "2026-12-26T00:59:00Z")).toBe("2026-12-26T01:00:00Z");
  expect(at("0 9 * * *", "Asia/Shanghai", "2026-12-26T01:00:00Z")).toBe("2026-12-27T01:00:00Z");
  expect(at("0 8 * * MON", "Europe/Berlin", "2026-12-26T00:00:00Z")).toBe("2026-12-28T07:00:00Z");
  // 02:30 does not exist on 2026-03-08 in New York: a CronJob does not fire that day.
  expect(at("30 2 * * *", "America/New_York", "2026-03-07T08:00:00Z")).toBe("2026-03-09T06:30:00Z");
  expect(at("30 1 * * *", "America/New_York", "2026-10-31T12:00:00Z")).toBe("2026-11-01T05:30:00Z");
});

it("gives a suspended routine no next run", () => {
  const routine = { enabled: false, trigger: { schedule: "0 9 * * *", timeZone: "UTC" }, owner: { slack: "C1" }, delivery: { slack: [{ channel: "C2" }] } };
  expect(routineSchedules({ daily: routine } as never)).toEqual([{ name: "daily", schedule: "0 9 * * *", timeZone: "UTC", enabled: false, nextRunAt: null, owner: "C1", targets: ["slack:C2"] }]);
});

it("routes /api/v1/write-controls past the task API, whichever is listed first", async () => {
  const route = (name: string) => async (_req: unknown, res: ServerResponse) => void res.end(name);
  const server = createPortServer({ routes: { "/api/v1/": route("tasks"), "/api/v1/write-controls": route("controls") }, log: quiet, name: "test" });
  await server.listen(0, "127.0.0.1");
  const at = `http://127.0.0.1:${(server.server.address() as { port: number }).port}/api/v1`;
  expect(await (await fetch(`${at}/write-controls/stop`)).text()).toBe("controls");
  expect(await (await fetch(`${at}/tasks`)).text()).toBe("tasks");
  await server.close(10);
});

it("needs the database and a long key of each caller's own", () => {
  const load = (config: string, env: Record<string, string> = {}) =>
    loadConfig({ MOOSE_CONFIG: "c.yaml", SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", DATABASE_URL: "postgres://db", ...env }, () => config);
  const callers = "tasksApi: { callers: { console: { keyFromEnv: K } } }";
  const config = `database: { urlFromEnv: DATABASE_URL }\n${callers}`;
  expect(load(config, { K: KEY }).secrets.tasksApiKeys).toEqual({ console: [KEY] });
  expect(() => load(callers, { K: KEY })).toThrow("needs database");
  expect(() => load(config, { K: "short" })).toThrow("at least");
  expect(() => load(`${config}\njobQueue: { runners: { a: { keyFromEnv: K, kinds: [code] } } }`, { K: KEY })).toThrow("another");
});

it("answers `tasks` by trigger, to the sender alone, and never by the model", async () => {
  const sent: unknown[] = [];
  const notifier = { reply: async () => void sent.push("reply"), react: async () => {}, ephemeral: async (_t: unknown, user: string, text: string) => void sent.push([user, text]) };
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;
  const routes = buildRoutes({ cfg: { routes: {} }, skills: [], context: () => undefined, notifier, log, tasks: () => ({ run: async (task) => `ran ${task.text}` }) });
  const route = routes.find((r) => r.name === "tasks")!;
  expect(route.offered!({} as never)).toBe(false);
  for (const text of ["tasks", "tasks add", "tasks add check the quota."])
    expect(
      route.triggers.some((t) => t.test(text)),
      text,
    ).toBe(true);
  for (const text of ["what tasks are open?", "tasks are failing"])
    expect(
      route.triggers.some((t) => t.test(text)),
      text,
    ).toBe(false);
  await new Router({ botName: "bot", notifier, routes, log }).handle({ id: "e", source: "slack", actor: { id: "U1" }, text: "tasks", reply: { kind: "slack", channel: "C1" } });
  expect(sent).toEqual([["U1", "ran tasks"]]);
});

it("reads nothing once the last stream left, and misses no change for one that joins before the next read", async () => {
  vi.useFakeTimers();
  let reads = 0;
  let changed: unknown[] = [];
  const api = createTasksApi({
    keys: { console: [KEY] },
    cfg: { routines: {}, jobQueue: { runners: {} } } as never,
    db: { transaction: async (fn) => fn({} as Tx) },
    tasks: { changed: async () => (reads++, changed) } as never,
    flows: {} as never,
    log: quiet,
    streamMs: 100,
  });
  const open = async () => {
    const sent: string[] = [];
    const res = Object.assign(new EventEmitter(), { headersSent: false, writeHead: () => (res.headersSent = true), write: (text: string) => sent.push(text), end: () => {} });
    await api.route({ url: "/api/v1/stream", method: "GET", headers: { authorization: `Bearer ${KEY}` } } as IncomingMessage, res as never);
    expect(sent).toEqual(["event: ready\ndata: {}\n\n"]);
    return { sent, leave: () => res.emit("close") };
  };
  try {
    const first = await open();
    await vi.advanceTimersByTimeAsync(100);
    expect(reads).toBe(2);
    first.leave();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toBe(2);

    const second = await open();
    second.leave();
    const third = await open();
    changed = [{ id: "a" }];
    await vi.advanceTimersByTimeAsync(100);
    expect(third.sent.slice(1)).toEqual(['event: task\ndata: {"id":"a"}\n\n']);
    expect(second.sent).toHaveLength(1);
  } finally {
    api.stop();
    vi.useRealTimers();
  }
});

it("reads again for the next stream when the only client left during the first read", async () => {
  let reads = 0;
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const api = createTasksApi({
    keys: { console: [KEY] },
    cfg: { routines: {}, jobQueue: { runners: {} } } as never,
    db: { transaction: async (fn) => fn({} as Tx) },
    tasks: { changed: async () => (++reads === 1 && (await held), []) } as never,
    flows: {} as never,
    log: quiet,
  });
  const open = () => {
    const res = Object.assign(new EventEmitter(), { headersSent: false, destroyed: false, writeHead: () => (res.headersSent = true), write: () => true, end: () => {} });
    return { res, done: api.route({ url: "/api/v1/stream", method: "GET", headers: { authorization: `Bearer ${KEY}` } } as IncomingMessage, res as never) };
  };
  const first = open();
  first.res.destroyed = true;
  first.res.emit("close");
  release();
  await first.done;
  await open().done;
  expect(reads).toBe(2);
  api.stop();
});

// MOOSE_TEST_DATABASE_URL: see test/database.test.ts.
const admin = process.env.MOOSE_TEST_DATABASE_URL;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const spec = parse(readFileSync(new URL("../docs/api/tasks.openapi.yaml", import.meta.url), "utf8"));
const ajv = new Ajv2020({ strict: false });
(formatsPlugin as unknown as (a: Ajv2020) => void)(ajv);
ajv.addSchema(spec, "api");
/** Fails unless `body` is what the OpenAPI definition says. */
function conforms(name: string, body: unknown) {
  const validate = ajv.getSchema(`api#/components/schemas/${name}`)!;
  validate(body);
  expect(validate.errors ?? []).toEqual([]);
}

const org: Audience = { kind: "org" };
const secret: Audience = { kind: "place", place: "slack:T1:CPRIVATE" };
const SECRET_TEXT = "restricted-body-7f3a";
const KEY = "k".repeat(40);
async function until(what: () => boolean) {
  while (!what()) await sleep(10);
}

describe.skipIf(!admin)("tasks on PostgreSQL", () => {
  const name = `t_${randomBytes(6).toString("hex")}`;
  const sessions = new PgSessions();
  const jobs = new PgWorkspaceJobs();
  const timers = new PgTimers();
  const inbox = new PgInbox();
  const tasks = new PgTasks({ jobs, timers, inbox });
  let db: Database;
  let api: ReturnType<typeof createTasksApi>;
  let port: PortServer;
  let base: string;

  async function server(text: string) {
    const c = new pg.Client({ connectionString: admin });
    await c.connect();
    try {
      await c.query(text);
    } finally {
      await c.end();
    }
  }
  beforeAll(async () => {
    await server(`CREATE DATABASE ${name}`);
    const url = new URL(admin!);
    url.pathname = `/${name}`;
    await migrate({ url: url.href, log: quiet });
    db = new Database({ url: url.href, poolSize: 8, queryTimeoutMs: 20_000, log: quiet, migrationsDir: MIGRATIONS_DIR });
    api = createTasksApi({
      keys: { console: [KEY] },
      cfg: { routines: {}, jobQueue: { runners: { "coder-1": { keyFromEnv: "X", kinds: ["code"], hosts: ["gitlab"] } } } },
      db,
      tasks,
      flows: {} as never,
      log: quiet,
    });
    port = createPortServer({ routes: { "/api/v1/": api.route }, log: quiet, name: "test" });
    await port.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${(port.server.address() as { port: number }).port}/api/v1`;
  });
  afterAll(async () => {
    api.stop();
    await port.close(10);
    await db.close();
    await server(`DROP DATABASE ${name} WITH (FORCE)`);
  });

  const tx = <T>(fn: (tx: Tx) => Promise<T>) => db.transaction(fn);
  const sql = (text: string, values?: unknown[]) => tx((t) => pgTx(t).query(text, values));
  beforeEach(async () => {
    await sql(
      "TRUNCATE identity_accounts, identity_link_codes, identities, tasks, task_events, runner_seen, sessions, session_keys, session_merges, session_entries, inbox_events, session_leases, reply_outbox, timers, workspace_jobs",
    );
  });

  async function task(title = "payment-api 5xx", o: { owner?: string; team?: string } = {}) {
    return tx(async (t) => {
      const { sessionId } = await sessions.resolve(t, sessionKey.alert("acme", randomUUID()));
      const { id } = await tasks.create(t, { sessionId, title, source: "alert", actor: "test", ...o });
      return { id, sessionId };
    });
  }
  const state = async (id: string) => (await tx((t) => tasks.get(t, id)))!.state;
  const enqueue = (sessionId: string) => tx((t) => jobs.enqueue(t, { idempotencyKey: randomUUID(), sessionId, kind: "code", spec: { goal: SECRET_TEXT } }));
  const claim = () => tx((t) => jobs.claim(t, { kind: "code", runnerId: "coder-1", ttlMs: 60_000 }));
  const finish = (lease: { jobId: string; epoch: number }, to: "succeeded" | "failed") => tx((t) => jobs.complete(t, lease, { state: to, result: { log: SECRET_TEXT } }));
  const event = (sessionId: string, kind = "slack_message") => tx((t) => inbox.add(t, { source: "slack", dedupeKey: randomUUID(), sessionId, kind, payload: { text: SECRET_TEXT } }));

  const call = async (path: string, o: RequestInit & { key?: string; actor?: string } = {}) => {
    const res = await fetch(`${base}${path}`, { ...o, headers: { authorization: `Bearer ${o.key ?? KEY}`, ...(o.actor && { "x-moose-actor": o.actor }) } });
    return { status: res.status, body: (await res.json()) as any };
  };
  const post = (path: string, body?: unknown, actor = "alex@example.com") => call(path, { method: "POST", actor, ...(body !== undefined && { body: JSON.stringify(body) }) });

  it("derives every state from the records", async () => {
    const { id, sessionId } = await task();
    expect(await state(id)).toBe("waiting_human");
    await enqueue(sessionId);
    expect(await state(id)).toBe("queued");
    const first = (await claim())!;
    expect(await state(id)).toBe("running");
    await finish(first.lease, "failed");
    expect(await state(id)).toBe("failed");
    await enqueue(sessionId);
    await finish((await claim())!.lease, "succeeded");
    // The job's wake-up event has no handler: it is not work waiting.
    await event(sessionId, "job_done");
    expect(await state(id)).toBe("done");

    const other = await task("follow up");
    await tx((t) => timers.schedule(t, { sessionId: other.sessionId, key: "k1", dueAt: new Date("2030-01-01T00:00:00Z"), purpose: "check", data: {} }));
    expect((await tx((t) => tasks.get(t, other.id)))!).toMatchObject({
      state: "waiting_external",
      nextCheckAt: "2030-01-01T00:00:00.000Z",
      nextStep: { by: "code", text: "Moose checks again at 2030-01-01T00:00:00.000Z" },
    });
    const lease = await tx((t) => inbox.acquire(t, other.sessionId, "pod", 60_000));
    expect(await state(other.id)).toBe("running");
    await tx((t) => inbox.release(t, lease!));
    await event(other.sessionId);
    expect(await state(other.id)).toBe("queued");
    await tx((t) => tasks.cancel(t, other.id, "test"));
    expect(await state(other.id)).toBe("cancelled");
  });

  it("fails on a dead event, until a later one is done, and retries it", async () => {
    const { id, sessionId } = await task();
    await event(sessionId);
    const got = (await tx((t) => inbox.claim(t, { holder: "pod", ttlMs: 60_000 })))!;
    await tx(async (t) => {
      await inbox.fail(
        t,
        got.lease,
        got.events.map((e) => e.id),
        { error: SECRET_TEXT },
      );
      await inbox.release(t, got.lease);
    });
    expect(await state(id)).toBe("failed");
    const retried = await post(`/tasks/${id}/retry`);
    expect(retried.body).toMatchObject({ state: "queued" });
    const again = (await tx((t) => inbox.claim(t, { holder: "pod", ttlMs: 60_000 })))!;
    expect(again.events[0]!.attempts).toBe(1);
  });

  it("finds records of a session merged into the task's, and gives the merged session no second task", async () => {
    const a = await task();
    const other = await tx((t) => sessions.resolve(t, sessionKey.slack("T1", "C1", "1.1")));
    await enqueue(other.sessionId);
    await tx((t) => sessions.merge(t, { from: other.sessionId, into: a.sessionId, confirmedBy: "alex" }));
    expect(await state(a.id)).toBe("queued");
    expect(await tx((t) => tasks.create(t, { sessionId: other.sessionId, title: "x", source: "slack", actor: "test" }))).toEqual({ id: a.id, created: false });
  });

  it("never returns a restricted body, only that there is one", async () => {
    const { id, sessionId } = await task();
    await tx(async (t) => {
      await sessions.append(t, { sessionId, kind: "message", body: SECRET_TEXT, visibility: secret });
      await sessions.append(t, { sessionId, kind: "conclusion", body: "memory leak", visibility: org });
      await timers.schedule(t, { sessionId, key: "k", dueAt: new Date("2030-01-01T00:00:00Z"), purpose: SECRET_TEXT, data: { q: SECRET_TEXT } });
      await pgTx(t).query("INSERT INTO reply_outbox (idempotency_key, session_id, target, body, state) VALUES ('r', $1, '{\"kind\":\"slack\"}', $2, 'sent')", [sessionId, JSON.stringify(SECRET_TEXT)]);
      await new PgReplyOutbox().add(t, { idempotencyKey: "n", sessionId, target: { kind: "slack" }, body: {}, skip: "not allowed" });
    });
    await enqueue(sessionId);
    await event(sessionId);
    const timeline = await call(`/tasks/${id}/timeline`);
    conforms("Timeline", timeline.body);
    expect(timeline.body.items.filter((i: any) => i.type === "entry")).toMatchObject([{ restricted: true }, { restricted: false, body: "memory leak" }]);
    expect(timeline.body.items.map((i: any) => i.type).sort()).toEqual(["change", "entry", "entry", "event", "job", "reply", "reply", "timer"]);
    expect(timeline.body.items.filter((i: any) => i.type === "reply" && i.state === "skipped")).toMatchObject([{ reason: "not allowed" }]);
    for (const path of ["/tasks", `/tasks/${id}`, `/tasks/${id}/timeline`, "/schedules", "/runners"]) {
      expect(JSON.stringify((await call(path)).body)).not.toContain(SECRET_TEXT);
    }
  });

  it("answers as the OpenAPI definition says, and only to a key", async () => {
    const { id, sessionId } = await task("a", { owner: "alex@example.com", team: "sre" });
    await enqueue(sessionId);
    await claim();
    await tx((t) => jobs.seen(t, "coder-1"));
    await task("b");

    const list = await call("/tasks");
    conforms("TaskList", list.body);
    // Waiting for a person first.
    expect(list.body.tasks.map((t: Task) => t.title)).toEqual(["b", "a"]);
    expect((await call("/tasks?state=running,queued&owner=alex@example.com&team=sre&source=alert")).body.tasks).toHaveLength(1);
    expect((await call("/tasks?state=done")).body.tasks).toEqual([]);
    expect((await call("/tasks?limit=1&offset=1")).body.tasks.map((t: Task) => t.title)).toEqual(["a"]);
    conforms("TaskDetail", (await call(`/tasks/${id}`)).body);
    conforms("Schedules", (await call("/schedules")).body);
    const runners = await call("/runners");
    conforms("Runners", runners.body);
    expect(runners.body.runners[0]).toMatchObject({ name: "coder-1", online: true, running: [{ kind: "code" }] });

    for (const [path, status] of [
      ["/tasks?state=nope", 400],
      ["/tasks/x", 404],
      [`/tasks/${randomUUID()}/timeline`, 404],
      ["/nope", 404],
      [`/tasks/${id}/notes`, 405],
    ] as const) {
      const r = await call(path);
      expect([path, r.status]).toEqual([path, status]);
      conforms("Error", r.body);
    }
    expect((await call("/tasks", { key: "wrong" })).status).toBe(401);
    expect((await call(`/tasks/${id}/cancel`, { method: "POST" })).status).toBe(400);
    expect((await post(`/tasks/${id}/retry`)).status).toBe(409);
    expect((await post(`/tasks/${id}/notes`, {})).status).toBe(400);
  });

  it("keeps a person's next step over an agent's, and records who changed what", async () => {
    const { id } = await task();
    expect(await tx((t) => tasks.suggestNextStep(t, id, "from a private channel", secret))).toBe(false);
    await tx((t) => tasks.suggestNextStep(t, id, "check the pods", org));
    expect((await call(`/tasks/${id}`)).body.nextStep).toEqual({ text: "check the pods", by: "agent" });
    await post(`/tasks/${id}/notes`, { note: "looking", nextStep: "roll back" });
    await tx((t) => tasks.suggestNextStep(t, id, "restart it", org));
    expect((await call(`/tasks/${id}`)).body).toMatchObject({ nextStep: { text: "roll back", by: "person" }, suggestedNextStep: "restart it" });
    const changes = (await call(`/tasks/${id}/timeline`)).body.items.filter((i: any) => i.type === "change");
    expect(changes.map((c: any) => [c.action, c.actor])).toEqual([
      ["create", "test"],
      ["next_step", "agent"],
      ["note", "console:alex@example.com"],
      ["next_step", "console:alex@example.com"],
      ["suggest", "agent"],
    ]);
    expect(changes[3]).toMatchObject({ before: { nextStep: "check the pods", by: "agent" }, after: { nextStep: "roll back", by: "person" } });
    expect(changes.every((c: any) => c.at)).toBe(true);
    expect((await post(`/tasks/${id}/notes`, { nextStep: null })).body.nextStep).toEqual({ text: "Someone needs to take it", by: "code" });
  });

  it("cancels jobs and timers, and retries with the same job", async () => {
    const { id, sessionId } = await task();
    await enqueue(sessionId);
    await tx((t) => timers.schedule(t, { sessionId, key: "c", dueAt: new Date("2030-01-01T00:00:00Z"), purpose: "p", data: {} }));
    const cancelled = await post(`/tasks/${id}/cancel`);
    expect(cancelled.body).toMatchObject({ state: "cancelled", nextStep: null });
    expect((await tx((t) => jobs.list(t, sessionId))).map((j) => j.state)).toEqual(["cancelled"]);
    expect(await tx((t) => timers.pending(t, sessionId))).toEqual([]);
    expect((await post(`/tasks/${id}/cancel`)).status).toBe(409);
    expect((await post(`/tasks/${id}/retry`)).body.state).toBe("queued");
    expect((await tx((t) => jobs.list(t, sessionId))).map((j) => [j.state, j.spec])).toEqual([
      ["cancelled", { goal: SECRET_TEXT }],
      ["queued", { goal: SECRET_TEXT }],
    ]);
  });

  it("pushes a changed task to the stream within seconds", async () => {
    const { id, sessionId } = await task();
    await withApi(
      (_n, run) => run(),
      async (at) => {
        const res = await fetch(`${at}/stream`, { headers });
        const reader = res.body!.getReader();
        let text = "";
        const until = async (part: string) => {
          while (!text.includes(part)) text += new TextDecoder().decode((await reader.read()).value);
        };
        await until("event: ready");
        const started = Date.now();
        await enqueue(sessionId);
        await until("event: task");
        await until('"state":"queued"');
        expect(text).toContain(id);
        expect(Date.now() - started).toBeLessThan(5000);
      },
    );
  });

  /** `tasks` commands from a Slack account with `identity`, a company member unless told otherwise. */
  const commander = (identity: Partial<SlackIdentity> = {}, emailDomains: string[] = []) => {
    const commands = new TaskCommands({ db, tasks, log: quiet, emailDomains });
    const slack = {
      botWorkspace: async () => ({ teamId: "T1" }),
      userIdentity: async () => ({ bot: false, deleted: false, guest: false, stranger: false, teamId: "T1", ...identity }),
    };
    return (text: string, thread?: string) =>
      commands.run({ id: "e", source: "slack", actor: { id: "U1" }, text, reply: { kind: "slack", channel: "CPRIVATE" }, ...(thread && { thread: { ts: thread } }) }, slack);
  };

  it("refuses guests, external and app accounts, to read and to add", async () => {
    await task("internal incident");
    for (const who of [{ guest: true }, { stranger: true }, { appUser: true }, { bot: true }, { deleted: true }, { teamId: "T2" }]) {
      const say = commander(who);
      for (const reply of [await say("tasks"), await say("tasks add mine", "9.9")]) {
        expect(reply, JSON.stringify(who)).toContain("Only company members");
      }
    }
    expect(await commander({ email: "kim@other.example" }, ["example.com"])("tasks")).toContain("Only company members");
    expect(await commander({ email: "kim@example.com" }, ["example.com"])("tasks")).toContain("internal incident");
    expect(await tx((t) => tasks.list(t))).toHaveLength(1);
    // Fails closed without Slack's answer.
    const commands = new TaskCommands({ db, tasks, log: quiet, emailDomains: [] });
    expect(await commands.run({ id: "e", source: "slack", actor: { id: "U1" }, text: "tasks", reply: { kind: "slack", channel: "C1" } }, undefined)).toContain("couldn't ask Slack");
  });

  it("makes a thread a task from Slack, and lists open ones without their bodies", async () => {
    const say = commander();
    expect(await say("tasks")).toBe("No open tasks.");
    expect(await say("tasks add")).toContain("in the thread");
    expect(await say("tasks add check &lt;!channel&gt; quota", "1.1")).toContain("Made this thread a task");
    expect(await say("tasks add", "1.1")).toContain("a task already");
    const listed = await say("Tasks?");
    expect(listed).toContain("*waiting human* check &lt;!channel&gt; quota (slack:U1");
    expect((await tx((t) => tasks.list(t)))[0]).toMatchObject({ source: "slack", owner: "slack:U1" });
    // A configured trigger brings other words here.
    expect(await say("todo list")).toContain("quota");
  });

  it("records the email Slack returns, so that the task is found by its owner", async () => {
    const say = commander({ email: "Kim@example.com" }, ["example.com"]);
    await say("tasks add quota", "1.1");
    expect((await tx((t) => tasks.list(t, { owner: "kim@example.com" }))).map((t) => t.title)).toEqual(["quota"]);
    expect(await tx((t) => new PgIdentities().find(t, { platform: "slack", account: "U1" }))).toMatchObject({ email: "kim@example.com", source: "platform" });
    // An admin's binding stands over Slack's address.
    await tx((t) => new PgIdentities().link(t, { platform: "slack", account: "U1" }, "kim.lee@example.com", "admin"));
    await say("tasks add disk", "2.2");
    expect((await tx((t) => tasks.list(t, { owner: "kim.lee@example.com" }))).map((t) => t.title)).toEqual(["disk"]);
  });

  it("stores a title as typed, not as Slack sends it", async () => {
    await commander()("tasks add fix Q&amp;A p99 &gt; 2s, see <https://wiki.example.com/x|the runbook>", "2.2");
    expect((await tx((t) => tasks.list(t)))[0]!.title).toBe("fix Q&A p99 > 2s, see the runbook");
  });

  it("reopens a cancelled thread's task on `tasks add`", async () => {
    const say = commander();
    await say("tasks add quota", "1.1");
    const [{ id }] = (await tx((t) => tasks.list(t))) as [Task];
    await tx((t) => tasks.cancel(t, id, "test"));
    expect(await say("tasks add", "1.1")).toContain("Reopened");
    expect(await state(id)).toBe("waiting_human");
    const timeline = (await call(`/tasks/${id}/timeline`)).body;
    conforms("Timeline", timeline);
    expect(timeline.items.at(-1)).toMatchObject({ action: "reopen", after: { state: "waiting_human" } });
  });

  it("does not take punctuation for a title", async () => {
    await commander()("tasks add?!", "1.1");
    expect((await tx((t) => tasks.list(t)))[0]!.title).toMatch(/^Slack thread in channel /);
  });

  it("keeps a title and a next step on one line", async () => {
    const say = commander();
    await say("tasks add quota\n• *done*  ship it", "1.1");
    const [{ id }] = (await tx((t) => tasks.list(t))) as [Task];
    await post(`/tasks/${id}/notes`, { note: "two\nlines", nextStep: "roll\n\nback" });
    expect((await tx((t) => tasks.get(t, id)))!.nextStep!.text).toBe("roll back");
    await tx((t) => tasks.note(t, id, "test", { nextStep: null }));
    await tx((t) => tasks.suggestNextStep(t, id, "page\nthem", { kind: "org" }));
    expect((await tx((t) => tasks.get(t, id)))!.nextStep!.text).toBe("page them");
    expect((await say("tasks", "1.1")).split("\n").filter((l) => l.startsWith("•"))).toHaveLength(1);
  });

  it("keeps records of one instant in the order they were written", async () => {
    const { id, sessionId } = await task();
    await post(`/tasks/${id}/notes`, { note: "looking", nextStep: "roll back" });
    await event(sessionId, "first");
    await event(sessionId, "second");
    for (const table of ["task_events SET at", "inbox_events SET created_at"]) await sql(`UPDATE ${table} = '2026-01-01T00:00:00Z'`);
    const items = (await call(`/tasks/${id}/timeline`)).body.items;
    expect(items.map((i: any) => i.action ?? i.kind)).toEqual(["create", "note", "next_step", "first", "second"]);
  });

  it("orders and dates tasks by the latest change of their records", async () => {
    const older = await task("older");
    await enqueue(older.sessionId);
    const claimed = (await claim())!;
    const newer = await task("newer");
    await enqueue(newer.sessionId);
    await sql("UPDATE workspace_jobs SET state = 'failed' WHERE session_id = $1", [newer.sessionId]);
    const before = (await tx((t) => tasks.get(t, older.id)))!.updatedAt;
    await finish(claimed.lease, "failed");
    const listed = await tx((t) => tasks.list(t));
    expect(listed.map((t) => t.title)).toEqual(["older", "newer"]);
    expect(listed[0]!.updatedAt > before).toBe(true);
  });

  // Compiling these queries takes longer than the statement timeout.
  it("runs the task queries without JIT", async () => {
    for (const read of [(t: Tx) => tasks.list(t), (t: Tx) => tasks.changed(t), (t: Tx) => tasks.timers(t)]) {
      const jit = await tx(async (t) => {
        await read(t);
        return (await pgTx(t).query<{ jit: string }>("SHOW jit")).rows[0]!.jit;
      });
      expect(jit).toBe("off");
    }
  });

  it("lists pending timers by due time, each with the task of its merged sessions", async () => {
    const session = async (n: number) => (await tx((t) => sessions.resolve(t, sessionKey.slack("T1", "C1", `${n}.1`)))).sessionId;
    const merge = (from: string, into: string) => tx((t) => sessions.merge(t, { from, into, confirmedBy: "alex" }));
    const a = await task("a");
    const b = await task("b");
    const [mid, leaf, sibling, alone] = [await session(1), await session(2), await session(3), await session(4)];
    await merge(leaf, mid);
    await merge(mid, a.sessionId);
    await merge(sibling, a.sessionId);
    const on = [a.sessionId, leaf, sibling, b.sessionId, alone, "not-a-session", a.sessionId.toUpperCase()];
    for (const [i, sessionId] of [...on.entries()].reverse()) await tx((t) => timers.schedule(t, { sessionId, key: `k${i}`, dueAt: new Date(Date.UTC(2030, 0, i + 1)), purpose: "check", data: {} }));
    const listed = async () => (await tx((t) => tasks.timers(t))).map((x) => x.title);
    expect(await listed()).toEqual(["a", "a", "a", "b", null, null, null]);
    // Two tasks in one tree: the lower id.
    await merge(b.sessionId, a.sessionId);
    const first = a.id < b.id ? "a" : "b";
    expect(await listed()).toEqual([first, first, first, first, null, null, null]);
  });

  it("gives a timer the lower-id task from below a root that has none", async () => {
    const session = async (n: number) => (await tx((t) => sessions.resolve(t, sessionKey.slack("T1", "C1", `${n}.1`)))).sessionId;
    const merge = (from: string, into: string) => tx((t) => sessions.merge(t, { from, into, confirmedBy: "alex" }));
    const [root, mid, leaf] = [await session(1), await session(2), await session(3)];
    const [high, low] = [await session(4), await session(5)];
    // Fixed ids, and the higher one made and merged first: only the id picks "low".
    for (const [id, sid, title] of [
      ["ffffffff-ffff-4fff-8fff-ffffffffffff", high, "high"],
      ["00000000-0000-4000-8000-000000000001", low, "low"],
    ]) {
      await sql(`INSERT INTO tasks (id, session_id, title, source) VALUES ('${id}', '${sid}', '${title}', 'slack')`);
    }
    await merge(high, mid);
    await merge(mid, root);
    await tx((t) => timers.schedule(t, { sessionId: root, key: "k", dueAt: new Date(Date.UTC(2030, 0, 1)), purpose: "check", data: {} }));
    const listed = async () => (await tx((t) => tasks.timers(t))).map((x) => x.title);
    expect(await listed()).toEqual(["high"]);
    await merge(low, leaf);
    await merge(leaf, root);
    expect(await listed()).toEqual(["low"]);
  });

  it("reads for the timers only the tasks and sessions they belong to", async () => {
    await sql("INSERT INTO sessions (id) SELECT md5(i::text)::uuid FROM generate_series(1, 12000) i");
    // 2,000 chains of merges, leaf to middle to root, and timers on 500 of the leaves. A recursive term joined flat
    // reads every merged session, not only those 500 chains.
    await sql("UPDATE sessions SET merged_into = md5((i - 1)::text)::uuid FROM generate_series(1, 6000) i WHERE id = md5(i::text)::uuid AND i % 3 <> 1");
    await sql("INSERT INTO tasks (session_id, title, source) SELECT id, 'x', 'slack' FROM sessions WHERE merged_into IS NULL");
    await sql("INSERT INTO timers (key, session_id, due_at, purpose, data) SELECT i::text, md5(i::text)::uuid::text, now(), 'x', '{}' FROM generate_series(3, 1500, 3) i");
    await sql("ANALYZE");
    const read = await tx(async (t) => {
      // The counters also hold what this connection has not reported yet, so take the difference.
      const rowsRead = async () => {
        const { rows } = await pgTx(t).query<{ n: number }>("SELECT sum(seq_tup_read + coalesce(idx_tup_fetch, 0))::int AS n FROM pg_stat_xact_user_tables WHERE relname IN ('tasks', 'sessions')");
        return rows[0]!.n;
      };
      const before = await rowsRead();
      expect((await tasks.timers(t)).filter((x) => x.title === "x")).toHaveLength(500);
      return (await rowsRead()) - before;
    });
    // Lookups read 3,000: each chain up, its two merged sessions down again, its task.
    expect(read).toBeLessThan(4500);
  });

  it("streams a task from below a changed root, until the merge is undone", async () => {
    const session = async (n: number) => (await tx((t) => sessions.resolve(t, sessionKey.slack("T1", "C1", `${n}.1`)))).sessionId;
    const merge = (from: string, into: string) => tx((t) => sessions.merge(t, { from, into, confirmedBy: "alex" }));
    const a = await task("a");
    const [mid, root] = [await session(1), await session(2)];
    const { mergeId } = await merge(a.sessionId, mid);
    const top = await merge(mid, root);
    const age = async () => {
      await sql("UPDATE tasks SET updated_at = now() - interval '1 hour'");
      await sql("UPDATE session_merges SET merged_at = now() - interval '1 hour', undone_at = undone_at - interval '1 hour'");
      await sql("UPDATE inbox_events SET changed_at = now() - interval '1 hour'");
    };
    const changed = async () => (await tx((t) => tasks.changed(t))).map((x) => x.id);
    await age();
    expect(await changed()).toEqual([]);
    await event(root);
    expect(await changed()).toEqual([a.id]);
    await tx((t) => sessions.unmerge(t, { mergeId: top.mergeId, actor: "alex" }));
    await tx((t) => sessions.unmerge(t, { mergeId, actor: "alex" }));
    await age();
    await event(root);
    expect(await changed()).toEqual([]);
  });

  it("reads for the stream only what changed lately", async () => {
    const quietOne = await task("quiet");
    const busy = await task("busy");
    await sql("UPDATE tasks SET updated_at = now() - interval '1 hour'");
    expect(await tx((t) => tasks.changed(t))).toEqual([]);
    await enqueue(busy.sessionId);
    expect((await tx((t) => tasks.changed(t))).map((t) => t.id)).toEqual([busy.id]);
    expect(await state(quietOne.id)).toBe("waiting_human");
  });

  it("cuts and cleans text PostgreSQL would refuse", async () => {
    const { id } = await task(`${"x".repeat(199)}\u{1F600}`);
    expect((await tx((t) => tasks.get(t, id)))!.title).toBe(`${"x".repeat(199)}\uFFFD`);
    expect((await post(`/tasks/${id}/notes`, { note: "a\ud800b", nextStep: "\udc00" })).status).toBe(200);
  });

  it("stores no secret of a title, note or next step", async () => {
    const canary = `glpat-${"c4n4".repeat(6)}`;
    const { id } = await task(`outage ${canary}`);
    expect((await post(`/tasks/${id}/notes`, { note: `saw ${canary}`, nextStep: `rotate ${canary}` })).status).toBe(200);
    const rows = JSON.stringify([(await sql("SELECT t::text AS row FROM tasks t")).rows, (await sql("SELECT e::text AS row FROM task_events e")).rows]);
    expect(rows).toContain("saw [REDACTED]");
    expect(rows).toContain("rotate [REDACTED]");
    expect(rows).not.toContain(canary);
    expect(JSON.stringify((await call(`/tasks/${id}/timeline`)).body)).not.toContain(canary);
  });

  it("retries the newer failure, and never an event that later work superseded", async () => {
    const die = async (sessionId: string) => {
      await event(sessionId);
      const got = (await tx((t) => inbox.claim(t, { holder: "pod", ttlMs: 60_000 })))!;
      await tx(async (t) => {
        await inbox.fail(
          t,
          got.lease,
          got.events.map((e) => e.id),
          { error: "x" },
        );
        await inbox.release(t, got.lease);
      });
    };
    // A job failed, then an event died: the event is what runs again.
    const a = await task("a");
    await enqueue(a.sessionId);
    await finish((await claim())!.lease, "failed");
    await die(a.sessionId);
    await tx((t) => tasks.retry(t, a.id, "test"));
    expect((await tx((t) => jobs.list(t, a.sessionId))).map((j) => j.state)).toEqual(["failed"]);
    expect((await sql("SELECT state FROM inbox_events WHERE session_id = $1", [a.sessionId])).rows).toEqual([{ state: "queued" }]);

    // An event died, a later one was done: reopening the cancelled task runs nothing.
    await sql("TRUNCATE inbox_events, session_leases, workspace_jobs");
    const b = await task("b");
    await die(b.sessionId);
    await event(b.sessionId);
    const got = (await tx((t) => inbox.claim(t, { holder: "pod", ttlMs: 60_000 })))!;
    await tx(async (t) => {
      await inbox.complete(
        t,
        got.lease,
        got.events.map((e) => e.id),
      );
      await inbox.release(t, got.lease);
    });
    await tx((t) => tasks.cancel(t, b.id, "test"));
    await tx((t) => tasks.retry(t, b.id, "test"));
    expect((await sql("SELECT state FROM inbox_events WHERE session_id = $1 ORDER BY seq", [b.sessionId])).rows.map((r) => r.state)).toEqual(["dead", "done"]);
  });

  /**
   * An API of its own on a database whose transactions a test can hold back or fail. It returns with its streams ended
   * and no read running: one left over would deadlock with the next test's TRUNCATE.
   */
  async function withApi(transaction: <T>(n: number, run: () => Promise<T>) => Promise<T>, test: (base: string, api: ReturnType<typeof createTasksApi>) => Promise<void>) {
    let n = 0;
    const running = new Set<Promise<unknown>>();
    const tracked = <T>(fn: (t: Tx) => Promise<T>) => {
      const done = db.transaction(fn);
      running.add(done);
      return done.finally(() => running.delete(done));
    };
    const own = createTasksApi({
      keys: { console: [KEY] },
      cfg: { routines: {}, jobQueue: { runners: {} } },
      db: { transaction: <T>(fn: (t: Tx) => Promise<T>) => transaction(++n, () => tracked(fn)) },
      tasks,
      flows: {} as never,
      log: quiet,
      streamMs: 20,
    });
    const server = createPortServer({ routes: { "/api/v1/": own.route }, log: quiet, name: "test" });
    await server.listen(0, "127.0.0.1");
    try {
      await test(`http://127.0.0.1:${(server.server.address() as { port: number }).port}/api/v1`, own);
    } finally {
      own.stop();
      await server.close(10);
      await Promise.allSettled(running);
    }
  }
  const headers = { authorization: `Bearer ${KEY}`, "x-moose-actor": "alex" };
  const gate = () => {
    let open!: () => void;
    const shut = new Promise<void>((r) => (open = r));
    return { open, shut };
  };

  it("answers a write from its own transaction, so that a resend is not asked for after it committed", async () => {
    const { id } = await task();
    await withApi(
      (n, run) => (n > 1 ? Promise.reject(new DatabaseUnavailable("gone")) : run()),
      async (at) => {
        const res = await fetch(`${at}/tasks/${id}/notes`, { method: "POST", headers, body: JSON.stringify({ note: "n" }) });
        expect(res.status).toBe(200);
      },
    );
  });

  it("drops a stream whose client left during the first read, and ends one that stop() overtook", async () => {
    const first = gate();
    let reads = 0;
    await withApi(
      async (_n, run) => {
        reads++;
        await first.shut;
        return run();
      },
      async (at) => {
        const abort = new AbortController();
        const left = fetch(`${at}/stream`, { headers, signal: abort.signal }).catch(() => {});
        await until(() => reads === 1);
        abort.abort();
        await left;
        await sleep(50);
        first.open();
        await sleep(200);
        expect(reads).toBe(1);
      },
    );
    const second = gate();
    let started = false;
    await withApi(
      async (_n, run) => {
        started = true;
        await second.shut;
        return run();
      },
      async (at, own) => {
        const res = fetch(`${at}/stream`, { headers });
        await until(() => started);
        own.stop();
        second.open();
        expect((await res).status).toBe(503);
      },
    );
  });

  it("shares the first read between streams that arrive together", async () => {
    const first = gate();
    let reads = 0;
    await withApi(
      async (_n, run) => {
        reads++;
        await first.shut;
        return run();
      },
      async (at) => {
        const abort = new AbortController();
        const both = [1, 2].map(() => fetch(`${at}/stream`, { headers, signal: abort.signal }));
        await sleep(200);
        expect(reads).toBe(1);
        first.open();
        await Promise.all(both);
        abort.abort();
      },
    );
  });

  // Wall-clock: run it on a quiet machine, not among the suite on a shared runner.
  it.runIf(process.env.MOOSE_TEST_PERF)(
    "lists 5000 tasks with a P95 under 500 ms",
    async () => {
      // Each with a finished job, four events and a sent reply; a tenth also with a queued job and a pending timer.
      await tx(async (t) => {
        const q = (text: string) => pgTx(t).query(text);
        await q("CREATE TEMP TABLE seed ON COMMIT DROP AS SELECT gen_random_uuid() AS sid, n FROM generate_series(1, 5000) n");
        await q("INSERT INTO sessions (id) SELECT sid FROM seed");
        await q("INSERT INTO tasks (session_id, title, source) SELECT sid, 'task ' || n, 'alert' FROM seed");
        await q("INSERT INTO session_leases (session_id) SELECT sid::text FROM seed");
        await q("INSERT INTO workspace_jobs (idempotency_key, session_id, kind, spec, state) SELECT 'a' || n, sid, 'code', '{}', 'succeeded' FROM seed");
        await q("INSERT INTO workspace_jobs (idempotency_key, session_id, kind, spec) SELECT 'b' || n, sid, 'code', '{}' FROM seed WHERE n % 10 = 0");
        await q("INSERT INTO inbox_events (source, dedupe_key, session_id, kind, payload, state) SELECT 's', n || '-' || i, sid::text, 'k', '{}', 'done' FROM seed, generate_series(1, 4) i");
        await q("INSERT INTO reply_outbox (idempotency_key, session_id, target, body, state) SELECT 'r' || n, sid::text, '{}', '{}', 'sent' FROM seed");
        await q("INSERT INTO timers (key, session_id, due_at, purpose, data) SELECT 't' || n, sid::text, now() + interval '1 day', 'check', '{}' FROM seed WHERE n % 10 = 0");
      });
      await sql("ANALYZE");
      const took: number[] = [];
      for (let i = 0; i < 40; i++) {
        const started = performance.now();
        const res = await call(i % 2 ? "/tasks?state=waiting_human,queued&limit=200" : "/tasks");
        took.push(performance.now() - started);
        expect(res.body.tasks.length).toBeGreaterThan(0);
      }
      const p95 = took.sort((a, b) => a - b)[Math.ceil(took.length * 0.95) - 1]!;
      console.log(`task list, 5000 tasks: p95 ${p95.toFixed(0)} ms, max ${took.at(-1)!.toFixed(0)} ms`);
      expect(p95).toBeLessThan(500);
      await sql("UPDATE tasks SET updated_at = now() - interval '1 hour'");
      for (const table of ["workspace_jobs", "inbox_events", "reply_outbox", "timers", "session_leases"]) await sql(`UPDATE ${table} SET changed_at = now() - interval '1 hour'`);
      const started = performance.now();
      await tx((t) => tasks.changed(t));
      console.log(`stream read with nothing changed: ${(performance.now() - started).toFixed(0)} ms`);
    },
    60_000,
  );
});
