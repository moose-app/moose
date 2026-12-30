import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { chmod, chown, lstat, readdir, readFile, stat } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Lines, Supervised, Tail, type Executor, type Exit, type Running, type SuperviseOptions } from "./process.js";

// The harness and the checks as a second user, without any privilege: the runner connects to a socket that the service
// manager answers with a process of that user (deploy/coding-runner). One connection is one command. JSON lines:
//   runner -> agent   {op:"run", argv, cwd, env, timeoutMs, killGraceMs, own} | {op:"reap", own} | {op:"purge", own}
//                     then {op:"stop", reason} | {op:"kill", ageMs}
//   agent -> runner   {out} | {err} | {killed} | {exit}, and {} while there is nothing else to say
// Before {exit} the agent side has ended every process of its user and opened its own files under `own` to the group,
// so the runner can read them; a purge deletes what that user can instead.

const MAX_FRAME_CHARS = 8 << 20;
const PING_MS = 5_000;
/** How long the agent side may be silent before it counts as gone. */
const LOST_MS = 30_000;

export interface AgentSide {
  /** Ends every other process of this user; returns those still alive. */
  reap: () => Promise<number[]>;
  /** Tests only. */
  pingMs?: number;
}

/** Serves the one command of a connection. */
export async function serveAgent(socket: Socket, side: AgentSide): Promise<void> {
  /** A promise while the runner is behind: whoever produces the frames waits for it. */
  const send = (frame: object): Promise<void> | undefined => {
    if (!socket.writable || socket.write(`${JSON.stringify(frame)}\n`)) return undefined;
    return new Promise((r) => {
      const done = () => {
        socket.off("drain", done).off("close", done);
        r();
      };
      socket.on("drain", done).on("close", done);
    });
  };
  let running: Supervised | undefined;
  /** A stop that came while this process was still starting. */
  let early: NonNullable<Exit["stopped"]> | undefined;
  let gone = false;
  let request: ((r: Request | undefined) => void) | undefined;
  const first = new Promise<Request | undefined>((r) => (request = r));
  const lines = new Lines(MAX_FRAME_CHARS, (line) => {
    const m = JSON.parse(line!) as Request | { op: "stop"; reason: NonNullable<Exit["stopped"]> } | { op: "kill"; ageMs: number };
    if (m.op === "stop") running ? running.stop(m.reason) : (early = m.reason);
    else if (m.op === "kill") send({ killed: running?.killCommands(m.ageMs) ?? 0 });
    else request!(m);
  });
  const lost = () => {
    gone = true;
    request!(undefined);
    running?.stop();
  };
  socket.setEncoding("utf8");
  socket.on("data", (s: string) => lines.push(s));
  socket.on("end", lost);
  socket.on("error", lost);

  const m = await first;
  const ping = setInterval(() => void send({}), side.pingMs ?? PING_MS);
  let exit: Partial<Exit> = {};
  if (m?.op === "run" && early) exit = { code: null, signal: null, stopped: early };
  else if (m?.op === "run" && !gone) {
    running = new Supervised({
      argv: m.argv,
      cwd: m.cwd,
      env: m.env,
      timeoutMs: m.timeoutMs,
      killGraceMs: m.killGraceMs,
      tailChars: 1,
      onOutput: (stream, text) => send({ [stream]: text }),
    });
    const { stdout: _out, stderr: _err, ...rest } = await running.done;
    exit = rest;
  }
  const survivors = [...(exit.survivors ?? []), ...(await side.reap())];
  if (m?.op === "purge") await purge(m.own);
  else if (m) await openToGroup(Buffer.from(m.own));
  clearInterval(ping);
  void send({ exit: { ...exit, survivors } });
  socket.end();
}

type Request =
  | ({ op: "run"; own: string } & Pick<SuperviseOptions, "argv" | "cwd" | "env" | "timeoutMs" | "killGraceMs">)
  | { op: "reap" | "purge"; own: string };

/** Deletes what this user can under `dir`, with tools that walk any depth and any name. */
async function purge(dir: string): Promise<void> {
  const paths = (await readdir(dir).catch(() => [])).map((name) => join(dir, name));
  if (!paths.length) return;
  // Each fails on what is the runner's; that is the runner's to delete.
  const run = (command: string, args: string[]) => new Promise<void>((r) => execFile(command, [...args, "--", ...paths], { maxBuffer: 64 << 20 }, () => r()));
  await run("chmod", ["-R", "u+rwX"]);
  await run("rm", ["-rf"]);
}

