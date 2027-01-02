import type { Logger } from "pino";
import { poll, type Poller } from "../db/poll.js";
import { pgTx } from "../db/index.js";
import type { NoteRef } from "../connector/protocol.js";
import { GITLAB_ACCESS_LEVELS, type GitlabConfig } from "../config/gitlab.js";
import { projectList } from "../gitlab-projects.js";
import { ForgeError } from "../integrations/forge-error.js";
import { GitlabError, type GitlabApi, type GitlabDiscussion, type GitlabNote } from "../integrations/gitlab.js";
import { PermanentError, type Handler } from "../inbox/worker.js";
import { answerLang } from "../lang.js";
import type { GitlabBody, GitlabTarget } from "../replies/gitlab.js";
import { cause, inFlow, Withdrawn, type Cause } from "../sessions/cause.js";
import type { SessionLog } from "../sessions/log.js";
import { membersOf } from "../sessions/places.js";
import type { Audience } from "../sessions/visibility.js";
import type { Transactor, Tx } from "../store/index.js";
import type { Inbox } from "../store/inbox.js";
import type { NewReply, ReplyOutbox } from "../store/replies.js";
import { sessionKey, type Sessions } from "../store/sessions.js";
import type { AskRequest } from "../review/commands.js";
import { gitlabThread } from "../integrations/diff-lines.js";
import { bareAsk, parseMention } from "./gitlab-mention.js";
import { noteOf } from "./gitlab-note.js";
import { header, HttpError, keyMatches, readBody, sendJson, type Route } from "./http.js";

// The GitLab entry: merge request comments that mention the bot. A webhook (or the reconciliation that finds a missed
// one) stores only which note it was. The handler reads that note from GitLab again: the author and text it acts on
// are GitLab's, never the webhook's, so a leaked webhook secret cannot speak for a member.

export type { NoteRef };
export const GITLAB_EVENT = "gitlab_note";
export const WEBHOOK_PATH = "/gitlab/webhook";

const MAX_BODY_BYTES = 5 * 1024 * 1024;
/** Reconciliation reads again this far back: clocks differ, and GitLab indexes late. */
const OVERLAP_MS = 10 * 60_000;
/** An outage longer than this loses the comments before it. */
const MAX_LOOKBACK_MS = 24 * 3_600_000;
/** Younger notes are left to their webhook, so that only missed ones count as reconciled. */
const WEBHOOK_HEAD_START_MS = 60_000;
/** About two hours of retries, to outlast an upgrade: a dead note is never queued again. */
const BACKOFF_MS = [10_000, 60_000, 300_000, 900_000, 1_800_000, 3_600_000];

export interface GitlabEntryOptions {
  cfg: GitlabConfig;
  /** Absent with `gitlab.via` and no direct webhook: the route then refuses all, and is not served. */
  secret?: string | undefined;
  api: Pick<GitlabApi, "me" | "member" | "updatedMergeRequests" | "updatedGroupMergeRequests" | "discussions">;
  /** Project paths as the config writes them elsewhere, for those a `group/*` covers. */
  spelled?: readonly string[];
  db: Transactor;
  inbox: Inbox;
  sessions: Pick<Sessions, "resolve">;
  outbox: Pick<ReplyOutbox, "add">;
  /** With sessionLog.enabled: commands are written there. */
  sessionLog?: SessionLog | undefined;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** The flow of Moose's own record of the merge request: its comments belong to it. None: each comment starts one. */
  recordFlow?: (tx: Tx, project: string, iid: number) => Promise<string | undefined>;
  /** `@bot fix` (src/code-changes/); without it such a comment is a question. Returns the reply. */
  fix?: (c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion }) => Promise<string>;
  /** Reviews (src/review/): `@bot review`, and ratings of their comments. Undefined: answered as without them. */
  review?: {
    /** Whether `ask` is on for the project (docs/design/030). */
    asks(project: string): boolean;
    ask(c: AskRequest): Promise<string | undefined>;
    /** The same of `improve`. */
    improves(project: string): boolean;
    improve(c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion }): Promise<string | undefined>;
    request(c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion }): Promise<string | undefined>;
    verdict(c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion; verdict: "useful" | "false_positive" }): Promise<string | undefined>;
  };
}

/**
 * Names the commands that are on, beside `review`; undefined when none is. Without the bot's name: the reply sender would
 * break a mention, and a copy of it would not work.
 */
