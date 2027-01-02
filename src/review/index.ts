import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { ReviewConfig } from "../config/review.js";
import { pgTx } from "../db/index.js";
import { wellFormed } from "../db/json.js";
import { poll, type Poller } from "../db/poll.js";
import { PermanentError, type Handler } from "../inbox/worker.js";
import { projectList } from "../gitlab-projects.js";
import { ForgeError } from "../integrations/forge-error.js";
import { type GitlabApi, type GitlabDiscussion, type GitlabNote } from "../integrations/gitlab.js";
import { redact } from "../integrations/redact.js";
import { reviewJobSpecSchema, type ReviewJobSpec } from "../job-queue/protocol.js";
import { answerLang, type AnswerLang } from "../lang.js";
import { marker, type GitlabBody, type GitlabTarget } from "../replies/gitlab.js";
import { inFlow } from "../sessions/cause.js";
import type { Transactor, Tx } from "../store/index.js";
import { JobActive, type Job, type WorkspaceJobs } from "../store/jobs.js";
import type { Reply, ReplyOutbox } from "../store/replies.js";
import { sessionKey, type Sessions } from "../store/sessions.js";
import { createCommands } from "./commands.js";
import { gather, planPending, type ContextApi, type ContextSources } from "./context.js";
import { anchor, gone, movedTo, parseDiffs, position, significant, suggestion, type Anchor, type FileDiff } from "./diff.js";
import { engineOutputSchema, findingsDropped, type EngineFinding, type EngineOutput } from "./output.js";
import { addFinding, findings, getReview, putReview, reviewOfJob, setFinding, setVerdict, type Review, type StoredFinding } from "./store.js";

// Merge and pull request review (docs/code-review.md): a `review` job runs the engine, and code decides what of its result is
// posted. Moose comments, and resolves its own comments; it never approves or merges.

/** Inline comments of one review; the rest go into the summary. */
export const MAX_INLINE = 10;
const MAX_LISTED = 20;
/** Comments of a discussion: the header and content of a finding. */
const MAX_CONTENT = 2000;
const ACTIVE_LOOKBACK_MS = 3_600_000;
const BACKOFF_MS = [10_000, 60_000, 300_000, 900_000, 1_800_000, 3_600_000];
/** How long an automatic review waits for the CI plan. */
export const PLAN_WAIT_MS = 900_000;
/** And for a pipeline that GitLab has yet to make for the head. */
export const PIPELINE_WAIT_MS = 120_000;

export type Verdict = NonNullable<StoredFinding["verdict"]>;

/** What review calls on a code host; `me` takes the project whose host is meant. */
export type ReviewApi = ContextApi &
  Pick<GitlabApi, "openMergeRequests" | "openGroupMergeRequests" | "diffs" | "discussions" | "resolveDiscussion" | "file"> & { me(project: string): ReturnType<GitlabApi["me"]> };

export interface ReviewOptions {
  cfg: ReviewConfig;
  /** The GitLab of every project that is not `github`'s. */
  gitlabUrl?: string;
  /** The repositories on GitHub, by their names in `cfg.projects`. */
  github?: { webUrl: string; repos: readonly string[] };
  api: ReviewApi;
  /** Project paths as the config writes them elsewhere, for those a `group/*` covers. */
  spelled?: readonly string[];
  db: Transactor;
  jobs: WorkspaceJobs;
  sessions: Pick<Sessions, "resolve">;
  outbox: Pick<ReplyOutbox, "add" | "list">;
  /** False under a `writes` stop or a change freeze. */
  mayWrite: (tx: Tx) => Promise<boolean>;
  /** The flow of Moose's own record of a GitLab merge request: what new commits lead to belongs to it. */
  recordFlow?: (tx: Tx, project: string, iid: number) => Promise<string | undefined>;
  catalog?: ContextSources["catalog"];
  jira?: ContextSources["jira"];
  log: Pick<Logger, "info" | "warn" | "error">;
}

interface Request {
  project: string;
  iid: number;
  sha: string;
  title: string;
  /** Who asked, and where; none for an automatic run. */
  ask?: { discussionId: string; lang: AnswerLang; noteId: number };
}

type Stale = (earlier: StoredFinding, line: number) => boolean;

/** Who asked for `improve`, and where. */
interface Improvement {
  discussionId: string;
  lang: AnswerLang;
}

/**
 * An `improve` run is a review job told apart by its key, which holds where to answer: its spec is a review's, so that
 * runners need no change. No `merge_reviews` row names it.
 */
const improvement = (job: Pick<Job, "idempotencyKey">): Improvement | undefined => {
  const found = /^improve:[^\n]*?:note:\d+:(en|zh):(.+)$/.exec(job.idempotencyKey);
  return found ? { lang: found[1] as AnswerLang, discussionId: found[2]! } : undefined;
};

const going = (job: Pick<Job, "state">) => job.state === "queued" || job.state === "running";

interface Candidate {
  finding: EngineFinding;
  path: string;
  at: Anchor | undefined;
}

/**
 * A model's text for a comment: no secret, no raw HTML or image that would load from elsewhere, no code fence and no
 * HTML comment, which Moose's own markers are. A zero-width space breaks each one, in code spans too: what a renderer
 * takes for code depends on links, autolinks and backticks that are not worth second-guessing.
 */
