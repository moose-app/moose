import type { Logger } from "pino";
import { poll, type Poller } from "../db/poll.js";
import { pgTx } from "../db/index.js";
import { GITLAB_ACCESS_LEVELS, type GitlabConfig } from "../config/gitlab.js";
import { ForgeError } from "../integrations/forge-error.js";
import { GitlabError, type GitlabApi, type GitlabDiscussion, type GitlabNote } from "../integrations/gitlab.js";
import { PermanentError, type Handler } from "../inbox/worker.js";
import { answerLang } from "../lang.js";
import type { GitlabBody, GitlabTarget } from "../replies/gitlab.js";
import type { Transactor, Tx } from "../store/index.js";
import type { Inbox } from "../store/inbox.js";
import type { NewReply, ReplyOutbox } from "../store/replies.js";
import { sessionKey, type Sessions } from "../store/sessions.js";
import { parseMention } from "./gitlab-mention.js";
import { header, HttpError, keyMatches, readBody, sendJson, type Route } from "./http.js";

// The GitLab entry: merge request comments that mention the bot. A webhook (or the reconciliation that finds a missed
// one) stores only which note it was. The handler reads that note from GitLab again: the author and text it acts on
// are GitLab's, never the webhook's, so a leaked webhook secret cannot speak for a member.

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

export interface NoteRef {
  project: string;
  iid: number;
  noteId: number;
}

export interface GitlabEntryOptions {
  cfg: GitlabConfig;
  secret: string;
  api: Pick<GitlabApi, "me" | "member" | "updatedMergeRequests" | "discussions">;
  db: Transactor;
  inbox: Inbox;
  sessions: Pick<Sessions, "resolve">;
  outbox: Pick<ReplyOutbox, "add">;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** `@bot fix` (src/code-changes/); without it such a comment is a question. Returns the reply. */
  fix?: (c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion }) => Promise<string>;
  /** Reviews (src/review/): `@bot review`, and ratings of their comments. Undefined: answered as without them. */
  review?: {
    request(c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion }): Promise<string | undefined>;
    verdict(c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion; verdict: "useful" | "false_positive" }): Promise<string | undefined>;
  };
}

