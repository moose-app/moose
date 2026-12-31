import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { pgTx } from "../db/index.js";
import { DatabaseUnavailable } from "../db/tx.js";
import { inboxRun } from "../inbox/context.js";
import { redactJson } from "../integrations/redact.js";
import { answerLang } from "../lang.js";
import type { RunResult } from "../runs/types.js";
import { LeaseLost, type Json, type Transactor, type Tx } from "../store/index.js";
import type { Job, JobKind } from "../store/jobs.js";
import { cause, type Cause } from "./cause.js";
import { PgSessions, PURGE_BATCH, RETENTION_DAYS, TREE, type NewEntry } from "./pg.js";
import type { Places } from "./places.js";
import { RECALL_ENTRIES, recalled, type Recalled } from "./recall.js";
import type { Expiring } from "./retention.js";
import type { Audience } from "./visibility.js";

// The session log (docs/design/033-session-log.md): what happens in a session, written as it happens. Everything is
// redacted here, whoever wrote it. What was asked before a deletion is not written after it, and starts nothing.
//
// Locks: the inbox lease, the sessions, then a job or action, then a run, then entries.

/** A larger entry is left out: its row says so. */
export const MAX_ENTRY_BYTES = 256 * 1024;
/** A run is given up after a day, whatever became of its event. */
export const RUN_HOURS = 24;
const OPEN = "state IN ('queued', 'running', 'waiting')";
/** Between tries of a write that the database did not take: a run has cost far more than the wait. */
const RETRY_MS = [500, 2_000];

/** What was asked has been deleted with its session: it is not to be worked on. */
export class SessionErased extends Error {
  constructor() {
    super("the session's content was deleted after this was asked");
    this.name = "SessionErased";
  }
}

/** For the person whose request it was; in its language. */
export const erasedNotice = (request: string): string =>
  answerLang(request) === "zh"
    ? "这个话题保存的内容在你提问之后被删除了，所以没有处理这条消息。如果仍然需要，请重新发送。"
    : "This thread's stored content was deleted after you asked, so I left this out. Ask again if you still need it.";

export interface RunSpec {
  /** Its name within its event: the same when the event is handled again. */
  name: string;
  work: "chat" | "triage";
  route: string;
  phase?: string;
  /** The person who asked; absent for an alert. */
  askedBy?: string;
  /** The session key its entries go through. */
  key: string;
  /** Where its answer goes (`Places`): who may read its entries. */
  place: string;
  /** Only that it ran and how it ended is written: the answer is for the asker alone, or holds the asker's data. */
  private: boolean;
}

export interface LoggedRun {
  id: string;
  epoch: number;
  spec: RunSpec;
  askedAt: Date;
  visibility: Audience;
}

export interface EraseRequest {
  sessionId: string;
  /** `slack:<user id>`. */
  actor: string;
  /** Whether the actor may read content of this audience. */
  may: (source: Audience) => boolean;
  /** Whether the actor may stop a run of this person's; undefined: an alert started it. */
  mayStop: (askedBy: string | undefined) => boolean;
  /** The command's event, and when it arrived. */
  event: string;
  askedAt?: Date;
}

export interface SessionLogOptions {
  db: Transactor;
  places: Places;
  log: Pick<Logger, "info" | "warn">;
  sessions?: PgSessions;
  /** The session key a job's end is written under; undefined: the job's own session. */
  jobKey?: (job: Pick<Job, "spec">) => string | undefined;
  /** Whose code a job is about (`Places`). */
  jobPlace?: (job: Pick<Job, "spec">) => string | undefined;
  /**
   * The kinds of job whose end something handles, and what wakes it. A job of another kind, whose feature is off, is
   * cancelled: an event that nothing handles would hold back its session.
   */
  jobEnded?: { kinds: readonly JobKind[]; wake: (tx: Tx, job: { id: string; sessionId: string }) => Promise<unknown> };
  /** In the transaction of a deletion, with the session's keys: ends what else would start work for it. */
  onErase?: (tx: Tx, keys: string[]) => Promise<void>;
  retryMs?: readonly number[];
}

type Write = Omit<NewEntry, "sessionId" | "askedAt" | "key"> & { askedAt: Date } & ({ key: string } | { sessionId: string });

export class SessionLog {
  readonly places: Places;
  private sessions: PgSessions;

  constructor(private o: SessionLogOptions) {
    this.places = o.places;
    this.sessions = o.sessions ?? new PgSessions();
  }

