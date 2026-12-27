import { setTimeout as realSleep } from "node:timers/promises";
import type { Logger } from "pino";
import { claimReplySchema, heartbeatReplySchema, RUNNER_PATH, type ClaimedJob } from "../src/job-queue/protocol.js";
import type { Json } from "../src/store/index.js";
import type { JobKind } from "../src/store/jobs.js";

// The runner's side of the job queue (docs/design/019 §2), for the review Pod and coding hosts alike. It dials out,
// reads neither the bot's configuration nor the environment, and spawns nothing: `execute` runs the job.
// The key stays in this process: `execute` must not hand it to what it starts.

/** Above Moose's long poll (20 s). */
const CLAIM_TIMEOUT_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS = 10_000;
const COMPLETE_TIMEOUT_MS = 60_000;
const BACKOFF_MIN_MS = 1_000;
/** Well under the grace period Moose gives after an outage. */
const BACKOFF_MAX_MS = 30_000;
/** How long a result may be refused by a Moose that is otherwise answering, before the runner lets the job go. */
const GIVE_UP_MS = 10 * 60_000;

export interface JobOutcome {
  state: "succeeded" | "failed";
  result: Json;
}

export interface QueueRunnerOptions {
  /** Moose's relay, e.g. https://relay.example.com. */
  url: string;
  key: string;
  kind: JobKind;
  /**
   * Runs one job. `signal` aborts when the job is cancelled or lost, or the runner stops: end the work, whatever is
   * returned then is not sent. A throw is a `failed` result, which is final: the job does not run again.
   */
  execute: (job: ClaimedJob, signal: AbortSignal) => Promise<JobOutcome>;
  /** Runs before each claim, e.g. to clear what an earlier job left. A throw postpones the claim. */
  prepare?: () => Promise<void>;
  /** Stops the runner. */
  signal: AbortSignal;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** http URLs, for a runner inside Moose's cluster. */
  allowHttp?: boolean;
  /** Tests only. */
  giveUpMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
}

