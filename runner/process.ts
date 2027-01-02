import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";

/** Marks the processes of a run: inherited through setsid and reparenting, which leave the group and the tree. */
const TAG = "MOOSE_HARNESS_RUN";
/** How long SIGKILL may take, and then the pipes of dead processes to drain. */
const REAP_MS = 5_000;
const AGE_SLACK_MS = 1_500;

interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  ageMs: number;
  tagged: boolean;
}

/** Live processes (no zombies). Linux from /proc, since slim images have no `ps`; elsewhere `ps`, without tags. */
function processes(tag: string): Proc[] {
  if (process.platform !== "linux") return psProcesses();
  const uptimeMs = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000;
  const mark = `${TAG}=${tag}`;
  return readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name)) return [];
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      // The command name (field 2) may contain spaces and parentheses; the fields after the last one are plain.
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (f[0] === "Z" || f[0] === "X") return [];
      let tagged = false;
      try {
        tagged = readFileSync(`/proc/${name}/environ`, "utf8").split("\0").includes(mark);
      } catch {
        // Another user's process.
      }
      // Field 22, start time in clock ticks: 100 per second on every Linux Node supports.
      return [{ pid: Number(name), ppid: Number(f[1]), pgid: Number(f[2]), ageMs: uptimeMs - Number(f[19]) * 10, tagged }];
    } catch {
      return []; // Gone since the listing.
    }
  });
}

function psProcesses(): Proc[] {
  const out = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,etime="], { encoding: "utf8", maxBuffer: 16 << 20 });
  return out.split("\n").flatMap((line) => {
    const [pid, ppid, pgid, stat, etime] = line.trim().split(/\s+/);
    if (!etime || stat!.startsWith("Z")) return [];
    const [clock, days = "0"] = etime.split("-").reverse();
    const sec = clock!.split(":").reduce((n, v) => n * 60 + Number(v), 0) + Number(days) * 86_400;
    return [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), ageMs: sec * 1000, tagged: false }];
  });
}

/** `roots` and everything below them. */
function withDescendants(all: Proc[], roots: Iterable<number>): Set<number> {
  const found = new Set(roots);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of all) {
      if (!found.has(p.pid) && found.has(p.ppid)) {
        found.add(p.pid);
        grew = true;
      }
    }
  }
  return found;
}

function signalAll(pids: Iterable<number>, sig: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, sig);
    } catch {
      // Exited meanwhile, or not ours to signal: the next scan tells which.
    }
  }
}

/** Last `limit` characters of a stream. */
export class Tail {
  text = "";
  constructor(private limit: number) {}
  push(s: string): void {
    this.text = (this.text + s).slice(-this.limit);
  }
}

/** Characters of an over-long line that are passed on, enough to say what it was. */
const HEAD_CHARS = 64;

/** Splits on \n only (JSON may hold other line separators); a line over `max` is dropped and reported, not buffered. */
export class Lines {
  private parts: string[] = [];
  private size = 0;
  private head = "";
  constructor(
    private max: number,
    private emit: (line: string | undefined, head?: string) => void,
  ) {}
  push(s: string): void {
    let from = 0;
    for (let nl = s.indexOf("\n"); nl >= 0; nl = s.indexOf("\n", from)) {
      this.add(s.slice(from, nl));
      this.flush();
      from = nl + 1;
    }
    this.add(s.slice(from));
  }
  private add(s: string): void {
    if (this.head.length < HEAD_CHARS) this.head += s.slice(0, HEAD_CHARS - this.head.length);
    this.size += s.length;
    if (this.size > this.max) this.parts = [];
    else if (s) this.parts.push(s);
  }
  flush(): void {
    if (this.size > this.max) this.emit(undefined, this.head);
    else if (this.size > 0) this.emit(this.parts.join(""));
    this.parts = [];
    this.size = 0;
    this.head = "";
  }
}