  /**
   * Whether work for `c`, else for what is being handled, may still start: not when its session was deleted after it was
   * asked. Holds its sessions, so that a deletion waits for this transaction and then finds what it started.
   */
  async asked(tx: Tx, c: Cause | undefined = cause.getStore()): Promise<boolean> {
    if (!c?.keys.length) return true;
    await this.sessions.holdAll(tx, c.keys);
    return !(await this.sessions.erased(tx, c.keys, new Date(c.at)));
  }

  /**
   * Holds the sessions of these keys. First in a transaction that attaches keys and then writes under one: the sessions of
   * both have to be taken at once, or it deadlocks with a merge of the two or its undo.
   */
  async hold(tx: Tx, keys: readonly string[]): Promise<void> {
    await this.sessions.holdAll(tx, keys);
  }

  /** Now, by the clock that deletions go by; by this Pod's while the database is away. */
  async now(): Promise<string> {
    const at = await this.attempt("clock", async (tx) => (await pgTx(tx).query<{ at: Date }>("SELECT clock_timestamp() AS at")).rows[0]!.at);
    return (at ?? new Date()).toISOString();
  }

  /** `asked` in a transaction of its own; true when the database cannot say. */
  async stillAsked(c: Cause | undefined = cause.getStore()): Promise<boolean> {
    return !c?.keys.length || (await this.attempt("check", (tx) => this.asked(tx, c))) !== false;
  }

  /**
   * What somebody wrote, or an alert's post. `event` is its inbox event, stored in this transaction or before; `askedAt`
   * when that one was made from an earlier one.
   */
  async message(tx: Tx, m: { event: string; key: string; dedupeKey: string; body: { [key: string]: Json }; visibility: Audience; askedAt?: Date }): Promise<void> {
    const askedAt = m.askedAt ?? (await pgTx(tx).query<{ at: Date }>("SELECT created_at AS at FROM inbox_events WHERE id = $1", [m.event])).rows[0]!.at;
    await this.write(tx, { key: m.key, kind: "message", body: m.body, visibility: m.visibility, dedupeKey: m.dedupeKey, askedAt });
  }

  /**
   * Records that a run of what is being handled starts. Undefined, and the run goes on unrecorded, when its thread has no
   * session (it did not come through the inbox) or the database does not take it. SessionErased when it is not to run.
   */
  async start(spec: RunSpec): Promise<LoggedRun | undefined> {
    const c = cause.getStore();
    const keys = [...new Set([spec.key, ...(c?.keys ?? [])])];
    const visibility = await this.places.source(spec.place);
    // Nothing goes on with a run that no event started, so it needs no name to be found by.
    const origin = c?.event ? `${c.event.key}:${spec.name}` : randomUUID();
    const started = await this.attempt("start", async (tx) => {
      const held = await this.sessions.holdAll(tx, keys);
      if (c && (await this.sessions.erased(tx, keys, new Date(c.at)))) return "erased";
      if (!held.has(spec.key)) return undefined;
      // Without a cause it is asked now: by the database's clock, as a deletion is.
      const { rows } = await pgTx(tx).query<{ id: string; epoch: number; askedAt: Date }>(
        `INSERT INTO runs (origin, event_id, keys, work, route, phase, state, asked_by, asked_at) VALUES ($1, $2, $3, $4, $5, $6, 'running', $7, coalesce($8, clock_timestamp()))
         ON CONFLICT (origin) DO UPDATE SET state = 'running', epoch = runs.epoch + 1, event_id = EXCLUDED.event_id, created_at = clock_timestamp(), ended_at = NULL
         RETURNING id, epoch, asked_at AS "askedAt"`,
        [origin, c?.event?.id ?? null, keys, spec.work, spec.route, spec.phase ?? null, spec.askedBy ?? null, c ? new Date(c.at) : null],
      );
      return rows[0]!;
    });
    if (started === "erased") throw new SessionErased();
    return started && { ...started, spec, visibility };
  }

  /** The run was refused before it began: too many of the person's, or the Pod stops. */
  async notStarted(run: LoggedRun | undefined): Promise<void> {
    if (run) await this.attempt("end", (tx) => pgTx(tx).query("DELETE FROM runs WHERE id = $1 AND epoch = $2 AND state = 'running'", [run.id, run.epoch]));
  }

