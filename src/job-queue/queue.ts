import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "pino";
import type { z } from "zod";
import { header, HttpError, keyMatches, readBody, sendJson, type Route } from "../entries/http.js";
import { DatabaseUnavailable } from "../db/tx.js";
import { inFlow } from "../sessions/cause.js";
import type { SessionLog } from "../sessions/log.js";
import type { Inbox } from "../store/inbox.js";
import { LeaseLost, type Json, type Transactor, type Tx } from "../store/index.js";
import type { Job, JobHost, JobKind } from "../store/jobs.js";
import type { JobStore } from "./pg-store.js";
import { claimRequestSchema, completeRequestSchema, GRACE_MS, HEARTBEAT_SEC, heartbeatRequestSchema, LEASE_MS, MAX_RESULT_BYTES, POLL_WAIT_MS, RUNNER_PATH } from "./protocol.js";

// Moose's side of the job queue: the runners' routes and the sweep that fails lost jobs. A finished job and the event
// that wakes its session are written in one transaction.

const SWEEP_MS = 30_000;
const TICK_MS = 1_000;
const REAP_LIMIT = 20;
/** Claims waiting at once per runner and Pod: each one queries the database every second. */
const MAX_POLLS = 4;
/** Results being received at once per runner and Pod: each holds several copies of up to 16 MB. */
const MAX_UPLOADS = 2;
const MAX_REQUEST_BYTES = 1024;
const JOB_PATH = new RegExp(`^${RUNNER_PATH}/jobs/([0-9a-f-]{36})/(heartbeat|complete)$`);

export interface RunnerAccess {
  /** The current key and, during a rotation, the next. */
  keys: readonly string[];
  kinds: readonly JobKind[];
  /** Absent: every host. */
  hosts?: readonly JobHost[];
}

export interface JobQueueOptions {
  /** By runner name, which is the job's runnerId. */
  runners: Readonly<Record<string, RunnerAccess>>;
  db: Transactor;
  jobs: JobStore;
  inbox: Inbox;
  /** Whether a job may be handed out now, asked in the claim's transaction; a throw hands out none. */
  mayClaim: (tx: Tx) => Promise<boolean>;
  isDraining: () => boolean;
  /** With sessionLog.enabled: `jobs` writes ends of jobs there. */
  sessionLog?: SessionLog | undefined;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** Tests only, as are the other times. */
  leaseMs?: number;
  graceMs?: number;
  outageMs?: number;
  heartbeatSec?: number;
  pollWaitMs?: number;
  sweepMs?: number;
}

/** The event that wakes a job's session: in the transaction that ends the job. */
export const jobEnded = (inbox: Inbox, tx: Tx, job: Pick<Job, "id" | "sessionId"> & { flowId?: string | null }) =>
  inFlow(job, () => inbox.add(tx, { source: "job", dedupeKey: job.id, sessionId: job.sessionId, kind: "job_done", payload: { jobId: job.id } }));

