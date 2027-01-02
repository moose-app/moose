import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { z } from "zod";
import { repoName } from "../../src/investigate/protocol.js";
import { repoStateSchema, type RepoState, type SyncOps, type WorkspaceConfig } from "./contract.js";
import { git, GitError, scrub } from "./git.js";

// The sync program (docs/design/036 §2, §5): the only program with the Git token. It keeps a bare mirror of each
// configured repository up to date and records each move of the default branch, and on a Unix socket it syncs one
// repository on request.

const MAX_PARALLEL = 4;
/** A first clone may be large; a connection that is silent ends sooner (git.ts). */
const CLONE_MS = 2 * 3_600_000;
const REPACK_MS = 3_600_000;
const MAX_MOVES = 1_000;
const MAX_WAITING = 20;
const MAX_BODY_BYTES = 1024;
const SYNCED_FILE = ".synced";

const requestSchema = z.strictObject({ repo: repoName });

type Result = SyncOps["/sync"]["res"];
type Log = Pick<Logger, "info" | "warn" | "error">;

export interface SyncOptions {
  cfg: WorkspaceConfig;
  token?: string;
  log: Log;
  signal: AbortSignal;
  /** Tests only. */
  now?: () => Date;
}

export interface Sync {
  /** Syncs one repository now; never rejects for a git failure or an unknown repository. */
  sync(name: string): Promise<Result>;
  /** Serves the socket and syncs every repository each `syncEverySec`, until the signal aborts. */
  run(): Promise<void>;
}

const errno = (err: unknown): string | undefined => (err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : undefined);

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if (errno(err) === "ENOENT") return false;
    throw err;
  }
}

/** The branch that refs/heads/... names as HEAD, from `git ls-remote --symref <url> HEAD`. */
function parseHeadBranch(text: string): string | undefined {
  for (const line of text.split("\n")) {
    if (!line.startsWith("ref: ")) continue;
    const ref = line.slice("ref: ".length).split("\t")[0] ?? "";
    if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
  }
  return undefined;
}

/** Which transports a command may use: https only, and file when the configured URL is a local one (tests). */
function transports(url: string): string[] {
  if (url.startsWith("file://")) return ["https", "file"];
  if (url.startsWith("https://")) return ["https"];
  return [];
}