  /** Records how it ended. SessionErased when it was cancelled meanwhile: its answer is not to be posted. */
  async finish(run: LoggedRun | undefined, r: RunResult): Promise<void> {
    if (!run) return;
    const { spec } = run;
    const body = { route: spec.route, ...(spec.phase && { phase: spec.phase }), state: r.state, ...(r.errorType && { errorType: r.errorType }) };
    const ended = await this.attempt("end", async (tx) => {
      const held = await this.sessions.holdAll(tx, [spec.key]);
      const { rowCount } = await pgTx(tx).query("UPDATE runs SET state = $3, ended_at = clock_timestamp() WHERE id = $1 AND epoch = $2 AND state = 'running'", [run.id, run.epoch, r.state]);
      if (!rowCount) {
        // Another Pod's by now, or cancelled with its session's content.
        const { rows } = await pgTx(tx).query<{ state: string }>("SELECT state FROM runs WHERE id = $1 AND epoch > $2", [run.id, run.epoch]);
        return rows[0]?.state === "cancelled" ? "cancelled" : "lost";
      }
      await this.write(tx, {
        key: spec.key, kind: "result", visibility: run.visibility, runId: run.id, dedupeKey: `run:${run.id}:${run.epoch}:1`, askedAt: run.askedAt,
        ...(spec.private ? { body } : { body: { ...body, ...(r.output !== undefined ? { output: r.output as Json } : { answer: r.answer }) }, data: r as unknown as Json }),
      }, held);
      return "ended";
    });
    if (ended === "cancelled") throw new SessionErased();
  }

  /**
   * What the session has beyond the thread of `key`, for a run that answers in `place`: what its other threads and merge
   * requests say and found, its jobs and actions. Oldest first; empty when it cannot be read.
   */
  async recall(key: string, place: string): Promise<Recalled[]> {
    const to = await this.places.destination(place);
    try {
      return await this.o.db.transaction(async (tx) => {
        const sessionId = await this.sessions.find(tx, key);
        return sessionId === undefined ? [] : recalled(await this.sessions.history(tx, sessionId, to, RECALL_ENTRIES), key);
      });
    } catch (err) {
      this.o.log.warn({ err: (err as Error).message }, "session log not read; the run goes on without it");
      return [];
    }
  }

  /** In the transaction that gives an inbox event up. */
  async dead(tx: Tx, event: string): Promise<void> {
    await pgTx(tx).query(`UPDATE runs SET state = 'failed', ended_at = clock_timestamp() WHERE event_id = $1 AND ${OPEN}`, [event]);
  }

  /** Who may read what a job's end says. Ask before its transaction; `places.known` is what a caller that cannot has. */
  async jobAudience(job: Job): Promise<void> {
    const place = this.o.jobPlace?.(job);
    if (place) await this.places.source(place);
  }

  /** Holds the sessions that the ends of these jobs are written to: before the jobs' own rows. */
  async holdJobs(tx: Tx, jobs: readonly Job[]): Promise<void> {
    await this.sessions.holdAll(tx, jobs.flatMap((j) => this.o.jobKey?.(j) ?? []), jobs.map((j) => j.sessionId));
  }

  /** A job that has succeeded, failed or been cancelled, in that transaction. */
  async job(tx: Tx, job: Job): Promise<void> {
    const key = this.o.jobKey?.(job);
    const place = this.o.jobPlace?.(job);
    const found = key !== undefined && (await this.sessions.find(tx, key)) !== undefined;
    const spec = (job.spec ?? {}) as { repo?: Json; project?: Json; iid?: Json };
    const result = (job.result && typeof job.result === "object" ? job.result : {}) as { status?: Json; reason?: Json };
    const text = { repo: spec.repo, project: spec.project, iid: spec.iid, status: result.status, reason: result.reason };
    await this.write(tx, {
      ...(found ? { key: key! } : { sessionId: job.sessionId }),
      kind: "job",
      body: { job: job.id, kind: job.kind, state: job.state, ...(Object.fromEntries(Object.entries(text).filter(([, v]) => typeof v === "string" || typeof v === "number")) as { [key: string]: Json }) },
      visibility: place ? this.places.known(place) : { kind: "place", place: `session:${job.sessionId}` },
      dedupeKey: `job:${job.id}`,
      askedAt: job.createdAt,
    });
  }

  /** A proposal was made: its later steps are written where this one is, for whom this one is. */
  async proposed(tx: Tx, a: ActionStep, at: { key: string; visibility: Audience }): Promise<void> {
    await this.write(tx, { ...this.step(a), key: at.key, visibility: at.visibility });
  }

