import { createHmac } from "node:crypto";
import type { Logger } from "pino";
import type { GithubConfig } from "../config/github.js";
import { poll, type Poller } from "../db/poll.js";
import { ForgeError } from "../integrations/forge-error.js";
import { commentId, GithubError, threadId, type CommentKind, type GithubApi } from "../integrations/github.js";
import type { GitlabDiscussion, GitlabNote } from "../integrations/gitlab.js";
import { answerLang } from "../lang.js";
import type { GitlabBody, GitlabTarget } from "../replies/gitlab.js";
import type { SessionLog } from "../sessions/log.js";
import type { Transactor } from "../store/index.js";
import type { Inbox } from "../store/inbox.js";
import type { NewReply, ReplyOutbox } from "../store/replies.js";
import { sessionKey, type Sessions } from "../store/sessions.js";
import type { AskRequest } from "../review/commands.js";
import { githubThread } from "../integrations/diff-lines.js";
import { bareAsk, parseMention } from "./gitlab-mention.js";
import { carryOut, commandHint, commentHandler, setWatermark, watermark } from "./gitlab.js";
import { header, HttpError, keyMatches, parseBody, readRaw, sendJson, type Route } from "./http.js";

// The GitHub entry: pull request comments that mention the App. A signed webhook (or the reconciliation that finds a
// missed one) stores only which comment it was. The handler reads that comment from GitHub again: the author and text
// it acts on are GitHub's, never the webhook's.

export const GITHUB_EVENT = "github_comment";
export const GITHUB_WEBHOOK_PATH = "/github/webhook";

const MAX_BODY_BYTES = 5 * 1024 * 1024;
/** Reconciliation reads again this far back: clocks differ, and GitHub indexes late. */
const OVERLAP_MS = 10 * 60_000;
/** An outage longer than this loses the comments before it. */
const MAX_LOOKBACK_MS = 24 * 3_600_000;
/**
 * A diff comment may keep the time it was drafted when its review is submitted, so they are listed this far back. A
 * review left pending longer is found by its webhook alone.
 */
const DRAFT_LOOKBACK_MS = 7 * 24 * 3_600_000;
/** Younger comments are left to their webhook, so that only missed ones count as reconciled. */
const WEBHOOK_HEAD_START_MS = 60_000;

export interface CommentRef {
  repo: string;
  number: number;
  kind: CommentKind;
  commentId: number;
}

export interface GithubEntryOptions {
  cfg: GithubConfig;
  secret: string;
  api: Pick<GithubApi, "me" | "permission" | "comment" | "commentsSince" | "reviewSubmittedAt">;
  db: Transactor;
  inbox: Inbox;
  sessions: Pick<Sessions, "resolve">;
  outbox: Pick<ReplyOutbox, "add">;
  /** With sessionLog.enabled: commands are written there. */
  sessionLog?: SessionLog | undefined;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** Reviews (src/review/): `review`, and ratings of their comments. Undefined: answered as without them. */
  review?: {
    /** Whether `ask` is on for the repository (docs/design/030). */
    asks(project: string): boolean;
    ask(c: AskRequest): Promise<string | undefined>;
    /** The same of `improve`. */
    improves(project: string): boolean;
    improve(c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion }): Promise<string | undefined>;
    request(c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion }): Promise<string | undefined>;
    verdict(c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion; verdict: "useful" | "false_positive" }): Promise<string | undefined>;
  };
}