/** Reads `<mirrors>/<name>.json`; a missing file is a first sync. */
async function readState(file: string): Promise<RepoState | undefined> {
  try {
    return repoStateSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (err) {
    if (errno(err) === "ENOENT") return undefined;
    throw err;
  }
}

/** Best effort, for the syncedAt of an answer after a failure: never throws. */
async function syncedAtOf(file: string): Promise<string | undefined> {
  try {
    return (await readState(file))?.syncedAt;
  } catch {
    return undefined;
  }
}

/** Writes one file in one step: aside in the same directory, then rename over the target. */
async function replaceFile(target: string, text: string): Promise<void> {
  const aside = `${target}.tmp-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(aside, text);
    await rename(aside, target);
  } catch (err) {
    await rm(aside, { force: true });
    throw err;
  }
}

/** Removes what a git that was killed left in the mirrors: a `*.lock` would stop every sync after it. */
async function cleanMirrors(mirrors: string, log: Log): Promise<void> {
  let names: string[];
  try {
    names = await readdir(mirrors);
  } catch (err) {
    if (errno(err) === "ENOENT") return;
    throw err;
  }
  for (const name of names) {
    if (!name.endsWith(".git")) continue;
    await cleanMirror(join(mirrors, name)).catch((err: unknown) => log.warn({ repo: name, error: (err as Error).message }, "leftovers not removed"));
  }
}

async function cleanMirror(root: string): Promise<void> {
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    if (entry.isFile() && (entry.name.endsWith(".lock") || relative(root, file).split(sep).join("/").startsWith("objects/pack/tmp_"))) await rm(file, { force: true });
  }
}

export function createSync(o: SyncOptions): Sync {
  const { cfg, log } = o;
  const token = o.token;
  const clock = o.now ?? (() => new Date());

  // At most MAX_PARALLEL git syncs at once across repositories. A released slot is handed to the first waiter.
  let active = 0;
  const waiters: Array<() => void> = [];
  const acquire = async (): Promise<void> => {
    if (active < MAX_PARALLEL && waiters.length === 0) {
      active++;
      return;
    }
    await new Promise<void>((resolve) => waiters.push(resolve));
  };
  const release = (): void => {
    const next = waiters.shift();
    if (next) next();
    else active--;
  };

  interface Slot {
    current?: Promise<Result>;
    waiting?: Promise<Result>;
  }
  const slots = new Map<string, Slot>();

  function launch(name: string, slot: Slot): Promise<Result> {
    slot.waiting = undefined;
    const running = doSync(name).finally(() => {
      if (slot.current === running) slot.current = undefined;
    });
    slot.current = running;
    return running;
  }

  /** One repository's sync, serialized so that a request during a sync waits for the next one. */
  function request(name: string): Promise<Result> {
    if (!Object.hasOwn(cfg.repos, name)) return Promise.resolve({ ok: false });
    let slot = slots.get(name);
    if (!slot) {
      slot = {};
      slots.set(name, slot);
    }
    if (slot.waiting) return slot.waiting;
    if (!slot.current) return launch(name, slot);
    const next = slot.current.then(
      () => launch(name, slot),
      () => launch(name, slot),
    );
    slot.waiting = next;
    return next;
  }

  async function doSync(name: string): Promise<Result> {
    const project = cfg.repos[name];
    if (project === undefined) return { ok: false };
    const stateFile = join(cfg.mirrors, `${name}.json`);
    if (o.signal.aborted) {
      const last = await syncedAtOf(stateFile);
      return { ok: false, ...(last !== undefined && { syncedAt: last }) };
    }
    const startedAt = clock().toISOString();
    const base = cfg.gitUrl.replace(/\/+$/, "");
    const url = `${base}/${project}.git`;
    const mirror = join(cfg.mirrors, `${name}.git`);
    const auth = token ? { url, token } : undefined;
    const options = {
      ...(auth && { auth }),
      protocols: transports(url),
      signal: o.signal,
    };
    let partial: string | undefined;
    await acquire();
    try {
      const listed = (await git(["ls-remote", "--symref", "--", url, "HEAD"], options)).toString("utf8");
      const branch = parseHeadBranch(listed);
      if (!branch) throw new GitError("the remote names no default branch at HEAD", 0, listed);
      const had = await exists(mirror);
      const target = had ? mirror : `${mirror}.partial`;
      if (!had) {
        partial = target;
        await mkdir(cfg.mirrors, { recursive: true });
        await rm(target, { recursive: true, force: true });
        await git(["init", "--bare", "-q", "--", target], options);
      }
      await git(
        ["-C", target, "fetch", "-q", "--prune", "--no-write-fetch-head", "--", url, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"],
        had ? options : { ...options, timeoutMs: CLONE_MS },
      );
      // Not the start: what was merged while this sync ran would count as merged before it.
      const fetchedAt = clock().toISOString();
      const ref = `refs/heads/${branch}`;
      const commit = (await git(["-C", target, "rev-parse", "--verify", ref], options)).toString("utf8").trim();
      await git(["-C", target, "symbolic-ref", "HEAD", ref], options);
      if (!had) {
        await rename(target, mirror);
        partial = undefined;
      }
      const prev = await readState(stateFile);
      const last = prev?.moves.at(-1);
      let moves = prev ? [...prev.moves] : [];
      if (!last || last.commit !== commit) {
        moves.push({ commit, ...(prev && last && { after: prev.syncedAt }), by: fetchedAt });
        if (moves.length > MAX_MOVES) moves = moves.slice(-MAX_MOVES);
      }
      const next = repoStateSchema.parse({ syncedAt: startedAt, defaultBranch: branch, moves });
      await replaceFile(stateFile, `${JSON.stringify(next)}\n`);
      // Each fetch adds a pack. Nothing is pruned: a commit that the branch was moved away from is in the record.
      await git(["-C", mirror, "-c", "gc.auto=6700", "-c", "gc.autoDetach=false", "-c", "gc.pruneExpire=never", "-c", "gc.cruftPacks=true", "gc", "--auto", "-q"], {
        ...options,
        timeoutMs: REPACK_MS,
      }).catch((err: unknown) => log.warn({ repo: name, error: scrub(token, (err as Error).message) }, "mirror not repacked"));
      return { ok: true, syncedAt: next.syncedAt };
    } catch (err) {
      if (partial) await rm(partial, { recursive: true, force: true }).catch(() => {});
      else await cleanMirror(mirror).catch(() => {});
      const message = scrub(token, err instanceof Error ? err.message : String(err));
      if (!o.signal.aborted) log.error({ repo: name, error: message }, "repository sync failed");
      const last = await syncedAtOf(stateFile);
      return { ok: false, ...(last !== undefined && { syncedAt: last }) };
    } finally {
      release();
    }
  }

  const json = (res: ServerResponse, status: number, value: unknown): void => {
    const body = Buffer.from(JSON.stringify(value));
    res.writeHead(status, { "content-type": "application/json", "content-length": body.length });
    res.end(body);
  };

  async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) over = true;
      else if (!over) chunks.push(chunk);
    }
    return over ? undefined : Buffer.concat(chunks);
  }

  let waiting = 0;
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      if (req.method !== "POST" || req.url !== "/sync") {
        res.writeHead(req.url === "/sync" ? 405 : 404).end();
        return;
      }
      const body = await readBody(req);
      if (!body || body.length === 0) {
        json(res, 200, { error: { code: "bad_request", message: `expected a JSON body of at most ${MAX_BODY_BYTES} bytes` } });
        return;
      }
      let parsed: z.infer<typeof requestSchema>;
      try {
        const checked = requestSchema.safeParse(JSON.parse(body.toString("utf8")));
        if (!checked.success) {
          json(res, 200, { error: { code: "bad_request", message: "expected {repo}" } });
          return;
        }
        parsed = checked.data;
      } catch {
        json(res, 200, { error: { code: "bad_request", message: "body is not JSON" } });
        return;
      }
      if (!Object.hasOwn(cfg.repos, parsed.repo)) {
        json(res, 200, { ok: false });
        return;
      }
      if (waiting >= MAX_WAITING) {
        json(res, 200, { ok: false });
        return;
      }
      waiting++;
      try {
        const result = await request(parsed.repo);
        if (!res.headersSent) json(res, 200, result);
      } finally {
        waiting--;
      }
    })().catch((err: unknown) => {
      log.error({ error: scrub(token, err instanceof Error ? err.message : String(err)) }, "sync socket request failed");
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    });
  };

  async function touchSynced(): Promise<void> {
    await writeFile(join(cfg.mirrors, SYNCED_FILE), "");
  }

  async function run(): Promise<void> {
    if (o.signal.aborted) return;
    // What a run before this one has synced says nothing of this one's list and token.
    await rm(join(cfg.mirrors, SYNCED_FILE), { force: true });
    await cleanMirrors(cfg.mirrors, log);
    if (o.signal.aborted) return;
    const server: Server = createServer(handler);
    await rm(cfg.sockets.sync, { force: true });
    await mkdir(dirname(cfg.sockets.sync), { recursive: true });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(cfg.sockets.sync, () => {
        server.off("error", reject);
        resolve();
      });
    });
    await chmod(cfg.sockets.sync, 0o660);
    try {
      // Each at its own pace: a clone or a repack that takes long holds up no other.
      const names = Object.keys(cfg.repos);
      const ok = new Set<string>();
      await Promise.all(
        names.map(async (name) => {
          while (!o.signal.aborted) {
            if ((await request(name)).ok) ok.add(name);
            else ok.delete(name);
            if (ok.size === names.length) await touchSynced();
            await delay(cfg.syncEverySec * 1_000, undefined, { signal: o.signal }).catch(() => {});
          }
        }),
      );
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      await rm(cfg.sockets.sync, { force: true });
    }
  }

  return {
    sync: request,
    run,
  };
}

/** Reads `MOOSE_GIT_TOKEN` (an https gitUrl needs it) and runs the sync until the signal aborts. */
export async function syncMain(cfg: WorkspaceConfig, env: NodeJS.ProcessEnv, log: Log, signal: AbortSignal): Promise<void> {
  const token = env.MOOSE_GIT_TOKEN;
  if (cfg.gitUrl.startsWith("https://") && !token) throw new Error("MOOSE_GIT_TOKEN is required for an https gitUrl");
  const sync = createSync({ cfg, ...(token !== undefined && { token }), log, signal });
  await sync.run();
}
