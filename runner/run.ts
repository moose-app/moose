import { chmod, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { BaseTree } from "./patch.js";
import { sameUser, type Executor, type Exit, type Running } from "./process.js";
import { envSecrets, Scrubber, SECRET_NAME } from "./scrub.js";
import { HarnessTrace } from "./trace.js";
import { HarnessError, type CheckResult, type HarnessAdapter, type HarnessEvent, type HarnessJob, type HarnessLaunch, type HarnessReason, type HarnessResult, type HarnessStatus } from "./types.js";

const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";
const VERSION_TIMEOUT_MS = 30_000;
/** Pi's last line holds the whole transcript. */
const MAX_LINE_CHARS = 32 << 20;
/** Lines that are not the harness's format: a stray warning is tolerated, a changed format is not. */
const MAX_BAD_LINES = 10;
const MAX_EVENTS = 5_000;
const MAX_EVENT_CHARS = 8 << 20;
const TAIL_CHARS = 16_000;

/** No `$`, `!` or white space, which a harness's config file could give a meaning. */
const TOKEN = /^[A-Za-z0-9._~+/=-]{16,512}$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** What the scrubber treats as a secret, in any case of letters. */
const SECRET_ENV_NAME = new RegExp(SECRET_NAME.source, "i");
/** Set by the runner. */
const RESERVED_ENV = new Set(["PATH", "HOME", "TMPDIR", "LANG"]);

/** Give back the owner's rights on every directory under `dir`, so it can be removed. */
async function writable(dir: string): Promise<void> {
  await chmod(dir, 0o700).catch(() => {});
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory()) await writable(join(dir, e.name));
  }
}

/** Every job sets these; `maxCostUsd` is optional. */
const LIMITS = ["wallClockMs", "maxTurns", "maxTokens", "commandTimeoutMs", "maxPatchBytes", "killGraceMs"] as const;

const STATUS: Partial<Record<HarnessReason, HarnessStatus>> = {
  wall_clock: "timed_out",
  cancelled: "cancelled",
  max_turns: "over_limit",
  max_tokens: "over_limit",
  max_cost: "over_limit",
};

export interface RunOptions {
  adapter: HarnessAdapter;
  /** Where the run's private files go while it runs: a directory outside the checkout, writable by the runner. */
  stateDir: string;
  signal?: AbortSignal;
  /** The harness process is gone, and with it the need for its token: called before any check runs. */
  onHarnessExit?: () => void;
  /** Who runs the harness and the checks; default this process's user. */
  executor?: Executor;
  /** Each event as recorded (secrets removed), also those past the recording limit. */
  onEvent?: (e: HarnessEvent) => void;
  captureContent?: boolean;
}

/**
 * Run one coding task with a harness: start it in the checkout with a minimal environment, enforce the limits, then
 * take the patch from git and run the checks again. The same for every harness; the adapter only builds the launch
 * and reads the output. Never rejects: a failure is a result. docs/design/021.
 */
export async function runHarness(job: HarnessJob, o: RunOptions): Promise<HarnessResult> {
  return new Run(job, o).run();
}