/** Names stay bytes: one that is not UTF-8 would not be found again as a string. */
const entries = async (dir: Buffer) => (await readdir(dir, { encoding: "buffer" })).map((name) => Buffer.concat([dir, Buffer.from("/"), name]));

/** Read and write for owner and group, whatever was taken away; only the execute bit, which git records, is kept. */
const groupToo = (mode: number) => 0o660 | (mode & 0o100 ? 0o110 : 0);

/** Opens each of this user's files and directories under `dir` to the group. */
async function openToGroup(dir: Buffer): Promise<void> {
  const s = await lstat(dir).catch(() => undefined);
  if (!s || s.isSymbolicLink()) return;
  const mine = s.uid === process.getuid!();
  if (s.isDirectory()) {
    // Also drops a sticky bit, which would keep the runner from deleting.
    if (mine) await chmod(dir, 0o2770).catch(() => {});
    for (const path of await entries(dir).catch(() => [])) await openToGroup(path);
  } else if (mine && s.isFile()) {
    await chmod(dir, groupToo(s.mode)).catch(() => {});
  }
}

/**
 * The runner's own files under `dir`, handed to `gid`. It also looks inside directories of the agent's user, where the
 * runner may have written.
 */
export async function shareWith(dir: string | Buffer, gid: number, mine = (s: Stats, _path: Buffer) => s.uid === process.getuid!()): Promise<void> {
  const path = Buffer.from(dir);
  const s = await lstat(path);
  if (s.isSymbolicLink()) return;
  if (mine(s, path)) {
    await chown(path, -1, gid);
    await chmod(path, s.isDirectory() ? 0o2770 : groupToo(s.mode));
  }
  if (s.isDirectory()) for (const entry of await entries(path)) await shareWith(entry, gid, mine);
}

/** Network interfaces other than loopback. The agent's namespace must have none. */
export function outsideInterfaces(all: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  return Object.entries(all).flatMap(([name, a]) => (a?.some((x) => !x.internal) ? [name] : []));
}

/**
 * Ends every process of the current user but this one, which `kill -1` does in one step, also against a fork bomb.
 * Refuses unless the current user is `agentUser`: run as anyone else it would end that person's session.
 */
export function reapUser(agentUser: string, username: string): () => Promise<number[]> {
  const uid = process.getuid?.();
  if (process.platform !== "linux" || !uid || username !== agentUser) throw new Error(`refusing to run: this is not the dedicated user ${agentUser} on Linux`);
  return async () => {
    for (let tries = 0; ; tries++) {
      try {
        process.kill(-1, "SIGKILL");
      } catch {
        // ESRCH: nothing left to signal.
      }
      await sleep(20);
      const left = await processesOf(uid);
      if (!left.length || tries > 250) return left;
    }
  };
}

/** Other live processes of `uid`. */
async function processesOf(uid: number): Promise<number[]> {
  const found: number[] = [];
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    const [s, text] = await Promise.all([stat(`/proc/${name}`), readFile(`/proc/${name}/stat`, "utf8")]).catch(() => []);
    if (s && s.uid === uid && !/\) [ZX] /.test(text!)) found.push(Number(name));
  }
  return found;
}

/** The runner's side. `root` holds every directory a command may use; `socket` leads to the agent side. */
export class OtherUser implements Executor {
  constructor(private readonly o: { socket: string; root: string; lostMs?: number }) {}

  async share(dir: string): Promise<void> {
    await shareWith(dir, (await stat(this.o.root)).gid);
  }

  start(o: SuperviseOptions): Running {
    return new Remote(o, this.o, () => this.reap());
  }

  /** Ends every process of the agent's user and opens what it left to the runner. Throws when one survives. */
  reap(): Promise<void> {
    return this.ask("reap");
  }

  /** As `reap`, but has that user delete what it can of the work directory. */
  purge(): Promise<void> {
    return this.ask("purge");
  }