export function commandHint(zh: boolean, asks: boolean, improves: boolean): string | undefined {
  const ask = zh ? "如需针对本次改动提问，请 @ 我并紧接着写 `ask <问题>`。" : "To ask about this change, mention me with `ask <question>` right after.";
  const improve = zh ? "如需可一键应用的修改建议，请 @ 我并紧接着写 `improve`。" : "For one-click suggestions, mention me with `improve` right after.";
  if (asks) return improves ? `${ask}${zh ? "" : " "}${improve}` : ask;
  return improves ? `${zh ? "暂时还不能回答代码相关的问题。" : "I can't answer questions about the code yet. "}${improve}` : undefined;
}

export function createGitlabEntry(o: GitlabEntryOptions) {
  const { cfg, api, db, log } = o;
  const host = new URL(cfg.baseUrl).host;
  const projects = projectList(cfg.projects, o.spelled);
  const counts = { webhook: 0, reconcile: 0, denied: 0, dead: 0, failures: 0 };

  /** Stores the note once, however often and by whichever way it arrives. */
  async function store(ref: NoteRef, via: "webhook" | "reconcile"): Promise<void> {
    const added = await db.transaction(async (tx) => {
      const { sessionId } = await o.sessions.resolve(tx, sessionKey.gitlabMr(host, ref.project, ref.iid));
      const flowId = await o.recordFlow?.(tx, ref.project, ref.iid);
      const add = () => o.inbox.add(tx, { source: "gitlab", dedupeKey: `${host}:note:${ref.noteId}`, sessionId, kind: GITLAB_EVENT, payload: { ...ref } });
      return flowId ? inFlow({ flowId }, add) : add();
    });
    if (added.duplicate) return;
    counts[via]++;
    log.info({ ...ref, via }, "gitlab comment queued");
  }

  /** A webhook a connector relayed (docs/design/027 §6): only which note it was. False: an unlisted project. */
  async function relayed(ref: NoteRef): Promise<boolean> {
    const project = projects.find(ref.project);
    if (!project) return false;
    await store({ ...ref, project }, "webhook");
    return true;
  }

  const route: Route = async (req, res) => {
    try {
      if ((req.url ?? "/").split("?")[0] !== WEBHOOK_PATH) throw new HttpError(404, "not_found", "not found");
      if (req.method !== "POST") throw new HttpError(405, "method_not_allowed", "use POST");
      if (!o.secret || !keyMatches(header(req, "x-gitlab-token"), o.secret)) throw new HttpError(401, "unauthorized", "missing or wrong X-Gitlab-Token");
      const ref = await noteOf(await readBody(req, MAX_BODY_BYTES, 413), projects.find, () => api.me());
      // DatabaseUnavailable reaches the server, which answers 503.
      if (ref) await store(ref, "webhook");
      sendJson(res, { ok: true });
    } catch (err) {
      const e = err instanceof GitlabError ? new HttpError(503, "unavailable", "GitLab's API did not answer") : err;
      if (!(e instanceof HttpError)) throw e;
      // The body may be unread.
      res.setHeader("connection", "close");
      sendJson(res, { detail: { code: e.code, message: e.message } }, e.status);
    }
  };

  async function discussionOf(ref: NoteRef): Promise<{ discussion: GitlabDiscussion; note: GitlabNote } | undefined> {
    try {
      for await (const page of api.discussions(ref.project, ref.iid)) {
        for (const discussion of page) {
          const note = discussion.notes.find((n) => n.id === ref.noteId);
          if (note) return { discussion, note };
        }
      }
    } catch (err) {
      // The merge request is gone, or never was.
      if (!(err instanceof GitlabError && err.status === 404)) throw err;
    }
    return undefined;
  }

  /** The reply a stored note gets, if any. */
  async function answer(ref: NoteRef, sessionId: string): Promise<NewReply | undefined> {
    const project = projects.find(ref.project);
    if (!project) return undefined;
    const found = await discussionOf(ref);
    if (!found || found.note.system) return undefined;
    const { note, discussion } = found;
    const bot = await api.me();
    const asks = !!o.review?.asks(ref.project);
    const improves = !!o.review?.improves(ref.project);
    const command = note.author.id === bot.id ? undefined : parseMention(note.body, bot.username, "gitlab", asks, improves);
    if (!command) return undefined;
    const member = await api.member(ref.project, note.author.id);
    if (member?.state !== "active" || member.access_level < GITLAB_ACCESS_LEVELS[cfg.minAccessLevel]) {
      counts.denied++;
      log.warn({ ...ref, user: note.author.id }, "gitlab command refused: no permission in the project");
      // Once per merge request and user: more comments add nothing to the timeline.
      return unsent(ref, sessionId, `skip:gitlab:${host}:${ref.project}!${ref.iid}:user:${note.author.id}`, "the author has no permission in the project");
    }
    log.info({ ...ref, user: note.author.id, command }, "gitlab command");
    const zh = answerLang(note.body) === "zh";
    // Nothing runs reviews or reads code yet: say so where it was asked.
    const at = { project, iid: ref.iid, note, discussion };
    const text = await carryOut(o, { place: `gitlab:${host}:${project}`, note }, async () => {
      const reviewed =
        command === "review"
          ? await o.review?.request(at)
          : command === "useful" || command === "false_positive"
            ? await o.review?.verdict({ ...at, verdict: command })
            : command === "improve"
              ? await o.review?.improve(at)
              : // The thread's lines are its first note's.
                command === "ask"
                ? await o.review?.ask({ ...at, thread: gitlabThread(discussion.notes[0]?.position), bare: bareAsk(note.body, bot.username) })
                : undefined;
      return reviewed !== undefined
        ? reviewed
        : command === "fix" && o.fix
          ? await o.fix(at)
          : command === "review"
            ? zh
              ? "代码评审功能尚未上线，本次没有启动任何评审。"
              : "Code review is not available yet, so nothing was started."
            : (commandHint(zh, asks, improves) ?? (zh ? "暂时还不能回答代码相关的问题。" : "I can't answer questions about the code yet."));
    });
    const target: GitlabTarget = { ...targetOf(ref), discussionId: discussion.id };
    const body: GitlabBody = { text };
    return { idempotencyKey: replyKey(ref), sessionId, target, body };
  }

  const replyKey = (ref: NoteRef) => `gitlab:${host}:note:${ref.noteId}`;
  const targetOf = (ref: NoteRef): GitlabTarget => ({ kind: "gitlab", project: ref.project, iid: ref.iid, channel: `${ref.project}!${ref.iid}` });
  /** A comment that gets no reply, and why. Never under replyKey: a revived event still posts its reply. */
  const unsent = (ref: NoteRef, sessionId: string, idempotencyKey: string, skip: string): NewReply => ({ idempotencyKey, sessionId, target: targetOf(ref), body: {}, skip });

  const handler = commentHandler<NoteRef>({
    answer,
    key: (ref) => sessionKey.gitlabMr(host, ref.project, ref.iid),
    outbox: o.outbox,
    // No reply: who asked may be someone without permission, which could not be checked.
    skip: (ref, sessionId) => unsent(ref, sessionId, `skip:${replyKey(ref)}`, "gave up on the comment"),
    dead: (ref, error) => {
      counts.dead++;
      log.error({ ...ref, err: error }, "gitlab comment given up: it gets no reply");
    },
  });

  const sinceAfter = (last: Date | undefined, now: number) => new Date(last ? Math.max(last.getTime() - OVERLAP_MS, now - MAX_LOOKBACK_MS) : now - OVERLAP_MS);
  const lastPass = (key: string) => db.transaction((tx) => watermark(tx, key));

  /** Stores the missed comments on a project's merge requests; false when one could not be read. */
  async function readNotes(project: string, iids: number[], since: Date, now: number): Promise<{ ok: boolean; limited: boolean }> {
    const bot = await api.me();
    let ok = true;
    let limited = false;
    for (const iid of iids) {
      // One merge request that cannot be read must not hide those after it.
      try {
        for await (const page of api.discussions(project, iid)) {
          for (const note of page.flatMap((d) => d.notes)) {
            const at = Date.parse(note.created_at);
            if (note.system || note.author.id === bot.id || at < since.getTime() || at > now - WEBHOOK_HEAD_START_MS) continue;
            if (parseMention(note.body, bot.username)) await store({ project, iid, noteId: note.id }, "reconcile");
          }
        }
      } catch (err) {
        ok = false;
        log.warn({ project, iid, err: (err as Error).message }, "gitlab reconciliation failed for a merge request; the next pass covers it");
        // The rest would be refused too.
        limited = err instanceof GitlabError && err.status === 429;
        if (limited) break;
      }
    }
    if (!ok) counts.failures++;
    return { ok, limited };
  }

  /** Held back after a failure, so that the next pass reads what this one could not; before the first good pass, from where it began. */
  async function settle(key: string, ok: boolean, last: Date | undefined, since: Date, now: number): Promise<void> {
    if (ok || !last) await db.transaction((tx) => setWatermark(tx, key, ok ? new Date(now) : since));
  }

  async function reconcileProject(project: string, now: number): Promise<void> {
    const key = `${host}:${project}`;
    const last = await lastPass(key);
    const since = sinceAfter(last, now);
    const { ok } = await readNotes(project, await api.updatedMergeRequests(project, since), since, now);
    await settle(key, ok, last, since, now);
  }

  /**
   * One list call for a group, progress kept for each project: a project read in full is not read again. The group's
   * watermark, which the list starts from, waits for all of them.
   */
  async function reconcileGroup(group: string, exact: ReadonlySet<string>, now: number): Promise<void> {
    const key = `${host}:${group}/*`;
    const last = await lastPass(key);
    // A group newly listed starts where the furthest behind of its projects stopped.
    const since = sinceAfter(last ?? (await db.transaction((tx) => oldestWatermark(tx, `${host}:${group}/`))), now);
    const listed = new Map<string, { iid: number; updated_at?: string }[]>();
    for (const mr of await api.updatedGroupMergeRequests(group, since)) {
      const project = projects.find(mr.project);
      // Off the list, or read as an exact entry.
      if (!project || exact.has(project.toLowerCase())) continue;
      const of = listed.get(project);
      if (of) of.push(mr);
      else listed.set(project, [mr]);
    }
    let ok = true;
    // The smallest first: one project too large for a rate limit must not starve the rest.
    for (const [project, mrs] of [...listed].sort(([, a], [, b]) => a.length - b.length)) {
      const own = await lastPass(`${host}:${project}`);
      const from = own ? new Date(Math.max(since.getTime(), own.getTime() - OVERLAP_MS)) : since;
      const iids = mrs.flatMap((mr) => (Date.parse(mr.updated_at ?? "") < from.getTime() ? [] : [mr.iid]));
      const read = await readNotes(project, iids, from, now);
      if (read.ok) await db.transaction((tx) => setWatermark(tx, `${host}:${project}`, new Date(now)));
      else ok = false;
      if (read.limited) break;
    }
    await settle(key, ok, last, since, now);
  }

  /** Finds the comments whose webhook never arrived. Every replica may run it: a note is stored once. */
  async function reconcile(now = Date.now()): Promise<void> {
    const failed = (project: string) => (err: unknown) => {
      counts.failures++;
      log.warn({ project, err: (err as Error).message }, "gitlab reconciliation failed; the next pass covers it");
    };
    for (const project of projects.exact) await reconcileProject(project, now).catch(failed(project));
    const exact = new Set(projects.exact.map((p) => p.toLowerCase()));
    for (const group of projects.groups) await reconcileGroup(group, exact, now).catch(failed(`${group}/*`));
  }

  return {
    route,
    relayed,
    handler,
    reconcile,
    startReconciling: (): Poller => poll("gitlab reconciliation", cfg.reconcileSec * 1000, () => reconcile(), log),
    /** Prometheus lines for GET /metrics. */
    render: (): string[] => [
      "# HELP moose_gitlab_events_total GitLab comments queued, by how they were found: reconcile counts missed webhooks.",
      "# TYPE moose_gitlab_events_total counter",
      `moose_gitlab_events_total{via="webhook"} ${counts.webhook}`,
      `moose_gitlab_events_total{via="reconcile"} ${counts.reconcile}`,
      "# HELP moose_gitlab_denied_total Commands refused for lack of project permission.",
      "# TYPE moose_gitlab_denied_total counter",
      `moose_gitlab_denied_total ${counts.denied}`,
      "# HELP moose_gitlab_dead_total Comments given up on after retries: they get no reply.",
      "# TYPE moose_gitlab_dead_total counter",
      `moose_gitlab_dead_total ${counts.dead}`,
      "# HELP moose_gitlab_reconcile_failures_total Project reconciliation passes that failed.",
      "# TYPE moose_gitlab_reconcile_failures_total counter",
      `moose_gitlab_reconcile_failures_total ${counts.failures}`,
    ],
  };
}