export function createJobQueue(o: JobQueueOptions) {
  const { jobs, log, leaseMs = LEASE_MS, graceMs = GRACE_MS, outageMs = GRACE_MS } = o;
  /** Cleared by an outage: leases that ran out while no runner could heartbeat get the grace period first. */
  let graced = false;
  let lastOk = Date.now();
  const polls = new Map<string, number>();
  const uploads = new Map<string, number>();
  let timer: NodeJS.Timeout | undefined;

  /** No transaction for `outageMs` is an outage; a single failed one is not. The sweep keeps an idle Pod's clock. */
  const noticeOutage = () => {
    if (Date.now() - lastOk > outageMs) graced = false;
  };

  async function transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const result = await o.db.transaction(fn);
    // Before the clock moves: a heartbeat that gets through first must not hide the outage from the next claim.
    noticeOutage();
    lastOk = Date.now();
    return result;
  }

  /** For what takes a job from its runner: claim and reap. */
  async function takeover<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    noticeOutage();
    const result = await transaction(async (tx) => {
      if (!graced) await jobs.deferExpired(tx, graceMs);
      return fn(tx);
    });
    graced = true;
    return result;
  }

  const wake = (tx: Tx, job: Job) => jobEnded(o.inbox, tx, job);

  async function sweep(): Promise<void> {
    const lost = await takeover(async (tx) => {
      const failed = await jobs.reap(tx, REAP_LIMIT);
      for (const job of failed) await wake(tx, job);
      return failed;
    });
    for (const j of lost) inFlow(j, () => log.warn({ jobId: j.id, kind: j.kind, runner: j.runnerId, attempts: j.attempts }, "job failed: its runner was lost"));
  }

  function authenticate(authorization: string | undefined): string | undefined {
    const given = /^bearer\s+(\S+)\s*$/i.exec(authorization ?? "")?.[1];
    let found: string | undefined;
    // Every key is compared, whichever matches.
    for (const [name, r] of Object.entries(o.runners)) for (const key of r.keys) if (keyMatches(given, key)) found ??= name;
    return found;
  }

  function parse<T>(schema: z.ZodType<T>, body: unknown): T {
    const parsed = schema.safeParse(body);
    if (!parsed.success)
      throw new HttpError(
        400,
        "bad_request",
        parsed.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ")
          .slice(0, 300),
      );
    return parsed.data;
  }

  /** For the task center; its own transaction, so that its row lock is never held with a job's. */
  const seen = (runner: string) => transaction((tx) => jobs.seen(tx, runner)).catch((err: unknown) => log.warn({ runner, err: (err as Error).message }, "could not record that the runner is there"));

  async function claim(runner: string, kind: JobKind, closed: () => boolean): Promise<unknown> {
    if (!o.runners[runner]!.kinds.includes(kind)) throw new HttpError(403, "kind_not_allowed", `this key may not claim ${kind} jobs`);
    const active = polls.get(runner) ?? 0;
    if (active >= MAX_POLLS) throw new HttpError(429, "too_many_polls", `at most ${MAX_POLLS} claims at once per runner`, 1);
    polls.set(runner, active + 1);
    try {
      // Once a long poll, well within the time a runner counts as online.
      await seen(runner);
      return await poll(runner, kind, closed);
    } finally {
      polls.set(runner, polls.get(runner)! - 1);
    }
  }

  async function poll(runner: string, kind: JobKind, closed: () => boolean): Promise<unknown> {
    const until = Date.now() + (o.pollWaitMs ?? POLL_WAIT_MS);
    for (;;) {
      // Checked before each claim: a job handed to a closed connection would sit out its lease.
      if (closed()) return undefined;
      if (o.isDraining()) throw new HttpError(503, "shutting_down", "shutting down; ask again", 1);
      const got = await takeover(async (tx) => ((await o.mayClaim(tx)) ? jobs.claim(tx, { kind, runnerId: runner, ttlMs: leaseMs, hosts: o.runners[runner]!.hosts }) : undefined));
      if (got) {
        const { job, lease } = got;
        inFlow(job, () => log.info({ jobId: job.id, kind, runner, attempt: job.attempts }, "job claimed"));
        return { job: { id: job.id, kind: job.kind, spec: job.spec, attempt: job.attempts }, lease: { epoch: lease.epoch }, heartbeatSec: o.heartbeatSec ?? HEARTBEAT_SEC };
      }
      if (Date.now() >= until) return { job: null };
      await sleep(Math.min(TICK_MS, Math.max(0, until - Date.now())));
    }
  }

  async function complete(runner: string, id: string, req: IncomingMessage, res: ServerResponse): Promise<Job> {
    const active = uploads.get(runner) ?? 0;
    if (active >= MAX_UPLOADS) {
      // The body stays unread.
      res.setHeader("connection", "close");
      throw new HttpError(429, "too_many_uploads", `at most ${MAX_UPLOADS} results at once per runner`, 5);
    }
    uploads.set(runner, active + 1);
    try {
      const { epoch, state, result } = parse(completeRequestSchema, await readBody(req, MAX_RESULT_BYTES, 413));
      // Asked of the code host before the transaction, which only looks it up.
      if (o.sessionLog) await o.sessionLog.jobAudience(await transaction((tx) => own(tx, runner, id)));
      return await transaction(async (tx) => {
        await own(tx, runner, id);
        const job = await jobs.complete(tx, { jobId: id, epoch }, { state, result });
        await wake(tx, job);
        return job;
      });
    } finally {
      uploads.set(runner, uploads.get(runner)! - 1);
    }
  }

  /** The job, if it is this runner's: another's, and an unknown one, answer like a lost lease. */
  async function own(tx: Tx, runner: string, id: string): Promise<Job> {
    const job = await jobs.get(tx, id);
    if (job?.runnerId !== runner || !o.runners[runner]!.kinds.includes(job.kind)) throw new LeaseLost(`job ${id}`);
    return job;
  }

  const route: Route = async (req, res) => {
    let runner: string | undefined;
    try {
      runner = authenticate(header(req, "authorization"));
      if (!runner) {
        // The body stays unread, so the connection cannot be used again.
        res.setHeader("connection", "close");
        throw new HttpError(401, "unauthorized", "missing or wrong Authorization: Bearer key");
      }
      const name = runner;
      const path = (req.url ?? "/").split("?")[0]!;
      const [, id, action] = JOB_PATH.exec(path) ?? [];
      if (path !== `${RUNNER_PATH}/claim` && !id) throw new HttpError(404, "not_found", "not found");
      if (req.method !== "POST") throw new HttpError(405, "method_not_allowed", "use POST");
      if (!id) {
        const { kind } = parse(claimRequestSchema, await readBody(req, MAX_REQUEST_BYTES, 413));
        const reply = await claim(name, kind, () => res.destroyed);
        if (reply !== undefined) sendJson(res, reply);
        return;
      }
      if (action === "heartbeat") {
        const { epoch } = parse(heartbeatRequestSchema, await readBody(req, MAX_REQUEST_BYTES, 413));
        const reply = await transaction(async (tx) => {
          await own(tx, name, id);
          return jobs.heartbeat(tx, { jobId: id, epoch }, leaseMs);
        });
        await seen(name);
        return sendJson(res, reply);
      }
      const done = await complete(name, id, req, res);
      inFlow(done, () => log.info({ jobId: id, runner, state: done.state }, "job completed"));
      sendJson(res, { state: done.state, result: done.result });
    } catch (err) {
      if (res.destroyed) return;
      const e =
        err instanceof HttpError
          ? err
          : err instanceof LeaseLost
            ? new HttpError(409, "lease_lost", "the job is not this runner's any more")
            : err instanceof DatabaseUnavailable
              ? new HttpError(503, "unavailable", "the database is unavailable; send again", 5)
              : new HttpError(500, "internal_error", "internal error");
      if (e.status === 500) log.error({ err, runner }, "job queue request failed");
      else if (runner && e.status < 500) log.warn({ runner, code: e.code, error: e.message }, "job queue request refused");
      if (e.retryAfterSec !== undefined) res.setHeader("retry-after", String(e.retryAfterSec));
      sendJson(res, { detail: { code: e.code, message: e.message } }, e.status);
    }
  };

  const tick = () => void sweep().catch((err: unknown) => log.warn({ err: (err as Error).message }, "job sweep failed"));

  return {
    route,
    sweep,
    /** Sweeps now, which starts the grace period, then every 30 s. */
    start: () => {
      tick();
      timer = setInterval(tick, o.sweepMs ?? SWEEP_MS);
      timer.unref();
    },
    stop: () => clearInterval(timer),
  };
}
