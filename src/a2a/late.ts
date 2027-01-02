import type { Logger } from "pino";
import type { SessionWaker } from "../app/extension.js";
import { pgTx } from "../db/index.js";
import { poll, type Poller } from "../db/poll.js";
import { redact } from "../integrations/redact.js";
import { capText, MAX_RAW_CHARS } from "../peers/text.js";
import { uuidv7 } from "../peers/ids.js";
import type { PeerThread } from "../peers/contract.js";
import { flow, inFlow } from "../sessions/cause.js";
import type { Transactor, Tx } from "../store/index.js";
import { A2aError, type A2aState } from "./client.js";
import type { A2aAgent } from "./ask.js";

// Answers that come after the run (docs/design/031 §4): tasks somebody still waits for, asked after by any Pod, whose
// end wakes the thread in the transaction that records it.

const TICK_MS = 5_000;
const CHECK_EVERY_SEC = 15;
/** Longer than one check can take, so that no other Pod checks the same task at once. */
const CLAIM_SEC = 60;
const BATCH = 10;
const KEEP_DAYS = 7;
const MAX_TEXT_CHARS = 16 * 1024;

export interface LateTask {
  id: string;
  agent: string;
  taskId: string;
  thread: PeerThread;
  lang: "en" | "zh";
  /** By the database's clock. */
  overdue: boolean;
  flowId?: string | null;
}

/** Tasks still waited for (migrations/*_a2a_tasks.sql). */
export interface LateTasks {
  /**
   * First looked at after two minutes: the run's own answer, which says that this one follows, comes first. It has
   * agent.finalReserveSec (90 by default) for that.
   */
  add(tx: Tx, t: { agent: string; taskId: string; thread: PeerThread; lang: "en" | "zh"; deadlineAt: Date }): Promise<void>;
  /** Due ones, which no other caller gets for CLAIM_SEC. */
  claim(tx: Tx): Promise<LateTask[]>;
  /** Looks again in CHECK_EVERY_SEC. */
  again(tx: Tx, id: string): Promise<void>;
  /** False if it has ended before. */
  end(tx: Tx, id: string): Promise<boolean>;
  purge(tx: Tx): Promise<void>;
}

export class PgLateTasks implements LateTasks {
  async add(tx: Tx, t: { agent: string; taskId: string; thread: PeerThread; lang: "en" | "zh"; deadlineAt: Date }) {
    await pgTx(tx).query("INSERT INTO a2a_tasks (id, agent, task_id, thread, lang, deadline_at, flow_id, next_check_at) VALUES ($1, $2, $3, $4, $5, $6, $7, now() + interval '2 minutes')", [
      uuidv7(),
      t.agent,
      t.taskId,
      JSON.stringify(t.thread),
      t.lang,
      t.deadlineAt,
      flow.getStore() ?? null,
    ]);
  }

  async claim(tx: Tx) {
    const { rows } = await pgTx(tx).query<LateTask>(
      `UPDATE a2a_tasks SET next_check_at = now() + make_interval(secs => ${CLAIM_SEC})
       WHERE id IN (SELECT id FROM a2a_tasks WHERE ended_at IS NULL AND next_check_at <= now() ORDER BY next_check_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
       RETURNING id, agent, task_id AS "taskId", thread, lang, deadline_at <= now() AS overdue, flow_id AS "flowId"`,
    );
    return rows;
  }

  async again(tx: Tx, id: string) {
    await pgTx(tx).query(`UPDATE a2a_tasks SET next_check_at = now() + make_interval(secs => ${CHECK_EVERY_SEC}) WHERE id = $1`, [id]);
  }

  async end(tx: Tx, id: string) {
    const { rowCount } = await pgTx(tx).query("UPDATE a2a_tasks SET ended_at = now() WHERE id = $1 AND ended_at IS NULL", [id]);
    return rowCount === 1;
  }