export type GitlabEntry = ReturnType<typeof createGitlabEntry>;

/**
 * Carries a comment's command out and returns the reply, once its author's permission is checked. With the session log,
 * the comment is written there first. One that a deletion of the merge request's stored content came after is left out,
 * and the reply says so.
 */
export async function carryOut(o: { db: Transactor; sessionLog?: SessionLog | undefined }, c: { place: string; note: GitlabNote }, run: () => Promise<string>): Promise<string> {
  const { sessionLog: log } = o;
  const { author, body, internal } = c.note;
  try {
    if (log) {
      const { keys, event } = cause.getStore()!;
      const visibility: Audience = internal ? { kind: "place", place: membersOf(c.place) } : await log.places.source(c.place);
      await o.db.transaction(async (tx) => {
        const why = await log.withdrawn(tx);
        if (why) throw new Withdrawn(why);
        await log.message(tx, { event: event!.id, key: keys[0]!, dedupeKey: event!.key, body: { from: author.username, text: body }, visibility });
      });
    }
    return await run();
  } catch (err) {
    if (!(err instanceof Withdrawn)) throw err;
    return answerLang(body) === "zh"
      ? "这个 MR 保存的内容在你评论之后被删除了，所以没有处理这条评论。如果仍然需要，请重新评论。"
      : "This merge request's stored content was deleted after your comment, so I left it out. Comment again if you still need it.";
  }
}

