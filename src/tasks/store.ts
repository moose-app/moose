import type { PgInbox } from "../inbox/pg.js";
import { redact } from "../integrations/redact.js";
import { pgTx } from "../db/index.js";
import { inFlow } from "../sessions/cause.js";
import { PgSessions } from "../sessions/pg.js";
import { mayQuote, type Audience } from "../sessions/visibility.js";
import type { Json, Tx } from "../store/index.js";
import { JobActive, type WorkspaceJobs } from "../store/jobs.js";
import type { Timers } from "../store/timers.js";

// Tasks: what is followed to completion, at most one per session (docs/design/019 §2). Code derives a task's state
// from the records; nobody sets it. Bodies leave only through sessions' history, for an audience.

export const TASK_STATES = ["queued", "running", "waiting_human", "waiting_external", "done", "failed", "cancelled"] as const;
export type TaskState = (typeof TASK_STATES)[number];

export const MAX_TITLE = 200;
export const MAX_NEXT_STEP = 500;
export const MAX_NOTE = 4000;
/** Newest items a timeline returns. */
export const MAX_TIMELINE = 500;
/** What the stream reads again each time: well over its interval and a transaction's time. */
export const CHANGE_WINDOW_MS = 30_000;
/** A runner long-polls for 20 s and heartbeats every 30 s. */
const ONLINE_MS = 90_000;

/** Who reads the API and the Slack list: everyone in the company, so nothing of a narrower audience. */
const VIEWER: Audience = { kind: "org" };