  /**
   * Holds the sessions of these actions: before their own rows. Returns what writes a step; an action whose proposal is
   * not in the log, or no longer, has none written.
   */
  async holdActions(tx: Tx, ids: readonly string[]): Promise<(a: ActionStep) => Promise<void>> {
    const { rows } = await pgTx(tx).query<{ dedupe_key: string; key: string; visibility: Audience; asked_at: Date }>(
      "SELECT dedupe_key, key, visibility, asked_at FROM session_entries WHERE dedupe_key = ANY($1) AND key IS NOT NULL",
      [ids.map((id) => `action:${id}:proposed`)],
    );
    await this.sessions.holdAll(tx, rows.map((r) => r.key));
    const at = new Map(rows.map((r) => [r.dedupe_key, r]));
    return async (a) => {
      const p = at.get(`action:${a.id}:proposed`);
      if (p) await this.write(tx, { ...this.step(a), key: p.key, visibility: p.visibility, askedAt: p.asked_at });
    };
  }

  private step(a: ActionStep) {
    const { id, event, actor, type, cluster, namespace, name, at } = a;
    return { kind: "action", body: { action: id, event, actor, type, cluster, namespace, name }, dedupeKey: `action:${id}:${event}`, askedAt: at };
  }

  /**
   * Deletes the session's content, with what is open for it: its runs end, and nothing asked before the command starts
   * or is written after this. Refused: `audience`, `job` while one is open, `run` while one goes that is not the
   * actor's to stop.
   */
  async erase(tx: Tx, e: EraseRequest): Promise<{ entries: number } | { refused: string }> {
    const db = pgTx(tx);
    return this.sessions.erase(tx, e.sessionId, e.actor, e.may, {
      event: e.event,
      ...(e.askedAt && { askedAt: e.askedAt }),
      first: async (root, keys) => {
        const { rows } = await db.query<{ asked_by: string | null }>(`SELECT DISTINCT asked_by FROM runs WHERE ${OPEN} AND keys && $1 AND created_at > now() - make_interval(hours => $2)`, [keys, RUN_HOURS]);
        if (!rows.every((r) => e.mayStop(r.asked_by ?? undefined))) return "run";
        if (!(await this.endJobs(tx, root, keys))) return "job";
        // The epoch rises: what they still find is not written.
        await db.query(`UPDATE runs SET state = 'cancelled', epoch = epoch + 1, ended_at = clock_timestamp() WHERE ${OPEN} AND keys && $1`, [keys]);
        await this.o.onErase?.(tx, keys);
        return undefined;
      },
    });
  }

  /**
   * False while a job of the session goes on, or its result is still to be handled: posted, for a review. A review or a
   * question on a merge request runs in a session of its own; `jobKey` names the merge request's. Neither may refuse for
   * good: jobs that no runner has touched for an hour end here as when their runner is lost, which whoever waits for them
   * is told, and a result that nobody takes up counts for a day.
   */
  private async endJobs(tx: Tx, root: string, keys: readonly string[]): Promise<boolean> {
    const { rows } = await pgTx(tx).query<{ id: string; own: boolean; spec: Json }>(
      `${TREE}, going AS (
         SELECT id FROM workspace_jobs WHERE state IN ('queued', 'running')
         UNION SELECT (payload->>'jobId')::uuid FROM inbox_events WHERE kind = 'job_done' AND (state = 'claimed' OR state = 'queued' AND created_at > now() - interval '1 day')
       ) SELECT id, session_id IN (SELECT id FROM tree) AS own, spec - 'context' - 'prompt' AS spec FROM workspace_jobs WHERE id IN (SELECT id FROM going)`,
      [root],
    );
    const mine = rows.filter((j) => j.own || keys.includes(this.o.jobKey?.(j) ?? "")).map((j) => j.id);
    if (!mine.length) return true;
    // All or none: one that a runner takes at this moment is locked, and refuses.
    const idle = await pgTx(tx).query<{ id: string; kind: JobKind; sessionId: string }>(
      `SELECT id, kind, session_id AS "sessionId" FROM workspace_jobs WHERE id = ANY($1)
         AND (state = 'queued' AND changed_at < now() - interval '1 hour' OR state = 'running' AND lease_expires_at < now() - interval '1 hour') FOR UPDATE SKIP LOCKED`,
      [mine],
    );
    if (idle.rows.length < mine.length) return false;
    const { kinds = [], wake } = this.o.jobEnded ?? {};
    await pgTx(tx).query("UPDATE workspace_jobs SET state = CASE WHEN kind = ANY($2) THEN 'failed' ELSE 'cancelled' END, epoch = epoch + 1 WHERE id = ANY($1)", [mine, kinds]);
    for (const job of idle.rows) if (kinds.includes(job.kind)) await wake?.(tx, job);
    return true;
  }

