import type { Logger } from "pino";
import { z } from "zod";
import { dialOut, reason } from "../../src/dial-out.js";
import {
  CALLS_PATH,
  type CodeQuery,
  type CodeResult,
  type Commit,
  type DataOf,
  type ErrorCode,
  issuesText,
  MAX_NAMES,
  MAX_PLACES,
  MAX_RESULT_BYTES,
  MAX_SLOTS,
  pollReplySchema,
  PROTOCOL_VERSION,
  querySchema,
  type QueryOf,
  repoPath,
  resultSchema,
  type Source,
  TOOLS,
} from "../../src/investigate/protocol.js";
import { createOps } from "./client.js";
import { CallFailed, type Ops, type RawCommit, type Resolved, type WorkspaceConfig } from "./contract.js";
import { diffLines } from "./diff.js";
import { filterFile, filterName, filterText, type FilteredFile, secretFiles } from "./filter.js";

// The executor (docs/design/036 §2, §4, §6, §9): takes one call from Moose, asks the workspace and the sync over their
// sockets, filters all that comes back, and answers. It holds the relay key and writes nothing.

/** What a call waits for a sync; then it goes on with what is mirrored. */
const SYNC_WAIT_MS = 8_000;
/** Within this, no second sync for the same time, after one that failed, or for a version after one that was made. */
const SYNC_HOLD_MS = 60_000;
/** Of a call's time, what is left to deliver its answer. */
const ANSWER_MARGIN_MS = 400;
/** Of a search's time, what is left to search once the checkouts are made. */
const SEARCH_MS = 5_000;
/** Lines shown around a hit. */
const BEFORE = 1;
const AFTER = 2;
/** A hit this close to the last one is shown with it, up to this many lines. */
const MERGE_GAP = 2;
const MAX_PLACE_LINES = 40;
/** Commits in a difference and in the list of changes. */
const MAX_LISTED = 20;
/** Names shown of one commit: with the longest paths it still fits. */
const MAX_COMMIT_NAMES = 200;
/** What a result's lines, names or commits may take; the rest is for what is said about them. */
const ROOM = MAX_RESULT_BYTES - 128 * 1024;

const OFFERED = [...TOOLS, "changes"] as const;
const asksFor = z.object({ tool: z.enum(OFFERED) });

export interface ExecutorOptions {
  cfg: WorkspaceConfig;
  ops: Ops;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** Tests only. */
  now?: () => number;
  syncWaitMs?: number;
}

export interface Executor {
  /** Always an answer that the protocol allows, whatever went wrong. */
  answer(query: unknown, timeoutMs: number): Promise<CodeResult>;
}

/** As many whole items as fit, and whether that is fewer. */
function fit<T>(items: readonly T[], room = ROOM): { items: T[]; cut: boolean } {
  let used = 0;
  const end = items.findIndex((x) => (used += Buffer.byteLength(JSON.stringify(x)) + 1) > room);
  return { items: end < 0 ? [...items] : items.slice(0, end), cut: end >= 0 };
}

/** The protocol's form of a time: UTC, whatever offset it came with. */
const iso = (t: string | number): string => new Date(t).toISOString();