export interface SuperviseOptions {
  argv: string[];
  cwd: string;
  /** The whole environment: nothing of this process's is added. */
  env: Record<string, string>;
  timeoutMs: number;
  killGraceMs: number;
  signal?: AbortSignal;
  /** Characters kept of the end of stdout and of stderr. */
  tailChars: number;
  /** Each line of stdout; undefined, with its `head`, for one longer than `maxLineChars`. */
  onLine?: (line: string | undefined, head?: string) => void;
  maxLineChars?: number;
  /** Each piece of stdout and stderr as it arrives. A promise holds that stream back until it resolves. */
  onOutput?: (stream: "out" | "err", text: string) => void | Promise<void>;
}

export interface Exit {
  code: number | null;
  signal: string | null;
  /** Whoever ran it went away without saying how it ended. */
  lost?: true;
  /** The process could not be started. */
  startError?: string;
  /** Why it was stopped, when it did not exit by itself. */
  stopped?: "timeout" | "cancelled" | "stopped";
  /** Processes still alive after SIGKILL. */
  survivors: number[];
  stdout: string;
  stderr: string;
  durationMs: number;
}

/** A process under way, here or as another user (isolation.ts). */
export interface Running {
  readonly done: Promise<Exit>;
  readonly stopping: boolean;
  readonly ending: boolean;
  stop(reason?: NonNullable<Exit["stopped"]>): void;
  killCommands(ageMs: number): number | Promise<number>;
}

/** Starts the harness and the checks, and lets whoever runs them use a directory of the run. */
export interface Executor {
  start(o: SuperviseOptions): Running;
  share(dir: string): Promise<void>;
}

/** As this process's own user. */
export const sameUser: Executor = { start: (o) => new Supervised(o), share: async () => {} };

/**
 * One child process in its own process group, with a time limit, cancel, and bounded output. When it is over, however
 * it ended, the processes it started are killed: agents start servers in the background, and a shell tool may put each
 * command in its own session, out of reach of a kill of the group. One that drops the run's variable and its parent
 * link as well (`env -i setsid`) is missed; only a container per run stops that.
 */
export class Supervised implements Running {
  readonly done: Promise<Exit>;
  private readonly tag = randomUUID();
  private pid: number | undefined;
  private stopReason: Exit["stopped"];
  private over = false;
  /** Start times of the processes found so far. */
  private readonly seen = new Map<number, number>();
  private stopSwept!: (survivors: number[]) => void;
  private readonly swept = new Promise<number[]>((r) => (this.stopSwept = r));

  constructor(private readonly o: SuperviseOptions) {
    this.done = this.run();
  }

  /** It was stopped, by a limit, a cancel or `stop`, before it exited by itself. */
  get stopping(): boolean {
    return this.stopReason !== undefined;
  }

  get ending(): boolean {
    return this.over || this.stopping;
  }

  stop(reason: NonNullable<Exit["stopped"]> = "stopped"): void {
    if (this.ending) return;
    this.stopReason = reason;
    void this.sweep().then(this.stopSwept);
  }

  /**
   * Kill the commands that a call `ageMs` ago started, with all below them. Older processes are spared: the harness's
   * own, and servers an earlier command left running on purpose. Returns how many there are; the killing goes on.
   */
  killCommands(ageMs: number): number {
    // `ps` ages are whole seconds, and the call's event may be read a little after its process started.
    const due = this.members().filter((p) => p.pid !== this.pid && Math.abs(p.ageMs - ageMs) <= AGE_SLACK_MS);
    const live = () => {
      const members = this.members();
      const tree = withDescendants(
        members,
        due.map((p) => p.pid),
      );
      return members.filter((p) => tree.has(p.pid)).map((p) => p.pid);
    };
    // Should a later scan fail, the call does not end and the caller ends the run.
    if (due.length) void this.killAll(live).catch(() => {});
    return due.length;
  }

  private members(): Proc[] {
    if (this.pid === undefined) return [];
    const all = processes(this.tag);
    // Once the leader is gone its pid can be another process's; its group's id cannot while the group has members.
    const tree = this.over ? new Set<number>() : withDescendants(all, [this.pid]);
    const now = Date.now();
    const found = all.filter((p) => {
      const seen = this.seen.get(p.pid);
      // One found before stays found when its parent dies, unless the pid is a new process's.
      return p.tagged || p.pgid === this.pid || tree.has(p.pid) || (seen !== undefined && Math.abs(now - p.ageMs - seen) <= AGE_SLACK_MS);
    });
    for (const p of found) this.seen.set(p.pid, now - p.ageMs);
    return found;
  }