/**
 * The inbox handler of a code host's comment events. Each is completed with its reply as it is ready, so that only the
 * failing ones are retried and given up.
 */
export function commentHandler<Ref>(o: {
  answer: (ref: Ref, sessionId: string) => Promise<NewReply | undefined>;
  /** The session key of its merge request. */
  key: (ref: Ref) => string;
  outbox: Pick<ReplyOutbox, "add">;
  /** The record that an event given up gets no reply. */
  skip: (ref: Ref, sessionId: string) => NewReply;
  dead: (ref: Ref, error: string) => void;
}): Handler {
  return {
    backoffMs: BACKOFF_MS,
    async run({ events, sessionId, signal, complete }) {
      const failures: unknown[] = [];
      for (const e of events) {
        if (signal.aborted) return;
        try {
          const ref = e.payload as unknown as Ref;
          const asked: Cause = { keys: [o.key(ref)], own: true, at: e.createdAt.toISOString(), event: { id: e.id, key: `${e.source}:${e.dedupeKey}` } };
          const reply = await inFlow(e, () => cause.run(asked, () => o.answer(ref, sessionId)));
          await complete([e], reply && ((tx) => o.outbox.add(tx, reply)));
        } catch (err) {
          failures.push(err);
          if (err instanceof ForgeError && err.unavailable) break;
        }
      }
      if (!failures.length) return;
      const passing = failures.filter((f) => !(f instanceof ForgeError && f.permanent));
      if (!passing.length) throw new PermanentError((failures[0] as Error).message, { cause: failures[0] });
      // The longest wait asked for.
      const wait = (err: unknown) => (err as { retryAfterMs?: number }).retryAfterMs ?? 0;
      throw passing.reduce((a, b) => (wait(b) > wait(a) ? b : a));
    },
    async dead(tx, events, error) {
      for (const e of events) {
        const ref = e.payload as unknown as Ref;
        await o.outbox.add(tx, o.skip(ref, e.sessionId));
        o.dead(ref, error);
      }
    },
  };
}

/** How far a project is reconciled; `gitlab_reconcile` holds GitHub repositories too. */
export async function watermark(tx: Tx, project: string): Promise<Date | undefined> {
  const { rows } = await pgTx(tx).query<{ reconciled_at: Date }>("SELECT reconciled_at FROM gitlab_reconcile WHERE project = $1", [project]);
  return rows[0]?.reconciled_at;
}

/** The earliest watermark of the projects whose key starts so, ignoring case. */
async function oldestWatermark(tx: Tx, prefix: string): Promise<Date | undefined> {
  const { rows } = await pgTx(tx).query<{ at: Date | null }>("SELECT min(reconciled_at) AS at FROM gitlab_reconcile WHERE starts_with(lower(project), lower($1))", [prefix]);
  return rows[0]?.at ?? undefined;
}

export async function setWatermark(tx: Tx, project: string, at: Date): Promise<void> {
  await pgTx(tx).query(
    `INSERT INTO gitlab_reconcile (project, reconciled_at) VALUES ($1, $2)
     ON CONFLICT (project) DO UPDATE SET reconciled_at = greatest(gitlab_reconcile.reconciled_at, EXCLUDED.reconciled_at)`,
    [project, at],
  );
}