export function createGitlabEntry(o: GitlabEntryOptions) {
  const { cfg, api, db, log } = o;
  const host = new URL(cfg.baseUrl).host;
  const projects = new Map(cfg.projects.map((p) => [p.toLowerCase(), p]));
  const counts = { webhook: 0, reconcile: 0, denied: 0, dead: 0, failures: 0 };

  /** Stores the note once, however often and by whichever way it arrives. */
  async function store(ref: NoteRef, via: "webhook" | "reconcile"): Promise<void> {
    const added = await db.transaction(async (tx) => {
      const { sessionId } = await o.sessions.resolve(tx, sessionKey.gitlabMr(host, ref.project, ref.iid));
      return o.inbox.add(tx, { source: "gitlab", dedupeKey: `${host}:note:${ref.noteId}`, sessionId, kind: GITLAB_EVENT, payload: { ...ref } });
    });
    if (added.duplicate) return;
    counts[via]++;
    log.info({ ...ref, via }, "gitlab comment queued");
  }

  /** The note a webhook body names, if it is one to store. Untrusted: it only selects what to read from GitLab. */
  async function noteOf(body: unknown): Promise<NoteRef | undefined> {
    const b = body as {
      object_kind?: unknown;
      user?: { id?: unknown };
      project?: { path_with_namespace?: unknown };
      object_attributes?: { id?: unknown; note?: unknown; noteable_type?: unknown; system?: unknown };
      merge_request?: { iid?: unknown };
    } | null;
    const a = b?.object_attributes;
    if (b?.object_kind !== "note" || a?.noteable_type !== "MergeRequest" || a.system) return undefined;
    const path = b.project?.path_with_namespace;
    const project = typeof path === "string" ? projects.get(path.toLowerCase()) : undefined;
    const iid = b.merge_request?.iid;
    if (!project || !Number.isSafeInteger(iid) || !Number.isSafeInteger(a.id) || typeof a.note !== "string") return undefined;
    const bot = await api.me();
    if (b.user?.id === bot.id || !parseMention(a.note, bot.username)) return undefined;
    return { project, iid: iid as number, noteId: a.id as number };
  }

  const route: Route = async (req, res) => {
    try {
      if ((req.url ?? "/").split("?")[0] !== WEBHOOK_PATH) throw new HttpError(404, "not_found", "not found");
      if (req.method !== "POST") throw new HttpError(405, "method_not_allowed", "use POST");
      if (!keyMatches(header(req, "x-gitlab-token"), o.secret)) throw new HttpError(401, "unauthorized", "missing or wrong X-Gitlab-Token");
      const ref = await noteOf(await readBody(req, MAX_BODY_BYTES, 413));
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
    if (!projects.has(ref.project.toLowerCase())) return undefined;
    const found = await discussionOf(ref);
    if (!found || found.note.system) return undefined;
    const { note, discussion } = found;
    const bot = await api.me();
    const command = note.author.id === bot.id ? undefined : parseMention(note.body, bot.username);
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
    const at = { project: projects.get(ref.project.toLowerCase())!, iid: ref.iid, note, discussion };
    const reviewed =
      command === "review" ? await o.review?.request(at)
      : command === "useful" || command === "false_positive" ? await o.review?.verdict({ ...at, verdict: command })
      : undefined;
    const text =
      reviewed !== undefined
        ? reviewed
        : command === "fix" && o.fix
        ? await o.fix(at)
        : command === "review"
        ? zh ? "代码评审功能尚未上线，本次没有启动任何评审。" : "Code review is not available yet, so nothing was started."
        : zh ? "暂时还不能回答代码相关的问题。" : "I can't answer questions about the code yet.";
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
    outbox: o.outbox,
    // No reply: who asked may be someone without permission, which could not be checked.
    skip: (ref, sessionId) => unsent(ref, sessionId, `skip:${replyKey(ref)}`, "gave up on the comment"),
    dead: (ref, error) => {
      counts.dead++;
      log.error({ ...ref, err: error }, "gitlab comment given up: it gets no reply");
    },
  });

  async function reconcileProject(project: string, now: number): Promise<void> {
    const key = `${host}:${project}`;
    const last = await db.transaction((tx) => watermark(tx, key));
    const since = new Date(last ? Math.max(last.getTime() - OVERLAP_MS, now - MAX_LOOKBACK_MS) : now - OVERLAP_MS);
    const bot = await api.me();
    let failed = false;
    for (const iid of await api.updatedMergeRequests(project, since)) {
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
        failed = true;
        log.warn({ project, iid, err: (err as Error).message }, "gitlab reconciliation failed for a merge request; the next pass covers it");
        // The rest would be refused too.
        if (err instanceof GitlabError && err.status === 429) break;
      }
    }
    if (failed) counts.failures++;
    // Held back, so that the next pass reads what this one could not; before the first good pass, from where it began.
    if (!failed || !last) await db.transaction((tx) => setWatermark(tx, key, failed ? since : new Date(now)));
  }

  /** Finds the comments whose webhook never arrived. Every replica may run it: a note is stored once. */
  async function reconcile(now = Date.now()): Promise<void> {
    for (const project of cfg.projects) {
      await reconcileProject(project, now).catch((err: unknown) => {
        counts.failures++;
        log.warn({ project, err: (err as Error).message }, "gitlab reconciliation failed; the next pass covers it");
      });
    }
  }

  return {
    route,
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
 * The inbox handler of a code host's comment events. Each is completed with its reply as it is ready, so that only the
 * failing ones are retried and given up.
 */
export function commentHandler<Ref>(o: {
  answer: (ref: Ref, sessionId: string) => Promise<NewReply | undefined>;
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
          const reply = await o.answer(e.payload as unknown as Ref, sessionId);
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

export async function setWatermark(tx: Tx, project: string, at: Date): Promise<void> {
  await pgTx(tx).query(
    `INSERT INTO gitlab_reconcile (project, reconciled_at) VALUES ($1, $2)
     ON CONFLICT (project) DO UPDATE SET reconciled_at = greatest(gitlab_reconcile.reconciled_at, EXCLUDED.reconciled_at)`,
    [project, at],
  );
}