export interface Task {
  id: string;
  title: string;
  state: TaskState;
  owner: string | null;
  team: string | null;
  source: string;
  nextStep: { text: string; by: "person" | "agent" | "code" } | null;
  suggestedNextStep: string | null;
  /** While waiting_external: when Moose checks again. */
  nextCheckAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskFilter {
  id?: string;
  ids?: readonly string[];
  state?: readonly TaskState[];
  owner?: string;
  team?: string;
  source?: string;
  limit?: number;
  offset?: number;
}

export type TimelineItem = { at: string } & (
  | { type: "change"; actor: string; action: string; before: Json; after: Json }
  | { type: "entry"; kind: string; restricted: boolean; body?: Json }
  | { type: "job"; id: string; kind: string; state: string; attempts: number; runner: string | null }
  | { type: "event"; source: string; kind: string; state: string; attempts: number }
  | { type: "reply"; platform: string; state: string; url: string | null; reason?: string }
  | { type: "timer"; state: string; dueAt: string }
);

export type TaskError = "not_found" | "conflict";
export class TaskRefused extends Error {
  constructor(
    public readonly code: TaskError,
    message: string,
  ) {
    super(message);
    this.name = "TaskRefused";
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Stored and shown text: secrets scrubbed, and no NUL or lone surrogate (a cut pair too), which PostgreSQL refuses. */
const clean = (text: string, max: number) =>
  redact(text.replaceAll("\0", ""))
    .text.trim()
    .slice(0, max)
    .replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
/** As clean, on one line: a title or next step is one entry of a list. */
const line = (text: string, max: number) => clean(text.replace(/\s+/g, " "), max);

/** `member(task_id, sid)`: the sessions of each task in `picked`, those merged with its own included. */
const MEMBERS = `up(task_id, sid, parent) AS (
  SELECT p.id, s.id, s.merged_into FROM picked p JOIN sessions s ON s.id = p.session_id
  UNION ALL SELECT up.task_id, s.id, s.merged_into FROM up JOIN sessions s ON s.id = up.parent
), member(task_id, sid) AS (
  SELECT task_id, sid FROM up WHERE parent IS NULL
  UNION ALL SELECT m.task_id, s.id FROM member m JOIN sessions s ON s.merged_into = m.sid
)`;

// A `job_done` event is work waiting only for a code change's job, whose handler publishes its result and retries for
// hours. Other jobs' events are not counted: a review runs in a session of its own, which has no task.
// Agent runs (`runs`) name session keys, not a session. They are read once for all tasks, from their own small indexes:
// the open ones, and those that began or ended in the last day. One open longer lost its Pod.
const STATES = (where: string) => `WITH RECURSIVE picked AS (SELECT * FROM tasks ${where}), ${MEMBERS},
recent_runs AS MATERIALIZED (
  SELECT k.session_id AS sid, bool_or(r.ended_at IS NULL) AS open, max(greatest(r.created_at, r.ended_at)) AS changed_at
  FROM (
    SELECT keys, created_at, ended_at FROM runs WHERE created_at > now() - interval '24 hours'
    UNION SELECT keys, created_at, ended_at FROM runs WHERE ended_at > now() - interval '24 hours'
  ) r JOIN session_keys k ON k.key = ANY(r.keys) GROUP BY k.session_id
), per_session AS (
  SELECT m.task_id,
    EXISTS (SELECT 1 FROM recent_runs r WHERE r.sid = m.sid AND r.open)
      OR EXISTS (SELECT 1 FROM session_leases l WHERE l.session_id = m.sid::text AND l.held AND l.expires_at > clock_timestamp())
      OR EXISTS (SELECT 1 FROM workspace_jobs w WHERE w.session_id = m.sid AND w.state = 'running' AND w.lease_expires_at > now()) AS running,
    EXISTS (SELECT 1 FROM workspace_jobs w WHERE w.session_id = m.sid AND w.state IN ('queued', 'running'))
      OR EXISTS (SELECT 1 FROM inbox_events e WHERE e.session_id = m.sid::text AND e.state IN ('queued', 'claimed')
        AND (e.kind <> 'job_done' OR EXISTS (SELECT 1 FROM code_changes c WHERE c.job_id::text = e.payload->>'jobId')))
      OR EXISTS (SELECT 1 FROM reply_outbox r WHERE r.session_id = m.sid::text AND r.state IN ('pending', 'sending')) AS queued,
    (SELECT min(due_at) FROM timers t WHERE t.session_id = m.sid::text AND t.state = 'pending') AS check_at,
    j.seq AS job_seq, j.state AS job_state, j.changed_at AS job_at,
    (SELECT max(changed_at) FROM inbox_events e WHERE e.session_id = m.sid::text AND e.state = 'dead') AS dead_at,
    (SELECT max(changed_at) FROM inbox_events e WHERE e.session_id = m.sid::text AND e.state = 'done' AND e.kind <> 'job_done') AS done_at,
    greatest(
      (SELECT max(changed_at) FROM workspace_jobs w WHERE w.session_id = m.sid),
      (SELECT max(changed_at) FROM inbox_events e WHERE e.session_id = m.sid::text AND e.state IN ('queued', 'claimed') AND e.kind <> 'job_done'),
      (SELECT max(changed_at) FROM inbox_events e WHERE e.session_id = m.sid::text AND e.state IN ('done', 'dead') AND e.kind <> 'job_done'),
      (SELECT max(changed_at) FROM reply_outbox r WHERE r.session_id = m.sid::text),
      (SELECT max(changed_at) FROM timers t WHERE t.session_id = m.sid::text),
      (SELECT changed_at FROM session_leases l WHERE l.session_id = m.sid::text),
      (SELECT changed_at FROM recent_runs r WHERE r.sid = m.sid)) AS changed_at
  FROM member m
  LEFT JOIN LATERAL (SELECT seq, state, changed_at FROM workspace_jobs w WHERE w.session_id = m.sid ORDER BY seq DESC LIMIT 1) j ON true
), facts AS (
  SELECT task_id, bool_or(running) AS running, bool_or(queued) AS queued, min(check_at) AS check_at,
    (array_agg(job_state ORDER BY job_seq DESC NULLS LAST))[1] AS job_state, max(job_at) AS job_at,
    max(dead_at) AS dead_at, max(done_at) AS done_at, max(changed_at) AS changed_at
  FROM per_session GROUP BY task_id
), derived AS (
  SELECT p.*, f.check_at, greatest(p.updated_at, f.changed_at) AS last_change, CASE
    WHEN p.cancelled_at IS NOT NULL THEN 'cancelled'
    WHEN f.running THEN 'running'
    WHEN f.queued THEN 'queued'
    WHEN f.check_at IS NOT NULL THEN 'waiting_external'
    WHEN f.job_state = 'failed' OR f.dead_at > greatest(f.job_at, f.done_at, '-infinity') THEN 'failed'
    WHEN f.job_state = 'succeeded' THEN 'done'
    ELSE 'waiting_human'
  END AS state
  FROM picked p JOIN facts f ON f.task_id = p.id
)`;

interface Row {
  id: string;
  session_id: string;
  title: string;
  state: TaskState;
  owner: string | null;
  team: string | null;
  source: string;
  next_step: string | null;
  next_step_by: "person" | "agent" | null;
  suggested_next_step: string | null;
  check_at: Date | null;
  created_at: Date;
  updated_at: Date;
  last_change: Date;
}

/** The person's words first; then what code reads from the records; an agent's words where code has nothing better. */
function nextStepOf(r: Row): Task["nextStep"] {
  if (r.state === "done" || r.state === "cancelled") return null;
  if (r.next_step !== null && r.next_step_by === "person") return { text: r.next_step, by: "person" };
  const code = (text: string) => ({ text, by: "code" as const });
  if (r.state === "waiting_external") return code(`Moose checks again at ${r.check_at!.toISOString()}`);
  if (r.next_step !== null) return { text: r.next_step, by: "agent" };
  if (r.state === "queued") return code("Moose picks it up");
  if (r.state === "running") return code("Moose is working on it");
  if (r.state === "failed") return code("A person may retry or cancel it");
  return code(r.owner ? "The owner takes the next step" : "Someone needs to take it");
}

const taskOf = (r: Row): Task => ({
  id: r.id,
  title: r.title,
  state: r.state,
  owner: r.owner,
  team: r.team,
  source: r.source,
  nextStep: nextStepOf(r),
  suggestedNextStep: r.suggested_next_step,
  nextCheckAt: r.state === "waiting_external" ? r.check_at!.toISOString() : null,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.last_change.toISOString(),
});

export interface TaskStoreDeps {
  jobs: Pick<WorkspaceJobs, "enqueue" | "get" | "list" | "cancel">;
  timers: Pick<Timers, "cancel" | "pending">;
  inbox: Pick<PgInbox, "revive">;
  sessions?: PgSessions;
}

export class PgTasks {
  private sessions: PgSessions;

  constructor(private d: TaskStoreDeps) {
    this.sessions = d.sessions ?? new PgSessions();
  }

  /**
   * For this transaction. The recursive queries' estimates, on tables never analyzed or large, make PostgreSQL compile
   * them first, which takes seconds: longer than the statement timeout.
   */
  private async noJit(tx: Tx): Promise<void> {
    await pgTx(tx).query("SET LOCAL jit = off");
  }

  /** The session's task, made if it has none; a cancelled one is reopened. */
  async create(tx: Tx, o: { sessionId: string; title: string; source: string; owner?: string; team?: string; actor: string }): Promise<{ id: string; created: boolean; reopened?: boolean }> {
    const db = pgTx(tx);
    const root = await this.sessions.hold(tx, o.sessionId);
    // Held to the transaction's end: two callers cannot each give the session, or one merged into it, a task.
    await db.query("SELECT pg_advisory_xact_lock(hashtext('tasks'), hashtext($1))", [root]);
    const existing = await this.ofSession(tx, root);
    if (existing) {
      const reopened = await db.query("UPDATE tasks SET cancelled_at = NULL, updated_at = now() WHERE id = $1 AND cancelled_at IS NOT NULL", [existing]);
      if (!reopened.rowCount) return { id: existing, created: false };
      const [now] = await this.list(tx, { id: existing });
      await this.audit(tx, existing, o.actor, "reopen", { state: "cancelled" }, { state: now!.state });
      return { id: existing, created: false, reopened: true };
    }
    const title = line(o.title, MAX_TITLE) || "Untitled task";
    const { rows } = await db.query<{ id: string }>("INSERT INTO tasks (session_id, title, source, owner, team) VALUES ($1, $2, $3, $4, $5) RETURNING id", [
      root,
      title,
      o.source,
      o.owner ?? null,
      o.team ?? null,
    ]);
    const id = rows[0]!.id;
    await this.audit(tx, id, o.actor, "create", null, { title, owner: o.owner ?? null, team: o.team ?? null });
    return { id, created: true };
  }

  /** Waiting for a person first, then the latest changed. */
  async list(tx: Tx, f: TaskFilter = {}): Promise<Task[]> {
    if (f.id !== undefined && !UUID.test(f.id)) return [];
    const values: unknown[] = [];
    const param = (v: unknown) => `$${values.push(v)}`;
    const where = (["id", "owner", "team", "source"] as const).flatMap((k) => (f[k] === undefined ? [] : [`${k} = ${param(f[k])}`]));
    if (f.ids) where.push(`id = ANY(${param(f.ids)}::uuid[])`);
    await this.noJit(tx);
    const states = f.state?.length ? `WHERE state = ANY(${param(f.state)}::text[])` : "";
    const page = f.limit === undefined ? "" : `LIMIT ${param(f.limit)} OFFSET ${param(f.offset ?? 0)}`;
    const { rows } = await pgTx(tx).query<Row>(
      `${STATES(where.length ? `WHERE ${where.join(" AND ")}` : "")}
       SELECT * FROM derived ${states} ORDER BY (state = 'waiting_human') DESC, last_change DESC, id ${page}`,
      values,
    );
    return rows.map(taskOf);
  }

  /**
   * The tasks with a record changed, or a lease run out, within CHANGE_WINDOW_MS: what the stream reads, so that its cost
   * follows the changes, not the number of tasks.
   */
  async changed(tx: Tx): Promise<Task[]> {
    await this.noJit(tx);
    const { rows } = await pgTx(tx).query<{ id: string }>(
      `WITH RECURSIVE cut AS (SELECT clock_timestamp() - $1 * interval '1 millisecond' AS at),
       touched(sid) AS (
         SELECT session_id::text FROM workspace_jobs, cut WHERE changed_at > at OR (state = 'running' AND lease_expires_at BETWEEN at AND now())
         UNION SELECT session_id FROM inbox_events, cut WHERE changed_at > at
         UNION SELECT session_id FROM reply_outbox, cut WHERE changed_at > at
         UNION SELECT session_id FROM timers, cut WHERE changed_at > at
         UNION SELECT session_id FROM session_leases, cut WHERE changed_at > at OR (held AND expires_at BETWEEN at AND clock_timestamp())
         UNION SELECT unnest(ARRAY[from_id, into_id])::text FROM session_merges, cut WHERE merged_at > at OR undone_at > at
         -- now(), whose value the planner knows: it reads the few latest runs by index, not all.
         UNION SELECT k.session_id::text FROM (
           SELECT keys FROM runs WHERE created_at > now() - $1 * interval '1 millisecond' UNION SELECT keys FROM runs WHERE ended_at > now() - $1 * interval '1 millisecond'
         ) r JOIN session_keys k ON k.key = ANY(r.keys)
       ), up(id, parent) AS (
         -- The cast is guarded: other tables also hold session ids that are no UUID.
         SELECT s.id, s.merged_into FROM sessions s
           WHERE s.id IN (SELECT CASE WHEN sid ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN sid::uuid END FROM touched)
         -- OFFSET 0 keeps one index lookup per parent: joined flat, the planner scans all of sessions.
         UNION SELECT s.id, s.merged_into FROM up CROSS JOIN LATERAL (SELECT id, merged_into FROM sessions WHERE id = up.parent OFFSET 0) s
       ), tree(id) AS (
         SELECT id FROM up WHERE parent IS NULL
         UNION SELECT s.id FROM tree t CROSS JOIN LATERAL (SELECT id FROM sessions WHERE merged_into = t.id OFFSET 0) s
       )
       SELECT id FROM tasks WHERE session_id IN (SELECT id FROM tree)
       UNION SELECT t.id FROM tasks t, cut WHERE t.updated_at > cut.at`,
      [CHANGE_WINDOW_MS],
    );
    return rows.length ? this.list(tx, { ids: rows.map((r) => r.id) }) : [];
  }

  async get(tx: Tx, id: string): Promise<(Task & { keys: string[] }) | undefined> {
    const [task] = await this.list(tx, { id });
    if (!task) return undefined;
    const keys: string[] = [];
    for (const sid of await this.members(tx, id)) keys.push(...(await this.sessions.keys(tx, sid)));
    // An O2 panel key names the person who asked and their panel.
    return { ...task, keys: [...new Set(keys.map((k) => (k.startsWith("o2:") ? k.split(":", 2).join(":") : k)))].sort() };
  }

  /** Oldest first, the newest MAX_TIMELINE. Job specs and results, event payloads, replies and timer data stay out. */
  async timeline(tx: Tx, id: string): Promise<TimelineItem[] | undefined> {
    const task = await this.row(tx, id);
    if (!task) return undefined;
    const db = pgTx(tx);
    const members = await this.members(tx, id);
    const items: TimelineItem[] = [];
    const changes = await db.query<{ at: Date; actor: string; action: string; before: Json; after: Json }>(
      "SELECT at, actor, action, before, after FROM task_events WHERE task_id = $1 ORDER BY seq DESC LIMIT $2",
      [id, MAX_TIMELINE],
    );
    for (const c of changes.rows.reverse()) items.push({ type: "change", at: c.at.toISOString(), actor: c.actor, action: c.action, before: c.before, after: c.after });
    for (const e of await this.sessions.outline(tx, task.session_id, VIEWER, MAX_TIMELINE)) {
      // The jobs themselves are listed below.
      if (e.kind === "job") continue;
      items.push({ type: "entry", at: e.at.toISOString(), kind: e.kind, restricted: e.body === undefined, ...(e.body !== undefined && { body: e.body }) });
    }
    for (const sid of members) {
      for (const j of await this.d.jobs.list(tx, sid)) {
        items.push({ type: "job", at: j.createdAt.toISOString(), id: j.id, kind: j.kind, state: j.state, attempts: j.attempts, runner: j.runnerId ?? null });
      }
    }
    const events = await db.query<{ created_at: Date; source: string; kind: string; state: string; attempts: number }>(
      "SELECT created_at, source, kind, state, attempts FROM inbox_events WHERE session_id = ANY($1) AND kind <> 'job_done' ORDER BY seq DESC LIMIT $2",
      [members, MAX_TIMELINE],
    );
    for (const e of events.rows.reverse()) items.push({ type: "event", at: e.created_at.toISOString(), source: e.source, kind: e.kind, state: e.state, attempts: e.attempts });
    const replies = await db.query<{ created_at: Date; platform: string; state: string; url: string | null; reason: string | null }>(
      "SELECT created_at, target->>'kind' AS platform, state, receipt->>'url' AS url, skip AS reason FROM reply_outbox WHERE session_id = ANY($1) ORDER BY seq DESC LIMIT $2",
      [members, MAX_TIMELINE],
    );
    for (const r of replies.rows.reverse())
      items.push({ type: "reply", at: r.created_at.toISOString(), platform: r.platform, state: r.state, url: r.url, ...(r.reason !== null && { reason: r.reason }) });
    // Timers have no creation time: their due time places them.
    const timers = await db.query<{ due_at: Date; state: string }>("SELECT due_at, state FROM timers WHERE session_id = ANY($1) ORDER BY due_at DESC LIMIT $2", [members, MAX_TIMELINE]);
    for (const t of timers.rows.reverse()) items.push({ type: "timer", at: t.due_at.toISOString(), state: t.state, dueAt: t.due_at.toISOString() });
    return items.sort((a, b) => a.at.localeCompare(b.at)).slice(-MAX_TIMELINE);
  }

  /** A person's note and/or next step; `nextStep: null` hands the next step back to code and agents. */
  async note(tx: Tx, id: string, actor: string, o: { note?: string; nextStep?: string | null }): Promise<void> {
    const task = await this.lock(tx, id);
    const note = o.note === undefined ? "" : clean(o.note, MAX_NOTE);
    if (note) await this.audit(tx, id, actor, "note", null, { note });
    if (o.nextStep !== undefined) {
      const next = o.nextStep === null ? null : line(o.nextStep, MAX_NEXT_STEP) || null;
      // What a person writes or clears supersedes the agent's proposal.
      await pgTx(tx).query("UPDATE tasks SET next_step = $2, next_step_by = $3, suggested_next_step = NULL, updated_at = now() WHERE id = $1", [id, next, next && "person"]);
      await this.audit(tx, id, actor, "next_step", { nextStep: task.next_step, by: task.next_step_by }, { nextStep: next, by: next && "person" });
    } else if (note) await this.touch(tx, id);
  }

  /**
   * An agent's next step, read from `source`. Over a person's it is only a suggestion. Refused (false) when not
   * everyone who lists tasks may read `source`.
   */
  async suggestNextStep(tx: Tx, id: string, text: string, source: Audience): Promise<boolean> {
    const next = line(text, MAX_NEXT_STEP);
    if (!next || !mayQuote(source, VIEWER)) return false;
    const task = await this.lock(tx, id);
    const suggestion = task.next_step_by === "person";
    await pgTx(tx).query(
      suggestion ? "UPDATE tasks SET suggested_next_step = $2, updated_at = now() WHERE id = $1" : "UPDATE tasks SET next_step = $2, next_step_by = 'agent', updated_at = now() WHERE id = $1",
      [id, next],
    );
    await this.audit(tx, id, "agent", suggestion ? "suggest" : "next_step", { nextStep: suggestion ? task.suggested_next_step : task.next_step }, { nextStep: next });
    return true;
  }

  /**
   * Cancels the task, its queued and running jobs and its pending timers. A run in progress is not stopped, and queued
   * events and unsent replies stay: a handler of queued events must check that the task is not cancelled before it acts.
   */
  async cancel(tx: Tx, id: string, actor: string): Promise<void> {
    await this.lock(tx, id);
    const [task] = await this.list(tx, { id });
    if (task!.state === "cancelled" || task!.state === "done") throw new TaskRefused("conflict", `the task is ${task!.state}`);
    const jobs: string[] = [];
    const timers: string[] = [];
    for (const sid of await this.members(tx, id)) {
      for (const j of await this.d.jobs.list(tx, sid)) {
        if (j.state !== "queued" && j.state !== "running") continue;
        await this.d.jobs.cancel(tx, j.id);
        jobs.push(j.id);
      }
      for (const t of await this.d.timers.pending(tx, sid)) if (await this.d.timers.cancel(tx, t.id)) timers.push(t.id);
    }
    await pgTx(tx).query("UPDATE tasks SET cancelled_at = now(), updated_at = now() WHERE id = $1", [id]);
    await this.audit(tx, id, actor, "cancel", { state: task!.state }, { state: "cancelled", jobs, timers });
  }

  /** Runs a failed or cancelled task's last job again, or its dead event. Cancelled timers stay cancelled. */
  async retry(tx: Tx, id: string, actor: string): Promise<void> {
    await this.lock(tx, id);
    const [task] = await this.list(tx, { id });
    if (task!.state !== "failed" && task!.state !== "cancelled") throw new TaskRefused("conflict", `only a failed or cancelled task can be retried; this one is ${task!.state}`);
    const members = await this.members(tx, id);
    const { rows } = await pgTx(tx).query<{ id: string; state: string; changed_at: Date }>(
      "SELECT id, state, changed_at FROM workspace_jobs WHERE session_id = ANY($1::uuid[]) ORDER BY seq DESC LIMIT 1",
      [members],
    );
    const last = rows[0];
    // A code change's result belongs to its change (src/code-changes/): run or revived here, it would reach nobody.
    const change = last && (await pgTx(tx).query("SELECT 1 FROM code_changes WHERE job_id = $1", [last.id])).rowCount;
    if (change && (last!.state !== "succeeded" || task!.state === "failed")) {
      throw new TaskRefused("conflict", "a code change cannot be retried here; ask again in its thread or on its merge request");
    }
    // A dead event is the failure to run again only if it is newer than the last job's outcome.
    const event = await this.d.inbox.revive(tx, members, last?.changed_at);
    let again: { job?: string; event?: string } = event ? { event } : {};
    if (!event && last && (last.state === "failed" || last.state === "cancelled")) {
      const job = (await this.d.jobs.get(tx, last.id))!;
      try {
        const added = await inFlow(job, () => this.d.jobs.enqueue(tx, { idempotencyKey: `retry:${job.id}`, sessionId: job.sessionId, kind: job.kind, spec: job.spec }));
        again = { job: added.id };
      } catch (err) {
        if (!(err instanceof JobActive)) throw err;
        throw new TaskRefused("conflict", "the session already has an active job of this kind");
      }
    }
    // A cancelled task with nothing to run again is only reopened.
    if (!again.job && !again.event && task!.state === "failed") throw new TaskRefused("conflict", "there is nothing to run again");
    await pgTx(tx).query("UPDATE tasks SET cancelled_at = NULL, updated_at = now() WHERE id = $1", [id]);
    const [now] = await this.list(tx, { id });
    await this.audit(tx, id, actor, "retry", { state: task!.state }, { state: now!.state, ...again });
  }

  /** Pending timers by due time, with the task each belongs to. */
  async timers(tx: Tx): Promise<{ id: string; dueAt: string; taskId: string | null; title: string | null }[]> {
    await this.noJit(tx);
    const { rows } = await pgTx(tx).query<{ id: string; due_at: Date; task_id: string | null; title: string | null }>(
      // Starts from the timers returned, not from the tasks: each one's session, up to its root, then that root's
      // sessions once. The CASE admits only a uuid in the form `sid::text` gives.
      `WITH RECURSIVE due AS MATERIALIZED (
         SELECT id, session_id, due_at FROM timers WHERE state = 'pending' ORDER BY due_at LIMIT $1
       ), up(sid, id, parent) AS (
         -- As in changed(), OFFSET 0 keeps the sessions joins one index lookup per row.
         SELECT d.session_id, s.id, s.merged_into FROM (SELECT DISTINCT session_id FROM due) d
         CROSS JOIN LATERAL (SELECT id, merged_into FROM sessions
           WHERE id = CASE WHEN d.session_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN d.session_id::uuid END OFFSET 0) s
         UNION ALL SELECT up.sid, s.id, s.merged_into FROM up CROSS JOIN LATERAL (SELECT id, merged_into FROM sessions WHERE id = up.parent OFFSET 0) s
       ), tree(root, id) AS (
         SELECT DISTINCT id, id FROM up WHERE parent IS NULL
         UNION ALL SELECT tree.root, s.id FROM tree CROSS JOIN LATERAL (SELECT id FROM sessions WHERE merged_into = tree.id OFFSET 0) s
       ), task AS (
         SELECT DISTINCT ON (tree.root) tree.root, k.id, k.title FROM tree
         -- OFFSET 0 keeps it one index lookup per session: a join reads every task.
         CROSS JOIN LATERAL (SELECT id, title FROM tasks WHERE session_id = tree.id OFFSET 0) k
         ORDER BY tree.root, k.id
       )
       SELECT d.id, d.due_at, task.id AS task_id, task.title FROM due d
       LEFT JOIN up ON up.sid = d.session_id AND up.parent IS NULL
       LEFT JOIN task ON task.root = up.id
       ORDER BY d.due_at`,
      [MAX_TIMELINE],
    );
    return rows.map((r) => ({ id: r.id, dueAt: r.due_at.toISOString(), taskId: r.task_id, title: r.title }));
  }

  /** The named runners, what they are running, and each kind's queue. */
  async runners(tx: Tx, configured: Readonly<Record<string, { kinds: readonly string[] }>>) {
    const db = pgTx(tx);
    const seen = await db.query<{ name: string; seen_at: Date; online: boolean }>("SELECT name, seen_at, seen_at > now() - $1 * interval '1 millisecond' AS online FROM runner_seen", [ONLINE_MS]);
    const running = await db.query<{ id: string; kind: string; runner_id: string }>("SELECT id, kind, runner_id FROM workspace_jobs WHERE state = 'running' ORDER BY seq");
    const queued = await db.query<{ kind: string; n: number; oldest: Date }>("SELECT kind, count(*)::int AS n, min(created_at) AS oldest FROM workspace_jobs WHERE state = 'queued' GROUP BY kind");
    return {
      runners: Object.entries(configured).map(([name, r]) => {
        const s = seen.rows.find((x) => x.name === name);
        return {
          name,
          kinds: [...r.kinds],
          online: s?.online ?? false,
          lastSeenAt: s?.seen_at.toISOString() ?? null,
          running: running.rows.filter((j) => j.runner_id === name).map((j) => ({ jobId: j.id, kind: j.kind })),
        };
      }),
      queues: (["code", "review", "command"] as const).map((kind) => {
        const q = queued.rows.find((x) => x.kind === kind);
        return { kind, queued: q?.n ?? 0, oldestQueuedAt: q?.oldest.toISOString() ?? null };
      }),
    };
  }

  /** The task of the session standing for `sessionId`. */
  async forSession(tx: Tx, sessionId: string): Promise<string | undefined> {
    return this.ofSession(tx, await this.sessions.current(tx, sessionId));
  }

  /** The task, held against other writes until the transaction ends; undefined for an unknown one. */
  async locked(tx: Tx, id: string): Promise<Task | undefined> {
    if (!(await this.row(tx, id, "FOR UPDATE"))) return undefined;
    return (await this.list(tx, { id }))[0];
  }

  /** An accepted handover's new owner. */
  async handOver(tx: Tx, id: string, o: { owner: string; team: string | null }): Promise<void> {
    await pgTx(tx).query("UPDATE tasks SET owner = $2, team = $3, updated_at = now() WHERE id = $1", [id, o.owner, o.team]);
  }

  /** A step of a handover in the task's timeline, which the whole company reads: no note, no reason. */
  async recordHandover(tx: Tx, id: string, actor: string, after: { [key: string]: Json }, before: Json = null): Promise<void> {
    await this.touch(tx, id);
    await this.audit(tx, id, actor, "handover", before, after);
  }

  /** The task of a session, or of one merged with it. */
  private async ofSession(tx: Tx, root: string): Promise<string | undefined> {
    const { rows } = await pgTx(tx).query<{ id: string }>(
      `WITH RECURSIVE tree AS (SELECT id FROM sessions WHERE id = $1 UNION SELECT s.id FROM sessions s JOIN tree t ON s.merged_into = t.id)
       SELECT id FROM tasks WHERE session_id IN (SELECT id FROM tree) ORDER BY created_at LIMIT 1`,
      [root],
    );
    return rows[0]?.id;
  }

  private async members(tx: Tx, id: string): Promise<string[]> {
    const { rows } = await pgTx(tx).query<{ sid: string }>(`WITH RECURSIVE picked AS (SELECT * FROM tasks WHERE id = $1), ${MEMBERS} SELECT sid FROM member`, [id]);
    return rows.map((r) => r.sid);
  }

  private async row(tx: Tx, id: string, lock = ""): Promise<Omit<Row, "state" | "check_at" | "last_change"> | undefined> {
    if (!UUID.test(id)) return undefined;
    return (await pgTx(tx).query<Row>(`SELECT * FROM tasks WHERE id = $1 ${lock}`, [id])).rows[0];
  }

  /** The task, held against other writes until the transaction ends. */
  private async lock(tx: Tx, id: string) {
    const task = await this.row(tx, id, "FOR UPDATE");
    if (!task) throw new TaskRefused("not_found", "unknown task");
    return task;
  }

  private async touch(tx: Tx, id: string): Promise<void> {
    await pgTx(tx).query("UPDATE tasks SET updated_at = now() WHERE id = $1", [id]);
  }

  private async audit(tx: Tx, task: string, actor: string, action: string, before: Json, after: Json): Promise<void> {
    await pgTx(tx).query("INSERT INTO task_events (task_id, actor, action, before, after) VALUES ($1, $2, $3, $4, $5)", [
      task,
      actor,
      action,
      before && JSON.stringify(before),
      after && JSON.stringify(after),
    ]);
  }
}