export function createExecutor(o: ExecutorOptions): Executor {
  const { cfg, ops, log } = o;
  const now = o.now ?? Date.now;
  const isSecret = secretFiles(cfg.secretFiles);
  /** A path that does not leave: refused by its name, changed by the filter, or none that the protocol can say. */
  const isHidden = (path: string): boolean => isSecret(path) || filterName(path) !== path || !repoPath.safeParse(path.replace(/\/$/, "")).success;
  const visible = (path: string | undefined): void => {
    if (path !== undefined && isHidden(path)) throw new CallFailed("refused", `refused by its name: ${path}`);
  };

  // ---- the sync ----

  /** When the last sync that was heard of began, and the last one asked for here. */
  const synced = new Map<string, number>();
  const asked = new Map<string, { for: number; ok: boolean; endedAt: number }>();
  const warned = new Set<string>();

  /** Has the repository synced if its mirror may be older than that time. True when one has just ended well. */
  async function refresh(repo: string, t: number, signal: AbortSignal): Promise<boolean> {
    if ((synced.get(repo) ?? 0) >= t) return false;
    const last = asked.get(repo);
    if (last && (last.for >= t || !last.ok) && now() - last.endedAt < SYNC_HOLD_MS) return false;
    let ok = false;
    try {
      const r = await ops.sync(repo, AbortSignal.any([signal, AbortSignal.timeout(o.syncWaitMs ?? SYNC_WAIT_MS)]));
      if (r.syncedAt) synced.set(repo, Date.parse(r.syncedAt));
      if (r.ok) warned.delete(repo);
      ok = r.ok;
    } catch {
      // The source says up to when it is known. The error may hold what a Git host said.
      if (!warned.has(repo)) log.warn({ repo }, "sync failed or took too long");
      warned.add(repo);
    }
    asked.set(repo, { for: t, ok, endedAt: now() });
    return ok;
  }

  // ---- what every tool needs ----

  async function resolve(q: CodeQuery, name: string, version: string | undefined, signal: AbortSignal): Promise<{ commit: string; source: Source }> {
    if (!Object.hasOwn(cfg.repos, name)) throw new CallFailed("refused", `this workspace has no repository ${name}`);
    const repo = q.allowed.find((r) => r.name === name)!;
    const ask = (): Promise<Resolved> => ops.workspace("/resolve", { repo, ...(version !== undefined && { version }) }, signal);
    if (version === undefined && repo.at !== undefined) await refresh(name, Date.parse(repo.at), signal);
    let r: Resolved;
    try {
      r = await ask();
    } catch (err) {
      // It may have been released since the last sync.
      if (!(err instanceof CallFailed && (err.code === "no_version" || err.code === "not_mirrored")) || !(await refresh(name, now() - SYNC_HOLD_MS, signal))) throw err;
      r = await ask();
    }
    const source: Source = { repo: name, commit: r.commit };
    // Somebody named that tag.
    if (r.version !== undefined && filterName(r.version) === r.version) source.version = r.version;
    if (r.asOf !== undefined) source.asOf = iso(r.asOf);
    if (r.uncertain !== undefined) source.uncertain = filterText(r.uncertain, 200);
    return { commit: r.commit, source };
  }

  /** A whole file, filtered; undefined where the workspace answers with one of these. */
  async function readFile(repo: string, commit: string, path: string, none: readonly ErrorCode[], signal: AbortSignal): Promise<FilteredFile | undefined> {
    try {
      return filterFile(path, (await ops.workspace("/file", { repo, commit, path }, signal)).text);
    } catch (err) {
      if (err instanceof CallFailed && none.includes(err.code)) return undefined;
      throw err;
    }
  }

  const commitOf = (c: RawCommit): Commit => ({ id: c.id, date: iso(c.date), title: filterText(c.title, 300), files: c.files.filter((p) => !isHidden(p)).slice(0, MAX_COMMIT_NAMES) });

  /** Of several repositories, those without an answer are named; `preparing` is for the whole call to ask again. */
  async function each<T>(repos: readonly string[], work: (repo: string, i: number) => Promise<T>): Promise<{ done: T[]; skipped: { repo: string; why: string }[] }> {
    const skipped: { repo: string; why: string }[] = [];
    const all = await Promise.all(
      repos.map((repo, i) =>
        work(repo, i).catch((err: unknown) => {
          if (!(err instanceof CallFailed) || err.code === "preparing" || err.code === "timeout") throw err;
          skipped.push({ repo, why: filterText(err.message, 500) });
          return undefined;
        }),
      ),
    );
    return { done: all.filter((x) => x !== undefined), skipped };
  }

  // ---- the tools ----

  async function search(q: QueryOf<"code_search">, until: number, signal: AbortSignal): Promise<DataOf<"code_search">> {
    const wanted = q.args.repos ?? q.allowed.map((r) => ({ repo: r.name, version: undefined }));
    const { done, skipped } = await each(
      wanted.map((w) => w.repo),
      (repo, i) => resolve(q, repo, wanted[i]!.version, signal),
    );
    const places: (DataOf<"code_search">["places"][number] & { last: number })[] = [];
    const { pattern, under, glob } = q.args;
    // Hits of a file come one after the other. None of what is dropped here is counted or told: that would say that
    // the pattern matches a secret (§9).
    const sources = new Map(done.map((d) => [d.source.repo, d.source]));
    let file: { repo: string; path: string; text: FilteredFile | undefined } | undefined;
    if (done.length) {
      const repos = done.map((d) => ({ repo: d.source.repo, commit: d.commit }));
      for await (const hit of ops.search(
        { workspace: q.workspace, repos, pattern, ...(under !== undefined && { under }), ...(glob !== undefined && { glob }), waitMs: Math.max(0, until - Date.now() - SEARCH_MS) },
        signal,
      )) {
        signal.throwIfAborted();
        if ("why" in hit) {
          if (sources.delete(hit.repo)) skipped.push({ repo: hit.repo, why: filterText(hit.why, 500) });
          continue;
        }
        const { repo, path, line } = hit;
        if (file?.repo !== repo || file.path !== path)
          file = { repo, path, text: isHidden(path) ? undefined : await readFile(repo, repos.find((r) => r.repo === repo)!.commit, path, ["not_found", "refused"], signal) };
        const text = file.text;
        if (!text || text.changed.has(line) || line > text.lines.length) continue;
        const last = places.at(-1);
        const near = last && last.repo === repo && last.path === path && line - last.last <= MERGE_GAP && line + AFTER - last.from < MAX_PLACE_LINES;
        const from = near ? last.from : Math.max(1, line - BEFORE);
        const lines = text.lines.slice(from - 1, line + AFTER);
        if (near) Object.assign(last, { last: line, lines });
        else places.push({ repo, path, from, line, lines, last: line });
        // One more than are shown: that there are more is known, how many is not asked.
        if (places.length > MAX_PLACES) break;
      }
    }
    const shown = fit(places.slice(0, MAX_PLACES).map(({ last: _, ...place }) => place));
    return { sources: [...sources.values()], places: shown.items, more: shown.cut || places.length > MAX_PLACES, skipped };
  }

  async function read(q: QueryOf<"code_read">, signal: AbortSignal): Promise<DataOf<"code_read">> {
    const { repo, version, path, line, lines } = q.args;
    visible(path);
    const { commit, source } = await resolve(q, repo, version, signal);
    const file = filterFile(path, (await ops.workspace("/file", { repo, commit, path }, signal)).text);
    const total = file.lines.length;
    if (line > Math.max(total, 1)) throw new CallFailed("not_found", `${path} has ${total} lines`);
    return { source, path, from: line, lines: fit(file.lines.slice(line - 1, line - 1 + lines)).items, total };
  }

  async function list(q: QueryOf<"code_list">, signal: AbortSignal): Promise<DataOf<"code_list">> {
    const { repo, version, path } = q.args;
    visible(path);
    const { commit, source } = await resolve(q, repo, version, signal);
    const all = (await ops.workspace("/list", { repo, commit, ...(path !== undefined && { path }) }, signal)).names;
    const names = all.filter((n) => !isHidden(path === undefined ? n : `${path}/${n}`));
    const shown = fit(names.slice(0, MAX_NAMES));
    return { source, ...(path !== undefined && { path }), names: shown.items, more: shown.cut || names.length > MAX_NAMES };
  }

  async function history(q: QueryOf<"code_history">, signal: AbortSignal): Promise<DataOf<"code_history">> {
    const { repo, version, path, limit } = q.args;
    visible(path);
    const { commit, source } = await resolve(q, repo, version, signal);
    const since = q.args.since === undefined ? undefined : (await resolve(q, repo, q.args.since, signal)).commit;
    const lines = q.args.lines?.split("-").map(Number) as [number, number] | undefined;
    const { commits } = await ops.workspace("/log", { repo, commit, limit, ...(since !== undefined && { since }), ...(path !== undefined && { path }), ...(lines && { lines }) }, signal);
    const shown = fit(commits.slice(0, limit).map(commitOf));
    return { source, commits: shown.items, more: shown.cut || commits.length > limit };
  }

  async function diff(q: QueryOf<"code_diff">, signal: AbortSignal): Promise<DataOf<"code_diff">> {
    const { repo, path } = q.args;
    visible(path);
    const from = await resolve(q, repo, q.args.from, signal);
    const to = await resolve(q, repo, q.args.version, signal);
    const both = { from: from.source, to: to.source };
    if (path !== undefined) {
      const [was, is] = await Promise.all([from, to].map((v) => readFile(repo, v.commit, path, ["not_found"], signal)));
      if (!was && !is) throw new CallFailed("not_found", `no file ${path} in either version`);
      const { hunks, more } = diffLines(was?.lines ?? [], is?.lines ?? []);
      const shown = fit(hunks);
      // A hunk that does not fit is shown in part.
      const next = hunks[shown.items.length];
      if (next && !shown.items.length) shown.items.push({ ...next, lines: fit(next.lines).items });
      return { ...both, commits: [], files: [], changed: shown.items, more: more || shown.cut };
    }
    const [{ files }, { commits }] = await Promise.all([
      ops.workspace("/names", { repo, from: from.commit, to: to.commit }, signal),
      ops.workspace("/log", { repo, commit: to.commit, since: from.commit, limit: MAX_LISTED }, signal),
    ]);
    const names = files.filter((f) => !isHidden(f.path));
    const shownNames = fit(names.slice(0, MAX_NAMES), ROOM / 2);
    const shown = fit(commits.slice(0, MAX_LISTED).map(commitOf), ROOM / 2);
    return { ...both, commits: shown.items, files: shownNames.items, changed: [], more: shownNames.cut || shown.cut || names.length > MAX_NAMES || commits.length > MAX_LISTED };
  }

  async function changes(q: QueryOf<"changes">, signal: AbortSignal): Promise<DataOf<"changes">> {
    const { since, until, dirs } = q.args;
    const { done, skipped } = await each(Object.keys(dirs), async (repo) => {
      if (!Object.hasOwn(cfg.repos, repo)) throw new CallFailed("refused", `this workspace has no repository ${repo}`);
      await refresh(repo, Date.parse(until), signal);
      return { repo, ...(await ops.workspace("/changes", { repo, since, until, dirs: dirs[repo]! }, signal)) };
    });
    const moves = done
      .flatMap(({ repo, moves }) => moves.map((m) => ({ repo, id: m.commit, ...(m.after !== undefined && { after: iso(m.after) }), by: iso(m.by), dirs: m.dirs })))
      .sort((a, b) => Date.parse(b.by) - Date.parse(a.by));
    const shown = fit(moves.slice(0, MAX_LISTED));
    return { commits: shown.items, known: Object.fromEntries(done.map((d) => [d.repo, iso(d.syncedAt)])), more: shown.cut || moves.length > MAX_LISTED, skipped };
  }

  async function run(q: CodeQuery, until: number, signal: AbortSignal): Promise<CodeResult> {
    switch (q.tool) {
      case "code_search":
        return { ok: true, tool: q.tool, data: await search(q, until, signal) };
      case "code_read":
        return { ok: true, tool: q.tool, data: await read(q, signal) };
      case "code_list":
        return { ok: true, tool: q.tool, data: await list(q, signal) };
      case "code_history":
        return { ok: true, tool: q.tool, data: await history(q, signal) };
      case "code_diff":
        return { ok: true, tool: q.tool, data: await diff(q, signal) };
      case "changes":
        return { ok: true, tool: q.tool, data: await changes(q, signal) };
    }
  }

  return {
    async answer(input, timeoutMs) {
      const q = querySchema.safeParse(input);
      if (!q.success) return { ok: false, code: "bad_request", message: filterText(issuesText(q.error), 500) };
      const { tool } = q.data;
      const ms = Math.max(1, timeoutMs - ANSWER_MARGIN_MS);
      const signal = AbortSignal.timeout(ms);
      let result: CodeResult;
      try {
        result = await run(q.data, Date.now() + ms, signal);
      } catch (err) {
        if (signal.aborted) result = { ok: false, code: "timeout", message: `${tool} did not finish in ${timeoutMs} ms` };
        else if (err instanceof CallFailed) result = { ok: false, code: err.code, message: filterText(err.message, 1_000) };
        else {
          log.error({ tool, error: reason(err).slice(0, 200) }, "call failed");
          result = { ok: false, code: "unavailable", message: "the executor failed" };
        }
      }
      const checked = resultSchema.safeParse(result);
      if (checked.success && Buffer.byteLength(JSON.stringify(result)) <= MAX_RESULT_BYTES) return result;
      log.error({ tool, error: checked.success ? "too large" : issuesText(checked.error) }, "answer not sent");
      return { ok: false, code: "unavailable", message: "the executor failed" };
    },
  };
}