  /** Ends what is waited for in these threads, given by their session keys. */
  async drop(tx: Tx, keys: readonly string[]): Promise<void> {
    const threads = keys.filter((k) => k.startsWith("slack:")).map((k) => k.split(":").slice(2).join(":"));
    await pgTx(tx).query("UPDATE a2a_tasks SET ended_at = now() WHERE ended_at IS NULL AND (thread->>'channel') || ':' || (thread->>'threadTs') = ANY($1)", [threads]);
  }

  async purge(tx: Tx) {
    await pgTx(tx).query(`DELETE FROM a2a_tasks WHERE ended_at < now() - interval '${KEEP_DAYS} days'`);
  }
}

/** What a wake carries. The text is the agent's, redacted. */
export type LateAnswer = { agent: string; displayName: string; lang: "en" | "zh"; state: "completed" | "input_required" | "failed" | "timeout"; text: string; files: number };

export interface LateOptions {
  db: Transactor;
  tasks: LateTasks;
  sessions: SessionWaker;
  agents: ReadonlyMap<string, A2aAgent>;
  count: (agent: string, outcome: "late_answered" | "late_failed") => void;
  log: Pick<Logger, "info" | "warn" | "error">;
  /** Aborted when the Pod stops: another one looks again once this one's claim has run out. */
  signal?: AbortSignal;
}

/** One pass over what is due. */
export async function checkLateTasks(o: LateOptions): Promise<void> {
  const due = await o.db.transaction(async (tx) => {
    await o.tasks.purge(tx);
    return o.tasks.claim(tx);
  });
  // Each on its own: what fails for one holds back no other, and is reported once all are done.
  const failed = (await Promise.allSettled(due.map((t) => inFlow(t, () => check(o, t))))).find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}

async function check(o: LateOptions, t: LateTask): Promise<void> {
  const agent = o.agents.get(t.agent);
  let s: A2aState | undefined;
  try {
    s = await agent?.client.get(t.taskId, o.signal);
  } catch (err) {
    if (!(err instanceof A2aError)) throw err;
    if (o.signal?.aborted) return;
    if (err.final) s = { state: "failed", taskId: t.taskId, reason: err.message };
  }
  // Also when this Pod does not know the agent: during a rollout another one may.
  if ((!s || s.state === "working") && !t.overdue) return o.db.transaction((tx) => o.tasks.again(tx, t.id));
  if (!s || s.state === "working") void agent?.client.cancel(t.taskId);

  const about = { agent: t.agent, displayName: agent?.cfg.displayName ?? t.agent, lang: t.lang, files: 0 };
  const said = (text: string) => capText(redact(text.slice(0, MAX_RAW_CHARS)).text, MAX_TEXT_CHARS);
  const answer: LateAnswer =
    s?.state === "completed"
      ? { ...about, state: "completed", text: said(s.text), files: s.files }
      : s?.state === "input_required"
        ? { ...about, state: "input_required", text: said(s.question) }
        : s?.state === "failed"
          ? { ...about, state: "failed", text: capText(said(s.reason), 500) }
          : { ...about, state: "timeout", text: "" };
  const ended = await o.db.transaction(async (tx) => {
    if (!(await o.tasks.end(tx, t.id))) return false;
    await o.sessions.wake(tx, { key: t.id, thread: t.thread, data: { ...answer } });
    return true;
  });
  if (!ended) return;
  const ok = answer.state === "completed" || answer.state === "input_required";
  o.count(t.agent, ok ? "late_answered" : "late_failed");
  o.log.info({ agent: t.agent, state: answer.state }, "a2a late task ended");
}

export function startLateTasks(o: LateOptions, everyMs = TICK_MS): Poller {
  const stopping = new AbortController();
  const poller = poll("a2a late answers", everyMs, () => checkLateTasks({ ...o, signal: stopping.signal }), o.log);
  return {
    stop() {
      stopping.abort();
      return poller.stop();
    },
  };
}
