import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, chown, mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Logger } from "pino";
import { z } from "zod";
import { codingSchema } from "../src/config/harness.js";
import { codeJobSpecSchema, type ClaimedJob, type CodeJobSpec } from "../src/job-queue/protocol.js";
import type { Json } from "../src/store/index.js";
import { createHarness, harnessLimits } from "./index.js";
import type { OtherUser } from "./isolation.js";
import { EGRESS_PORT, MODEL_PORT, type modelProxy } from "./proxies.js";
import type { JobOutcome } from "./queue-client.js";
import { runHarness } from "./run.js";
import type { HarnessAdapter, HarnessResult } from "./types.js";

// Coding jobs on a long-lived host (docs/design/019 §4): a mirror of each repository, a fresh checkout per job, the
// harness and the checks as the second user, and nothing of a job left behind.

const price = z.strictObject({ input: z.number(), output: z.number(), cacheRead: z.number().optional(), cacheWrite: z.number().optional() });

export const hostSchema = z
  .strictObject({
    moose: z.strictObject({ url: z.url(), allowHttp: z.boolean().default(false) }),
    gateway: z.strictObject({ baseUrl: z.url() }),
    model: z.strictObject({
      id: z.string().min(1),
      contextWindow: z.number().int().positive().optional(),
      maxTokens: z.number().int().positive().optional(),
      reasoning: z.boolean().optional(),
      price: price.optional(),
    }),
    // The repositories a job may name. Checks come from here, never from the job.
    repos: z.record(
      z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
      z.strictObject({
        url: z.string().min(1),
        checks: z.array(z.strictObject({ name: z.string().min(1), argv: z.array(z.string()).min(1), timeoutSec: z.number().int().positive().max(86_400).default(600) })).default([]),
      }),
    ),
    coding: codingSchema.prefault({}),
    /** Shared with the agent's user: the jobs' checkouts and homes. */
    workDir: z.string().default("/var/lib/moose-work"),
    /** The runner's alone: the Git mirrors. */
    stateDir: z.string().default("/var/lib/moose-runner"),
    agentSocket: z.string().default("/run/moose-agent.sock"),
    captureContent: z.boolean().default(false),
  })
  // runHarness refuses such a job, and a failed job is final: every queued one would be lost.
  .refine((c) => c.coding.limits.maxCostUsd === undefined || c.model.price !== undefined, { path: ["model", "price"], message: "coding.limits.maxCostUsd needs the model's price" });
export type HostConfig = z.infer<typeof hostSchema>;

/** What a `code` job reports. `patch.diff` is base64: file content need not be UTF-8. */
export type CodeJobResult = Omit<HarnessResult, "patch" | "events" | "droppedEvents"> & {
  repo: string;
  patch?: { base: string; diff: string; files: NonNullable<HarnessResult["patch"]>["files"] };
};

/** What the harness and the checks need to know about their network and their checkout. No secrets. */
function agentEnv(): Record<string, string> {
  const proxy = `http://127.0.0.1:${EGRESS_PORT}`;
  const local = "127.0.0.1,localhost";
  return {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: local,
    no_proxy: local,
    NODE_USE_ENV_PROXY: "1",
    // The runner made the checkout, so git would call it another user's.
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "*",
  };
}

const run = promisify(execFile);