  /** The processes left, all signalled. When they cannot be listed, the group is killed and counts as left. */
  private async sweep(): Promise<number[]> {
    try {
      return await this.killAll(() => this.members().map((p) => p.pid));
    } catch {
      if (this.pid === undefined) return [];
      signalAll([-this.pid], "SIGKILL");
      return [this.pid];
    }
  }

  /** SIGTERM, then SIGKILL after the grace period, to whatever `live` finds each time; those left at the end. */
  private async killAll(live: () => number[]): Promise<number[]> {
    const started = Date.now();
    const termed = new Set<number>();
    for (;;) {
      const pids = live();
      if (pids.length === 0) return [];
      const elapsed = Date.now() - started;
      if (elapsed >= this.o.killGraceMs + REAP_MS) return pids;
      if (elapsed >= this.o.killGraceMs) signalAll(pids, "SIGKILL");
      else {
        // Once each: a shell's trap handler need not run again on every poll.
        signalAll(
          pids.filter((p) => !termed.has(p)),
          "SIGTERM",
        );
        for (const p of pids) termed.add(p);
      }
      await sleep(50);
    }
  }

  private async run(): Promise<Exit> {
    const { o } = this;
    const started = Date.now();
    const stdout = new Tail(o.tailChars);
    const stderr = new Tail(o.tailChars);
    const result = (r: Partial<Exit>): Exit => ({
      code: null,
      signal: null,
      survivors: [],
      ...(this.stopReason && { stopped: this.stopReason }),
      ...r,
      stdout: stdout.text,
      stderr: stderr.text,
      durationMs: Date.now() - started,
    });
    if (o.signal?.aborted) {
      this.over = true;
      return result({ stopped: "cancelled" });
    }
    let child;
    try {
      child = spawn(o.argv[0]!, o.argv.slice(1), {
        cwd: o.cwd,
        env: { ...o.env, [TAG]: this.tag },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (err) {
      this.over = true;
      return result({ startError: (err as Error).message });
    }
    this.pid = child.pid;
    const lines = new Lines(o.maxLineChars ?? Infinity, o.onLine ?? (() => {}));
    const hold = (from: NodeJS.ReadableStream, until: void | Promise<void>) => {
      if (!until) return;
      from.pause();
      void until.then(() => from.resume());
    };
    const out = new StringDecoder("utf8");
    const err = new StringDecoder("utf8");
    child.stdout.on("data", (b: Buffer) => {
      const s = out.write(b);
      stdout.push(s);
      if (o.onLine) lines.push(s);
      hold(child.stdout, o.onOutput?.("out", s));
    });
    child.stderr.on("data", (b: Buffer) => {
      const s = err.write(b);
      stderr.push(s);
      hold(child.stderr, o.onOutput?.("err", s));
    });
    const closed = new Promise<void>((r) => child.once("close", () => r()));
    const exited = new Promise<Partial<Exit>>((r) => {
      child.once("error", (e) => r({ startError: e.message }));
      child.once("exit", (code, signal) => r({ code, signal }));
    });
    const onAbort = () => this.stop("cancelled");
    o.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => this.stop("timeout"), o.timeoutMs);
    // A process that SIGKILL cannot end never reports an exit; do not wait for one.
    const exit = await Promise.race([exited, this.swept.then((s) => (s.length ? ({} as Partial<Exit>) : exited))]);
    this.over = true;
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
    if (exit.startError !== undefined) return result(exit);
    const survivors = await this.sweep();
    // A survivor may hold the pipes open.
    const drained = new AbortController();
    await Promise.race([closed, sleep(REAP_MS, undefined, { signal: drained.signal }).catch(() => {})]);
    drained.abort();
    child.stdout.destroy();
    child.stderr.destroy();
    if (o.onLine) {
      lines.push(out.end());
      lines.flush();
    }
    return result({ ...exit, survivors });
  }
}