/** Claims and runs one job at a time until `signal` aborts. */
export async function runQueueRunner(o: QueueRunnerOptions): Promise<void> {
  const protocol = URL.canParse(o.url) ? new URL(o.url).protocol : undefined;
  if (protocol !== "https:" && !(protocol === "http:" && o.allowHttp)) throw new Error("the Moose URL must be https, or the key travels in the clear");
  const base = `${o.url.replace(/\/+$/, "")}${RUNNER_PATH}`;
  const doFetch = o.fetch ?? fetch;
  const sleep = o.sleep ?? ((ms, signal) => realSleep(ms, undefined, { signal }));
  const pause = (ms: number, signal: AbortSignal) => sleep(ms, signal).catch(() => {});

  // A redirect is an error: the key goes to the configured host only.
  const post = (path: string, body: unknown, signal: AbortSignal) =>
    doFetch(`${base}${path}`, { method: "POST", redirect: "error", headers: { authorization: `Bearer ${o.key}`, "content-type": "application/json" }, body: JSON.stringify(body), signal });

  /** Extends the lease until `done`; aborts `lost` when Moose says to stop. An unreachable Moose is not a reason to. */
  async function heartbeats(id: string, epoch: number, everyMs: number, done: AbortSignal, lost: AbortController, health: { up: boolean }): Promise<void> {
    for (;;) {
      await pause(everyMs, done);
      if (done.aborted) return;
      try {
        const res = await post(`/jobs/${id}/heartbeat`, { epoch }, AbortSignal.any([done, AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS)]));
        health.up = res.ok;
        if (res.ok) {
          if (heartbeatReplySchema.parse(await res.json()).cancelled) return lost.abort(new Error("the job was cancelled"));
          continue;
        }
        await res.body?.cancel();
        if (res.status === 409) return lost.abort(new Error("the lease was lost"));
        o.log.warn({ jobId: id, status: res.status }, "heartbeat refused");
      } catch (err) {
        health.up = false;
        if (!done.aborted) o.log.warn({ jobId: id, error: reason(err) }, "heartbeat failed");
      }
    }
  }

  /**
   * Keeps the result until Moose has answered for it, through restarts of Moose. It lets the job go, to run again once
   * the lease expires, only when the result stays refused while heartbeats get through or the lease is gone, or the
   * route refuses the runner itself.
   */
  async function submit(id: string, epoch: number, outcome: JobOutcome, lost: AbortSignal, health: { up: boolean }): Promise<void> {
    let body = { epoch, ...outcome };
    let replaced = false;
    let stuckSince: number | undefined;
    for (let backoff = BACKOFF_MIN_MS; ; backoff = Math.min(backoff * 2, BACKOFF_MAX_MS)) {
      let status: number | undefined;
      try {
        const res = await post(`/jobs/${id}/complete`, body, AbortSignal.timeout(COMPLETE_TIMEOUT_MS));
        status = res.status;
        const code = await errorCode(res);
        if (res.ok) return o.log.info({ jobId: id, state: body.state }, "result delivered");
        if (res.status === 409) return o.log.warn({ jobId: id }, "result not used: the job is not this runner's any more");
        // Moose itself would refuse the same body for ever. A proxy's 400 or 413 says nothing about the job.
        if (code === "bad_request" || code === "too_large") {
          if (replaced) return o.log.error({ jobId: id, status: res.status }, "result not delivered");
          replaced = true;
          body = { epoch, state: "failed", result: { error: `Moose refused the result: HTTP ${res.status}` } };
          continue;
        }
        o.log.warn({ jobId: id, status: res.status }, "result not delivered yet");
      } catch (err) {
        o.log.warn({ jobId: id, error: reason(err) }, "result not delivered yet");
      }
      if (health.up || lost.aborted || status === 401 || status === 403 || status === 404) stuckSince ??= Date.now();
      else stuckSince = undefined;
      if (stuckSince !== undefined && Date.now() - stuckSince >= (o.giveUpMs ?? GIVE_UP_MS)) {
        return o.log.error({ jobId: id, status }, "giving up on the result: the job runs again once its lease expires");
      }
      // Stopping: the job runs again once its lease expires.
      if (o.signal.aborted) return o.log.warn({ jobId: id }, "stopping with a result not delivered");
      await pause(backoff, o.signal);
    }
  }

  async function work(job: ClaimedJob, epoch: number, heartbeatMs: number): Promise<void> {
    o.log.info({ jobId: job.id, kind: job.kind, attempt: job.attempt }, "job started");
    const lost = new AbortController();
    const done = new AbortController();
    const health = { up: false };
    const beating = heartbeats(job.id, epoch, heartbeatMs, done.signal, lost, health);
    try {
      const signal = AbortSignal.any([o.signal, lost.signal]);
      let outcome: JobOutcome;
      try {
        outcome = await o.execute(job, signal);
      } catch (err) {
        outcome = { state: "failed", result: { error: reason(err) } };
      }
      // Not sent when stopped: a runner going away must leave the job to run again, not fail it.
      if (signal.aborted) return o.log.warn({ jobId: job.id, why: reason(signal.reason) }, "job stopped");
      await submit(job.id, epoch, outcome, lost.signal, health);
    } finally {
      done.abort();
      await beating;
    }
  }

  let backoff = BACKOFF_MIN_MS;
  while (!o.signal.aborted) {
    try {
      await o.prepare?.();
      const res = await post("/claim", { kind: o.kind }, AbortSignal.any([o.signal, AbortSignal.timeout(CLAIM_TIMEOUT_MS)]));
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(res.status === 401 ? "HTTP 401: Moose does not know this key" : res.status === 403 ? `HTTP 403: this key may not claim ${o.kind} jobs` : `HTTP ${res.status}`);
      }
      const reply = claimReplySchema.parse(await res.json());
      backoff = BACKOFF_MIN_MS;
      if (reply.job) await work(reply.job, reply.lease.epoch, reply.heartbeatSec * 1000);
    } catch (err) {
      if (o.signal.aborted) break;
      o.log.warn({ error: reason(err), retryInMs: backoff }, "claim failed");
      await pause(backoff * (0.5 + Math.random() / 2), o.signal);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
  }
}

/** Moose's `detail.code`; undefined for a success and for what a proxy answers. Reads the body either way. */
async function errorCode(res: Response): Promise<unknown> {
  const body = (await res.json().catch(() => undefined)) as { detail?: { code?: unknown } } | undefined;
  return body?.detail?.code;
}

/** fetch hides the reason (ECONNREFUSED, a certificate) in `cause`. */
function reason(err: unknown): string {
  const e = err as { message?: string; cause?: { code?: string; message?: string } };
  return [e?.message ?? String(err), e?.cause?.code ?? e?.cause?.message].filter(Boolean).join(": ").slice(0, 300);
}
