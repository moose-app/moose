import { pgTx } from "../db/index.js";
import { wellFormed } from "../db/json.js";
import { PermanentError, type Handler } from "../inbox/worker.js";
import type { DiffThread } from "../integrations/diff-lines.js";
import { ForgeError } from "../integrations/forge-error.js";
import type { GitlabNote } from "../integrations/gitlab.js";
import { redact } from "../integrations/redact.js";
import { commandJobSpecSchema, GRACE_MS, type CommandJobSpec } from "../job-queue/protocol.js";
import { answerLang, type AnswerLang } from "../lang.js";
import type { GitlabTarget } from "../replies/gitlab.js";
import { inFlow } from "../sessions/cause.js";
import { PURGE_BATCH, RETENTION_DAYS } from "../sessions/pg.js";
import type { Tx } from "../store/index.js";
import { MAX_JOB_ATTEMPTS, type Job } from "../store/jobs.js";
import { safeAnswer, safeName } from "./answer.js";
import type { ReviewOptions } from "./index.js";
import { commandOutputSchema, type CommandOutput } from "./output.js";

// Commands on a merge or pull request that are not a review (docs/design/030): `ask`. A `command` job runs the engine,
// and Moose posts its answer in the thread of the question.

export const MAX_QUESTION = 4000;
/** What the engine reads from its input file, at most. */
const MAX_INPUT_BYTES = 16 * 1024;
export const MAX_PER_USER_HOUR = 10;
export const MAX_QUEUED = 20;
export const RUNNER_WAIT_MS = 15 * 60_000;
const MAX_FILES = 10;
const BACKOFF_MS = [10_000, 60_000, 300_000, 900_000, 1_800_000, 3_600_000];

export interface AskRequest {
  project: string;
  iid: number;
  note: GitlabNote;
  discussion: { id: string };
  /** Of a comment in a thread on a diff line. */
  thread?: DiffThread | undefined;
  /** Nothing follows the mention and `ask`. */
  bare: boolean;
}

/** What review knows of a project's host. */
export interface Hosting {
  onGithub(project: string): boolean;
  hostOf(project: string): string;
  mrKey(project: string, iid: number): string;
  hosted(spec: Pick<CommandJobSpec, "provider" | "project">): boolean;
  wording(project: string, text: string): string;
  find(project: string): string | undefined;
}

type Text = [en: string, zh: string];
type Outcome = "posted" | "refused" | "failed" | "not_posted";

