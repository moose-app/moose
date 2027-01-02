import { spawn } from "node:child_process";

// The runner's own git, shared by the sync and the workspace: no configuration from anywhere, no prompt, no hooks and
// no lazy fetch. Tokens go in the environment as an extraHeader for exactly one URL, never in argv or a URL.

/** What a git command failed with. Its message and `stderr` never hold the token. */
export class GitError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "GitError";
  }
}

export interface GitOptions {
  cwd?: string;
  /** The remote it talks to; a token is sent as an extraHeader for exactly this URL, and only over https. */
  auth?: { url: string; token: string };
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBuffer?: number;
  input?: Buffer | string;
  /** Transports it may use besides nothing else: by default only https. `file` is for local test remotes. */
  protocols?: readonly string[];
}

const DEFAULT_PROTOCOLS = ["https"] as const;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_BUFFER = 16 << 20;
const MAX_STDERR_CHARS = 16_384;
/** Between asking git to end and ending it. */
const KILL_MS = 5_000;

/** Removes the token and the base64 of an oauth2 Authorization header for it from text that could reach a log or an error message. */
export function scrub(token: string | undefined, text: string): string {
  if (!token) return text;
  const value = Buffer.from(`oauth2:${token}`).toString("base64");
  return text.split(token).join("[redacted]").split(value).join("[redacted]");
}

function environment(o: GitOptions): Record<string, string> {
  const configs: [string, string][] = [
    ["safe.directory", "*"],
    ["core.hooksPath", "/dev/null"],
    ["gc.auto", "0"],
    ["core.fsmonitor", "false"],
    ["http.followRedirects", "false"],
    // A connection that went silent, as after a lost NAT entry, ends before the timeout of a clone. A host that puts a
    // large pack together is as good as silent for minutes.
    ["http.lowSpeedLimit", "1000"],
    ["http.lowSpeedTime", "600"],
    ["protocol.allow", "never"],
    ...(o.protocols ?? DEFAULT_PROTOCOLS).map((p): [string, string] => [`protocol.${p}.allow`, "always"]),
  ];
  if (o.auth && /^https:/i.test(o.auth.url)) {
    const header = `Authorization: Basic ${Buffer.from(`oauth2:${o.auth.token}`).toString("base64")}`;
    configs.push([`http.${o.auth.url}.extraHeader`, header]);
  }
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: "/nonexistent",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_LITERAL_PATHSPECS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_COUNT: String(configs.length),
  };
  configs.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/** Runs git with an argument array, never through a shell. Resolves with stdout; rejects with a GitError or an AbortError. */
export function git(args: string[], o: GitOptions = {}): Promise<Buffer> {
  const name = `git ${args.find((a, i) => !a.startsWith("-") && !/^-[cC]$/.test(args[i - 1] ?? "")) ?? ""}`;
  const maxBuffer = o.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (o.signal?.aborted) return Promise.reject(aborted(name, o.signal));
  return new Promise((resolve, reject) => {
    // A process group of its own: git's helpers (git-remote-https) hold its pipes and would outlive it.
    const child = spawn("git", args, { ...(o.cwd !== undefined && { cwd: o.cwd }), env: environment(o), detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let size = 0;
    let stderr = "";
    /** Why it was ended here. */
    let ended: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {
        // None of the group is left.
      }
    };
    const end = (why: Error) => {
      if (ended) return;
      ended = why;
      // First a chance to remove its lock files.
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), KILL_MS);
    };
    const timer = setTimeout(() => end(new GitError(`${name} timed out after ${timeoutMs} ms`, null, "")), timeoutMs);
    const onAbort = () => end(aborted(name, o.signal!));
    o.signal?.addEventListener("abort", onAbort, { once: true });
    const settle = (error: Error | undefined) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      o.signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(Buffer.concat(out));
    };

    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBuffer) {
        end(new GitError(`${name} wrote more than ${maxBuffer} bytes`, null, ""));
        return;
      }
      out.push(chunk);
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += text;
    });
    child.once("error", (err) => settle(new GitError(`${name} could not start: ${err.message}`, null, "")));
    child.once("close", (code, signal) => {
      if (ended || code === 0) {
        settle(ended);
        return;
      }
      const said = scrub(o.auth?.token, stderr).trim();
      settle(new GitError(`${name} failed (${code === null ? `signal ${String(signal)}` : `exit ${code}`}): ${said || "no output"}`, code, said));
    });
    // It may end before it has read all.
    child.stdin.on("error", () => {});
    child.stdin.end(o.input);
  });
}

function aborted(name: string, signal: AbortSignal): Error {
  const err = new Error(signal.reason instanceof Error ? signal.reason.message : `${name} was aborted`);
  err.name = "AbortError";
  return err;
}