export function safe(text: string, max = MAX_CONTENT): string {
  return wellFormed(redact(text.replaceAll("\0", "")).text.slice(0, max))
    .replace(/\r\n?/g, "\n")
    .replace(/`{3,}|~{3,}/g, "''")
    .replace(/<(?=[A-Za-z!/?])/g, "<\u200B")
    .replace(/!\[/g, "!\u200B[")
    .trim();
}
const oneLine = (text: string, max = 100) => safe(text.replace(/\s+/g, " "), max);

const norm = (header: string) => header.trim().toLowerCase();

/**
 * How an earlier comment covers a finding. `repeat`: the same opinion again. `covered`: about nearly the same lines under
 * another header, or like lines far from the earlier ones, so it gets no comment but stays listed. `edited`: the earlier
 * lines are gone.
 */
export function sameOpinion(c: { path: string; header: string; line: number; code: string }, old: StoredFinding, edited = false): "repeat" | "covered" | undefined {
  if (c.path !== old.path) return undefined;
  const header = norm(c.header) === norm(old.header);
  const near = Math.abs(c.line - old.line) <= 10;
  const [a, b] = [significant(c.code), significant(old.code)];
  if (a.length && b.length) {
    const shared = a.filter((l) => b.includes(l)).length / Math.max(a.length, b.length);
    if (header && shared >= 0.5) return near || edited ? "repeat" : "covered";
    if (shared >= 0.8) return "covered";
  } else if (header && c.code.trim() === old.code.trim() && (c.code.trim() ? near : c.line === old.line)) {
    return "repeat";
  }
  return edited && header && near ? "repeat" : undefined;
}

export function createReview(o: ReviewOptions) {
  const { cfg, api, db, jobs, log } = o;
  const githubRepos = new Set(o.github?.repos.map((r) => r.toLowerCase()));
  const onGithub = (project: string) => githubRepos.has(project.toLowerCase());
  const hostOf = (project: string) => new URL(onGithub(project) ? o.github!.webUrl : o.gitlabUrl!).host;
  /** The session of the merge or pull request. */
  const mrKey = (project: string, iid: number) => (onGithub(project) ? sessionKey.githubPr : sessionKey.gitlabMr)(hostOf(project), project, iid);
  /** Whether the host a job was queued for is still the project's: otherwise nothing of it may be read or posted. */
  const hosted = (spec: Pick<ReviewJobSpec, "provider" | "project">) => (spec.provider === "github" ? onGithub(spec.project) : !onGithub(spec.project) && !!o.gitlabUrl);
  /** A notice of Moose's own (never a model's text) in the host's words. */
  const wording = (project: string, text: string) =>
    onGithub(project)
      ? text
          .replace(/merge request/g, "pull request")
          .replace(/\bMR\b/g, "PR")
          .replace(/GitLab/g, "GitHub")
      : text;
  const projects = projectList(cfg.projects, o.spelled);
  const counts = { posted: 0, resolved: 0, shadow: 0, discarded: 0, failed: 0, useful: 0, false_positive: 0 };
  const improveCounts = { posted: 0, refused: 0, failed: 0, not_posted: 0 };
  const posting = cfg.mode === "manual" || cfg.mode === "auto";

  const active = async (tx: Tx, r: Review | undefined) => {
    const job = r && (await jobs.get(tx, r.jobId));
    return job && going(job) ? job : undefined;
  };

  /** The session of review and improve runs, locked: who starts one sees what the other started. */
  const runsSession = async (tx: Tx, project: string, iid: number) => {
    const { sessionId } = await o.sessions.resolve(tx, `${mrKey(project, iid)}:review`);
    await pgTx(tx).query("SELECT pg_advisory_xact_lock(hashtext($1))", [`moose:review-runs:${sessionId}`]);
    return sessionId;
  };

  /** A reply about an `improve` run, where it was asked. */
  const answer = (tx: Tx, key: string, job: Pick<Job, "sessionId">, at: { project: string; iid: number }, ask: Improvement, text: string) =>
    o.outbox.add(tx, {
      idempotencyKey: key,
      sessionId: job.sessionId,
      target: target({ project: at.project, mrIid: at.iid }, { discussionId: ask.discussionId }),
      body: { text: wording(at.project, text) },
    });

  /**
   * A review comments on everything an `improve` run would, so it takes the run's place. Returns who asked for that run:
   * the review owes them an answer however it ends.
   */
  async function supersede(tx: Tx, sessionId: string, at: { project: string; iid: number }): Promise<Review["askers"]> {
    const taken: Review["askers"] = [];
    for (const job of await jobs.list(tx, sessionId)) {
      const ask = improvement(job);
      // It may have finished meanwhile: its `job_done` answers then.
      if (!ask || !going(job) || (await jobs.cancel(tx, job.id)).state !== "cancelled") continue;
      const then = posting
        ? ["可一键应用的修改会在评审评论中给出。", "its comments carry the fixes it finds."]
        : ["这里不发布评审，因此不会有评论。", "reviews are not posted here, so no comments will follow."];
      const text = ask.lang === "zh" ? `代码评审已开始，替代了这次 \`improve\`：${then[0]}` : `A code review started and replaced this \`improve\` run: ${then[1]}`;
      await inFlow(job, () => answer(tx, `improve-end:${job.id}`, job, at, ask, text));
      taken.push(ask);
    }
    return taken;
  }

  const target = (r: Pick<Review, "project" | "mrIid">, at: Partial<GitlabTarget> = {}, github = onGithub(r.project)): GitlabTarget => ({
    kind: github ? "github" : "gitlab",
    project: r.project,
    iid: r.mrIid,
    // As the entry names it, so that the pull request's replies share one lane.
    channel: `${r.project}${github ? "#" : "!"}${r.mrIid}`,
    detached: true,
    ...at,
  });

  const say = (tx: Tx, key: string, r: Review, body: GitlabBody, at: Partial<GitlabTarget> = {}) => o.outbox.add(tx, { idempotencyKey: key, sessionId: r.sessionId, target: target(r, at), body });

  // ---- The summary comment's status line, while a run goes and when it posts nothing ----

  const summaryKey = (project: string, iid: number) => `review-summary:${hostOf(project)}:${project}!${iid}`;
  const statusKey = (jobId: string) => `review-status:${jobId}`;
  const versionOf = (reply: Reply) => (reply.target as Partial<GitlabTarget>).version;

  /**
   * The new job's status line, on the review's session. Every run that may post gets this row, which holds its version;
   * while writes are off it is skipped. True when a line goes out.
   */
  async function announce(tx: Tx, r: Review): Promise<boolean> {
    const writes = await o.mayWrite(tx);
    // Above every earlier one of this comment, whatever the Pods' clocks say.
    const version = Math.max(Date.now(), ...(await o.outbox.list(tx, r.sessionId)).map((x) => (versionOf(x) ?? 0) + 1));
    const sha = r.headSha.slice(0, 8);
    const text = r.lang === "zh" ? `**评审中**（提交 \`${sha}\`），完成后在这里给出结果。` : `**Code review** of \`${sha}\` is running; the result will be posted here.`;
    await o.outbox.add(tx, {
      idempotencyKey: statusKey(r.jobId),
      sessionId: r.sessionId,
      target: target(r, { upsert: summaryKey(r.project, r.mrIid), version, status: "running" }),
      body: { text },
      ...(!writes && { skip: "writes are stopped or frozen" }),
    });
    return writes;
  }

  const announced = async (tx: Tx, job: Pick<Job, "id" | "sessionId">) => (await o.outbox.list(tx, job.sessionId)).find((x) => x.idempotencyKey === statusKey(job.id));

  /** Says why the run posts no review, where its status line says it is running. */
  async function close(tx: Tx, job: Job, en: string, zh: string) {
    const running = await announced(tx, job);
    if (!running || running.state === "skipped") return;
    const { project, iid, headSha } = reviewJobSpecSchema.parse(job.spec);
    const sha = headSha.slice(0, 8);
    const text = answerLang((running.body as GitlabBody).text) === "zh" ? `**代码评审** \`${sha}\`：${zh}` : `**Code review** of \`${sha}\`: ${en}`;
    await o.outbox.add(tx, {
      idempotencyKey: `review-ended:${job.id}`,
      sessionId: job.sessionId,
      target: target({ project, mrIid: iid }, { upsert: summaryKey(project, iid), version: versionOf(running)!, status: "ended" }),
      body: { text: wording(project, text) },
    });
  }

  /** For a run a later one has replaced, whose status line may be none or older. */
  const replaced = (tx: Tx, job: Job) => close(tx, job, "A later review replaced this run, so I did not post it.", "后续的评审替代了这次运行，结果没有发布。");

  /** Queues a review of the head, in place of one still going. */
  const enqueue = (req: Request): Promise<"queued" | "running"> =>
    queue(req).catch((err: unknown) => {
      if (!(err instanceof JobActive)) throw err;
      return "running";
    });

  async function queue(req: Request): Promise<"queued" | "running"> {
    const { project, iid, sha } = req;
    const paths = [...parseDiffs(await api.diffs(project, iid)).keys()];
    const context = await gather(o, req, paths);
    const spec: ReviewJobSpec = reviewJobSpecSchema.parse({ ...(onGithub(project) && { provider: "github" }), project, iid, headSha: sha, context: context.text, minConfidence: cfg.minConfidence });
    return db.transaction(async (tx) => {
      // A session of the review's own: one job per session and kind must not mean one review per thread.
      const sessionId = await runsSession(tx, project, iid);
      const earlier = await getReview(tx, project, iid);
      const running = await active(tx, earlier);
      // Another Pod got here first, or a shadow run already saw this head.
      if (!req.ask && earlier?.headSha === sha) return "running";
      // Everyone not answered yet, whichever run answers.
      const asking = req.ask && { discussionId: req.ask.discussionId, lang: req.ask.lang };
      const waiting = (more: Review["askers"]) => [...new Map([...(earlier?.askers ?? []), ...more, ...(asking ? [asking] : [])].map((a) => [a.discussionId, a])).values()];
      if (running && earlier!.headSha === sha && earlier!.post) {
        if (asking) await putReview(tx, { ...earlier!, askers: waiting([]) });
        return "running";
      }
      if (running) {
        await jobs.cancel(tx, running.id);
        await inFlow(running, () => unsent(tx, earlier!, running.id, "a later review replaced this run"));
      }
      const askers = waiting(await supersede(tx, sessionId, req));
      // Automatic runs are told apart by the run they follow: a head pushed again is reviewed again.
      const key = `review:${hostOf(project)}:${project}!${iid}:${sha}:${req.ask ? `note:${req.ask.noteId}` : `auto:${earlier?.jobId ?? ""}`}`;
      const job = await jobs.enqueue(tx, { idempotencyKey: key, sessionId, kind: "review", spec });
      // This note again: thrown, so that the cancel above is not kept.
      if (job.duplicate) throw new JobActive(job.id);
      const review: Review = {
        project,
        mrIid: iid,
        sessionId,
        headSha: sha,
        jobId: job.id,
        post: posting,
        askers,
        lang: req.ask?.lang ?? askers[0]?.lang ?? answerLang(req.title),
        refs: context.refs,
      };
      await putReview(tx, review);
      // The new run's status line takes the old one's place; without one, the old one is closed.
      const announcing = posting && (await announce(tx, review));
      if (!announcing && running) await inFlow(running, () => replaced(tx, running));
      log.info({ project, iid, sha, jobId: job.id, mode: cfg.mode }, "review queued");
      return "queued";
    });
  }

  /** `@bot review`; undefined where reviews are not asked for this way, so the entry answers as without them. */
  async function request(c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion }): Promise<string | undefined> {
    const project = projects.find(c.project);
    if (!posting || !project) return undefined;
    const lang = answerLang(c.note.body);
    const zh = lang === "zh";
    const mr = await api.mergeRequest(project, c.iid);
    if (mr?.state !== "opened" || !mr.sha) return wording(project, zh ? "这个 MR 已经合并或关闭。" : "This merge request is merged or closed.");
    let queued: "queued" | "running";
    try {
      queued = await enqueue({ project, iid: c.iid, sha: mr.sha, title: mr.title ?? "", ask: { discussionId: c.discussion.id, lang, noteId: c.note.id } });
    } catch (err) {
      // Otherwise the comment is given up, and whoever asked hears nothing.
      if (!(err instanceof ForgeError && err.status === 413)) throw err;
      log.warn({ project, iid: c.iid, err: err.message }, "review not started: the merge request is too large to read");
      return wording(project, zh ? "这个 MR 太大，我读不下来，没有启动评审。" : "This merge request is too large for me to read, so I started no review.");
    }
    if (queued === "running") return zh ? "当前提交的评审已经在进行中。" : "A review of this commit is already running.";
    return zh ? `开始评审 \`${mr.sha.slice(0, 8)}\`，完成后在这里给出结果。` : `Reviewing \`${mr.sha.slice(0, 8)}\`; the result will be posted here.`;
  }

  const improves = (project: string) => cfg.commands.includes("improve") && posting && projects.find(project) !== undefined;

  /** `@bot improve`; undefined where it is off, so that the entry answers as without it. Returns the reply. */
  async function improve(c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion }): Promise<string | undefined> {
    const project = projects.find(c.project);
    if (!project || !improves(project)) return undefined;
    const lang = answerLang(c.note.body);
    const tr = (en: string, zh: string) => wording(project, lang === "zh" ? zh : en);
    const accepted = tr("I will look for one-click suggestions and reply here.", "收到，我会查找可一键应用的修改建议，完成后在这里回复。");
    const refuse = (en: string, zh: string) => {
      improveCounts.refused++;
      log.info({ project, iid: c.iid, noteId: c.note.id, why: en }, "improve refused");
      return tr(en, zh);
    };
    const note = `improve:${hostOf(project)}:${project}!${c.iid}:note:${c.note.id}:`;
    const runs = async (tx: Tx) => {
      const sessionId = await runsSession(tx, project, c.iid);
      const all = await jobs.list(tx, sessionId);
      return { sessionId, all, seen: all.some((j) => j.idempotencyKey.startsWith(note)) };
    };
    // A retried event: its job is there, whatever the gates say now.
    if ((await db.transaction(runs)).seen) return accepted;
    const mr = await api.mergeRequest(project, c.iid);
    if (mr?.state !== "opened" || !mr.sha) return refuse("This merge request is merged or closed.", "这个 MR 已经合并或关闭。");
    let spec: ReviewJobSpec;
    try {
      const paths = [...parseDiffs(await api.diffs(project, c.iid)).keys()];
      const context = await gather(o, { project, iid: c.iid, sha: mr.sha, title: mr.title ?? "" }, paths);
      spec = reviewJobSpecSchema.parse({ ...(onGithub(project) && { provider: "github" }), project, iid: c.iid, headSha: mr.sha, context: context.text, minConfidence: cfg.minConfidence });
    } catch (err) {
      if (!(err instanceof ForgeError && err.status === 413)) throw err;
      return refuse("This merge request is too large for me to read, so I started no run.", "这个 MR 太大，我读不下来，没有启动。");
    }
    return db.transaction(async (tx) => {
      const { sessionId, all, seen } = await runs(tx);
      if (seen) return accepted;
      if (!(await o.mayWrite(tx)))
        return refuse("Writes are stopped or frozen, so I am not looking for suggestions. Ask again afterwards.", "当前写操作已停止或冻结，暂不接受 `improve`。解除后请再试。");
      const running = all.find((j) => j.kind === "review" && going(j));
      if (running) {
        return improvement(running)
          ? refuse("I am already looking for suggestions on this merge request. Ask again after it.", "这个 MR 上已有一个 `improve` 在进行，请等它结束后再试。")
          : refuse(
              "A review of this merge request is running; its comments carry the fixes it finds. Ask `improve` again after it.",
              "这个 MR 正在评审，可一键应用的修改会在评审评论中给出。评审结束后再试 `improve`。",
            );
      }
      const job = await jobs.enqueue(tx, { idempotencyKey: `${note}${lang}:${c.discussion.id}`, sessionId, kind: "review", spec });
      log.info({ project, iid: c.iid, jobId: job.id, command: "improve" }, "command queued");
      return accepted;
    });
  }

  /** A reply under one of Moose's findings. */
  async function verdict(c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion; verdict: Verdict }): Promise<string | undefined> {
    const first = c.discussion.notes[0];
    if (!first || first.author.id !== (await api.me(c.project)).id) return undefined;
    const project = projects.find(c.project) ?? c.project;
    const found = await db.transaction(async (tx) => {
      const f = (await findings(tx, project, c.iid)).find((f) => first.body.includes(marker(`review:${f.id}`)));
      if (f) await setVerdict(tx, f.id, c.verdict, c.note.author.id);
      return f;
    });
    if (!found) return undefined;
    counts[c.verdict]++;
    const zh = answerLang(c.note.body) === "zh";
    return zh ? "已记录，谢谢。" : "Noted, thank you.";
  }

  // ---- A finished job ----

  /** The engine's findings on files of the diff, the confident first. */
  function candidates(output: EngineOutput, files: Map<string, FileDiff>): Candidate[] {
    return (output.review?.key_issues_to_review ?? [])
      .flatMap((finding) => {
        const path = finding.relevant_file.trim().replace(/^[`/]+|`+$/g, "");
        const file = files.get(path);
        if (!file || finding.end_line < finding.start_line) return [];
        return [{ finding, path, at: anchor(file, finding.start_line, finding.end_line) }];
      })
      .sort((a, b) => (b.finding.confidence ?? 0) - (a.finding.confidence ?? 0));
  }

  /** As it is stored and compared: redacted. */
  const opinion = (c: Candidate) => ({
    path: c.path,
    header: wellFormed(redact(c.finding.issue_header).text.slice(0, 200)),
    line: c.at?.line ?? c.finding.start_line,
    code: redact(c.at?.code ?? "").text,
  });

  /**
   * The confident findings, each once: `inline` to comment on, `listed` for the summary only, and `also` for those an
   * earlier comment about the same lines, under another header, leaves to the summary. `refused` comments GitLab would not take.
   */
  function fresh(all: Candidate[], earlier: StoredFinding[], stale: Stale, refused: StoredFinding[] = [], commentable: (c: Candidate) => boolean = () => true) {
    const inline: (Candidate & { at: Anchor })[] = [];
    const listed: Candidate[] = [];
    const also: Candidate[] = [];
    let repeated = 0;
    /** Of `listed`: what the cap alone leaves there, and what matches a comment the host refused. */
    let over = 0;
    let rejected = 0;
    const seen = new Set<string>();
    for (const c of all) {
      // No confidence, no comment.
      if ((c.finding.confidence ?? 0) < cfg.minConfidence) continue;
      const it = opinion(c);
      const key = JSON.stringify([c.path, c.finding.start_line, c.finding.end_line, norm(it.header)]);
      if (seen.has(key)) continue;
      seen.add(key);
      const covered = earlier.map((t) => sameOpinion(it, t, stale(t, it.line)));
      if (covered.includes("repeat")) repeated++;
      else if (covered.includes("covered")) also.push(c);
      else if (refused.some((t) => sameOpinion(it, t))) {
        rejected++;
        listed.push(c);
      } else if (!c.at || !commentable(c)) listed.push(c);
      else if (inline.length < MAX_INLINE) inline.push(c as Candidate & { at: Anchor });
      else {
        over++;
        listed.push(c);
      }
    }
    return { inline, listed, also, repeated, over, rejected };
  }

  /** A project's files, redacted like the code of stored findings, each read once. */
  function reader(project: string) {
    const contents = new Map<string, string | undefined>();
    return async (path: string, sha: string) => {
      const key = `${sha}:${path}`;
      if (!contents.has(key)) {
        const file = await api.file(project, path, sha);
        contents.set(key, file && redact(Buffer.from(file.content, "base64").toString("utf8")).text);
      }
      return contents.get(key);
    };
  }

  /** Whether an earlier comment's lines are no longer where it was made, seen from a finding at `line`. */
  async function staleness(earlier: StoredFinding[], read: ReturnType<typeof reader>, head: string): Promise<Stale> {
    const found = new Map<string, { gone: boolean; at?: { from: number; to: number } }>();
    for (const e of earlier) {
      if (!e.code.trim()) continue;
      // A missing file may be renamed: nothing is known of it.
      const now = await read(e.path, head);
      if (now === undefined) continue;
      if (gone(now, e.code)) {
        found.set(e.id, { gone: true });
        continue;
      }
      const then = await read(e.path, e.sha);
      found.set(e.id, { gone: false, at: then === undefined ? undefined : movedTo(then, now, e) });
    }
    return (e, line) => {
      const f = found.get(e.id);
      return !!f && (f.gone || (!!f.at && line >= f.at.from && line <= f.at.to));
    };
  }

  const stored = (c: Candidate, state: StoredFinding["state"]) => ({
    ...opinion(c),
    content: wellFormed(redact(c.finding.issue_content).text.slice(0, MAX_CONTENT)),
    confidence: c.finding.confidence!,
    state,
  });

  /** The finding's fix, when a click can apply it. */
  function fixOf(c: Candidate, file: FileDiff): string | undefined {
    const { existing_code: existing, improved_code: improved, start_line: start, end_line: end } = c.finding;
    // A redacted suggestion would change the code it replaces.
    return c.at && existing && improved && redact(improved).text === improved ? suggestion(file, { line: c.at.line, start, end, existing, improved }) : undefined;
  }

  function comment(c: Candidate & { at: Anchor }, file: FileDiff): GitlabBody {
    const f = c.finding;
    const fix = fixOf(c, file);
    return { text: `**${oneLine(f.issue_header)}**\n\n${safe(f.issue_content)}`, ...(fix && { suggestion: fix }) };
  }

  /** Some files or findings are missing from the result. */
  function incomplete(output: EngineOutput): boolean {
    const c = output.coverage;
    return findingsDropped(output) || (!!c && (c.failed_chunks > 0 || c.files_not_reviewed.length > 0 || c.files_partially_reviewed.length > 0));
  }

  function summary(r: Review, output: EngineOutput, n: { inline: number; open: number; resolved: number; listed: Candidate[] }): string {
    const zh = r.lang === "zh";
    const list = (title: string, items: string[]) => (items.length ? `${title}\n${items.map((i) => `- ${i}`).join("\n")}` : "");
    const partial = incomplete(output);
    const none = !n.inline && !n.listed.length && !n.open && !partial;
    return [
      zh ? `**代码评审** \`${r.headSha.slice(0, 8)}\`` : `**Code review** of \`${r.headSha.slice(0, 8)}\``,
      none
        ? zh
          ? "没有发现值得提出的问题。"
          : "No issues worth raising."
        : zh
          ? `新增评论 ${n.inline} 条，之前的 ${n.open} 条仍未解决。`
          : `New comments: ${n.inline}. Earlier ones still open: ${n.open}.`,
      // On GitHub the comment is only marked: resolving its thread would need more than Moose may have.
      !n.resolved
        ? ""
        : onGithub(r.project)
          ? zh
            ? `${n.resolved} 条评论对应的代码已修改，已标注为已修复（讨论串未解决）。`
            : `Marked as fixed: ${n.resolved} (their threads stay open).`
          : zh
            ? `${n.resolved} 条评论对应的代码已修改，已标为解决。`
            : `Resolved as fixed: ${n.resolved}.`,
      partial ? (zh ? "本次评审不完整：部分文件或部分意见缺失。" : "This review is incomplete: some files or findings are missing.") : "",
      list(
        zh ? "其他问题（未单独评论）：" : "Also found, not commented on the line:",
        n.listed
          .slice(0, MAX_LISTED)
          .map(
            (l) =>
              `\`${l.path.replace(/`/g, "").replace(/\s+/g, " ").replaceAll("<!--", "<!\u200B--")}:${l.finding.start_line}\` ${oneLine(l.finding.issue_header)}: ${oneLine(l.finding.issue_content, 300)}`,
          ),
      ),
      list(
        zh ? "影响范围：" : "Services touched:",
        r.refs.services.map((s) => `${oneLine(s.name)} (${oneLine(s.team)})`),
      ),
      list(
        zh ? "相关历史事故：" : "Past incidents:",
        r.refs.incidents.map((i) => `${oneLine(i.title, 200)}: ${i.url}`),
      ),
      list(
        zh ? "可能相关的工单：" : "Possibly related tickets:",
        r.refs.tickets.map((t) => `${t.key} ${oneLine(t.summary, 200)}: ${t.url}`),
      ),
      n.inline || n.open ? (zh ? "在评论下 @ 我并回复“有用”或“误报”，可以帮助改进评审。" : "To rate a comment, mention me in its thread with `useful` or `false-positive`.") : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  /**
   * The result of a repository or host that is no longer configured: nothing of it is read or posted. The skip is
   * recorded, on the job's session if the host's address is gone too, and nobody is left waiting.
   */
  const drop = async (tx: Tx, job: Job, spec: ReviewJobSpec) => {
    const github = spec.provider === "github";
    const url = github ? o.github?.webUrl : o.gitlabUrl;
    const key = url && (github ? sessionKey.githubPr : sessionKey.gitlabMr)(new URL(url).host, spec.project, spec.iid);
    const sessionId = key ? (await o.sessions.resolve(tx, key)).sessionId : job.sessionId;
    await o.outbox.add(tx, {
      idempotencyKey: `review-skip:${job.id}`,
      sessionId,
      target: target({ project: spec.project, mrIid: spec.iid }, {}, github),
      body: {},
      skip: "the repository is no longer configured",
    });
    const review = await getReview(tx, spec.project, spec.iid);
    if (review?.jobId === job.id && review.askers.length) await putReview(tx, { ...review, askers: [] });
    if (improvement(job)) improveCounts.not_posted++;
    else counts.discarded++;
    log.warn({ project: spec.project, iid: spec.iid, jobId: job.id }, "review not posted: its repository is no longer configured");
  };

  /** A run whose review is not posted (docs/design/019 §1), on the merge request's session: a task's is that one. */
  const unsent = async (tx: Tx, r: Pick<Review, "project" | "mrIid">, jobId: string, reason: string) => {
    const { sessionId } = await o.sessions.resolve(tx, mrKey(r.project, r.mrIid));
    await o.outbox.add(tx, { idempotencyKey: `review-skip:${jobId}`, sessionId, target: target(r), body: {}, skip: reason });
  };

  /** Answers everyone waiting for this run, once. */
  const tell = (r: Review, job: Job, en: string, zh: string) => async (tx: Tx) => {
    const now = await getReview(tx, r.project, r.mrIid);
    // A later run has taken them over otherwise.
    if (now?.jobId !== job.id || !now.askers.length) return;
    for (const a of now.askers) await say(tx, `review-end:${job.id}:${a.discussionId}`, now, { text: wording(now.project, a.lang === "zh" ? zh : en) }, { discussionId: a.discussionId });
    await putReview(tx, { ...now, askers: [] });
  };

  /** Records that the review is not posted, and why, and tells whoever asked. */
  const withhold = (r: Review, job: Job, why: string, en: string, zh: string) => async (tx: Tx) => {
    await unsent(tx, r, job.id, why);
    await close(tx, job, en, zh);
    await tell(r, job, en, zh)(tx);
  };

  const unfinished = (r: Review, job: Job, why: string) => {
    const reason = oneLine(why, 40);
    return withhold(r, job, `the review did not finish (${reason})`, `The review did not finish (${reason}). It does not block the merge request.`, `评审没有完成（${reason}），不影响合并。`);
  };

  type Commit = ((tx: Tx) => Promise<void>) | undefined;

  /** The engine's result, and why there is nothing to post of it. */
  function resultOf(job: Job) {
    const parsed = engineOutputSchema.safeParse(job.result);
    const output = parsed.success ? parsed.data : undefined;
    const unreadable = !!output && output.status === "ok" && findingsDropped(output) && !output.review?.key_issues_to_review.length;
    const why =
      job.state !== "succeeded" || !output || output.status === "error" || unreadable
        ? unreadable
          ? "unreadable_findings"
          : (output?.error?.type ?? (output ? job.state : "no usable result"))
        : undefined;
    return { output, why };
  }

  /** The findings recorded on the merge request, and the discussions Moose's comments opened for them. */
  async function commented(project: string, iid: number, files: Map<string, FileDiff>) {
    const discussions = new Map<string, GitlabDiscussion>();
    const bot = await api.me(project);
    const earlier = (await db.transaction((tx) => findings(tx, project, iid))).filter((f) => f.state !== "shadow");
    for await (const page of api.discussions(project, iid)) {
      for (const d of page) {
        const first = d.notes[0];
        if (first?.author.id !== bot.id) continue;
        const f = earlier.find((f) => first.body.includes(marker(`review:${f.id}`)));
        if (f) discussions.set(f.id, d);
      }
    }
    // A renamed file takes its comments' records along.
    for (const f of files.values()) {
      for (const e of earlier) if (e.path === f.oldPath && f.oldPath !== f.newPath) e.path = f.newPath;
    }
    return { bot, earlier, discussions };
  }

  /** The keys of the comments the host did not take. */
  const refusedKeys = async (sessionId: string) =>
    new Set((await db.transaction((tx) => o.outbox.list(tx, sessionId))).filter((x) => x.state === "failed" || x.state === "unknown").map((x) => x.idempotencyKey));

  /** The earlier comments that still speak for their findings. */
  const speaking = (earlier: StoredFinding[], discussions: Map<string, GitlabDiscussion>) =>
    earlier.filter((e) => e.state === "posted" || e.state === "resolved" || (e.state === "fixed" && discussions.get(e.id)?.notes[0]?.resolved === false));

  async function postInline(
    tx: Tx,
    r: Pick<Review, "project" | "mrIid" | "headSha" | "sessionId">,
    inline: (Candidate & { at: Anchor })[],
    files: Map<string, FileDiff>,
    refs: Parameters<typeof position>[2],
  ) {
    for (const c of inline) {
      const id = await addFinding(tx, r, stored(c, "posted"));
      await o.outbox.add(tx, {
        idempotencyKey: `review:${id}`,
        sessionId: r.sessionId,
        target: target(r, { position: position(files.get(c.path)!, c.at.line, refs) }),
        body: comment(c, files.get(c.path)!),
      });
    }
  }

  /** Posts of an `improve` run what a click applies, and counts the rest. It leaves review's records and summary alone. */
  async function finishImprove(job: Job, ask: Improvement): Promise<Commit> {
    const spec = reviewJobSpecSchema.parse(job.spec);
    const { project, iid, headSha } = spec;
    const run = { project, iid, jobId: job.id, command: "improve" };
    const tr = (en: string, zh: string) => (ask.lang === "zh" ? zh : en);
    const end = (outcome: "failed" | "not_posted", why: string, en: string, zh: string) => async (tx: Tx) => {
      await answer(tx, `improve-end:${job.id}`, job, spec, ask, tr(en, zh));
      improveCounts[outcome]++;
      log.warn({ ...run, why }, "no suggestions posted");
    };
    const moved = () =>
      end(
        "not_posted",
        "the merge request moved on or closed",
        "The merge request got new commits or was closed, so I posted no suggestions. Ask again for the new ones.",
        "MR 有新提交或已关闭，没有发布任何建议。需要的话请重新发起。",
      );

    const { output, why } = resultOf(job);
    // On GitHub the engine reads the current head only.
    if (output?.error?.type === "commit_mismatch") return moved();
    if (why || !output) {
      const reason = oneLine(why ?? "no usable result", 40);
      return end("failed", reason, `I could not look for suggestions: the run did not finish (${reason}). Ask again.`, `没能给出建议：本次运行没有完成（${reason}），请重新发起。`);
    }
    if (output.status === "skipped") return end("not_posted", "nothing to review", "There is nothing to review here.", "这次改动没有需要评审的内容。");
    if (output.reviewed_commit !== headSha) return moved();
    if (!improves(project))
      return end(
        "not_posted",
        "improve is off",
        "The configuration changed and `improve` is no longer answered here, so I posted no suggestions.",
        "配置已变更，这里不再支持 `improve`，没有发布任何建议。",
      );
    if (!(await db.transaction((tx) => o.mayWrite(tx))))
      return end(
        "not_posted",
        "writes are stopped or frozen",
        "Writes are stopped or frozen, so I posted no suggestions. Ask again afterwards.",
        "当前写操作已停止或冻结，没有发布任何建议。解除后请重新发起。",
      );

    const files = parseDiffs(await api.diffs(project, iid));
    const { earlier, discussions } = await commented(project, iid, files);
    // After the diff and the discussions: the head they are of is still the latest.
    const mr = await api.mergeRequest(project, iid);
    if (mr?.state !== "opened" || mr.sha !== headSha || mr.diff_refs?.head_sha !== headSha) return moved();
    if (mr.user?.can_merge !== false)
      return end(
        "not_posted",
        "Moose's account could merge",
        "I did not post any suggestion: my GitLab account could merge this merge request, which it must not. An operator has to change that.",
        "没有发布任何建议：我的 GitLab 账号能合并这个 MR，这是不允许的。需要运维调整权限。",
      );

    const refused = await refusedKeys(job.sessionId);
    // In memory only: the next review records it.
    for (const e of earlier) if (e.state === "posted" && !discussions.has(e.id) && refused.has(`review:${e.id}`)) e.state = "undelivered";
    const stale = await staleness(earlier, reader(project), headSha);
    const found = fresh(
      candidates(output, files),
      speaking(earlier, discussions),
      stale,
      earlier.filter((e) => e.state === "undelivered"),
      (c) => !!fixOf(c, files.get(c.path)!),
    );
    const posted = found.inline.length;
    const near = found.also.length;
    const unfixed = found.listed.length - found.over - found.rejected;
    const sha = `\`${headSha.slice(0, 8)}\``;
    const none = !posted && !found.repeated && !near && !found.listed.length;
    const text = [
      none && !incomplete(output)
        ? tr(`I found no problem with a fix to suggest in ${sha}.`, `在提交 ${sha} 中没有发现需要给出修改建议的问题。`)
        : tr(`One-click suggestions posted for ${sha}: ${posted}.`, `已为提交 ${sha} 发布可一键应用的建议 ${posted} 条。`),
      found.repeated ? tr(`Already commented on: ${found.repeated}.`, `已评论过的问题：${found.repeated} 个。`) : "",
      near ? tr(`Similar to an earlier comment, not posted: ${near}. Ask \`review\` to see them.`, `与之前的评论相似、未发布的问题：${near} 个。发起 \`review\` 可查看。`) : "",
      found.rejected
        ? tr(
            `Matching a comment GitLab refused before, not posted: ${found.rejected}. Ask \`review\` to see them.`,
            `与此前被 GitLab 拒绝的评论相符、未发布的问题：${found.rejected} 个。发起 \`review\` 可查看。`,
          )
        : "",
      unfixed ? tr(`Without a one-click fix, not posted: ${unfixed}. Ask \`review\` to see them.`, `没有可一键应用的修改、未发布的问题：${unfixed} 个。发起 \`review\` 可查看。`) : "",
      found.over
        ? tr(
            `Over the limit of ${MAX_INLINE} a run, not posted: ${found.over}. Ask \`improve\` again for more.`,
            `超出单次上限 ${MAX_INLINE} 条、未发布：${found.over} 条。再次发起 \`improve\` 可获取更多。`,
          )
        : "",
      incomplete(output) ? tr("This run is incomplete: some files or findings are missing.", "本次运行不完整：部分文件或部分意见缺失。") : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    return async (tx) => {
      await postInline(tx, { project, mrIid: iid, headSha, sessionId: job.sessionId }, found.inline, files, mr.diff_refs!);
      await answer(tx, `improve:${job.id}`, job, spec, ask, text);
      improveCounts.posted++;
      counts.posted += posted;
      log.info({ ...run, comments: posted, already: found.repeated, near, unfixed, rejected: found.rejected, over: found.over }, "suggestions posted");
    };
  }

  async function finish(job: Job, r: Review): Promise<Commit> {
    const spec = reviewJobSpecSchema.parse(job.spec);
    const mine = { project: r.project, iid: r.mrIid, jobId: job.id };
    const { output, why } = resultOf(job);
    if (why || !output) {
      counts.failed++;
      log.warn({ ...mine, why }, "review failed");
      return unfinished(r, job, why ?? "no usable result");
    }
    if (output.status === "skipped") return withhold(r, job, "nothing to review", "There is nothing to review here.", "这次改动没有需要评审的内容。");
    if (output.reviewed_commit !== spec.headSha) {
      counts.discarded++;
      log.warn({ ...mine, reviewed: output.reviewed_commit }, "review discarded: the engine reviewed another commit");
      return withhold(r, job, "the engine reviewed another commit", "The review looked at another commit, so I did not post it. Please ask again.", "评审看的不是这个提交，结果没有发布。请重新发起。");
    }
    const post = r.post && posting && projects.find(r.project) !== undefined;
    if (!post) {
      // Someone asked, and the configuration has changed since.
      const told = (why: string) => {
        const en = "The configuration changed and reviews are no longer posted here, so I posted none.";
        const zh = "配置已变更，这里不再发布评审，结果没有发布。";
        return r.askers.length
          ? withhold(r, job, "reviews are no longer posted here", en, zh)
          : async (tx: Tx) => {
              await unsent(tx, r, job.id, why);
              await close(tx, job, en, zh);
            };
      };
      const files = parseDiffs(await api.diffs(r.project, r.mrIid));
      // Lines of a later head would be recorded under this one.
      if ((await api.mergeRequest(r.project, r.mrIid))?.sha !== spec.headSha) {
        counts.discarded++;
        log.info(mine, "shadow review discarded: the merge request moved on");
        return told("the merge request moved on: the findings were discarded");
      }
      const recorded = (await db.transaction((tx) => findings(tx, r.project, r.mrIid))).filter((f) => f.state === "shadow");
      const all = fresh(candidates(output, files), recorded, await staleness(recorded, reader(r.project), spec.headSha));
      const found = [...all.inline, ...all.listed, ...all.also];
      counts.shadow += found.length;
      log.info({ ...mine, findings: found.length }, "shadow review recorded");
      const recordedOnly = told(cfg.mode === "shadow" ? "shadow mode: findings are recorded, not posted" : "reviews are not posted here");
      return async (tx) => {
        for (const c of found) await addFinding(tx, r, stored(c, "shadow"));
        await recordedOnly(tx);
      };
    }
    if (!(await db.transaction((tx) => o.mayWrite(tx)))) {
      counts.discarded++;
      log.warn(mine, "review not posted: writes are stopped or frozen");
      return withhold(r, job, "writes are stopped or frozen", "Writes are stopped or frozen, so I posted no review. Ask again afterwards.", "当前写操作已停止或冻结，评审没有发布。解除后请重新发起。");
    }

    const files = parseDiffs(await api.diffs(r.project, r.mrIid));
    const { bot, earlier, discussions } = await commented(r.project, r.mrIid, files);
    // After the diff and the discussions: the head they are of is still the latest.
    const mr = await api.mergeRequest(r.project, r.mrIid);
    if (mr?.state !== "opened" || mr.sha !== spec.headSha || mr.diff_refs?.head_sha !== spec.headSha) {
      counts.discarded++;
      log.info(mine, "review discarded: the merge request moved on or closed");
      return withhold(
        r,
        job,
        "the merge request got new commits or was closed",
        "The merge request got new commits or was closed, so I did not post that review. Ask again for the new ones.",
        "MR 有新提交或已关闭，这次评审没有发布。需要的话请重新发起。",
      );
    }
    if (mr.user?.can_merge !== false) {
      counts.discarded++;
      log.error(mine, "review not posted: Moose's account could merge this; protect the branch or lower its role");
      return withhold(
        r,
        job,
        "Moose's GitLab account could merge this merge request",
        "I did not post the review: my GitLab account could merge this merge request, which it must not. An operator has to change that.",
        "评审没有发布：我的 GitLab 账号能合并这个 MR，这是不允许的。需要运维调整权限。",
      );
    }

    const all = candidates(output, files);
    const covered = (path: string) => {
      if (findingsDropped(output)) return false;
      const c = output.coverage;
      return !c || (!c.failed_chunks && !c.files_not_reviewed.includes(path) && !c.files_partially_reviewed.includes(path));
    };
    const updates: { id: string; state?: StoredFinding["state"]; path?: string; line?: number; code?: string; sha?: string }[] = [];
    const move = (e: StoredFinding, state: StoredFinding["state"]) => {
      e.state = state;
      updates.push({ id: e.id, state });
    };
    const refused = await refusedKeys(r.sessionId);
    let open = 0;
    let resolved = 0;
    const read = reader(r.project);
    const stale = await staleness(earlier, read, spec.headSha);
    for (const e of earlier) {
      if (e.state !== "posted") continue;
      const d = discussions.get(e.id);
      if (!d && refused.has(`review:${e.id}`)) {
        move(e, "undelivered");
        continue;
      }
      const first = d?.notes[0];
      if (first?.resolved) {
        // A person's resolving stands; Moose's own may be undone by a finding raised again.
        move(e, first.resolved_by?.id === bot.id ? "fixed" : "resolved");
        continue;
      }
      // A missing file may be renamed: left open.
      const content = e.code.trim() ? await read(e.path, spec.headSha) : undefined;
      const left = content !== undefined && gone(content, e.code);
      const match = (c: Candidate) => sameOpinion(opinion(c), e, stale(e, opinion(c).line));
      const same = all.find((c) => match(c) === "repeat");
      // Only the same one moves the record.
      if (same?.at) updates.push({ id: e.id, path: e.path, line: same.at.line, code: opinion(same).code, sha: spec.headSha });
      const again = same ?? all.find(match);
      // Still on its way, or deleted by a person.
      if (!d) continue;
      if (again || !left || !covered(e.path)) {
        open++;
        continue;
      }
      try {
        await api.resolveDiscussion(r.project, r.mrIid, d.id);
        move(e, "fixed");
        first!.resolved = true;
        resolved++;
      } catch (err) {
        if (!(err instanceof ForgeError && err.permanent)) throw err;
        log.warn({ ...mine, err: err.message }, "could not resolve a fixed comment");
        open++;
      }
    }

    const {
      inline,
      listed: rest,
      also,
    } = fresh(
      all,
      speaking(earlier, discussions),
      stale,
      earlier.filter((e) => e.state === "undelivered"),
    );
    const listed = [...rest, ...also];
    return async (tx) => {
      for (const u of updates) await setFinding(tx, u.id, u);
      await postInline(tx, r, inline, files, mr.diff_refs!);
      // Overflow and lines outside the diff are listed only: a later review may still comment on them.
      // The run's own version: a later run's status line stays above this result.
      const running = await announced(tx, job);
      // No row: an older Moose queued it. Not the time now, which may be after a later run's.
      const version = (running && versionOf(running)) ?? job.createdAt.getTime();
      await say(tx, `review-summary:${job.id}`, r, { text: summary(r, output, { inline: inline.length, open, resolved, listed }) }, { upsert: summaryKey(r.project, r.mrIid), version });
      await tell(r, job, "Done: see the summary comment.", "评审完成，结果见汇总评论。")(tx);
      counts.posted += inline.length;
      counts.resolved += resolved;
      log.info({ ...mine, comments: inline.length, listed: listed.length, resolved }, "review posted");
    };
  }

  /** `job_done` of review jobs. */
  const handler: Handler = {
    backoffMs: BACKOFF_MS,
    async run({ events, signal, complete }) {
      for (const e of events) {
        if (signal.aborted) return;
        const found = await db.transaction(async (tx) => {
          const job = await jobs.get(tx, String((e.payload as { jobId?: unknown }).jobId));
          const spec = job && reviewJobSpecSchema.parse(job.spec);
          if (spec && !hosted(spec)) {
            await drop(tx, job!, spec);
            return undefined;
          }
          const ask = job && improvement(job);
          if (ask) return { job: job!, ask };
          // A later run of this merge request has taken its place otherwise.
          const review = job && (await reviewOfJob(tx, job.id));
          if (job && !review) {
            const { project, iid } = reviewJobSpecSchema.parse(job.spec);
            await unsent(tx, { project, mrIid: iid }, job.id, "a later review replaced this run");
            await replaced(tx, job);
          }
          return job && review ? { job, review, ask: undefined } : undefined;
        });
        try {
          await complete([e], found && (await (found.ask ? finishImprove(found.job, found.ask) : finish(found.job, found.review))));
        } catch (err) {
          if (err instanceof ForgeError && err.permanent) throw new PermanentError(err.message, { cause: err });
          throw err;
        }
      }
    },
    // A review that cannot be posted blocks nothing: the log tells an operator.
    async dead(tx, events, error) {
      log.error({ jobs: events.map((e) => (e.payload as { jobId?: unknown }).jobId), err: error }, "review given up");
      for (const e of events) {
        const job = await jobs.get(tx, String((e.payload as { jobId?: unknown }).jobId));
        const spec = job && reviewJobSpecSchema.parse(job.spec);
        if (spec && !hosted(spec)) {
          await drop(tx, job!, spec);
          continue;
        }
        const ask = job && improvement(job);
        if (!ask) counts.failed++;
        if (ask) {
          improveCounts.failed++;
          await answer(tx, `improve-end:${job.id}`, job, spec!, ask, ask.lang === "zh" ? "没能发布 `improve` 的结果，请重新发起。" : "I could not post the suggestions. Ask again.");
          continue;
        }
        const review = job && (await reviewOfJob(tx, job.id));
        const en = "The review did not finish (could not post it). It does not block the merge request.";
        if (job && review) await withhold(review, job, "the review could not be posted", en, "评审没有完成（could not post it），不影响合并。")(tx);
        else if (job) await replaced(tx, job);
      }
    },
  };

  /** Since when each head waits for its CI plan; per Pod, so a restart waits again. */
  const waiting = new Map<string, { sha: string; since: number }>();
  async function waitsForPlan(project: string, mr: { iid: number; sha: string }, now: number): Promise<boolean> {
    const key = `${project}!${mr.iid}`;
    // A pipeline that cannot be read holds nothing back.
    const pending = await planPending(o, { project, ...mr }).catch(() => undefined);
    if (pending) {
      const found = waiting.get(key);
      const since = found?.sha === mr.sha ? found.since : now;
      waiting.set(key, { sha: mr.sha, since });
      if (now - since < (pending === "plan" ? PLAN_WAIT_MS : PIPELINE_WAIT_MS)) return true;
    }
    waiting.delete(key);
    return false;
  }

  /** Notices new commits: cancels the review they make stale and, when automatic, asks for the next. */
  async function check(project: string, mr: { iid: number; sha: string; draft?: boolean; title: string }, now: number): Promise<void> {
    const { review, going } = await db.transaction(async (tx) => {
      const review = await getReview(tx, project, mr.iid);
      return { review, going: await active(tx, review) };
    });
    if (review?.headSha === mr.sha) return;
    // No event is stored for new commits, so without a record the flow has an id of its own.
    const flowId = (onGithub(project) ? undefined : await db.transaction(async (tx) => o.recordFlow?.(tx, project, mr.iid))) ?? randomUUID();
    await inFlow({ flowId }, () => pushed(project, mr, going, now));
  }

  async function pushed(project: string, mr: { iid: number; sha: string; draft?: boolean; title: string }, going: Job | undefined, now: number): Promise<void> {
    /** Stops the stale run and tells who asked for it; no later run is sure to answer them. */
    const cancel = async (en: string, zh: string) => {
      if (!going) return;
      await inFlow(going, () =>
        db.transaction(async (tx) => {
          const current = await getReview(tx, project, mr.iid);
          if (current?.jobId !== going.id) return;
          // It may have finished meanwhile: its `job_done` answers then.
          if ((await jobs.cancel(tx, going.id)).state !== "cancelled") return;
          await withhold(current, going, "new commits arrived", en, zh)(tx);
        }),
      );
    };
    if ((cfg.mode === "auto" || cfg.mode === "shadow") && !mr.draft) {
      if (await waitsForPlan(project, mr, now)) {
        await cancel(
          "New commits arrived, so I cancelled that review. They get their own once the CI plan is ready; ask again if none appears.",
          "有新的提交，原评审已取消。CI plan 就绪后会评审新的提交；如果没有看到结果，请重新发起。",
        );
        return;
      }
      await enqueue({ project, iid: mr.iid, sha: mr.sha, title: mr.title });
    } else {
      await cancel("New commits arrived, so I cancelled that review. Ask again for the new ones.", "有新的提交，原评审已取消。需要的话请重新发起。");
    }
  }

  const commands = createCommands(o, { onGithub, hostOf, mrKey, hosted, wording, find: (p) => projects.find(p) });

  async function watch(now = Date.now()): Promise<void> {
    if (cfg.mode === "off") return;
    const since = new Date(now - ACTIVE_LOOKBACK_MS);
    type Open = Awaited<ReturnType<ReviewApi["openMergeRequests"]>>[number];
    const look = async (project: string, list: () => Promise<(Open & { project: string })[]>) => {
      try {
        for (const { project, ...mr } of await list()) {
          if (!mr.sha) continue;
          // One merge request that cannot be read must not hide those after it.
          await check(project, { ...mr, sha: mr.sha, title: mr.title ?? "" }, now).catch((err: unknown) =>
            log.warn({ project, iid: mr.iid, err: (err as Error).message }, "could not check for new commits; the next pass does"),
          );
        }
      } catch (err) {
        log.warn({ project, err: (err as Error).message }, "could not list merge requests; the next pass does");
      }
    };
    for (const project of projects.exact) await look(project, async () => (await api.openMergeRequests(project, since)).map((mr) => ({ ...mr, project })));
    const exact = new Set(projects.exact.map((p) => p.toLowerCase()));
    for (const group of projects.groups) {
      await look(`${group}/*`, async () =>
        (await api.openGroupMergeRequests(group, since)).flatMap((mr) => {
          // Off the list, or looked at above.
          const project = projects.find(mr.project);
          return project && !exact.has(project.toLowerCase()) ? [{ ...mr, project }] : [];
        }),
      );
    }
  }

  return {
    request,
    verdict,
    handler,
    asks: commands.asks,
    ask: commands.request,
    improves,
    improve,
    commandHandler: commands.handler,
    watch,
    expireCommands: commands.expire,
    startWatching: (): Poller | undefined => {
      if (cfg.mode === "off") return undefined;
      // Commands on their own clock: `pollSec` may be an hour, and they are waited for.
      const pollers = [poll("merge request reviews", cfg.pollSec * 1000, () => watch(), log), poll("waiting commands", 60_000, () => commands.expire(), log)];
      return { stop: async () => void (await Promise.all(pollers.map((p) => p.stop()))) };
    },
    /** Prometheus lines for GET /metrics. */
    render: (): string[] => [
      "# HELP moose_review_findings_total Review findings, by what became of them.",
      "# TYPE moose_review_findings_total counter",
      `moose_review_findings_total{outcome="posted"} ${counts.posted}`,
      `moose_review_findings_total{outcome="resolved"} ${counts.resolved}`,
      `moose_review_findings_total{outcome="shadow"} ${counts.shadow}`,
      "# HELP moose_review_verdicts_total People's ratings of review comments.",
      "# TYPE moose_review_verdicts_total counter",
      `moose_review_verdicts_total{verdict="useful"} ${counts.useful}`,
      `moose_review_verdicts_total{verdict="false_positive"} ${counts.false_positive}`,
      "# HELP moose_review_runs_dropped_total Review runs that failed or whose result was not posted.",
      "# TYPE moose_review_runs_dropped_total counter",
      `moose_review_runs_dropped_total{reason="failed"} ${counts.failed}`,
      `moose_review_runs_dropped_total{reason="not_posted"} ${counts.discarded}`,
      ...commands.render(),
      ...Object.entries(improveCounts).map(([outcome, n]) => `moose_commands_total{command="improve",outcome="${outcome}"} ${n}`),
    ],
  };
}

export type CodeReview = ReturnType<typeof createReview>;