export function createCommands(o: ReviewOptions, h: Hosting) {
  const { cfg, api, db, jobs, log } = o;
  const counts: Record<Outcome, number> = { posted: 0, refused: 0, failed: 0, not_posted: 0 };
  /** Whether `ask` is on for the project. */
  const asks = (project: string) => cfg.commands.includes("ask") && (cfg.mode === "manual" || cfg.mode === "auto") && h.find(project) !== undefined;

  /** In the thread of the question. `key`: one reply per job and reason. */
  const say = (tx: Tx, key: string, sessionId: string, spec: CommandJobSpec, text: string) => {
    const github = spec.provider === "github";
    const target: GitlabTarget = {
      kind: github ? "github" : "gitlab",
      project: spec.project,
      iid: spec.iid,
      channel: `${spec.project}${github ? "#" : "!"}${spec.iid}`,
      discussionId: spec.reply.discussionId,
      detached: true,
    };
    return o.outbox.add(tx, { idempotencyKey: key, sessionId, target, body: { text, bareFences: true } });
  };

  const notice = (tx: Tx, job: Job, spec: CommandJobSpec, [en, zh]: Text) => say(tx, `command-end:${job.id}`, job.sessionId, spec, h.wording(spec.project, spec.lang === "zh" ? zh : en));

  const session = async (tx: Tx, project: string, iid: number) => (await o.sessions.resolve(tx, `${h.mrKey(project, iid)}:ask`)).sessionId;

  async function limit(tx: Tx, sessionId: string, user: number, github: boolean): Promise<Text | undefined> {
    const sql = pgTx(tx);
    // Held to the end of the transaction, so that replicas count and enqueue one at a time.
    await sql.query("SELECT pg_advisory_xact_lock(hashtext('moose:command-limits'))");
    if ((await jobs.list(tx, sessionId)).some((j) => j.state === "queued" || j.state === "running")) {
      return ["A question on this merge request is already being answered. Ask again after it.", "这个 MR 上已有一个问题正在回答，请等它结束后再问。"];
    }
    const { rows } = await sql.query<{ mine: number; queued: number }>(
      `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour' AND spec->'reply'->>'user' = $1 AND coalesce(spec->>'provider', 'gitlab') = $2)::int AS mine,
         count(*) FILTER (WHERE state = 'queued')::int AS queued
       FROM workspace_jobs WHERE kind = 'command'`,
      [String(user), github ? "github" : "gitlab"],
    );
    if (rows[0]!.mine >= MAX_PER_USER_HOUR)
      return [`You have asked ${MAX_PER_USER_HOUR} questions in the last hour, the most I take. Ask again later.`, `你在过去一小时内已经提了 ${MAX_PER_USER_HOUR} 个问题，达到上限，请稍后再问。`];
    if (rows[0]!.queued >= MAX_QUEUED) return ["Too many questions are waiting. Ask again later.", "排队的问题太多，请稍后再问。"];
    return undefined;
  }

  /** `@bot ask`; undefined where it is off, so that the entry answers as without it. Returns the reply. */
  async function request(c: AskRequest): Promise<string | undefined> {
    const project = h.find(c.project);
    if (!project || !asks(project)) return undefined;
    const lang: AnswerLang = answerLang(c.note.body);
    const tr = ([en, zh]: Text) => h.wording(project, lang === "zh" ? zh : en);
    const accepted = tr(["I will answer here.", "收到，回答稍后发在这里。"]);
    const refuse = (text: Text) => {
      counts.refused++;
      log.info({ project, iid: c.iid, noteId: c.note.id, why: text[0] }, "ask refused");
      return tr(text);
    };
    const key = `ask:${h.hostOf(project)}:${project}!${c.iid}:note:${c.note.id}`;
    const seen = async (tx: Tx, sessionId: string) => (await jobs.list(tx, sessionId)).some((j) => j.idempotencyKey === key);
    // A retried event: its job is there, whatever the limits and gates say now.
    if (await db.transaction(async (tx) => seen(tx, await session(tx, project, c.iid)))) return accepted;

    if (c.bare) return refuse(["Write your question after `ask`.", "请在 `ask` 后面写上问题。"]);
    const tooLong: Text = [`The question is over ${MAX_QUESTION.toLocaleString("en-US")} characters. Shorten it and ask again.`, `问题超过 ${MAX_QUESTION} 个字符，请缩短后再问。`];
    if (c.note.body.length > MAX_QUESTION) return refuse(tooLong);
    const mr = await api.mergeRequest(project, c.iid);
    if (mr?.state !== "opened" || !mr.sha) return refuse(["This merge request is merged or closed.", "这个 MR 已经合并或关闭。"]);
    if (c.thread && (c.thread.sha !== mr.sha || !c.thread.lines)) {
      return refuse(["Those lines are from an earlier commit. Ask on the current diff, or in an ordinary comment.", "这些行属于较早的提交。请在当前 diff 上提问，或发一条普通评论。"]);
    }
    const question = wellFormed(redact(c.note.body.replaceAll("\0", "")).text);
    const lines = c.thread?.lines;
    if (question.length > 2 * MAX_QUESTION || Buffer.byteLength(JSON.stringify({ question, lines })) > MAX_INPUT_BYTES) return refuse(tooLong);
    const spec = commandJobSpecSchema.parse({
      ...(h.onGithub(project) && { provider: "github" }),
      project,
      iid: c.iid,
      headSha: mr.sha,
      command: "ask",
      question,
      ...(lines && { lines }),
      lang,
      reply: { discussionId: c.discussion.id, user: c.note.author.id },
    });
    return db.transaction(async (tx) => {
      const sessionId = await session(tx, project, c.iid);
      if (await seen(tx, sessionId)) return accepted;
      if (!(await o.mayWrite(tx))) return refuse(["Writes are stopped or frozen, so I am not taking questions. Ask again afterwards.", "当前写操作已停止或冻结，暂不接受提问。解除后请再问。"]);
      const limited = await limit(tx, sessionId, c.note.author.id, h.onGithub(project));
      if (limited) return refuse(limited);
      const job = await jobs.enqueue(tx, { idempotencyKey: key, sessionId, kind: "command", spec });
      log.info({ project, iid: c.iid, jobId: job.id, command: "ask" }, "command queued");
      return accepted;
    });
  }

  /** An error type or skip reason, safe to quote. */
  const reason = (type: string) => redact(type.replace(/[^\w ]+/g, " ")).text.slice(0, 40);

  /** Why the run has no answer, for the asker; undefined when it has one. */
  function failure(job: Job, spec: CommandJobSpec, output: CommandOutput | undefined): { why: string; text: Text } | undefined {
    const failed = (why: string): { why: string; text: Text } => ({
      why,
      text: [`I could not answer: the run did not finish (${why}). Ask again.`, `没能回答：本次运行没有完成（${why}），请重新提问。`],
    });
    const moved: Text = ["New commits arrived before the question was read, so there is no answer. Ask again.", "问题被读取之前有了新的提交，没有给出回答，请重新提问。"];
    if (output?.error?.type === "commit_mismatch") return { why: "commit_mismatch", text: moved };
    if (job.state !== "succeeded" || !output || output.status === "error") return failed(reason(output?.error?.type ?? (output ? job.state : "no usable result")));
    if (output.status === "skipped") {
      if (output.skip_reason === "lines_not_in_diff") return { why: "lines_not_in_diff", text: ["Those lines are not in the diff, so there is no answer.", "这些行不在 diff 中，无法回答。"] };
      const why = reason(output.skip_reason ?? "skipped");
      return { why, text: [`There is nothing to answer from in this change (${why}).`, `这次改动中没有可以用来回答的内容（${why}）。`] };
    }
    if (output.reviewed_commit !== spec.headSha) return { why: "commit_mismatch", text: moved };
    // An older engine reviews instead.
    if (output.command !== "ask" || !output.answer?.trim()) return failed("no answer");
    return undefined;
  }
  function comment(spec: CommandJobSpec, output: CommandOutput, answer: { text: string; cut: boolean }): string {
    const zh = spec.lang === "zh";
    const sha = spec.headSha.slice(0, 8);
    const files = [...new Set([...(output.coverage?.files_not_reviewed ?? []), ...(output.coverage?.files_partially_reviewed ?? [])])];
    return [
      zh ? `**回答**（提交 \`${sha}\`）` : `**Answer** about \`${sha}\``,
      answer.text,
      answer.cut && (zh ? "（回答过长，已截断。）" : "(The answer is too long and was cut here.)"),
      output.exploration &&
        output.exploration.outcome !== "ok" &&
        (zh ? "（本回答仅基于本次改动，没有用到仓库中的其他代码。）" : "(Answered from the change alone: no other code of the repository was used.)"),
      files.length && [zh ? `以下文件没有完整读取（共 ${files.length} 个）：` : `Files not read in full: ${files.length}.`, ...files.slice(0, MAX_FILES).map((f) => `- ${safeName(f)}`)].join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  /** The result of a project or host that is no longer configured: nothing of it is read or posted. */
  async function drop(tx: Tx, job: Job, spec: CommandJobSpec) {
    const github = spec.provider === "github";
    const target: GitlabTarget = { kind: github ? "github" : "gitlab", project: spec.project, iid: spec.iid, channel: `${spec.project}${github ? "#" : "!"}${spec.iid}` };
    await o.outbox.add(tx, { idempotencyKey: `command-skip:${job.id}`, sessionId: job.sessionId, target, body: {}, skip: "the repository is no longer configured" });
    counts.not_posted++;
    log.warn({ project: spec.project, iid: spec.iid, jobId: job.id }, "answer not posted: its repository is no longer configured");
  }

  async function finish(job: Job, spec: CommandJobSpec): Promise<(tx: Tx) => Promise<void>> {
    const parsed = commandOutputSchema.safeParse(job.result);
    const output = parsed.success ? parsed.data : undefined;
    const run = { command: spec.command, project: spec.project, iid: spec.iid, jobId: job.id, costUsd: output?.cost?.usd ?? undefined, durationSec: output?.duration_sec ?? undefined };
    const end = (outcome: "failed" | "not_posted", why: string, text: Text) => async (tx: Tx) => {
      await notice(tx, job, spec, text);
      counts[outcome]++;
      log.warn({ ...run, why }, "no answer posted");
    };
    const bad = failure(job, spec, output);
    if (bad) return end("failed", bad.why, bad.text);
    const answer = safeAnswer(output!.answer!);
    if (!answer.text) return end("failed", "no answer", ["I could not answer: the run gave no answer. Ask again.", "没能回答：本次运行没有给出回答，请重新提问。"]);
    if (!asks(spec.project))
      return end("not_posted", "ask is off", ["The configuration changed and questions are no longer answered here, so I posted no answer.", "配置已变更，这里不再回答问题，回答没有发布。"]);
    const mr = await api.mergeRequest(spec.project, spec.iid);
    if (mr?.user?.can_merge !== false) {
      return end("not_posted", "Moose's account could merge", [
        "I did not post the answer: my GitLab account could merge this merge request, which it must not. An operator has to change that.",
        "回答没有发布：我的 GitLab 账号能合并这个 MR，这是不允许的。需要运维调整权限。",
      ]);
    }
    const text = comment(spec, output!, answer);
    return async (tx) => {
      if (!(await o.mayWrite(tx)))
        return end("not_posted", "writes are stopped or frozen", [
          "Writes are stopped or frozen, so I posted no answer. Ask again afterwards.",
          "当前写操作已停止或冻结，回答没有发布。解除后请重新提问。",
        ])(tx);
      await say(tx, `command:${job.id}`, job.sessionId, spec, text);
      counts.posted++;
      log.info(run, "answer posted");
    };
  }

  const jobOf = async (tx: Tx, payload: unknown) => {
    const job = await jobs.get(tx, String((payload as { jobId?: unknown }).jobId));
    const spec = commandJobSpecSchema.safeParse(job?.spec);
    return job && spec.success ? { job, spec: spec.data } : undefined;
  };

  /** `job_done` of command jobs. */
  const handler: Handler = {
    backoffMs: BACKOFF_MS,
    async run({ events, signal, complete }) {
      for (const e of events) {
        if (signal.aborted) return;
        const found = await db.transaction((tx) => jobOf(tx, e.payload));
        if (!found) throw new PermanentError("a command job whose spec cannot be read");
        try {
          await complete([e], h.hosted(found.spec) ? await finish(found.job, found.spec) : (tx) => drop(tx, found.job, found.spec));
        } catch (err) {
          if (err instanceof ForgeError && err.permanent) throw new PermanentError(err.message, { cause: err });
          throw err;
        }
      }
    },
    async dead(tx, events, error) {
      log.error({ jobs: events.map((e) => (e.payload as { jobId?: unknown }).jobId), err: error }, "answer given up");
      for (const e of events) {
        const found = await jobOf(tx, e.payload);
        if (!found) continue;
        if (!h.hosted(found.spec)) {
          await drop(tx, found.job, found.spec);
          continue;
        }
        counts.failed++;
        await notice(tx, found.job, found.spec, ["I could not post an answer to your question. Ask again.", "没能发布对你问题的回答，请重新提问。"]);
      }
    },
  };

  /** When `expire` last got through, and since when it has without a gap. */
  let lastPass = 0;
  let steadySince = 0;

  /** Cancels the jobs no runner has taken, or taken up again after losing one, and tells who asked. */
  async function expire(now = Date.now()): Promise<void> {
    // After a start or an outage a runner gets the queue's grace to come back before its job is taken.
    if (now - lastPass > GRACE_MS) steadySince = now;
    const settled = now - steadySince >= GRACE_MS;
    /** Cancels one; false when there is none. */
    const cancelOne = () =>
      db.transaction(async (tx) => {
        const { rows } = await pgTx(tx).query<{ id: string }>(
          `SELECT id FROM workspace_jobs
         WHERE kind = 'command' AND (state = 'queued' AND created_at < $1 OR $3 AND state = 'running' AND attempts < $2 AND lease_expires_at < $1)
         ORDER BY seq LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [new Date(now - RUNNER_WAIT_MS), MAX_JOB_ATTEMPTS, settled],
        );
        if (!rows[0]) return false;
        const { id } = rows[0];
        const found = await jobOf(tx, { jobId: id });
        await jobs.cancel(tx, id);
        if (!found || !h.hosted(found.spec)) return true;
        const text: Text = (await o.mayWrite(tx))
          ? ["No runner took your question within 15 minutes, so I cancelled it. Ask again later.", "15 分钟内没有执行器接手这个问题，已取消，请稍后再问。"]
          : ["Writes are stopped or frozen, so your question did not run and I cancelled it. Ask again afterwards.", "当前写操作已停止或冻结，问题没有执行，已取消。解除后请重新提问。"];
        await inFlow(found.job, async () => {
          await notice(tx, found.job, found.spec, text);
          log.warn({ jobId: id }, "command cancelled: no runner took it");
        });
        counts.failed++;
        return true;
      });
    // One in a transaction: cancelling locks the sessions that hear of it, and those of several could deadlock with a merge.
    for (let left = MAX_QUEUED; left > 0 && (await cancelOne()); left--);
    lastPass = now;
  }

  return {
    asks,
    request,
    handler,
    expire,
    render: (): string[] => [
      "# HELP moose_commands_total Commands on merge and pull requests, by what became of them.",
      "# TYPE moose_commands_total counter",
      ...Object.entries(counts).map(([outcome, n]) => `moose_commands_total{command="ask",outcome="${outcome}"} ${n}`),
    ],
  };
}

/**
 * Deletes ended command jobs, which hold questions and answers, as old as session content may get, and blanks the
 * answer kept with its reply.
 */
export const commandRecords = {
  async purge(tx: Tx): Promise<number> {
    const { rows } = await pgTx(tx).query<{ n: number }>(
      `WITH gone AS (
         DELETE FROM workspace_jobs WHERE id IN (
           SELECT id FROM workspace_jobs
           WHERE kind = 'command' AND state IN ('succeeded', 'failed', 'cancelled') AND changed_at < now() - make_interval(days => $1)
           LIMIT $2)
         RETURNING id
       ), blanked AS (
         UPDATE reply_outbox SET body = '{}'
         WHERE idempotency_key IN (SELECT 'command:' || id FROM gone) AND state NOT IN ('pending', 'sending')
       )
       SELECT count(*)::int AS n FROM gone`,
      [RETENTION_DAYS, PURGE_BATCH],
    );
    return rows[0]!.n;
  },
};