/** The runner's own git: no configuration from anywhere, and the token in the environment, not in a URL or argv. */
function git(args: string[], token?: { url: string; value: string }): Promise<unknown> {
  const auth =
    token && /^https:/.test(token.url)
      ? { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${token.url}.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`oauth2:${token.value}`).toString("base64")}` }
      : {};
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", ...auth };
  return run("git", args, { env, timeout: 10 * 60_000, maxBuffer: 16 << 20 });
}

/** `dest`: a copy of its own of `repo` at `commit`, from a mirror that is updated first. */
export async function checkout(o: { mirrors: string; name: string; url: string; commit: string; dest: string; token?: string }): Promise<void> {
  const mirror = join(o.mirrors, `${o.name}.git`);
  const token = o.token ? { url: o.url, value: o.token } : undefined;
  const has = () =>
    git(["-C", mirror, "cat-file", "-e", `${o.commit}^{commit}`]).then(
      () => true,
      () => false,
    );
  if (!(await stat(mirror).catch(() => undefined))) {
    // Cloned aside and renamed: a clone cut short must not pass for a mirror.
    const partial = `${mirror}.partial`;
    await rm(partial, { recursive: true, force: true });
    await mkdir(o.mirrors, { recursive: true, mode: 0o700 });
    await git(["clone", "-q", "--mirror", "--", o.url, partial], token);
    await git(["-C", partial, "config", "gc.auto", "0"]);
    await rename(partial, mirror);
  } else {
    await git(["-C", mirror, "remote", "set-url", "origin", o.url]);
    // A git host that is down does not stop a job whose commit is already here.
    await git(["-C", mirror, "fetch", "-q", "--prune", "origin"], token).catch(async (err) => {
      if (!(await has())) throw err;
    });
  }
  if (!(await has())) throw new Error(`commit ${o.commit} is not in ${o.name}`);
  // --no-local: no hard links into the mirror.
  await git(["clone", "-q", "--no-local", "--no-checkout", "--", mirror, o.dest]);
  // The clone holds what branches and tags reach; the job's commit may be a merge request's, or force-pushed away.
  await git(["-C", o.dest, "fetch", "-q", "--no-tags", mirror, o.commit]);
  await git(["-C", o.dest, "checkout", "-q", "--detach", o.commit]);
  await git(["-C", o.dest, "remote", "remove", "origin"]);
}

export interface HostOptions {
  config: HostConfig;
  agent: OtherUser;
  models: ReturnType<typeof modelProxy>;
  gitToken?: string;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** Tests only. */
  adapter?: HarnessAdapter;
}

export function codingHost(o: HostOptions) {
  const { config: cfg, agent } = o;
  const adapter = o.adapter ?? createHarness(cfg.coding);

  /** Set at start, when an earlier runner may have left anything, and while a job runs. */
  let dirty = true;

  /** After each job, and before a claim until it has succeeded: no process of the agent's user, an empty work directory. */
  async function clean(): Promise<void> {
    if (!dirty) return;
    // The agent's user deletes what is its own, which may be beyond the runner: long paths, names that are not UTF-8.
    await agent.purge();
    for (const name of await readdir(cfg.workDir)) await rm(join(cfg.workDir, name), { recursive: true, force: true });
    dirty = false;
  }

  /** A directory the agent's user can pass through but not write to. */
  async function passable(path: string, gid: number): Promise<string> {
    await chown(path, -1, gid);
    await chmod(path, 0o750);
    return path;
  }

  async function runJob(job: ClaimedJob, spec: CodeJobSpec, signal: AbortSignal): Promise<CodeJobResult> {
    const repo = Object.hasOwn(cfg.repos, spec.repo) ? cfg.repos[spec.repo] : undefined;
    if (!repo) throw new Error(`repository ${spec.repo} is not configured on this runner`);
    const { gid } = await stat(cfg.workDir);
    const dir = await passable(await mkdtemp(join(cfg.workDir, "job-")), gid);
    const workspace = join(dir, "repo");
    await checkout({ mirrors: join(cfg.stateDir, "mirrors"), name: spec.repo, url: repo.url, commit: spec.baseCommit, dest: workspace, ...(o.gitToken && { token: o.gitToken }) });
    await agent.share(workspace);
    await mkdir(join(dir, "state"));
    const stateDir = await passable(join(dir, "state"), gid);
    const token = randomBytes(32).toString("base64url");
    const limits = harnessLimits(cfg.coding);
    // Twice the turns: retries and summaries are requests too.
    o.models.allow({ token, model: cfg.model.id, maxRequests: 2 * limits.maxTurns });
    const result = await runHarness(
      {
        runId: `${job.id}-${job.attempt}`,
        ...(spec.sessionId && { sessionId: spec.sessionId }),
        ...(spec.traceparent && { traceparent: spec.traceparent }),
        workspace,
        baseCommit: spec.baseCommit,
        prompt: spec.prompt,
        model: cfg.model,
        proxy: { baseUrl: `http://127.0.0.1:${MODEL_PORT}/v1`, token },
        checks: repo.checks.map((c) => ({ name: c.name, argv: c.argv, timeoutMs: c.timeoutSec * 1000 })),
        limits,
        env: agentEnv(),
      },
      { adapter, stateDir, signal, executor: agent, captureContent: cfg.captureContent, onHarnessExit: () => o.models.revoke() },
    );
    const { patch, events: _events, droppedEvents: _dropped, ...rest } = result;
    return { repo: spec.repo, ...rest, ...(patch && { patch: { base: patch.base, diff: patch.diff.toString("base64"), files: patch.files } }) };
  }

  return {
    clean,
    async execute(job: ClaimedJob, signal: AbortSignal): Promise<JobOutcome> {
      const spec = codeJobSpecSchema.parse(job.spec);
      dirty = true;
      try {
        const result = await runJob(job, spec, signal);
        o.log.info({ jobId: job.id, status: result.status, reason: result.reason, checksPassed: result.checksPassed }, "job finished");
        return { state: result.status === "finished" ? "succeeded" : "failed", result: JSON.parse(JSON.stringify(result)) as Json };
      } finally {
        o.models.revoke();
        // A failure here is retried, and holds back the next claim, in `clean` before it.
        await clean().catch((err: Error) => o.log.error({ jobId: job.id, error: err.message }, "could not clean up after the job"));
      }
    },
  };
}
