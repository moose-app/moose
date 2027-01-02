import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runQueueRunner, type QueueRunnerOptions } from "../runner/queue-client.js";
import { codeChangesIssues, codeChangesSchema } from "../src/config/code-changes.js";
import { loadConfig } from "../src/config/index.js";
import { Database, DatabaseUnavailable, pgTx } from "../src/db/index.js";
import { migrate } from "../src/db/migrate.js";
import { PgInbox } from "../src/inbox/pg.js";
import { createPortServer, type PortServer } from "../src/entries/http.js";
import { PgWorkspaceJobs } from "../src/job-queue/pg-store.js";
import { createJobQueue, type JobQueueOptions } from "../src/job-queue/queue.js";
import type { NewEvent } from "../src/store/inbox.js";
import type { Tx } from "../src/store/index.js";
import type { NewJob } from "../src/store/jobs.js";
import { PgWriteControls } from "../src/write-controls/postgres.js";
import { createJobGate } from "../src/write-controls/gate.js";
import type { Freeze } from "../src/store/write-controls.js";
import { compositionContract, workspaceJobsContract } from "./contracts/store.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const KEYS = { review: "review-key-".padEnd(40, "r"), codeA: "code-a-key-".padEnd(40, "a"), codeB: "code-b-key-".padEnd(40, "b") };
const RUNNERS = {
  "review-pod": { keys: [KEYS.review], kinds: ["review" as const] },
  "code-a": { keys: [KEYS.codeA], kinds: ["code" as const] },
  "code-b": { keys: [KEYS.codeB], kinds: ["code" as const] },
};
const TASKS_KEY = "tasks-key-".padEnd(40, "t");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(get: () => T | Promise<T>, ms = 8000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ; await wait(20)) {
    const v = await get();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error("timed out waiting");
  }
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as { port: number };
  await new Promise((r) => s.close(r));
  return port;
}