  private async ask(op: "reap" | "purge"): Promise<void> {
    const exit = await new Promise<Partial<Exit> | undefined>((resolve) => {
      const socket = connect(this.o.socket);
      const lines = new Lines(MAX_FRAME_CHARS, (line) => {
        const f = frame(line);
        if (!f) socket.destroy();
        else if (f.exit) resolve(f.exit);
      });
      socket.setEncoding("utf8");
      socket.setTimeout(this.o.lostMs ?? LOST_MS, () => socket.destroy());
      socket.on("data", (s: string) => lines.push(s));
      socket.on("error", () => resolve(undefined));
      socket.on("close", () => resolve(undefined));
      socket.write(`${JSON.stringify({ op, own: this.o.root })}\n`);
    });
    if (!exit) throw new Error("the agent side did not answer");
    if (exit.survivors?.length) throw new Error(`processes of the agent's user could not be killed: ${exit.survivors.join(", ")}`);
  }
}

interface Frame {
  out?: string;
  err?: string;
  killed?: number;
  exit?: Partial<Exit>;
}

/** Undefined for a line that is too long or not a frame: the connection is then not to be trusted. */
function frame(line: string | undefined): Frame | undefined {
  try {
    const f = JSON.parse(line!) as unknown;
    return typeof f === "object" && f !== null ? f : undefined;
  } catch {
    return undefined;
  }
}

class Remote implements Running {
  readonly done: Promise<Exit>;
  private socket: Socket | undefined;
  private stopReason: Exit["stopped"];
  private over = false;
  private readonly kills: ((n: number) => void)[] = [];

  constructor(o: SuperviseOptions, at: { socket: string; root: string; lostMs?: number }, reap: () => Promise<void>) {
    this.done = this.run(o, at, reap);
  }

  get stopping(): boolean {
    return this.stopReason !== undefined;
  }

  get ending(): boolean {
    return this.over || this.stopping;
  }

  stop(reason: NonNullable<Exit["stopped"]> = "stopped"): void {
    if (this.ending) return;
    this.stopReason = reason;
    this.send({ op: "stop", reason });
  }

  killCommands(ageMs: number): Promise<number> {
    if (this.ending) return Promise.resolve(0);
    return new Promise((resolve) => {
      this.kills.push(resolve);
      this.send({ op: "kill", ageMs });
    });
  }

  private send(frame: object): void {
    if (this.socket?.writable) this.socket.write(`${JSON.stringify(frame)}\n`);
  }

  private async run(o: SuperviseOptions, at: { socket: string; root: string; lostMs?: number }, reap: () => Promise<void>): Promise<Exit> {
    const started = Date.now();
    const stdout = new Tail(o.tailChars);
    const stderr = new Tail(o.tailChars);
    const out = new Lines(o.maxLineChars ?? Infinity, o.onLine ?? (() => {}));
    let exit: Partial<Exit> | undefined;
    if (o.signal?.aborted) exit = { stopped: "cancelled" };
    else {
      const socket = (this.socket = connect(at.socket));
      const frames = new Lines(MAX_FRAME_CHARS, (line) => {
        const f = frame(line);
        if (!f) return void socket.destroy();
        if (typeof f.out === "string") {
          stdout.push(f.out);
          if (o.onLine) out.push(f.out);
        } else if (typeof f.err === "string") stderr.push(f.err);
        else if (f.killed !== undefined) this.kills.shift()?.(f.killed);
        else if (f.exit) exit = f.exit;
      });
      const closed = new Promise<void>((r) => socket.once("close", () => r()));
      socket.on("error", () => {});
      socket.setEncoding("utf8");
      socket.on("data", (s: string) => frames.push(s));
      this.send({ op: "run", argv: o.argv, cwd: o.cwd, env: o.env, timeoutMs: o.timeoutMs, killGraceMs: o.killGraceMs, own: at.root });
      const onAbort = () => this.stop("cancelled");
      o.signal?.addEventListener("abort", onAbort, { once: true });
      // The agent side keeps the time; this is for one that no longer answers.
      socket.setTimeout(at.lostMs ?? LOST_MS, () => socket.destroy());
      await closed;
      o.signal?.removeEventListener("abort", onAbort);
    }
    this.over = true;
    for (const kill of this.kills.splice(0)) kill(0);
    if (o.onLine) out.flush();
    if (!exit) {
      // Gone without a word, e.g. killed by what it ran. Nothing is read until its user has no process left.
      const survivors = await reap().then(
        () => [],
        () => [0],
      );
      exit = { signal: "connection lost", lost: true, survivors };
    }
    return {
      code: null,
      signal: null,
      survivors: [],
      ...exit,
      ...(this.stopReason && { stopped: this.stopReason }),
      stdout: stdout.text,
      stderr: stderr.text,
      durationMs: Date.now() - started,
    };
  }
}
