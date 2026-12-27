import type { Logger } from "pino";
import type { ReviewConfig } from "../config/review.js";
import { poll, type Poller } from "../db/poll.js";
import { PermanentError, type Handler } from "../inbox/worker.js";
import { GitlabError, type GitlabApi, type GitlabDiscussion, type GitlabNote } from "../integrations/gitlab.js";
import { redact } from "../integrations/redact.js";
import { reviewJobSpecSchema, type ReviewJobSpec } from "../job-queue/protocol.js";
import { answerLang, type AnswerLang } from "../lang.js";
import { marker, type GitlabBody, type GitlabTarget } from "../replies/gitlab.js";
import type { Transactor, Tx } from "../store/index.js";
import { JobActive, type Job, type WorkspaceJobs } from "../store/jobs.js";
import type { ReplyOutbox } from "../store/replies.js";
import { sessionKey, type Sessions } from "../store/sessions.js";
import { gather, type ContextApi, type ContextSources } from "./context.js";
import { anchor, contains, parseDiffs, position, significant, suggestion, type Anchor, type FileDiff } from "./diff.js";
import { engineOutputSchema, findingsDropped, type EngineFinding, type EngineOutput } from "./output.js";
import { addFinding, findings, getReview, putReview, reviewOfJob, setFinding, setVerdict, type Review, type StoredFinding } from "./store.js";

// Merge request review (docs/code-review.md): a `review` job runs the engine, and code decides what of its result is
// posted. Moose comments, and resolves its own comments; it never approves or merges.

/** Inline comments of one review; the rest go into the summary. */
export const MAX_INLINE = 10;
const MAX_LISTED = 20;
/** Comments of a discussion: the header and content of a finding. */
const MAX_CONTENT = 2000;
const ACTIVE_LOOKBACK_MS = 3_600_000;
const BACKOFF_MS = [10_000, 60_000, 300_000, 900_000, 1_800_000, 3_600_000];

export type Verdict = NonNullable<StoredFinding["verdict"]>;