export interface RunExecutorOptions extends ExecutorOptions {
  key: string;
  signal: AbortSignal;
  /** Tests only. */
  fetch?: typeof fetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
}

/** Takes calls from Moose's relay until the signal aborts. */
export async function runExecutor(o: RunExecutorOptions): Promise<void> {
  const executor = createExecutor(o);
  await dialOut({
    base: `${o.cfg.moose.url.replace(/\/+$/, "")}${CALLS_PATH}`,
    url: o.cfg.moose.url,
    key: o.key,
    slots: MAX_SLOTS,
    hello: { protocol: PROTOCOL_VERSION, tools: OFFERED },
    reply: pollReplySchema,
    log: o.log,
    signal: o.signal,
    ...(o.fetch && { fetch: o.fetch }),
    ...(o.sleep && { sleep: o.sleep }),
    async handle(q, deliver) {
      const started = Date.now();
      const result = await executor.answer(q.query, q.timeoutMs);
      o.log.info({ tool: asksFor.safeParse(q.query).data?.tool, outcome: result.ok ? "ok" : result.code, ms: Date.now() - started }, "call answered");
      await deliver(q.id, result);
    },
  });
}

/** Reads `MOOSE_INVESTIGATE_KEY` and runs the executor until the signal aborts. */
export async function executorMain(cfg: WorkspaceConfig, env: NodeJS.ProcessEnv, log: ExecutorOptions["log"], signal: AbortSignal): Promise<void> {
  const key = env.MOOSE_INVESTIGATE_KEY;
  if (!key || key.length < 32) throw new Error("MOOSE_INVESTIGATE_KEY must be set to at least 32 characters");
  if (!cfg.moose.url.startsWith("https://") && !cfg.moose.allowHttp) throw new Error("moose.url must be an https URL, unless moose.allowHttp is set for a test network");
  await runExecutor({ cfg, ops: createOps(cfg.sockets), key, log, signal });
}