  /** One entry, redacted; none when its session was deleted after it was asked. `held`: its key's session, if the caller holds it. */
  private async write(tx: Tx, e: Write, held?: Map<string, string>): Promise<void> {
    const { data: _data, ...entry } = e;
    const keyed = "key" in entry;
    const at = held ?? (await this.sessions.holdAll(tx, keyed ? [entry.key] : [], keyed ? [] : [entry.sessionId]));
    const sessionId = keyed ? at.get(entry.key) : entry.sessionId;
    // A key taken off its session, as when alerts are regrouped, leaves nowhere to write.
    if (sessionId === undefined) return;
    if (await this.sessions.erased(tx, keyed ? [entry.key] : await this.sessions.keys(tx, sessionId), entry.askedAt)) return;
    const body = e.kind === "message" ? shortened(redactJson(e.body)) : redactJson(e.body);
    const data = e.data === undefined ? undefined : redactJson(e.data);
    const bytes = Buffer.byteLength(JSON.stringify(body)) + (data === undefined ? 0 : Buffer.byteLength(JSON.stringify(data)));
    const fits = bytes <= MAX_ENTRY_BYTES;
    if (!fits) this.o.log.warn({ kind: e.kind, dedupeKey: e.dedupeKey, bytes }, "session log: entry too large; written without its content");
    await this.sessions.insert(tx, { ...entry, sessionId, body: fits ? body : { omitted: "too large", bytes }, ...(fits && data !== undefined && { data }) });
  }

  /**
   * A run's write: under its inbox event's lease, so that a Pod that lost it writes nothing; else in a transaction of
   * its own. Tried again while the database is away. One that still fails is left out: the answer matters more than its
   * record.
   */
  private async attempt<T>(what: string, fn: (tx: Tx) => Promise<T>): Promise<T | undefined> {
    const run = inboxRun.getStore();
    const waits = [...(this.o.retryMs ?? RETRY_MS)];
    for (;;) {
      if (run?.failed !== undefined) throw run.failed;
      try {
        return await (run ? run.write(fn) : this.o.db.transaction(fn));
      } catch (err) {
        if (err instanceof LeaseLost) {
          if (run) run.failed ??= err;
          throw err;
        }
        const wait = err instanceof DatabaseUnavailable ? waits.shift() : undefined;
        if (wait === undefined) {
          this.o.log.warn({ err, what }, "session log: the database did not take this; the run goes on without it");
          return undefined;
        }
        await delay(wait);
      }
    }
  }
}

/** Of each text of a message: a comment may have a million characters, and every reader of the session loads it. */
const MESSAGE_CHARS = 16_000;

/** After redaction: a cut before it could leave half a secret, which no pattern finds. */
const shortened = (body: Json): Json =>
  body && typeof body === "object" && !Array.isArray(body)
    ? Object.fromEntries(Object.entries(body).map(([k, v]) => [k, typeof v === "string" && v.length > MESSAGE_CHARS ? `${v.slice(0, MESSAGE_CHARS)}…` : v]))
    : body;

/** For `startRetention`, also with the log off: ends the runs that nobody goes on with, and deletes old ones that no entry names. */
export const runRecords: Expiring = {
  async purge(tx) {
    await pgTx(tx).query(`UPDATE runs SET state = 'failed', ended_at = clock_timestamp() WHERE ${OPEN} AND created_at <= now() - make_interval(hours => $1)`, [RUN_HOURS]);
    const { rowCount } = await pgTx(tx).query(
      `DELETE FROM runs WHERE id IN (SELECT id FROM runs r WHERE ended_at <= now() - make_interval(days => $1)
         AND NOT EXISTS (SELECT 1 FROM session_entries e WHERE e.run_id = r.id) LIMIT $2)`,
      [RETENTION_DAYS, PURGE_BATCH],
    );
    return rowCount ?? 0;
  },
};

export interface ActionStep {
  id: string;
  /** The audit event. */
  event: string;
  actor: string;
  type: string;
  cluster: string;
  namespace: string;
  name: string;
  /** When it was asked for; later steps have their proposal's. */
  at: Date;
}