class Run {
  private readonly started = Date.now();
  private readonly scrub: Scrubber;
  private readonly trace: HarnessTrace;
  private readonly result: HarnessResult;
  private readonly path: string;
  private eventChars = 0;
  private badLines = 0;
  private proc: Running | undefined;
  private readonly executor: Executor;
  /** Why the runner stopped the harness. */
  private halted: { reason: HarnessReason; message: string } | undefined;
  /** Why the last reply ended. */
  private lastStop: string | undefined;
  private end: Extract<HarnessEvent, { type: "end" }> | undefined;
  private readonly calls = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly job: HarnessJob,
    private readonly o: RunOptions,
  ) {
    this.path = job.path ?? DEFAULT_PATH;
    this.executor = o.executor ?? sameUser;
    this.scrub = new Scrubber([job.proxy.token, ...envSecrets(process.env)]);
    this.trace = new HarnessTrace(job, { harness: o.adapter.name, captureContent: o.captureContent ?? false });
    this.result = {
      status: "failed",
      harness: { name: o.adapter.name },
      droppedPaths: [],
      checks: [],
      turns: 0,
      toolCalls: 0,
      commandsKilled: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...(job.model.price && { costUsd: 0 }),
      events: [],
      droppedEvents: 0,
      stderr: "",
      durationMs: 0,
    };
  }

  async run(): Promise<HarnessResult> {
    const r = this.result;
    let dir: string | undefined;
    try {
      const workspace = await this.validate();
      dir = await this.runDir(workspace);
      await this.execute(workspace, dir);
      r.status = "finished";
    } catch (err) {
      const e = err instanceof HarnessError ? err : new HarnessError("internal", (err as Error).message);
      r.status = STATUS[e.reason] ?? "failed";
      r.reason = e.reason;
      r.message = this.scrub.text(e.message);
    }
    // It holds the token.
    if (dir) await this.remove(dir);
    r.durationMs = Date.now() - this.started;
    this.trace.end(r);
    return r;
  }

  /** The agent may have left directories that cannot be entered. */
  private async remove(path: string): Promise<boolean> {
    const rmAll = () => rm(path, { recursive: true, force: true });
    try {
      await rmAll().catch(async () => {
        await writable(path);
        await rmAll();
      });
      return true;
    } catch (err) {
      this.record({ type: "error", message: `could not remove a directory of the run: ${(err as Error).message}` });
      return false;
    }
  }

  private async execute(workspace: string, dir: string): Promise<void> {
    const { job, o, result: r } = this;
    const { adapter } = o;
    this.checkCancelled();
    const home = await this.newHome(dir, "home");
    await this.executor.share(dir);
    r.harness.version = await this.version(home);
    this.checkCancelled();

    // The runner's repositories go next to the run's directory, not in it: the agent knows that one from HOME.
    const tree = await BaseTree.open({ workspace, base: job.baseCommit, root: dirname(dir), path: this.path });
    await tree.assertClean();

    let launch: HarnessLaunch;
    try {
      launch = adapter.launch({
        prompt: job.prompt,
        home,
        model: job.model,
        proxy: job.proxy,
        skills: await this.skills(workspace),
        commandTimeoutMs: job.limits.commandTimeoutMs,
      });
    } catch (err) {
      throw err instanceof HarnessError ? err : new HarnessError("invalid_job", (err as Error).message);
    }
    for (const name of launch.hide) {
      if (!name || name === "." || name === ".." || name === ".git" || name.includes("/")) throw new HarnessError("internal", `adapter hides an invalid name: ${name}`);
    }
    await tree.assertHideable(launch.hide);
    for (const f of launch.files) {
      const path = join(home, f.path);
      if (!inside(home, path)) throw new HarnessError("internal", "adapter writes outside the home directory");
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, f.content, { mode: 0o600 });
    }
    await this.executor.share(dir);

    let failure: HarnessError | undefined;
    try {
      await tree.hide(launch.hide);
      this.checkCancelled();
      failure = this.verdict(await this.supervise(launch, workspace, home));
    } catch (err) {
      failure = err as HarnessError;
    }
    o.onHarnessExit?.();
    // Also after a failure: what was done so far is worth a look, and the checkout must be whole again.
    if (failure?.reason !== "survivors") {
      try {
        r.droppedPaths = await tree.restore(launch.hide);
        const { patch, content } = await tree.diff(job.limits.maxPatchBytes);
        if (this.scrub.in(patch.diff) || this.scrub.in(content) || patch.files.some((f) => this.scrub.in(Buffer.from(f.path)))) {
          throw new HarnessError("patch", "the patch contains a secret of the runner");
        }
        r.patch = patch;
      } catch (err) {
        // The first failure is the cause; this one is then only recorded.
        if (!failure) throw err;
        this.record({ type: "error", message: (err as Error).message });
      }
    }
    if (failure) throw failure;
    // It holds the token and what the agent left there: no check may reach it.
    if (!(await this.remove(dir))) throw new HarnessError("internal", "the harness home could not be removed, so no check ran");
    await this.runChecks(tree, dirname(dir));
  }

  private async supervise(launch: HarnessLaunch, workspace: string, home: string): Promise<Exit> {
    const { limits } = this.job;
    const proc = this.executor.start({
      argv: launch.argv,
      cwd: workspace,
      env: { ...this.env(home), ...launch.env },
      timeoutMs: limits.wallClockMs,
      killGraceMs: limits.killGraceMs,
      ...(this.o.signal && { signal: this.o.signal }),
      tailChars: TAIL_CHARS + this.scrub.slack,
      maxLineChars: MAX_LINE_CHARS,
      onLine: (line, head) => this.line(line, head),
    });
    this.proc = proc;
    const exit = await proc.done;
    for (const t of this.calls.values()) clearTimeout(t);
    this.calls.clear();
    this.result.stderr = this.scrub.tail(exit.stderr, TAIL_CHARS);
    if (exit.startError === undefined) this.result.exit = { code: exit.code, signal: exit.signal };
    return exit;
  }

  /** What went wrong, if anything. The harness's word is enough to fail a run, never to pass its checks. */
  private verdict(exit: Exit): HarnessError | undefined {
    if (exit.survivors.length) return new HarnessError("survivors", `processes could not be killed: ${exit.survivors.join(", ")}`);
    if (exit.startError !== undefined) return new HarnessError("harness_start", exit.startError);
    if (this.halted) return new HarnessError(this.halted.reason, this.halted.message);
    if (exit.stopped === "cancelled") return new HarnessError("cancelled", "cancelled");
    if (exit.stopped) return new HarnessError("wall_clock", `not finished after ${this.job.limits.wallClockMs} ms`);
    const how = exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`;
    if (this.end && !this.end.ok) return new HarnessError("model_error", this.end.error ?? "the harness reported a failure");
    if (exit.code !== 0) return new HarnessError("harness_crash", `the harness exited with ${how}`);
    if (!this.end) return new HarnessError("harness_crash", "the harness exited without reporting an end");
    return undefined;
  }

  private line(line: string | undefined, head = ""): void {
    // The end repeats the whole transcript and can pass the line limit; the last reply says how it went.
    if (line === undefined && this.o.adapter.isEnd(head)) {
      const ok = this.lastStop === "stop";
      // Its closing words are lost: an earlier attempt's would mislead.
      delete this.result.claim;
      return this.count({ type: "end", ok, ...(!ok && { error: `stopped: ${this.lastStop ?? "no reply"}` }) });
    }
    let e: HarnessEvent | undefined;
    try {
      if (line === undefined) throw new Error(`line over ${MAX_LINE_CHARS} characters`);
      e = this.o.adapter.parse(line);
    } catch (err) {
      // A JSON error quotes the line: record() scrubs it.
      this.record({ type: "error", message: `unreadable harness output: ${(err as Error).message}` });
      if (++this.badLines > MAX_BAD_LINES) this.halt("bad_output", `more than ${MAX_BAD_LINES} unreadable lines of output`);
      return;
    }
    if (e) this.count(e);
  }

  private count(e: HarnessEvent): void {
    const { result: r, job } = this;
    const { limits } = job;
    let cost: number | undefined;
    if (e.type === "progress" && e.phase === "turn") {
      this.end = undefined;
      if (r.turns >= limits.maxTurns) this.halt("max_turns", `over ${limits.maxTurns} turns`);
      else r.turns++;
    } else if (e.type === "usage") {
      this.lastStop = e.stopReason ?? this.lastStop;
      const u = r.usage;
      for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) u[k] += e[k];
      const p = job.model.price;
      if (p) {
        cost = (e.input * p.input + e.output * p.output + e.cacheRead * (p.cacheRead ?? p.input) + e.cacheWrite * (p.cacheWrite ?? p.input)) / 1e6;
        r.costUsd = (r.costUsd ?? 0) + cost;
      }
      if (u.input + u.output + u.cacheRead + u.cacheWrite > limits.maxTokens) this.halt("max_tokens", `over ${limits.maxTokens} tokens`);
      else if (limits.maxCostUsd !== undefined && r.costUsd! > limits.maxCostUsd) this.halt("max_cost", `over ${limits.maxCostUsd} USD`);
    } else if (e.type === "tool_call") {
      clearTimeout(this.calls.get(e.id));
      this.calls.delete(e.id);
      if (e.phase === "start") {
        r.toolCalls++;
        // The harness ends the command at the limit; this backstop waits a grace period more.
        const after = limits.commandTimeoutMs + limits.killGraceMs;
        this.calls.set(
          e.id,
          setTimeout(() => void this.overdue(e.id, e.name, after), after),
        );
      }
    } else if (e.type === "end") {
      this.end = e;
      if (e.text) r.claim = this.scrub.text(e.text);
    }
    this.record(e, cost);
  }

  /**
   * A call past the per-command limit. Its processes are killed, which the harness sees as a failed command and can go
   * on from; a call that still does not end (it hangs inside the harness) ends the run.
   */
  private async overdue(id: string, name: string, ageMs: number): Promise<void> {
    const { commandTimeoutMs, killGraceMs } = this.job.limits;
    const proc = this.proc!;
    if (proc.ending) return;
    const message = `${name} did not end within ${commandTimeoutMs} ms`;
    this.calls.set(
      id,
      setTimeout(() => this.halt("command_timeout", message), 2 * killGraceMs + 1_000),
    );
    try {
      const killed = await proc.killCommands(ageMs);
      this.result.commandsKilled += killed;
      this.record({ type: "error", message: `${message}; ${killed ? "its processes were killed" : "it has no process to kill"}` });
    } catch (err) {
      this.halt("command_timeout", `${message}, and its processes could not be listed: ${(err as Error).message}`);
    }
  }

  private halt(reason: HarnessReason, message: string): void {
    // The first cause counts, also when it was the time limit or a cancel. One found in the last lines of a harness
    // that has already exited counts too: the run went over its limit all the same.
    if (this.halted || this.proc?.stopping) return;
    this.halted = { reason, message };
    this.proc?.stop();
  }

  private record(raw: HarnessEvent, costUsd?: number): void {
    const e = this.scrub.event(raw);
    const size = Object.values(e).reduce((n: number, v) => n + (typeof v === "string" ? v.length : 0), 0);
    if (this.result.events.length < MAX_EVENTS && this.eventChars + size <= MAX_EVENT_CHARS) {
      this.eventChars += size;
      this.result.events.push(e);
    } else this.result.droppedEvents++;
    this.trace.event(e, costUsd);
    try {
      this.o.onEvent?.(e);
    } catch {
      // A listener that fails must not take the run down with it.
    }
  }

  /**
   * In a new repository holding the base plus the patch, so that what passes is what the caller gets: nothing the patch
   * leaves out is there. Made after the harness's processes are gone, under names it could not guess.
   */
  private async runChecks(tree: BaseTree, root: string): Promise<void> {
    if (!this.job.checks?.length) return;
    const checkout = await tree.checkout(this.result.patch!);
    let home: string | undefined;
    try {
      home = await mkdtemp(join(root, "checks-"));
      await mkdir(join(home, "tmp"), { mode: 0o700 });
      for (const path of [checkout.dir, home]) await this.executor.share(path);
      await this.check(checkout.workTree, home);
    } finally {
      for (const path of [checkout.dir, home]) if (path) await this.remove(path);
    }
  }

  private async check(cwd: string, home: string): Promise<void> {
    const { job, result: r } = this;
    for (const c of job.checks!) {
      const exit = await this.executor.start({
        argv: c.argv,
        cwd,
        env: this.env(home),
        timeoutMs: c.timeoutMs,
        killGraceMs: job.limits.killGraceMs,
        ...(this.o.signal && { signal: this.o.signal }),
        tailChars: TAIL_CHARS + this.scrub.slack,
      }).done;
      r.checks.push(this.checkResult(c.name, exit));
      if (exit.stopped === "cancelled") throw new HarnessError("cancelled", "cancelled during the checks");
      if (exit.survivors.length) throw new HarnessError("survivors", `check ${c.name}: processes could not be killed`);
    }
    r.checksPassed = r.checks.every((c) => c.status === "passed");
  }

  private checkResult(name: string, exit: Exit): CheckResult {
    // Each stream keeps its own end: a noisy one does not push the other out.
    const lost = exit.lost && "the connection to the agent side was lost before the check ended";
    const output = [lost, exit.startError, ...[exit.stdout, exit.stderr].map((s) => this.scrub.tail(s, TAIL_CHARS / 2))].filter(Boolean).join("\n");
    return {
      name,
      status: exit.stopped === "cancelled" ? "cancelled" : exit.stopped ? "timed_out" : exit.code === 0 ? "passed" : "failed",
      ...(exit.code !== null && { exitCode: exit.code }),
      output: this.scrub.tail(output, TAIL_CHARS + 1_000),
      durationMs: exit.durationMs,
    };
  }

  private async version(home: string): Promise<string> {
    const { adapter, signal } = this.o;
    // Not in the checkout, where the harness could load something before it prints its version.
    const exit = await this.executor.start({
      argv: [adapter.command, ...adapter.versionArgs],
      cwd: home,
      env: this.env(home),
      timeoutMs: VERSION_TIMEOUT_MS,
      killGraceMs: this.job.limits.killGraceMs,
      ...(signal && { signal }),
      tailChars: 1_000,
    }).done;
    if (exit.stopped === "cancelled") throw new HarnessError("cancelled", "cancelled");
    if (exit.lost) throw new HarnessError("harness_start", "the connection to the agent side was lost before the harness said its version");
    if (exit.startError !== undefined) throw new HarnessError("harness_start", exit.startError);
    const { min, below } = adapter.supported;
    const needs = `${adapter.name} >=${min} <${below} is required`;
    const said = exit.stdout.trim() || exit.stderr.trim();
    if (exit.code !== 0 || !/^v?\d+\.\d+\.\d+$/.test(said)) {
      throw new HarnessError("unsupported_version", `${needs}; its version could not be read (exit ${exit.code ?? exit.signal ?? "timeout"}): ${said.slice(0, 200)}`);
    }
    const version = said.replace(/^v/, "");
    if (compareVersions(version, min) < 0 || compareVersions(version, below) >= 0) throw new HarnessError("unsupported_version", `${needs}; found ${version}`);
    return version;
  }

  /** Everything a process of the run gets. This process's own environment is never the starting point. */
  private env(home: string): Record<string, string> {
    return { ...this.job.env, PATH: this.path, HOME: home, TMPDIR: join(home, "tmp"), LANG: "C.UTF-8" };
  }

  private async newHome(dir: string, name: string): Promise<string> {
    const home = join(dir, name);
    await mkdir(join(home, "tmp"), { recursive: true, mode: 0o700 });
    return home;
  }

  private async runDir(workspace: string): Promise<string> {
    const state = await realpath(this.o.stateDir).catch(() => invalid("stateDir does not exist"));
    if (inside(workspace, state)) invalid("stateDir is inside the checkout");
    const dir = await mkdtemp(join(state, "harness-"));
    await chmod(dir, 0o700);
    return dir;
  }

  private checkCancelled(): void {
    if (this.o.signal?.aborted) throw new HarnessError("cancelled", "cancelled");
  }

  /** Refuse a job that would run without a limit, or give the agent more than it should have. */
  private async validate(): Promise<string> {
    const { job, o } = this;
    const { maxCostUsd } = job.limits;
    // Past this setTimeout fires at once.
    for (const k of LIMITS) {
      const v = job.limits[k];
      if (!Number.isInteger(v) || v <= 0 || v > 2 ** 31 - 1) invalid(`limits.${k} must be a positive integer`);
    }
    if (maxCostUsd !== undefined) {
      if (!(maxCostUsd > 0)) invalid("limits.maxCostUsd must be positive");
      if (!job.model.price) invalid("limits.maxCostUsd needs the model's price");
    }
    for (const v of Object.values(job.model.price ?? {})) if (!Number.isFinite(v) || v < 0) invalid("model.price must not be negative");
    for (const c of job.checks ?? []) {
      if (!c.argv.length || !Number.isInteger(c.timeoutMs) || c.timeoutMs <= 0 || c.timeoutMs > 2 ** 31 - 1) invalid(`check ${c.name} needs a command and a timeout`);
    }
    if (!TOKEN.test(job.proxy.token)) invalid("proxy.token has an unexpected form");
    const url = URL.parse(job.proxy.baseUrl);
    if (!url || !/^https?:$/.test(url.protocol) || !LOOPBACK.has(url.hostname) || url.username || url.password) {
      invalid("proxy.baseUrl must be an http(s) URL on this host without credentials");
    }
    for (const name of Object.keys(job.env ?? {})) {
      if (!ENV_NAME.test(name) || RESERVED_ENV.has(name)) invalid(`env.${name} cannot be set`);
      if (SECRET_ENV_NAME.test(name)) invalid(`env.${name} looks like a secret, which the harness must not get`);
    }
    const workspace = await realpath(job.workspace).catch(() => invalid("workspace does not exist"));
    // A relative or empty entry means the current directory: the checkout's own files would run as tools.
    for (const p of this.path.split(":")) {
      if (!isAbsolute(p) || inside(workspace, await realpath(p).catch(() => p))) invalid("path entries must be absolute and outside the checkout");
    }
    const { command } = o.adapter;
    if (command.includes("/") && (!isAbsolute(command) || inside(workspace, await realpath(command).catch(() => command)))) {
      invalid("the harness command must be a name, or an absolute path outside the checkout");
    }
    return workspace;
  }

  private async skills(workspace: string): Promise<string[]> {
    const out: string[] = [];
    for (const s of this.job.skills ?? []) {
      const path = isAbsolute(s) ? await realpath(s).catch(() => undefined) : undefined;
      if (!path || !(await stat(path)).isDirectory()) return invalid(`skill ${s} is not an absolute path of a directory`);
      if (inside(workspace, path)) return invalid(`skill ${s} is inside the checkout`);
      out.push(path);
    }
    return out;
  }
}

function invalid(message: string): never {
  throw new HarnessError("invalid_job", message);
}

/** `path` is `dir` or below it. */
function inside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return x![i]! - y![i]!;
  return 0;
}