export function createGithubEntry(o: GithubEntryOptions) {
  const { cfg, api, db, log } = o;
  const host = new URL(cfg.webUrl).host;
  const repos = new Map(cfg.repos.map((r) => [r.toLowerCase(), r]));
  const allowed = cfg.minPermission === "admin" ? ["admin"] : ["admin", "write"];
  const counts = { webhook: 0, reconcile: 0, denied: 0, dead: 0, failures: 0 };

  /** Stores the comment once, however often and by whichever way it arrives. */
  async function store(ref: CommentRef, via: "webhook" | "reconcile"): Promise<void> {
    const added = await db.transaction(async (tx) => {
      const { sessionId } = await o.sessions.resolve(tx, sessionKey.githubPr(host, ref.repo, ref.number));
      return o.inbox.add(tx, { source: "github", dedupeKey: `${host}:${ref.kind}:${ref.commentId}`, sessionId, kind: GITHUB_EVENT, payload: { ...ref } });
    });
    if (added.duplicate) return;
    counts[via]++;
    log.info({ ...ref, via }, "github comment queued");
  }

  /** The comment a webhook names, if it is one to store. Untrusted beyond its signature: it only selects what to read. */
  async function commentOf(event: string | undefined, body: unknown): Promise<CommentRef | undefined> {
    const kind = event === "issue_comment" ? "issue" : event === "pull_request_review_comment" ? "review" : undefined;
    const b = body as {
      action?: unknown;
      repository?: { full_name?: unknown };
      issue?: { number?: unknown; pull_request?: unknown };
      pull_request?: { number?: unknown };
      comment?: { id?: unknown; body?: unknown; user?: { type?: unknown } };
    } | null;
    if (!kind || b?.action !== "created" || (kind === "issue" && !b.issue?.pull_request)) return undefined;
    const name = b.repository?.full_name;
    const repo = typeof name === "string" ? repos.get(name.toLowerCase()) : undefined;
    const number = kind === "issue" ? b.issue?.number : b.pull_request?.number;
    const c = b.comment;
    if (!repo || !Number.isSafeInteger(number) || !Number.isSafeInteger(c?.id) || typeof c?.body !== "string") return undefined;
    // Bots, Moose among them, start nothing.
    if (c.user?.type !== "User" || !parseMention(c.body, (await api.me()).username, "github")) return undefined;
    return { repo, number: number as number, kind, commentId: c.id as number };
  }

  const route: Route = async (req, res) => {
    try {
      if ((req.url ?? "/").split("?")[0] !== GITHUB_WEBHOOK_PATH) throw new HttpError(404, "not_found", "not found");
      if (req.method !== "POST") throw new HttpError(405, "method_not_allowed", "use POST");
      // The signature is over the bytes as sent: nothing of them is read before it matches.
      const raw = await readRaw(req, MAX_BODY_BYTES, 413);
      const signature = `sha256=${createHmac("sha256", o.secret).update(raw).digest("hex")}`;
      if (!keyMatches(header(req, "x-hub-signature-256"), signature)) throw new HttpError(401, "unauthorized", "missing or wrong X-Hub-Signature-256");
      const ref = await commentOf(header(req, "x-github-event"), parseBody(raw));
      // DatabaseUnavailable reaches the server, which answers 503.
      if (ref) await store(ref, "webhook");
      sendJson(res, { ok: true });
    } catch (err) {
      const e = err instanceof GithubError ? new HttpError(503, "unavailable", "GitHub's API did not answer") : err;
      if (!(e instanceof HttpError)) throw e;
      // The body may be unread.
      res.setHeader("connection", "close");
      sendJson(res, { detail: { code: e.code, message: e.message } }, e.status);
    }
  };

  const replyKey = (ref: CommentRef) => `github:${host}:${ref.kind}:${ref.commentId}`;
  const targetOf = (ref: CommentRef): GitlabTarget => ({ kind: "github", project: ref.repo, iid: ref.number, channel: `${ref.repo}#${ref.number}` });
  /** A comment that gets no reply, and why. Never under replyKey: a revived event still posts its reply. */
  const unsent = (ref: CommentRef, sessionId: string, idempotencyKey: string, skip: string): NewReply => ({ idempotencyKey, sessionId, target: targetOf(ref), body: {}, skip });

  /** The reply a stored comment gets, if any. */
  async function answer(ref: CommentRef, sessionId: string): Promise<NewReply | undefined> {
    const project = repos.get(ref.repo.toLowerCase());
    if (!project) return undefined;
    // Gone, or of another pull request than the webhook said.
    const found = await api.comment(project, ref.kind, ref.commentId);
    if (!found || found.bot || found.pr !== ref.number) return undefined;
    const { note, rootId } = found;
    const bot = await api.me();
    const asks = !!o.review?.asks(project);
    const improves = !!o.review?.improves(project);
    const command = parseMention(note.body, bot.username, "github", asks, improves);
    if (!command) return undefined;
    if (!allowed.includes(await api.permission(project, note.author.username))) {
      counts.denied++;
      log.warn({ ...ref, user: note.author.id }, "github command refused: no permission on the repository");
      // Once per pull request and user: more comments add nothing to the timeline.
      return unsent(ref, sessionId, `skip:github:${host}:${ref.repo}#${ref.number}:user:${note.author.id}`, "the author has no permission on the repository");
    }
    log.info({ ...ref, user: note.author.id, command }, "github command");

    const root = rootId === undefined ? undefined : (await api.comment(project, "review", rootId))?.note;
    const discussion: GitlabDiscussion = { id: ref.kind === "review" ? threadId(rootId ?? note.id) : commentId(note.id), notes: root ? [root, note] : [note] };
    const at = { project, iid: ref.number, note, discussion };
    const zh = answerLang(note.body) === "zh";
    const text = await carryOut(o, { place: `github:${host}:${project}`, note }, async () => {
      const reviewed =
        command === "review"
          ? await o.review?.request(at)
          : command === "useful" || command === "false_positive"
            ? await o.review?.verdict({ ...at, verdict: command })
            : command === "improve"
              ? await o.review?.improve(at)
              : command === "ask"
                ? await o.review?.ask({ ...at, thread: githubThread(found.diff), bare: bareAsk(note.body, bot.username) })
                : undefined;
      return (
        reviewed ??
        (command === "review"
          ? zh
            ? "代码评审功能尚未上线，本次没有启动任何评审。"
            : "Code review is not available yet, so nothing was started."
          : command === "fix"
            ? zh
              ? "GitHub 上暂时还不能修改代码。"
              : "I can't change code on GitHub yet."
            : (commandHint(zh, asks, improves) ?? (zh ? "暂时还不能回答代码相关的问题。" : "I can't answer questions about the code yet.")))
      );
    });
    const target: GitlabTarget = { ...targetOf(ref), discussionId: discussion.id };
    const body: GitlabBody = { text };
    return { idempotencyKey: replyKey(ref), sessionId, target, body };
  }

  const handler = commentHandler<CommentRef>({
    answer,
    key: (ref) => sessionKey.githubPr(host, ref.repo, ref.number),
    outbox: o.outbox,
    skip: (ref, sessionId) => unsent(ref, sessionId, `skip:${replyKey(ref)}`, "gave up on the comment"),
    dead: (ref, error) => {
      counts.dead++;
      log.error({ ...ref, err: error }, "github comment given up: it gets no reply");
    },
  });

  /** By review id; a submitted review's time never changes. */
  const submitted = new Map<number, string>();
  async function submittedAt(repo: string, pr: number, id: number): Promise<string | undefined> {
    const at = submitted.get(id) ?? (await api.reviewSubmittedAt(repo, pr, id));
    if (at) submitted.set(id, at);
    return at;
  }

  async function reconcileRepo(repo: string, now: number): Promise<void> {
    const key = `${host}:${repo}`;
    const last = await db.transaction((tx) => watermark(tx, key));
    const since = new Date(last ? Math.max(last.getTime() - OVERLAP_MS, now - MAX_LOOKBACK_MS) : now - OVERLAP_MS);
    const bot = await api.me();
    for (const c of await api.commentsSince(repo, since, new Date(Math.min(since.getTime(), now - DRAFT_LOOKBACK_MS)))) {
      if (c.bot || c.pr === undefined || !parseMention(c.note.body, bot.username, "github")) continue;
      let at = Date.parse(c.note.created_at);
      // Drafted before, and perhaps submitted since.
      if (at < since.getTime() && c.reviewId !== undefined) at = Date.parse((await submittedAt(repo, c.pr, c.reviewId)) ?? c.note.created_at);
      if (at < since.getTime() || at > now - WEBHOOK_HEAD_START_MS) continue;
      await store({ repo, number: c.pr, kind: c.kind, commentId: c.note.id }, "reconcile");
    }
    await db.transaction((tx) => setWatermark(tx, key, new Date(now)));
  }

  /** Finds the comments whose webhook never arrived: GitHub does not send a failed one again. */
  async function reconcile(now = Date.now()): Promise<void> {
    for (const repo of cfg.repos) {
      // A failed pass leaves the watermark, so the next one reads the same again.
      await reconcileRepo(repo, now).catch((err: unknown) => {
        counts.failures++;
        log.warn({ repo, status: (err as ForgeError).status, err: (err as Error).message }, "github reconciliation failed; the next pass covers it");
      });
    }
  }

  return {
    route,
    handler,
    reconcile,
    startReconciling: (): Poller => poll("github reconciliation", cfg.reconcileSec * 1000, () => reconcile(), log),
    /** Prometheus lines for GET /metrics. */
    render: (): string[] => [
      "# HELP moose_github_events_total GitHub comments queued, by how they were found: reconcile counts missed webhooks.",
      "# TYPE moose_github_events_total counter",
      `moose_github_events_total{via="webhook"} ${counts.webhook}`,
      `moose_github_events_total{via="reconcile"} ${counts.reconcile}`,
      "# HELP moose_github_denied_total Commands refused for lack of repository permission.",
      "# TYPE moose_github_denied_total counter",
      `moose_github_denied_total ${counts.denied}`,
      "# HELP moose_github_dead_total Comments given up on after retries: they get no reply.",
      "# TYPE moose_github_dead_total counter",
      `moose_github_dead_total ${counts.dead}`,
      "# HELP moose_github_reconcile_failures_total Repository reconciliation passes that failed.",
      "# TYPE moose_github_reconcile_failures_total counter",
      `moose_github_reconcile_failures_total ${counts.failures}`,
    ],
  };
}

export type GithubEntry = ReturnType<typeof createGithubEntry>;