describe("job queue config", () => {
  const load = (config: string, env: Record<string, string> = {}) =>
    loadConfig({ MOOSE_CONFIG: "c.yaml", SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", DATABASE_URL: "postgres://db", ...env }, () => config);
  const config = "database: { urlFromEnv: DATABASE_URL }\njobQueue: { runners: { a: { keyFromEnv: A, kinds: [code] }, b: { keyFromEnv: B, kinds: [review] } } }";

  it("gives each runner its own key and kinds", () => {
    expect(load(config, { A: KEYS.codeA, B: KEYS.review }).secrets.runners).toEqual({
      a: { keys: [KEYS.codeA], kinds: ["code"], hosts: ["github", "gitlab"] },
      b: { keys: [KEYS.review], kinds: ["review"], hosts: ["github", "gitlab"] },
    });
  });

  it("refuses an unknown or empty hosts list", () => {
    for (const hosts of ["[bitbucket]", "[]"]) {
      expect(() => load(config.replace("kinds: [review]", `kinds: [review], hosts: ${hosts}`), { A: KEYS.codeA, B: KEYS.review })).toThrow("hosts");
    }
  });

  it("refuses code changes when no code runner serves GitLab", () => {
    const runners = { c: { kinds: ["code"], hosts: ["github"] } };
    const issues = codeChangesIssues({
      codeChanges: codeChangesSchema.parse({ repos: { app: { project: "a/b" } } }),
      database: {},
      gitlab: { projects: ["a/b"] },
      jobQueue: { runners },
      writeControls: { sre: ["U1"] },
    });
    expect(issues.map((i) => i.message)).toEqual(["needs a jobQueue runner of kind code that serves gitlab"]);
  });

  it("refuses a shared or short key, and runners without the database", () => {
    expect(() => load(config, { A: KEYS.codeA, B: KEYS.codeA })).toThrow("its own");
    expect(() => load(config, { A: "short", B: KEYS.review })).toThrow("32 characters");
    expect(() => load("jobQueue: { runners: { a: { keyFromEnv: A, kinds: [code] } } }", { A: KEYS.codeA })).toThrow("needs database");
  });

  it("is empty without the section", () => {
    expect(load("{}").secrets.runners).toEqual({});
  });
});

// As test/database.test.ts: MOOSE_TEST_DATABASE_URL, a superuser.
const admin = process.env.MOOSE_TEST_DATABASE_URL;

const pgInbox = new PgInbox();
/** The real inbox, whose `add` a test can make fail. */
const testInbox = Object.assign(new PgInbox(), {
  broken: false,
  async add(tx: Tx, e: NewEvent) {
    if (this.broken) throw new Error("inbox down");
    return pgInbox.add(tx, e);
  },
});

describe.skipIf(!admin)("job queue on PostgreSQL", () => {
  const name = `jobs_${randomBytes(6).toString("hex")}`;
  const jobs = new PgWorkspaceJobs();
  let db: Database;
  const cleanups: (() => unknown)[] = [];

  async function sql(url: string, text: string) {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      return await c.query(text);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    await sql(admin!, `CREATE DATABASE ${name}`);
    const url = Object.assign(new URL(admin!), { pathname: `/${name}` }).href;
    await migrate({ url, log: quiet });
    db = new Database({ url, poolSize: 8, queryTimeoutMs: 2000, log: quiet });
  });
  const reset = () => db.transaction(async (tx) => void (await pgTx(tx).query("TRUNCATE workspace_jobs, inbox_events, session_leases, runner_seen")));
  beforeEach(async () => {
    testInbox.broken = false;
    await reset();
  });
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
  });
  afterAll(async () => {
    await db?.close();
    await sql(admin!, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });

  workspaceJobsContract(async () => {
    await reset();
    return { db, store: jobs };
  });

  compositionContract(async () => {
    await reset();
    return { db, jobs, inbox: pgInbox };
  });

  const enqueue = async (kind: NewJob["kind"] = "code") => (await db.transaction((tx) => jobs.enqueue(tx, { idempotencyKey: randomUUID(), sessionId: randomUUID(), kind, spec: { goal: "fix" } }))).id;
  const job = async (id: string) => (await db.transaction((tx) => jobs.get(tx, id)))!;
  const events = () => db.transaction(async (tx) => (await pgTx(tx).query("SELECT source, dedupe_key, kind, payload FROM inbox_events")).rows);

  /** A Moose serving the runners' routes. */
  async function moose(o: Partial<JobQueueOptions> = {}, port = 0) {
    let draining = false;
    const queue = createJobQueue({ runners: RUNNERS, db, jobs, inbox: testInbox, mayClaim: async () => true, isDraining: () => draining, log: quiet, pollWaitMs: 200, heartbeatSec: 0.05, ...o });
    const server: PortServer = createPortServer({ routes: { "/runners/v1/": queue.route }, log: quiet, name: "test", drainAnswers503: false });
    await server.listen(port, "127.0.0.1");
    const address = server.server.address() as { port: number };
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = draining = true;
      queue.stop();
      await server.close(0);
    };
    cleanups.push(close);
    const url = `http://127.0.0.1:${address.port}`;
    const post = async (key: string, path: string, body: unknown) => {
      const res = await fetch(`${url}/runners/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, connection: "close" }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as any };
    };
    const drain = () => void (draining = true);
    return { url, port: address.port, queue, close, post, drain };
  }

  function runner(url: string, key: string, execute: QueueRunnerOptions["execute"], o: Partial<QueueRunnerOptions> = {}) {
    const stop = new AbortController();
    const done = runQueueRunner({
      url,
      key,
      kind: "code",
      execute,
      signal: stop.signal,
      log: quiet,
      allowHttp: true,
      sleep: (ms, signal) =>
        new Promise((r) => {
          // Backoffs shortened.
          const t = setTimeout(r, Math.min(ms, 50));
          signal.addEventListener("abort", () => (clearTimeout(t), r(undefined)), { once: true });
        }),
      ...o,
    });
    const end = async () => {
      stop.abort();
      await done;
    };
    cleanups.push(end);
    return end;
  }

  it("is wired up by the server: a finished job's event lands in the inbox", async () => {
    const config = join(mkdtempSync(join(tmpdir(), "jobs-")), "config.yaml");
    const relay = await freePort();
    const api = await freePort();
    writeFileSync(
      config,
      `slack: { port: ${await freePort()} }\npeerRelay: { port: ${relay} }\ndatabase: { urlFromEnv: DATABASE_URL }\njobQueue: { runners: { a: { keyFromEnv: A, kinds: [code] } } }\no2Gateway: { port: ${api} }\ntasksApi: { callers: { console: { keyFromEnv: T } } }`,
    );
    const env = {
      PATH: process.env.PATH,
      MOOSE_CONFIG: config,
      SLACK_BOT_TOKEN: "x",
      SLACK_SIGNING_SECRET: "y",
      DATABASE_URL: Object.assign(new URL(admin!), { pathname: `/${name}` }).href,
      A: KEYS.codeA,
      T: TASKS_KEY,
    };
    const server = spawn(process.execPath, ["--import", "tsx", "--import", "./test/fixtures/slack-stub.mjs", "src/index.ts"], { env, stdio: "ignore" });
    cleanups.push(() => server.kill("SIGKILL"));
    const id = await enqueue();
    runner(`http://127.0.0.1:${relay}`, KEYS.codeA, async () => ({ state: "succeeded", result: {} }));
    await until(async () => (await job(id)).state === "succeeded", 40_000);
    expect(await events()).toEqual([{ source: "job", dedupe_key: id, kind: "job_done", payload: { jobId: id } }]);
    // Without agent runs the task API has the port to itself, and knows the runner that just called.
    const res = await fetch(`http://127.0.0.1:${api}/api/v1/runners`, { headers: { authorization: `Bearer ${TASKS_KEY}` } });
    expect(await res.json()).toMatchObject({ runners: [{ name: "a", online: true }] });
  }, 60_000);

  it("claims and heartbeats when the runner cannot be recorded", async () => {
    const broken = Object.assign(new PgWorkspaceJobs(), { seen: async () => Promise.reject(new Error("locked")) });
    const m = await moose({ jobs: broken });
    const id = await enqueue();
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`${m.url}/runners/v1/${path}`, { method: "POST", headers: { authorization: `Bearer ${KEYS.codeA}` }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as any };
    };
    const claimed = await post("claim", { kind: "code" });
    expect(claimed.body.job.id).toBe(id);
    expect((await post(`jobs/${id}/heartbeat`, { epoch: claimed.body.lease.epoch })).status).toBe(200);
  });

  it("gives concurrent runners different jobs", async () => {
    const m = await moose();
    const ids = [await enqueue(), await enqueue()].sort();
    const replies = await Promise.all([KEYS.codeA, KEYS.codeB, KEYS.codeA].map((k) => m.post(k, "/claim", { kind: "code" })));
    expect(
      replies
        .map((r) => r.body.job?.id)
        .filter(Boolean)
        .sort(),
    ).toEqual(ids);
  });

  it("sends each host's review job to the runner that serves it", async () => {
    const yaml =
      "database: { urlFromEnv: DATABASE_URL }\njobQueue: { runners: { cloud: { keyFromEnv: A, kinds: [review], hosts: [github] }, site: { keyFromEnv: B, kinds: [review], hosts: [gitlab] } } }";
    const env = { MOOSE_CONFIG: "c.yaml", SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", DATABASE_URL: "postgres://db", A: KEYS.codeA, B: KEYS.codeB };
    const m = await moose({ runners: loadConfig(env, () => yaml).secrets.runners! });
    const review = async (spec: NewJob["spec"]) => (await db.transaction((tx) => jobs.enqueue(tx, { idempotencyKey: randomUUID(), sessionId: randomUUID(), kind: "review", spec }))).id;
    // The GitLab job is the older one, so a claim by age alone would give it to the first caller.
    const gitlab = await review({ project: "group/app" });
    const github = await review({ provider: "github", project: "owner/repo" });
    const claim = async (key: string) => (await m.post(key, "/claim", { kind: "review" })).body.job?.id;
    expect(await claim(KEYS.codeA)).toBe(github);
    expect(await claim(KEYS.codeA)).toBeUndefined();
    expect(await claim(KEYS.codeB)).toBe(gitlab);
  });

  it("does not wait behind a job another transaction has claimed", async () => {
    const first = await enqueue();
    const second = await enqueue();
    const claim = (tx: Tx) => jobs.claim(tx, { kind: "code", runnerId: "r", ttlMs: 60_000 });
    await db.transaction(async (tx) => {
      expect((await claim(tx))!.job.id).toBe(first);
      // Another connection, while the first row is still locked.
      const other = new Database({ url: Object.assign(new URL(admin!), { pathname: `/${name}` }).href, poolSize: 1, queryTimeoutMs: 1000, log: quiet });
      try {
        expect((await other.transaction(claim))!.job.id).toBe(second);
      } finally {
        await other.close();
      }
    });
  });

  describe("under write controls", () => {
    const controls = new PgWriteControls();
    const stop = (level: "actions" | "writes") => db.transaction((tx) => controls.stop(tx, { level, scope: {}, actor: "U1", reason: "drill" }));
    const controlled = (freezes: Freeze[] = []) => moose({ mayClaim: createJobGate(controls, freezes) });
    beforeEach(() => db.transaction(async (tx) => void (await pgTx(tx).query("TRUNCATE write_controls"))));

    it("hands out no job of either kind while writes are stopped, and hands it out once resumed", async () => {
      const m = await controlled();
      const id = await enqueue();
      await enqueue("review");
      const stopId = await stop("writes");
      expect((await m.post(KEYS.codeA, "/claim", { kind: "code" })).body).toEqual({ job: null });
      expect((await m.post(KEYS.review, "/claim", { kind: "review" })).body).toEqual({ job: null });
      expect((await job(id)).state).toBe("queued");
      await db.transaction((tx) => controls.resume(tx, { stopId, actor: "U2", reason: "done" }));
      expect((await m.post(KEYS.codeA, "/claim", { kind: "code" })).body.job?.id).toBe(id);
    });

    it("goes on handing out jobs under an actions stop", async () => {
      const m = await controlled();
      const id = await enqueue();
      await stop("actions");
      expect((await m.post(KEYS.codeA, "/claim", { kind: "code" })).body.job?.id).toBe(id);
    });

    it("hands out no job during a change freeze", async () => {
      const m = await controlled([{ name: "release", start: new Date(Date.now() - 1000), end: new Date(Date.now() + 60_000), scope: {} }]);
      await enqueue();
      expect((await m.post(KEYS.codeA, "/claim", { kind: "code" })).body).toEqual({ job: null });
    });

    it("lets a running job heartbeat and report, but does not hand a lost one to another runner", async () => {
      const m = await moose({ mayClaim: createJobGate(controls, []), leaseMs: 100, graceMs: 0 });
      const id = await enqueue();
      const { body } = await m.post(KEYS.codeA, "/claim", { kind: "code" });
      await stop("writes");
      await wait(150);
      expect((await m.post(KEYS.codeB, "/claim", { kind: "code" })).body).toEqual({ job: null });
      expect(await m.post(KEYS.codeA, `/jobs/${id}/heartbeat`, { epoch: body.lease.epoch })).toEqual({ status: 200, body: { cancelled: false } });
      expect((await m.post(KEYS.codeA, `/jobs/${id}/complete`, { epoch: body.lease.epoch, state: "succeeded", result: {} })).status).toBe(200);
      expect((await job(id)).state).toBe("succeeded");
    });

    it("hands out no job when the controls cannot be read", async () => {
      const m = await controlled();
      const id = await enqueue();
      const rename = (from: string, to: string) => db.transaction(async (tx) => void (await pgTx(tx).query(`ALTER TABLE ${from} RENAME TO ${to}`)));
      await rename("write_controls", "write_controls_gone");
      try {
        const res = await m.post(KEYS.codeA, "/claim", { kind: "code" });
        expect(res.status).toBeGreaterThanOrEqual(500);
        expect(res.body.job).toBeUndefined();
      } finally {
        await rename("write_controls_gone", "write_controls");
      }
      expect((await job(id)).state).toBe("queued");
    });
  });

  it("refuses a review key a coding job, and another runner's job", async () => {
    const m = await moose();
    const id = await enqueue();
    expect(await m.post(KEYS.review, "/claim", { kind: "code" })).toMatchObject({ status: 403, body: { detail: { code: "kind_not_allowed" } } });
    expect((await m.post("nope", "/claim", { kind: "code" })).status).toBe(401);
    expect((await job(id)).state).toBe("queued");
    const { body } = await m.post(KEYS.codeA, "/claim", { kind: "code" });
    for (const key of [KEYS.review, KEYS.codeB]) {
      expect((await m.post(key, `/jobs/${id}/heartbeat`, { epoch: body.lease.epoch })).status).toBe(409);
      expect((await m.post(key, `/jobs/${id}/complete`, { epoch: body.lease.epoch, state: "succeeded", result: {} })).status).toBe(409);
    }
    expect((await job(id)).state).toBe("running");
  });

  it("answers a repeated result the same and writes one wake event", async () => {
    const m = await moose();
    const id = await enqueue();
    const { body } = await m.post(KEYS.codeA, "/claim", { kind: "code" });
    const send = (state: string, result: unknown) => m.post(KEYS.codeA, `/jobs/${id}/complete`, { epoch: body.lease.epoch, state, result });
    // What jsonb cannot hold is replaced, not refused.
    const first = await send("succeeded", { patch: "a\u0000b\ud800" });
    expect(first).toEqual({ status: 200, body: { state: "succeeded", result: { patch: "a\uFFFDb\uFFFD" } } });
    expect(await send("failed", null)).toEqual(first);
    expect(await events()).toEqual([{ source: "job", dedupe_key: id, kind: "job_done", payload: { jobId: id } }]);
  });

  it("cleans a spec jsonb would refuse, in the caller's transaction", async () => {
    const spec = { "go\u0000al\ud800": "fix \u0000 \ud83d" };
    const id = await db.transaction(async (tx) => (await jobs.enqueue(tx, { idempotencyKey: randomUUID(), sessionId: randomUUID(), kind: "code", spec })).id);
    expect((await job(id)).spec).toEqual({ "go\uFFFDal\uFFFD": "fix \uFFFD \uFFFD" });
  });

  it("limits the results one runner may be sending", async () => {
    const m = await moose();
    const path = `/jobs/${randomUUID()}/complete`;
    // Bodies that never end.
    const sending = [1, 2].map(() => {
      const req = request(`${m.url}/runners/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${KEYS.codeA}` } });
      req.on("error", () => {});
      req.write("{");
      return req;
    });
    cleanups.push(() => sending.forEach((r) => r.destroy()));
    await wait(200);
    const send = (key: string) => m.post(key, path, { epoch: 1, state: "succeeded", result: {} });
    expect(await send(KEYS.codeA)).toMatchObject({ status: 429, body: { detail: { code: "too_many_uploads" } } });
    expect((await send(KEYS.codeB)).status).toBe(409);
    sending.forEach((r) => r.destroy());
    await wait(200);
    expect((await send(KEYS.codeA)).status).toBe(409);
  });

  it("saves neither the result nor the event when one fails", async () => {
    const m = await moose();
    const id = await enqueue();
    const { body } = await m.post(KEYS.codeA, "/claim", { kind: "code" });
    const send = () => m.post(KEYS.codeA, `/jobs/${id}/complete`, { epoch: body.lease.epoch, state: "succeeded", result: {} });
    testInbox.broken = true;
    expect((await send()).status).toBe(500);
    expect((await job(id)).state).toBe("running");
    expect(await events()).toEqual([]);
    testInbox.broken = false;
    expect((await send()).status).toBe(200);
  });

  it("runs a killed runner's job again on another, and refuses the late result with 409", async () => {
    const m = await moose({ leaseMs: 300 });
    const id = await enqueue();
    // Killed: claims, then never heartbeats.
    const dead = (await m.post(KEYS.codeA, "/claim", { kind: "code" })).body;
    await wait(400);
    let release!: () => void;
    runner(m.url, KEYS.codeB, async (claimed) => {
      expect(claimed.attempt).toBe(2);
      await new Promise<void>((r) => (release = r));
      return { state: "succeeded", result: { by: "b" } };
    });
    await until(() => release);
    // Held past its lease by heartbeats.
    await wait(500);
    expect((await m.post(KEYS.codeA, `/jobs/${id}/complete`, { epoch: dead.lease.epoch, state: "succeeded", result: { by: "a" } })).status).toBe(409);
    expect((await m.post(KEYS.codeA, "/claim", { kind: "code" })).body).toEqual({ job: null });
    release();
    await until(async () => (await job(id)).state === "succeeded");
    expect(await job(id)).toMatchObject({ attempts: 2, runnerId: "code-b", result: { by: "b" } });
  });

  it("fails a job lost twice and wakes its session", async () => {
    const m = await moose({ leaseMs: 100 });
    const id = await enqueue();
    for (let i = 0; i < 2; i++) {
      expect((await m.post(KEYS.codeA, "/claim", { kind: "code" })).body.job.id).toBe(id);
      await wait(150);
    }
    // The first sweep of a Moose only gives the grace period.
    const swept = await moose({ leaseMs: 100, graceMs: 100 });
    await swept.queue.sweep();
    expect((await job(id)).state).toBe("running");
    await wait(150);
    await swept.queue.sweep();
    expect(await job(id)).toMatchObject({ state: "failed", attempts: 2 });
    expect(await events()).toHaveLength(1);
  });

  it("gives an expired lease a grace period after a restart", async () => {
    const before = await moose({ leaseMs: 100 });
    const id = await enqueue();
    const { body } = await before.post(KEYS.codeA, "/claim", { kind: "code" });
    await before.close();
    await wait(200);
    const after = await moose({ graceMs: 60_000 });
    expect((await after.post(KEYS.codeB, "/claim", { kind: "code" })).body).toEqual({ job: null });
    expect(await after.post(KEYS.codeA, `/jobs/${id}/heartbeat`, { epoch: body.lease.epoch })).toEqual({ status: 200, body: { cancelled: false } });
  });

  it.each(["a heartbeat", "another claim"])("gives the grace period again after an outage, with %s first", async (first) => {
    let down = false;
    const flaky = { transaction: <T>(fn: (tx: Tx) => Promise<T>) => (down ? Promise.reject(new DatabaseUnavailable("down")) : db.transaction(fn)) };
    const m = await moose({ db: flaky, leaseMs: 1000, graceMs: 60_000, outageMs: 500 });
    const id = await enqueue();
    const other = await enqueue();
    const { body } = await m.post(KEYS.codeA, "/claim", { kind: "code" });
    await m.post(KEYS.codeB, "/claim", { kind: "code" });
    down = true;
    expect(await m.post(KEYS.codeA, `/jobs/${id}/heartbeat`, { epoch: body.lease.epoch })).toMatchObject({ status: 503, body: { detail: { code: "unavailable" } } });
    await wait(1100);
    down = false;
    // A heartbeat that gets through first must not hide the outage from the next claim.
    if (first === "a heartbeat") expect((await m.post(KEYS.codeA, `/jobs/${id}/heartbeat`, { epoch: body.lease.epoch })).status).toBe(200);
    expect((await m.post(KEYS.codeB, "/claim", { kind: "code" })).body).toEqual({ job: null });
    expect((await job(other)).attempts).toBe(1);
  });

  it("does not restart the grace period for one failed transaction", async () => {
    let fail = false;
    const flaky = { transaction: <T>(fn: (tx: Tx) => Promise<T>) => (fail ? Promise.reject(new DatabaseUnavailable("timeout")) : db.transaction(fn)) };
    const m = await moose({ db: flaky, leaseMs: 100 });
    const id = await enqueue();
    const { body } = await m.post(KEYS.codeA, "/claim", { kind: "code" });
    await wait(200);
    fail = true;
    expect((await m.post(KEYS.codeA, `/jobs/${id}/heartbeat`, { epoch: body.lease.epoch })).status).toBe(503);
    fail = false;
    expect((await m.post(KEYS.codeB, "/claim", { kind: "code" })).body.job).toMatchObject({ id, attempt: 2 });
  });

  it("claims nothing for a runner that stopped waiting", async () => {
    const m = await moose({ pollWaitMs: 4000 });
    const gone = new AbortController();
    const claim = fetch(`${m.url}/runners/v1/claim`, { method: "POST", headers: { authorization: `Bearer ${KEYS.codeA}` }, body: JSON.stringify({ kind: "code" }), signal: gone.signal });
    await wait(200);
    gone.abort();
    await expect(claim).rejects.toThrow();
    await wait(100);
    const id = await enqueue();
    // Past the poll's next look at the queue.
    await wait(1500);
    expect(await job(id)).toMatchObject({ state: "queued", attempts: 0 });
  });

  it("answers a waiting claim 503 once it drains", async () => {
    const m = await moose({ pollWaitMs: 4000 });
    const claim = m.post(KEYS.codeA, "/claim", { kind: "code" });
    await wait(200);
    m.drain();
    expect(await claim).toMatchObject({ status: 503, body: { detail: { code: "shutting_down" } } });
  });

  it("limits the claims one runner may have waiting", async () => {
    const m = await moose({ pollWaitMs: 500 });
    const claim = (key = KEYS.codeA) => m.post(key, "/claim", { kind: "code" });
    const replies = await Promise.all([1, 2, 3, 4, 5].map(() => claim()));
    expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 429]);
    expect((await claim(KEYS.codeB)).status).toBe(200);
    expect((await claim()).status).toBe(200);
  });

  /** `fetch`, except where `answer` gives a response of its own. */
  const answering =
    (answer: (path: string) => Response | undefined): typeof fetch =>
    async (input, init) =>
      answer(new URL(String(input)).pathname) ?? fetch(input, init);

  it("keeps a result that a proxy refuses as too large", async () => {
    const m = await moose();
    const id = await enqueue();
    let refusals = 2;
    runner(m.url, KEYS.codeA, async () => ({ state: "succeeded", result: { patch: "p" } }), {
      fetch: answering((path) => (path.endsWith("/complete") && refusals-- > 0 ? new Response("<html>413 Request Entity Too Large</html>", { status: 413 }) : undefined)),
    });
    // Two reads could straddle the claim.
    await until(async () => ["succeeded", "failed"].includes((await job(id)).state));
    expect(await job(id)).toMatchObject({ state: "succeeded", result: { patch: "p" } });
  });

  it.each([
    ["fails while heartbeats get through", 503, /\/complete$/],
    ["is not served to this runner", 404, /\/(complete|heartbeat)$/],
  ])("lets a job go when its result %s", async (_name, status, refused) => {
    const m = await moose();
    const first = await enqueue();
    const second = await enqueue();
    const ran: string[] = [];
    runner(
      m.url,
      KEYS.codeA,
      async (claimed) => {
        ran.push(claimed.id);
        await wait(150);
        return { state: "succeeded", result: {} };
      },
      { giveUpMs: 300, fetch: answering((path) => (path.includes(first) && refused.test(path) ? new Response("no", { status }) : undefined)) },
    );
    await until(async () => (await job(second)).state === "succeeded");
    expect(ran).toEqual([first, second]);
    expect((await job(first)).state).toBe("running");
  });

  it("keeps the result through a restart of Moose and delivers it", async () => {
    const before = await moose({ leaseMs: 300 });
    const id = await enqueue();
    let release!: () => void;
    let executions = 0;
    const warnings: string[] = [];
    runner(
      before.url,
      KEYS.codeA,
      async () => {
        executions++;
        await new Promise<void>((r) => (release = r));
        return { state: "succeeded", result: { kept: true } };
      },
      { giveUpMs: 300, log: { ...quiet, warn: (_: unknown, msg?: string) => void warnings.push(msg ?? "") } },
    );
    await until(() => release);
    await before.close();
    release();
    await until(() => warnings.includes("result not delivered yet"));
    // Down longer than the lease.
    await wait(400);
    const after = await moose({ graceMs: 2000 }, before.port);
    after.queue.start();
    await until(async () => (await job(id)).state === "succeeded");
    expect(await job(id)).toMatchObject({ attempts: 1, result: { kept: true } });
    expect(executions).toBe(1);
  });

  it("stops the work of a cancelled job and sends nothing", async () => {
    const m = await moose();
    const id = await enqueue();
    let aborted = false;
    let running = false;
    runner(m.url, KEYS.codeA, async (_job, signal) => {
      running = true;
      await new Promise((r) => signal.addEventListener("abort", r, { once: true }));
      aborted = true;
      return { state: "failed", result: null };
    });
    await until(() => running);
    await db.transaction((tx) => jobs.cancel(tx, id));
    await until(() => aborted);
    await wait(100);
    expect((await job(id)).state).toBe("cancelled");
    expect(await events()).toEqual([]);
  });

  it("leaves a stopped runner's job to run again", async () => {
    const m = await moose();
    const id = await enqueue();
    let running = false;
    const stop = runner(m.url, KEYS.codeA, async (_job, signal) => {
      running = true;
      await new Promise((r) => signal.addEventListener("abort", r, { once: true }));
      return { state: "failed", result: { error: "interrupted" } };
    });
    await until(() => running);
    await stop();
    expect((await job(id)).state).toBe("running");
  });

  it("records a throwing job as failed, and replaces a result Moose refuses", async () => {
    const m = await moose();
    const thrown = await enqueue();
    runner(m.url, KEYS.codeA, async () => {
      throw new Error("boom");
    });
    await until(async () => (await job(thrown)).state === "failed");
    expect((await job(thrown)).result).toEqual({ error: "boom" });
    // Stops the first runner, then queues what only the second is to see.
    await cleanups.pop()!();
    const huge = await enqueue();
    runner(m.url, KEYS.codeA, async () => ({ state: "succeeded", result: "x".repeat(17 * 1024 * 1024) }));
    await until(async () => (await job(huge)).state === "failed", 15_000);
    expect((await job(huge)).result).toEqual({ error: "Moose refused the result: HTTP 413" });
  });
});

it("refuses to send the key over http unless allowed", async () => {
  await expect(
    runQueueRunner({ url: "http://moose.example.com", key: "k", kind: "code", execute: async () => ({ state: "failed", result: null }), signal: AbortSignal.abort(), log: quiet }),
  ).rejects.toThrow("https");
});