export interface ReviewOptions {
  cfg: ReviewConfig;
  gitlabUrl: string;
  api: ContextApi & Pick<GitlabApi, "me" | "openMergeRequests" | "diffs" | "discussions" | "resolveDiscussion" | "file">;
  db: Transactor;
  jobs: WorkspaceJobs;
  sessions: Pick<Sessions, "resolve">;
  outbox: Pick<ReplyOutbox, "add">;
  /** False under a `writes` stop or a change freeze. */
  mayWrite: (tx: Tx) => Promise<boolean>;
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

interface Candidate {
  finding: EngineFinding;
  path: string;
  at: Anchor | undefined;
}

/** A model's text for a comment: no secret, raw HTML, image that would load from elsewhere, or code fence. */
export const safe = (text: string, max = MAX_CONTENT): string =>
  redact(text.replaceAll("\0", ""))
    .text.slice(0, max)
    .replace(/<(?=[A-Za-z!/?])/g, "&lt;")
    .replace(/!\[/g, "!\u200B[")
    .replace(/`{3,}|~{3,}/g, "''")
    .trim();
const oneLine = (text: string, max = 100) => safe(text, max).replace(/\s+/g, " ");

/** The same opinion as an earlier one: about the same lines, or, when those were `edited` away, the same header nearby. */
export function sameOpinion(c: { path: string; header: string; line: number; code: string }, old: StoredFinding, edited = false): boolean {
  if (c.path !== old.path) return false;
  const [a, b] = [significant(c.code), significant(old.code)];
  if (a.length && b.length ? a.some((l) => b.includes(l)) : c.code.trim() === old.code.trim()) return true;
  return edited && c.header.trim().toLowerCase() === old.header.trim().toLowerCase() && Math.abs(c.line - old.line) <= 10;
}

export function createReview(o: ReviewOptions) {
  const { cfg, api, db, jobs, log } = o;
  const host = new URL(o.gitlabUrl).host;
  const projects = new Map(cfg.projects.map((p) => [p.toLowerCase(), p]));
  const counts = { posted: 0, resolved: 0, shadow: 0, discarded: 0, failed: 0, useful: 0, false_positive: 0 };
  const posting = cfg.mode === "manual" || cfg.mode === "auto";

  const active = async (tx: Tx, r: Review | undefined) => {
    const job = r && (await jobs.get(tx, r.jobId));
    return job?.state === "queued" || job?.state === "running" ? job : undefined;
  };

  const target = (r: Pick<Review, "project" | "mrIid">, at: Partial<GitlabTarget> = {}): GitlabTarget => ({
    kind: "gitlab",
    project: r.project,
    iid: r.mrIid,
    channel: `${r.project}!${r.mrIid}`,
    ...at,
  });

  const say = (tx: Tx, key: string, r: Review, body: GitlabBody, at: Partial<GitlabTarget> = {}) =>
    o.outbox.add(tx, { idempotencyKey: key, sessionId: r.sessionId, target: target(r, at), body });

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
    const spec: ReviewJobSpec = reviewJobSpecSchema.parse({ project, iid, headSha: sha, context: context.text, minConfidence: cfg.minConfidence });
    return db.transaction(async (tx) => {
      const { sessionId } = await o.sessions.resolve(tx, sessionKey.gitlabMr(host, project, iid));
      const earlier = await getReview(tx, project, iid);
      const going = await active(tx, earlier);
      // Another Pod got here first, or a shadow run already saw this head.
      if (!req.ask && earlier?.headSha === sha) return "running";
      if (going && earlier!.headSha === sha && earlier!.post) return "running";
      if (going) await jobs.cancel(tx, going.id);
      // Whoever asked for the run this one replaces is answered by this one.
      const ask = req.ask ?? (going && earlier!.discussionId ? { discussionId: earlier!.discussionId, lang: earlier!.lang } : undefined);
      // Automatic runs are told apart by the run they follow: a head pushed again is reviewed again.
      const key = `review:${host}:${project}!${iid}:${sha}:${req.ask ? `note:${req.ask.noteId}` : `auto:${earlier?.jobId ?? ""}`}`;
      const job = await jobs.enqueue(tx, { idempotencyKey: key, sessionId, kind: "review", spec });
      // This note again: thrown, so that the cancel above is not kept.
      if (job.duplicate) throw new JobActive(job.id);
      await putReview(tx, {
        project,
        mrIid: iid,
        sessionId,
        headSha: sha,
        jobId: job.id,
        post: posting,
        discussionId: ask?.discussionId ?? null,
        lang: ask?.lang ?? answerLang(req.title),
        refs: context.refs,
      });
      log.info({ project, iid, sha, jobId: job.id, mode: cfg.mode }, "review queued");
      return "queued";
    });
  }

  /** `@bot review`; undefined where reviews are not asked for this way, so the entry answers as without them. */
  async function request(c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion }): Promise<string | undefined> {
    const project = projects.get(c.project.toLowerCase());
    if (!posting || !project) return undefined;
    const lang = answerLang(c.note.body);
    const zh = lang === "zh";
    const mr = await api.mergeRequest(project, c.iid);
    if (mr?.state !== "opened" || !mr.sha) return zh ? "这个 MR 已经合并或关闭。" : "This merge request is merged or closed.";
    const queued = await enqueue({ project, iid: c.iid, sha: mr.sha, title: mr.title ?? "", ask: { discussionId: c.discussion.id, lang, noteId: c.note.id } });
    if (queued === "running") return zh ? "当前提交的评审已经在进行中。" : "A review of this commit is already running.";
    return zh ? `开始评审 \`${mr.sha.slice(0, 8)}\`，完成后在这里给出结果。` : `Reviewing \`${mr.sha.slice(0, 8)}\`; the result will be posted here.`;
  }

  /** A reply under one of Moose's findings. */
  async function verdict(c: { project: string; iid: number; note: GitlabNote; discussion: GitlabDiscussion; verdict: Verdict }): Promise<string | undefined> {
    const first = c.discussion.notes[0];
    if (!first || first.author.id !== (await api.me()).id) return undefined;
    const project = projects.get(c.project.toLowerCase()) ?? c.project;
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

  const opinion = (c: Candidate) => ({ path: c.path, header: c.finding.issue_header, line: c.at?.line ?? c.finding.start_line, code: c.at?.code ?? "" });

  /** The confident findings no earlier comment covers, each once. */
  function fresh(all: Candidate[], earlier: StoredFinding[], edited: ReadonlySet<string> = new Set()): { inline: (Candidate & { at: Anchor })[]; listed: Candidate[] } {
    const taken: StoredFinding[] = [...earlier];
    const inline: (Candidate & { at: Anchor })[] = [];
    const listed: Candidate[] = [];
    for (const c of all) {
      // No confidence, no comment.
      if ((c.finding.confidence ?? 0) < cfg.minConfidence) continue;
      const it = opinion(c);
      if (taken.some((t) => sameOpinion(it, t, edited.has(t.id)))) continue;
      taken.push({ ...it, id: "", content: "", confidence: 0, state: "posted", verdict: null });
      if (c.at && inline.length < MAX_INLINE) inline.push(c as Candidate & { at: Anchor });
      else listed.push(c);
    }
    return { inline, listed };
  }

  const stored = (c: Candidate, state: StoredFinding["state"]) => ({
    ...opinion(c),
    content: redact(c.finding.issue_content).text.slice(0, MAX_CONTENT),
    confidence: c.finding.confidence!,
    state,
  });

  function comment(c: Candidate & { at: Anchor }, file: FileDiff): GitlabBody {
    const f = c.finding;
    const { existing_code: existing, improved_code: improved } = f;
    // A redacted suggestion would change the code it replaces.
    const fix =
      existing && improved && redact(improved).text === improved
        ? suggestion(file, { line: c.at.line, start: f.start_line, end: f.end_line, existing, improved })
        : undefined;
    return { text: `**${oneLine(f.issue_header)}**\n\n${safe(f.issue_content)}`, ...(fix && { suggestion: fix }) };
  }

  function summary(r: Review, output: EngineOutput, n: { inline: number; open: number; resolved: number; listed: Candidate[] }): string {
    const zh = r.lang === "zh";
    const list = (title: string, items: string[]) => (items.length ? `${title}\n${items.map((i) => `- ${i}`).join("\n")}` : "");
    const c = output.coverage;
    const partial = findingsDropped(output) || !!c && (c.failed_chunks > 0 || c.files_not_reviewed.length > 0 || c.files_partially_reviewed.length > 0);
    const none = !n.inline && !n.listed.length && !n.open && !partial;
    return [
      zh ? `**代码评审** \`${r.headSha.slice(0, 8)}\`` : `**Code review** of \`${r.headSha.slice(0, 8)}\``,
      none
        ? zh ? "没有发现值得提出的问题。" : "No issues worth raising."
        : zh ? `新增评论 ${n.inline} 条，之前的 ${n.open} 条仍未解决。` : `New comments: ${n.inline}. Earlier ones still open: ${n.open}.`,
      n.resolved ? (zh ? `${n.resolved} 条评论对应的代码已修改，已标为解决。` : `Resolved as fixed: ${n.resolved}.`) : "",
      partial ? (zh ? "本次评审不完整：部分文件或部分意见缺失。" : "This review is incomplete: some files or findings are missing.") : "",
      list(
        zh ? "其他问题（未单独评论）：" : "Also found, not commented on the line:",
        n.listed.slice(0, MAX_LISTED).map((l) => `\`${l.path.replace(/`/g, "")}:${l.finding.start_line}\` ${oneLine(l.finding.issue_header)}: ${oneLine(l.finding.issue_content, 300)}`),
      ),
      list(zh ? "影响范围：" : "Services touched:", r.refs.services.map((s) => `${oneLine(s.name)} (${oneLine(s.team)})`)),
      list(zh ? "相关历史事故：" : "Past incidents:", r.refs.incidents.map((i) => `${oneLine(i.title, 200)}: ${i.url}`)),
      list(zh ? "可能相关的工单：" : "Possibly related tickets:", r.refs.tickets.map((t) => `${t.key} ${oneLine(t.summary, 200)}: ${t.url}`)),
      n.inline || n.open
        ? zh ? "在评论下 @ 我并回复“有用”或“误报”，可以帮助改进评审。" : "To rate a comment, mention me in its thread with `useful` or `false-positive`."
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  /** Why a run posted nothing, told to whoever asked. */
  const tell = (r: Review, job: Job, en: string, zh: string) => async (tx: Tx) => {
    if (r.post && posting && r.discussionId) await say(tx, `review-end:${job.id}`, r, { text: r.lang === "zh" ? zh : en }, { discussionId: r.discussionId });
  };

  type Commit = ((tx: Tx) => Promise<void>) | undefined;

  async function finish(job: Job, r: Review): Promise<Commit> {
    const spec = reviewJobSpecSchema.parse(job.spec);
    const mine = { project: r.project, iid: r.mrIid, jobId: job.id };
    const parsed = engineOutputSchema.safeParse(job.result);
    const output = parsed.success ? parsed.data : undefined;
    const unreadable = !!output && output.status === "ok" && findingsDropped(output) && !output.review?.key_issues_to_review.length;
    if (job.state !== "succeeded" || !output || output.status === "error" || unreadable) {
      counts.failed++;
      const why = unreadable ? "unreadable_findings" : (output?.error?.type ?? (output ? job.state : "no usable result"));
      log.warn({ ...mine, why }, "review failed");
      const reason = oneLine(why, 40);
      return tell(r, job, `The review did not finish (${reason}). It does not block the merge request.`, `评审没有完成（${reason}），不影响合并。`);
    }
    if (output.status === "skipped") return tell(r, job, "There is nothing to review here.", "这次改动没有需要评审的内容。");
    if (output.reviewed_commit !== spec.headSha) {
      counts.discarded++;
      log.warn({ ...mine, reviewed: output.reviewed_commit }, "review discarded: the engine reviewed another commit");
      return undefined;
    }
    const post = r.post && posting && projects.has(r.project.toLowerCase());
    if (!post) {
      const all = fresh(candidates(output, parseDiffs(await api.diffs(r.project, r.mrIid))), []);
      const found = [...all.inline, ...all.listed];
      counts.shadow += found.length;
      log.info({ ...mine, findings: found.length }, "shadow review recorded");
      return async (tx) => {
        for (const c of found) await addFinding(tx, r, stored(c, "shadow"));
      };
    }
    if (!(await db.transaction((tx) => o.mayWrite(tx)))) {
      counts.discarded++;
      log.warn(mine, "review not posted: writes are stopped or frozen");
      return undefined;
    }

    const files = parseDiffs(await api.diffs(r.project, r.mrIid));
    const discussions = new Map<string, GitlabDiscussion>();
    const bot = await api.me();
    const earlier = (await db.transaction((tx) => findings(tx, r.project, r.mrIid))).filter((f) => f.state !== "shadow");
    for await (const page of api.discussions(r.project, r.mrIid)) {
      for (const d of page) {
        const first = d.notes[0];
        if (first?.author.id !== bot.id) continue;
        const f = earlier.find((f) => first.body.includes(marker(`review:${f.id}`)));
        if (f) discussions.set(f.id, d);
      }
    }
    // After the diff and the discussions: the head they are of is still the latest.
    const mr = await api.mergeRequest(r.project, r.mrIid);
    if (mr?.state !== "opened" || mr.sha !== spec.headSha || mr.diff_refs?.head_sha !== spec.headSha) {
      counts.discarded++;
      log.info(mine, "review discarded: the merge request moved on or closed");
      return undefined;
    }
    if (mr.user?.can_merge !== false) {
      counts.discarded++;
      log.error(mine, "review not posted: Moose's account could merge this; protect the branch or lower its role");
      return undefined;
    }

    // A renamed file takes its comments' records along.
    for (const f of files.values()) {
      for (const e of earlier) if (e.path === f.oldPath && f.oldPath !== f.newPath) e.path = f.newPath;
    }
    const all = candidates(output, files);
    const covered = (path: string) => {
      if (findingsDropped(output)) return false;
      const c = output.coverage;
      return !c || (!c.failed_chunks && !c.files_not_reviewed.includes(path) && !c.files_partially_reviewed.includes(path));
    };
    const updates: { id: string; state?: "resolved"; path?: string; line?: number; code?: string }[] = [];
    let open = 0;
    let resolved = 0;
    /** Open comments whose lines are no longer in their file. */
    const edited = new Set<string>();
    const contents = new Map<string, string | undefined>();
    const read = async (path: string) => {
      if (!contents.has(path)) {
        const file = await api.file(r.project, path, spec.headSha);
        contents.set(path, file && Buffer.from(file.content, "base64").toString("utf8"));
      }
      return contents.get(path);
    };
    for (const e of earlier) {
      // One not delivered has no discussion.
      const d = discussions.get(e.id);
      if (e.state !== "posted") continue;
      // A person resolved it: theirs to reopen.
      if (d?.notes[0]?.resolved) {
        updates.push({ id: e.id, state: "resolved", path: e.path });
        continue;
      }
      const content = e.code.trim() ? await read(e.path) : undefined;
      const gone = !!e.code.trim() && (content === undefined || !contains(content, e.code));
      if (gone) edited.add(e.id);
      const again = all.find((c) => sameOpinion(opinion(c), e, gone));
      if (again?.at) updates.push({ id: e.id, path: e.path, line: again.at.line, code: again.at.code });
      if (!d) continue;
      if (again || !gone || !covered(e.path)) {
        open++;
        continue;
      }
      try {
        await api.resolveDiscussion(r.project, r.mrIid, d.id);
        updates.push({ id: e.id, state: "resolved", path: e.path });
        resolved++;
      } catch (err) {
        if (!(err instanceof GitlabError && err.permanent)) throw err;
        log.warn({ ...mine, err: err.message }, "could not resolve a fixed comment");
        open++;
      }
    }

    const { inline, listed } = fresh(all, earlier, edited);
    return async (tx) => {
      for (const u of updates) await setFinding(tx, u.id, u);
      for (const c of inline) {
        const id = await addFinding(tx, r, stored(c, "posted"));
        await say(tx, `review:${id}`, r, comment(c, files.get(c.path)!), { position: position(files.get(c.path)!, c.at.line, mr.diff_refs!) });
      }
      // Overflow and lines outside the diff are listed only: a later review may still comment on them.
      await say(tx, `review-summary:${job.id}`, r, { text: summary(r, output, { inline: inline.length, open, resolved, listed }) }, { upsert: `review-summary:${host}:${r.project}!${r.mrIid}` });
      if (r.discussionId) await tell(r, job, "Done: see the summary comment.", "评审完成，结果见汇总评论。")(tx);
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
          // A later run of this merge request has taken its place otherwise.
          const review = job && (await reviewOfJob(tx, job.id));
          return job && review ? { job, review } : undefined;
        });
        try {
          await complete([e], found && (await finish(found.job, found.review)));
        } catch (err) {
          if (err instanceof GitlabError && err.permanent) throw new PermanentError(err.message, { cause: err });
          throw err;
        }
      }
    },
    // A review that cannot be posted blocks nothing: the log tells an operator.
    async dead(_tx, events, error) {
      counts.failed += events.length;
      log.error({ jobs: events.map((e) => (e.payload as { jobId?: unknown }).jobId), err: error }, "review given up");
    },
  };

  /** Notices new commits: cancels the review they make stale and, when automatic, asks for the next. */
  async function check(project: string, mr: { iid: number; sha: string; draft?: boolean; title: string }): Promise<void> {
    const { review, going } = await db.transaction(async (tx) => {
      const review = await getReview(tx, project, mr.iid);
      return { review, going: await active(tx, review) };
    });
    if (review?.headSha === mr.sha) return;
    if ((cfg.mode === "auto" || cfg.mode === "shadow") && !mr.draft) {
      await enqueue({ project, iid: mr.iid, sha: mr.sha, title: mr.title });
    } else if (going) {
      await db.transaction(async (tx) => {
        const now = await getReview(tx, project, mr.iid);
        if (now?.jobId !== going.id) return;
        await jobs.cancel(tx, going.id);
        await tell(now, going, "New commits arrived, so I cancelled that review. Ask again for the new ones.", "有新的提交，原评审已取消。需要的话请重新发起。")(tx);
      });
    }
  }

  async function watch(now = Date.now()): Promise<void> {
    if (cfg.mode === "off") return;
    for (const project of cfg.projects) {
      try {
        for (const mr of await api.openMergeRequests(project, new Date(now - ACTIVE_LOOKBACK_MS))) {
          if (!mr.sha) continue;
          // One merge request that cannot be read must not hide those after it.
          await check(project, mr).catch((err: unknown) => log.warn({ project, iid: mr.iid, err: (err as Error).message }, "could not check for new commits; the next pass does"));
        }
      } catch (err) {
        log.warn({ project, err: (err as Error).message }, "could not list merge requests; the next pass does");
      }
    }
  }

  return {
    request,
    verdict,
    handler,
    watch,
    startWatching: (): Poller | undefined => (cfg.mode === "off" ? undefined : poll("merge request reviews", cfg.pollSec * 1000, () => watch(), log)),
    /** Prometheus lines for GET /metrics. */
    render: (): string[] => [
      "# HELP neotags_review_findings_total Review findings, by what became of them.",
      "# TYPE neotags_review_findings_total counter",
      `neotags_review_findings_total{outcome="posted"} ${counts.posted}`,
      `neotags_review_findings_total{outcome="resolved"} ${counts.resolved}`,
      `neotags_review_findings_total{outcome="shadow"} ${counts.shadow}`,
      "# HELP neotags_review_verdicts_total People's ratings of review comments.",
      "# TYPE neotags_review_verdicts_total counter",
      `neotags_review_verdicts_total{verdict="useful"} ${counts.useful}`,
      `neotags_review_verdicts_total{verdict="false_positive"} ${counts.false_positive}`,
      "# HELP neotags_review_runs_dropped_total Review runs that failed or whose result was not posted.",
      "# TYPE neotags_review_runs_dropped_total counter",
      `neotags_review_runs_dropped_total{reason="failed"} ${counts.failed}`,
      `neotags_review_runs_dropped_total{reason="not_posted"} ${counts.discarded}`,
    ],
  };
}

export type CodeReview = ReturnType<typeof createReview>;
