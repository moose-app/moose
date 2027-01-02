import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { pgTx } from "../db/index.js";
import { DatabaseUnavailable } from "../db/tx.js";
import { inboxRun, Interrupted } from "../inbox/context.js";
import { redactJson } from "../integrations/redact.js";
import { answerLang } from "../lang.js";
import type { Transcript } from "../runs/journal.js";
import { notedIn, READS_PI, takesOutput } from "../runs/resume.js";
import type { RunResult } from "../runs/types.js";
import { LeaseLost, type Json, type Transactor, type Tx } from "../store/index.js";
import type { Job, JobKind } from "../store/jobs.js";
import { giveBack, settleEnded, type Adding } from "./adding.js";
import { cause, flow, Waiting, Withdrawn, type Cause } from "./cause.js";
import { forgetReplay, MAX_ENTRY_BYTES, SessionJournal, transcriptOf } from "./journal.js";
import { countResumed } from "./metrics.js";
import type { StoreEnd } from "./run.js";
import { PgSessions, PURGE_BATCH, RETENTION_DAYS, TREE, type NewEntry } from "./pg.js";
import type { Places } from "./places.js";
import { RECALL_ENTRIES, recalled, type Recalled } from "./recall.js";
import { Sealer } from "./seal.js";
import type { Expiring } from "./retention.js";
import type { Audience } from "./visibility.js";
import { cancelTimers, givenUp, goOnLater, RUN_HOURS, stillOpen, storeWoken, woke, type WaitingFor } from "./waiting.js";

// The session log (docs/design/033-session-log.md): what happens in a session, written as it happens. Everything is
// redacted here, whoever wrote it. What was asked before a deletion is not written after it, and starts nothing.
//
// Locks: the inbox lease, the sessions, then a job or action, then a run, then the events of messages added to it, then
// entries.

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OPEN = "state IN ('queued', 'running', 'waiting')";
/** A message of the run counts still: none does after a deletion, or once it has begun again. */
const STORED = "EXISTS (SELECT 1 FROM session_entries e WHERE e.run_id = runs.id AND e.kind = 'model' AND e.seq > runs.from_seq)";
const ENDED: readonly string[] = ["done", "budget_exhausted", "failed"];
/** Has a run start again: what is stored of it no longer counts. */
const AGAIN = "prompt = NULL, versions = '{}', active_ms = 0, resumes = 0, from_seq = coalesce((SELECT max(seq) FROM session_entries WHERE run_id = runs.id), 0)";
/**
 * Ends the open runs that `where` names, and forgets the exact copies of their messages, in whichever session they are.
 * `more` is set as well. Returns them: what becomes of the messages they were given is the caller's to say.
 */
async function close(tx: Tx, state: "failed" | "cancelled", where: string, values: unknown[], more = ""): Promise<string[]> {
  const db = pgTx(tx);
  const { rows } = await db.query<{ id: string; waiting: WaitingFor | null }>(
    `UPDATE runs SET state = '${state}', ${more}ended_at = clock_timestamp() WHERE ${OPEN} AND ${where} RETURNING id, waiting_for AS waiting`,
    values,
  );
  const closed = rows.map((r) => r.id);
  // A statement of its own: the first may have waited for a run that was storing a message, and does not see that.
  if (closed.length) await forgetReplay(tx, closed);
  await cancelTimers(tx, rows);
  return closed;
}
/** How often a run under way looks whether it was cancelled. */
const WATCH_MS = 10_000;
/** Between tries of a write that the database did not take: a run has cost far more than the wait. */
const RETRY_MS = [500, 2_000];
/** After those, of a run that waits for the database as long as it may. */
const PATIENT_MS = 2_000;
/** SQLSTATEs another try mends, besides an outage: serialization failure and deadlock. */
const PASSING = new Set(["40001", "40P01"]);
const passes = (err: unknown) => err instanceof DatabaseUnavailable || PASSING.has((err as { code?: string }).code ?? "");

/** For the person whose request it was; in its language. */
export const erasedNotice = (request: string): string =>
  answerLang(request) === "zh"
    ? "这个话题保存的内容在你提问之后被删除了，所以没有处理这条消息。如果仍然需要，请重新发送。"
    : "This thread's stored content was deleted after you asked, so I left this out. Ask again if you still need it.";

/** In place of what was asked; in its language. */
export const withdrawnNotice = (why: Withdrawn["why"], request: string): string => (why === "erased" ? erasedNotice(request) : answerLang(request) === "zh" ? "已按要求停止。" : "Stopped, as asked.");

export interface RunSpec {
  /** Its name within its event: the same when the event is handled again. */
  name: string;
  work: "chat" | "triage";
  route: string;
  phase?: string;
  /** The person who asked; absent for an alert, empty when that is not known. */
  askedBy?: string;
  /** The session key its entries go through. */
  key: string;
  /** Where its answer goes (`Places`): who may read its entries. */
  place: string;
  /**
   * For a run that has waited: it goes on with what it was sent then, or not at all. A new one may be sent other
   * things.
   */
  goesOn?: boolean;
  /** Only that it ran and how it ended is written: the answer is for the asker alone, or holds the asker's data. */
  private: boolean;
  /**
   * What the caller has to know of the run's input once it has ended, such as which alerts it was told of. A run that
   * goes on was sent what it was given then, whatever is so now. Keys and counts, no content: like `keys`, it stays after a
   * deletion.
   */
  given?: Json;
  /** What its answer has to look like. A run that was told otherwise starts again. */
  outputSchema?: Record<string, unknown>;
  /** What is said in its thread meanwhile is given to it, as long as it can go on from the log. */
  adding?: Adding;
  /** What those who read the session get of its result, if that is less than all of it; undefined: only how it ended. */
  told?: (r: RunResult) => Pick<RunResult, "answer" | "output"> | undefined;
}

export interface LoggedRun {
  id: string;
  epoch: number;
  spec: RunSpec;
  askedAt: Date;
  visibility: Audience;
  /** Where the run stores its messages, and what it goes on from; absent with `runs: off`, and for a private run. */
  journal?: SessionJournal;
  /** Another Pod can go on with it. */
  resumable: boolean;
  /** It had ended already when its event was handled again: what it said, and what its caller had kept of its calls. */
  ended?: { result: RunResult; saved: Json[] };
  /** `RunSpec.given` as of when it began. */
  given?: Json;
}

/** The run that the request being handled has already. */
export interface Going {
  /** None: its run was woken, and nothing is known of it any more, as with the log switched off since. */
  route?: string;
  /** It has waited: its request is not for another route. */
  waited: boolean;
  /** As `RunSpec.goesOn`; not when a deletion has it start again. */
  goesOn: boolean;
}

/** `sessionLog.runs`. */
export type RunsMode = "off" | "record" | "resume";

interface RunRow {
  id: string;
  epoch: number;
  askedAt: Date;
  state: string;
  route: string;
  resumable: boolean;
  /** Its prompt is stored. */
  begun: boolean;
  stored: boolean;
  pi: string | null;
  given: Json | null;
  event: string | null;
  createdAt: Date;
  waiting: WaitingFor | null;
}

type Started = Pick<LoggedRun, "id" | "epoch" | "askedAt" | "ended" | "given"> & Pick<RunRow, "createdAt"> & { before?: Transcript; again?: boolean; waited?: { without: string[] } };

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

export interface CancelRequest {
  /** The session key of the thread it was typed in. */
  key: string;
  user: string;
  /** May stop anyone's, in every thread of the session. */
  admin: boolean;
  /** The command's event. */
  event: string;
  /** Who may read the thread. */
  visibility: Audience;
  /** Only this run, with all that is done for what it was asked for. */
  run?: string;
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
   * cancelled: nothing would handle its end, and its event would stay queued for good.
   */
  jobEnded?: { kinds: readonly JobKind[]; wake: (tx: Tx, job: { id: string; sessionId: string; flowId: string | null }) => Promise<unknown> };
  /** In the transaction of a deletion, with the session's keys: ends what else would start work for it. */
  onErase?: (tx: Tx, keys: string[]) => Promise<void>;
  /** Default: off. */
  runs?: RunsMode;
  /** Encrypts runs' exact messages; `runs` needs it. */
  key?: string | undefined;
  /** Default: WATCH_MS. */
  watchMs?: number;
  retryMs?: readonly number[];
}

/** The session keys that an inbox event was asked under, and by whom (`Cause.by`). */
type Whose = { keys: string[]; by?: string | null };

type Write = Omit<NewEntry, "sessionId" | "askedAt" | "key"> & { askedAt: Date } & ({ key: string } | { sessionId: string });

export class SessionLog {
  readonly places: Places;
  private sessions: PgSessions;
  /** Set unless `runs` is off. */
  private sealer: Sealer | undefined;

  constructor(private o: SessionLogOptions) {
    if (this.runs !== "off") {
      if (!o.key) throw new Error("the session log stores no run's messages without a key");
      this.sealer = new Sealer(o.key);
    }
    this.places = o.places;
    this.sessions = o.sessions ?? new PgSessions();
  }

  /**
   * Whether work for `c`, else for what is being handled, may still start: not when its session was deleted after it was
   * asked. Holds its sessions, so that a deletion waits for this transaction and then finds what it started.
   */
  async asked(tx: Tx, c: Cause | undefined = cause.getStore()): Promise<boolean> {
    return !(await this.withdrawn(tx, c));
  }

  /** `asked`, with the reason when it may not: a person may also have stopped the flow being handled. */
  async withdrawn(tx: Tx, c: Cause | undefined = cause.getStore()): Promise<Withdrawn["why"] | undefined> {
    if (!c?.keys.length) return undefined;
    await this.sessions.holdAll(tx, c.keys);
    return this.why(tx, c.keys, c);
  }

  /** While holding the sessions of `keys`. */
  private async why(tx: Tx, keys: readonly string[], c: Cause): Promise<Withdrawn["why"] | undefined> {
    const askedAt = new Date(c.at);
    if (await this.sessions.erased(tx, keys, askedAt)) return "erased";
    const id = c.own ? undefined : flow.getStore();
    return id && (await this.sessions.stopped(tx, id, askedAt)) ? "cancelled" : undefined;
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

  /** `withdrawn` in a transaction of its own; undefined when the database cannot say. */
  async noLongerAsked(c: Cause | undefined = cause.getStore()): Promise<Withdrawn["why"] | undefined> {
    return c?.keys.length ? this.attempt("check", (tx) => this.withdrawn(tx, c)) : undefined;
  }

  /** `asked` in a transaction of its own; true when the database cannot say. */
  async stillAsked(c: Cause | undefined = cause.getStore()): Promise<boolean> {
    return !(await this.noLongerAsked(c));
  }

  /** Whether the run was cancelled meanwhile, and why; undefined when the database cannot say. */
  async cancelled(run: Pick<LoggedRun, "id">): Promise<Withdrawn["why"] | undefined> {
    return this.o.db.transaction((tx) => this.sessions.cancelled(tx, run.id)).catch(() => undefined);
  }

  /** The session keys that a run was asked under; none when there is no such run. */
  async keysOf(tx: Tx, run: string): Promise<string[]> {
    return UUID.test(run) ? ((await pgTx(tx).query<{ keys: string[] }>("SELECT keys FROM runs WHERE id = $1", [run])).rows[0]?.keys ?? []) : [];
  }

  /** Whether a person stopped this flow after `askedAt`. For a caller that holds the sessions it was asked under. */
  async stopped(tx: Tx, flowId: string, askedAt: Date): Promise<boolean> {
    return this.sessions.stopped(tx, flowId, askedAt);
  }

  get watchMs(): number {
    return this.o.watchMs ?? WATCH_MS;
  }

  /**
   * Stops what goes on in the thread's session and is the user's to stop: runs, events that wait or are between two runs,
   * coding jobs until their result is published, and actions that wait and need no approval. Nothing more starts for
   * what their flows were asked until now. What was executed stays. What an event started, such as an alert, is for
   * those who may use its own thread. `others`: something else goes on in this thread, which the user may not stop. Of
   * other threads of the session it says nothing.
   */
  async cancel(tx: Tx, c: CancelRequest): Promise<{ stopped: number; others: boolean }> {
    const at = await this.sessions.holdAlone(tx, c.key);
    if (!at) return { stopped: 0, others: false };
    const db = pgTx(tx);
    const NOT_STOPPED = (row: string) => `NOT EXISTS (SELECT 1 FROM run_stops s WHERE s.flow_id = ${row}.flow_id AND s.asked_at > ${row}.created_at)`;
    // `known`: who asked is recorded, null for an event such as an alert. An older version does not say: for an admin.
    // `here`: asked in this thread. A job has its session alone, which may have several. `held`: an action, which has
    // the agent's name at most: beside other parts of its flow it goes with them, alone it is for an admin. `to`: the
    // run that a message was added to, which has not answered yet.
    type Part = { run: string | null; job: string | null; flow: string | null; by: string | null; known: boolean; here: boolean; held: boolean; to?: string | null };
    const { rows } = await db.query<Part>(
      `${TREE}
       SELECT id AS run, NULL::uuid AS job, flow_id AS flow, asked_by AS by, true AS known, $3 = ANY(keys) AS here, false AS held FROM runs
       WHERE ${OPEN} AND keys && $2::text[]
       UNION ALL
       SELECT NULL, id, flow_id, asked_by, asked_by IS NOT NULL, (SELECT count(*) FROM unnest($2::text[]) k WHERE k LIKE 'slack:%') = 1, false FROM workspace_jobs j
       WHERE session_id IN (SELECT id FROM tree) AND ${NOT_STOPPED("j")} AND (state IN ('queued', 'running') OR flow_id IS NOT NULL
         AND id IN (SELECT (payload->>'jobId')::uuid FROM inbox_events WHERE kind = 'job_done' AND state IN ('queued', 'claimed')))
       UNION ALL
       SELECT NULL, NULL, flow_id, requester, true, k = $3, true FROM actions a
       JOIN unnest($2::text[]) k ON k LIKE 'slack:%' AND split_part(k, ':', 3) = a.channel AND split_part(k, ':', 4) = a.thread_ts
       WHERE state = 'approved' AND approver IS NULL AND flow_id IS NOT NULL AND ${NOT_STOPPED("a")}`,
      [at.id, at.keys, c.key],
    );
    // By its text, and read here: in the database, `->` fails on a \u0000 or half an emoji anywhere in a payload.
    const events = await db.query<{ flow: string; key: string; kind: string; to: string | null; open: boolean; payload: { asked?: Whose; for?: Whose; subject?: string } }>(
      `SELECT flow_id AS flow, dedupe_key AS key, kind, added_to AS to, ${NOT_STOPPED("e")} AS open, payload FROM inbox_events e WHERE (state IN ('queued', 'claimed') OR added_to IS NOT NULL) AND flow_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM unnest($1::text[]) k WHERE strpos(e.payload::text, k) > 0)`,
      [at.keys.map((k) => JSON.stringify(k))],
    );
    for (const { flow, key, kind, to, open, payload } of events.rows) {
      const whose = payload.asked ?? payload.for;
      if (!whose?.keys.some((k) => at.keys.includes(k))) continue;
      if (payload.for) {
        // An agent's delivery about a subject is of the subject's newest conclusion: whose that is, and since when.
        const {
          rows: [given],
        } = await db.query<{ by: string | null; known: boolean; open: boolean }>(
          `SELECT given->>'by' AS by, given ? 'by' AS known, NOT EXISTS (SELECT 1 FROM run_stops s WHERE s.flow_id = $4 AND s.asked_at > (given->>'at')::timestamptz) AS open
           FROM agent_subjects WHERE agent = $1 AND subject = $2 AND delivery = $3`,
          [kind.slice(kind.indexOf(":") + 1), payload.subject, key, flow],
        );
        // No longer the subject's: it ends by itself.
        if (!given?.open) continue;
        if (given.known) whose.by = given.by;
      } else if (!open) continue;
      rows.push({ run: null, job: null, flow, by: whose.by ?? null, known: whose.by !== undefined, here: whose.keys.includes(c.key), held: false, to });
    }
    const going = new Map<string, Part[]>();
    for (const r of rows) {
      const of = (r.flow ?? r.run ?? r.job)!;
      going.set(of, [...(going.get(of) ?? []), r]);
    }
    const may = (r: Part) => c.admin || (r.known && (r.by === null ? r.here : r.by === c.user));
    const mine: Part[] = [];
    let stopped = 0;
    let others = false;
    const askedBy = rows.find((r) => r.run !== null && r.run === c.run)?.by;
    for (const of of going.values()) {
      // With a run alone goes what its own asker added to it. What others did has its turn.
      if (c.run && !of.some((r) => r.run === c.run || (r.to === c.run && r.by === askedBy))) {
        others ||= of.some((r) => r.to === c.run);
        continue;
      }
      const parts = of.filter((r) => !r.held);
      if ((parts.length ? parts : of).every(may)) {
        mine.push(...of);
        stopped++;
      } else if (of.some((r) => r.here)) others = true;
    }
    if (!stopped) return { stopped, others };
    const flows = [...new Set(mine.flatMap((r) => r.flow ?? []))];
    const runs = mine.flatMap((r) => r.run ?? []);
    const jobs = await db.query<{ id: string }>(
      `UPDATE workspace_jobs SET state = 'cancelled' WHERE id IN (
         SELECT id FROM workspace_jobs WHERE id = ANY($1::uuid[]) AND state IN ('queued', 'running') ORDER BY id FOR UPDATE
       ) RETURNING id`,
      [mine.flatMap((r) => r.job ?? [])],
    );
    // The epoch rises: what they still find is not written.
    const closed = await close(tx, "cancelled", "id = ANY($1::uuid[])", [runs], "epoch = epoch + 1, ");
    // Each is refused at its turn if its own flow is stopped here.
    await giveBack(tx, closed);
    for (const { id } of jobs.rows) await woke(tx, { kind: "job", id });
    const by = `slack:${c.user}`;
    await this.sessions.stop(tx, { sessionId: at.id, flows, actor: by, event: c.event });
    await this.write(
      tx,
      {
        key: c.key,
        kind: "note",
        body: { note: "stopped", by, runs, jobs: jobs.rows.map((j) => j.id) },
        visibility: c.visibility,
        dedupeKey: `stop:${c.event}`,
        askedAt: new Date(),
      },
      new Map([[c.key, at.id]]),
    );
    return { stopped, others };
  }

  /**
   * What somebody wrote, or an alert's post. `event` is its inbox event, stored in this transaction or before, if it has
   * one; `askedAt` when that one was made from an earlier one.
   */
  async message(tx: Tx, m: { event: string; key: string; dedupeKey: string; body: { [key: string]: Json }; visibility: Audience; askedAt?: Date }): Promise<void> {
    const askedAt = m.askedAt ?? (await pgTx(tx).query<{ at: Date }>("SELECT coalesce((SELECT created_at FROM inbox_events WHERE id = $1), clock_timestamp()) AS at", [m.event])).rows[0]!.at;
    await this.write(tx, { key: m.key, kind: "message", body: m.body, visibility: m.visibility, dedupeKey: m.dedupeKey, askedAt });
  }

  /**
   * Records that a run of what is being handled starts. With `runs: resume` an event that is handled again finds its run:
   * one that has not ended goes on, one that has is not run. Undefined, and the run goes on unrecorded, when its thread
   * has no session (it did not come through the inbox) or the database does not take it. Withdrawn when it is not to
   * run, Waiting when it waits, or goes on in another event.
   */
  async start(spec: RunSpec): Promise<LoggedRun | undefined> {
    const c = cause.getStore();
    const keys = [...new Set([spec.key, ...(c?.keys ?? [])])];
    const visibility = await this.places.source(spec.place);
    // Nothing goes on with a run that no event started, so it needs no name to be found by.
    const origin = c?.event ? `${c.event.key}:${spec.name}` : randomUUID();
    // Nor outside its handling.
    const handled = this.runs === "resume" && !!c?.event && !!inboxRun.getStore();
    const resumable = handled && !spec.private;
    const started = await this.attempt(
      "start",
      async (tx): Promise<Started | Withdrawn["why"] | "given up" | "again" | Waiting | undefined> => {
        const held = await this.sessions.holdAll(tx, keys);
        const why = c && (await this.why(tx, keys, c));
        if (why) return why;
        if (!held.has(spec.key)) return undefined;
        const had = handled ? await this.found(tx, origin) : undefined;
        // Its event is handled again though it waits by now, or was woken: the other event answers.
        if (had?.waiting && (had.state === "waiting" || had.event !== c?.event?.id)) return new Waiting(had.id, had.waiting.for, had.waiting.missing, givenUp(had.createdAt));
        // A deletion since it was asked for: it starts again, as a new one is sent the request.
        if (spec.goesOn && had && !had.stored) return "again";
        const over = had?.waiting && !ENDED.includes(had.state) && givenUp(had.createdAt) <= new Date();
        const going = resumable && had?.resumable && had.route === spec.route && !over ? await this.goOn(tx, had, spec, visibility) : undefined;
        if (going) return going;
        const giveUp = async () => {
          await giveBack(tx, await close(tx, "failed", "origin = $1", [origin]));
          return "given up" as const;
        };
        // One that has waited does not start again: it would do once more what it had done, with another day. Unless a
        // deletion has it do so.
        if (spec.goesOn) return giveUp();
        // Without a cause it is asked now: by the database's clock, as a deletion is.
        const { rows } = await pgTx(tx).query<Pick<RunRow, "id" | "epoch" | "askedAt" | "createdAt">>(
          `INSERT INTO runs (origin, event_id, keys, work, route, phase, state, asked_by, asked_at, private, resumable, given, flow_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'running', $7, coalesce($8, clock_timestamp()), $9, $10, $11, $12)
         ON CONFLICT (origin) DO UPDATE SET state = 'running', epoch = runs.epoch + 1, event_id = EXCLUDED.event_id, route = EXCLUDED.route, private = EXCLUDED.private,
           resumable = EXCLUDED.resumable, given = EXCLUDED.given, created_at = clock_timestamp(), ended_at = NULL,
           waiting_for = runs.waiting_for - 'woken', ${AGAIN}
           WHERE runs.waiting_for IS NULL OR NOT ${STORED}
         RETURNING id, epoch, asked_at AS "askedAt", created_at AS "createdAt"`,
          [
            origin,
            c?.event?.id ?? null,
            keys,
            spec.work,
            spec.route,
            spec.phase ?? null,
            spec.askedBy ?? null,
            c ? new Date(c.at) : null,
            spec.private,
            resumable,
            spec.given === undefined ? null : JSON.stringify(spec.given),
            flow.getStore() ?? null,
          ],
        );
        const run = rows[0];
        if (!run) return giveUp();
        if (run.epoch > 1) {
          await forgetReplay(tx, [run.id]);
          await giveBack(tx, [run.id]);
        }
        return { ...run, again: resumable && !!had, ...(spec.given !== undefined && { given: spec.given }) };
      },
      resumable,
    );
    if (started === "again") throw new Interrupted("the run has to start again");
    if (started === "given up" || (!started && spec.goesOn)) throw new Error("a run that waited cannot go on: its day is over, its messages cannot be read, or the database does not take it");
    if (typeof started === "string") throw new Withdrawn(started);
    if (started instanceof Waiting) throw started;
    if (!started) return undefined;
    const { before, again, waited, createdAt, ...run } = started;
    if (run.ended) countResumed("ended");
    else if (before) countResumed("continued");
    else if (again) countResumed("restarted");
    if (run.ended || before || again)
      this.o.log.info(
        { run: run.id, epoch: run.epoch, route: spec.route, phase: spec.phase, steps: before?.steps.length, activeMs: before?.activeMs, how: run.ended ? "ended" : before ? "continued" : "restarted" },
        "session log: a run's event is handled again",
      );
    const { sealer } = this;
    const journal =
      sealer &&
      !spec.private &&
      !run.ended &&
      new SessionJournal({
        sealer,
        run,
        key: spec.key,
        visibility,
        askedAt: run.askedAt,
        resumable,
        check: this.runs === "record",
        before,
        waited,
        ...(resumable && { waitUntil: givenUp(createdAt) }),
        ...(resumable && spec.adding && c.event && { adding: { ...spec.adding, event: c.event.id, by: spec.askedBy } }),
        sessions: this.sessions,
        log: this.o.log,
        attempt: (what, fn) => this.attempt(what, fn, resumable, false),
      });
    return { ...run, spec, visibility, resumable, ...(journal && { journal }) };
  }

  private get runs(): RunsMode {
    return this.o.runs ?? "off";
  }

  /** The run of that origin, held: a write of the Pod that had it, if one is under way, ends first and is seen. */
  private async found(tx: Tx, origin: string): Promise<RunRow | undefined> {
    const { rows } = await pgTx(tx).query<RunRow>(
      `SELECT id, epoch, asked_at AS "askedAt", state, route, resumable, prompt IS NOT NULL AS begun, ${STORED} AS stored, versions->>'pi' AS pi, given,
         event_id AS event, created_at AS "createdAt", waiting_for AS waiting FROM runs WHERE origin = $1 FOR UPDATE`,
      [origin],
    );
    return rows[0];
  }

  /** Goes on with a run, or takes what it had ended with; undefined when it has to start again. */
  private async goOn(tx: Tx, run: RunRow, spec: RunSpec, visibility: Audience): Promise<Started | undefined> {
    const db = pgTx(tx);
    const { id, askedAt, createdAt } = run;
    if (run.state === "cancelled" || !run.begun || !READS_PI.includes(run.pi ?? "")) return undefined;
    const before = await transcriptOf(tx, id, this.sealer!);
    if (!before) this.o.log.warn({ run: id }, "session log: a run's messages cannot be read, so it starts again: was the key changed, or does a Pod have another?");
    if (!before || !takesOutput(before, spec.outputSchema)) return undefined;
    const given = run.given !== null && { given: run.given };
    if (ENDED.includes(run.state)) {
      // Its messages were deleted with its session's content: what its caller kept of them is gone.
      if (!before.steps.length) return undefined;
      const { rows } = await db.query<{ data: Json }>(
        "SELECT e.data FROM session_entries e JOIN runs r ON r.id = e.run_id WHERE r.id = $1 AND e.kind = 'result' AND e.seq > r.from_seq AND e.data IS NOT NULL ORDER BY e.seq DESC LIMIT 1",
        [id],
      );
      // Without one it was given up, and a person tries again.
      return rows[0] && { id, epoch: run.epoch, askedAt, createdAt, ...given, ended: { result: rows[0].data as unknown as RunResult, saved: notedIn(before.steps) } };
    }
    const woken = !!run.waiting?.woken;
    const { rows } = await db.query<{ epoch: number; resumes: number }>(
      "UPDATE runs SET state = 'running', epoch = epoch + 1, resumes = resumes + $2, waiting_for = waiting_for - 'woken' WHERE id = $1 RETURNING epoch, resumes",
      [id, woken ? 0 : 1],
    );
    const { epoch, resumes } = rows[0]!;
    const waited = run.waiting ? { without: run.waiting.without } : undefined;
    const body = { note: woken ? "went on after it had waited" : "went on after its Pod was lost", route: spec.route, ...(!woken && { times: resumes }) };
    // One that misses something looks again every few minutes.
    if (!woken || !run.waiting?.missing.length) await this.write(tx, { key: spec.key, kind: "note", body, visibility, runId: id, dedupeKey: `run:${id}:${epoch}:note`, askedAt });
    return { id, epoch, askedAt, createdAt, ...given, before, ...(waited && { waited }) };
  }

  /**
   * The route of the run that the request being handled has already, if that goes on: the router's model could choose
   * another.
   */
  async route(): Promise<Going | undefined> {
    const event = cause.getStore()?.event;
    if (this.runs !== "resume" || !event) return undefined;
    return this.attempt(
      "route",
      async (tx) => {
        // One that waited and was woken since has another event by now.
        const { rows } = await pgTx(tx).query<Going>(
          `SELECT route, waiting_for IS NOT NULL AS waited, waiting_for IS NOT NULL AND ${STORED} AS "goesOn" FROM runs
           WHERE (event_id = $1 OR flow_id = $2 AND waiting_for IS NOT NULL AND starts_with(origin, $3)) AND work = 'chat'
             AND (resumable OR waiting_for IS NOT NULL) AND state <> 'cancelled' ORDER BY created_at DESC LIMIT 1`,
          [event.id, flow.getStore() ?? null, `${event.key}:`],
        );
        return rows[0];
      },
      true,
    );
  }

  /** The run was refused before it began: too many of the person's, or the Pod stops. */
  async notStarted(run: LoggedRun | undefined): Promise<void> {
    if (!run) return;
    await this.attempt("end", async (tx) => {
      const { rows } = await pgTx(tx).query<{ id: string }>("DELETE FROM runs WHERE id = $1 AND epoch = $2 AND state = 'running' RETURNING id", [run.id, run.epoch]);
      await giveBack(
        tx,
        rows.map((r) => r.id),
      );
    });
  }

  /** The run stopped here and is to go on elsewhere. As it is without this, but for who looks at it meanwhile. */
  async interrupted(run: LoggedRun | undefined): Promise<void> {
    if (run && !inboxRun.getStore()?.signal.aborted)
      await this.attempt("interrupt", (tx) => pgTx(tx).query("UPDATE runs SET state = 'queued' WHERE id = $1 AND epoch = $2 AND state = 'running'", [run.id, run.epoch]));
  }

  /**
   * Records how it ended. Withdrawn when it was cancelled meanwhile, Interrupted when it is another Pod's or has to
   * start again: its answer is not to be posted. `storing` is written with it. False: neither was written here.
   */
  async finish(run: LoggedRun | undefined, r: RunResult, storing?: StoreEnd): Promise<boolean> {
    if (!run) return false;
    const { spec } = run;
    const keys: [string, ...string[]] = [spec.key, ...(storing ? (cause.getStore()?.keys ?? []).filter((k) => k !== spec.key) : [])];
    const body = { route: spec.route, ...(spec.phase && { phase: spec.phase }), state: r.state, ...(r.errorType && { errorType: r.errorType }) };
    const told = spec.told ? spec.told(r) : r;
    const ended = await this.attempt(
      "end",
      async (tx) => {
        const held = await this.sessions.holdAll(tx, keys);
        const { rowCount } = await pgTx(tx).query("UPDATE runs SET state = $3, ended_at = clock_timestamp() WHERE id = $1 AND epoch = $2 AND state = 'running'", [run.id, run.epoch, r.state]);
        if (!rowCount) {
          // Another Pod's by now, or cancelled: by a person, or with its session's content.
          return (await this.sessions.cancelled(tx, run.id)) ?? "lost";
        }
        if (run.journal) await forgetReplay(tx, [run.id]);
        await this.write(
          tx,
          {
            key: spec.key,
            kind: "result",
            visibility: run.visibility,
            runId: run.id,
            dedupeKey: `run:${run.id}:${run.epoch}:end`,
            askedAt: run.askedAt,
            ...(spec.private ? { body } : { body: { ...body, ...(told && (told.output !== undefined ? { output: told.output as Json } : { answer: told.answer })) }, data: r as unknown as Json }),
          },
          held,
        );
        await storing?.(tx, keys);
        return "ended";
      },
      run.resumable,
    );
    if (ended === "cancelled" || ended === "erased") throw new Withdrawn(ended);
    if (ended === "lost" && run.resumable) throw new Interrupted("the run was taken over, or has to start again");
    return ended === "ended";
  }

  /**
   * Records that the run waits, for what its calls wait for or for what did not load: its event is done then. What has
   * ended meanwhile is not waited for. Else as `finish`.
   */
  async wait(run: LoggedRun, { waits = [], missing = [], without = [], durationMs }: RunResult): Promise<Waiting> {
    const { spec } = run;
    const waiting = await this.attempt(
      "wait",
      async (tx) => {
        const held = await this.sessions.holdAll(tx, [spec.key]);
        const open = await stillOpen(tx, waits);
        const db = pgTx(tx);
        const { rows } = await db.query<{ createdAt: Date; waiting: WaitingFor | null }>(
          `SELECT created_at AS "createdAt", waiting_for AS waiting FROM runs WHERE id = $1 AND epoch = $2 AND state = 'running' AND resumable FOR UPDATE`,
          [run.id, run.epoch],
        );
        if (!rows[0]) return (await this.sessions.cancelled(tx, run.id)) ?? "lost";
        await db.query("UPDATE runs SET state = 'waiting', active_ms = $2, waiting_for = $3::jsonb || jsonb_build_object('at', clock_timestamp()) WHERE id = $1", [
          run.id,
          Math.round(durationMs),
          JSON.stringify({ for: open, missing, without } satisfies Omit<WaitingFor, "at">),
        ]);
        const told = missing.length > 0 && missing.join() === rows[0].waiting?.missing.join();
        if (!told)
          await this.write(
            tx,
            {
              key: spec.key,
              kind: "note",
              body: { note: missing.length ? "cannot go on yet" : "waits", route: spec.route, ...(missing.length ? { missing } : { for: waits.map(({ kind, id }) => ({ kind, id })) }) },
              visibility: run.visibility,
              runId: run.id,
              dedupeKey: `run:${run.id}:${run.epoch}:wait`,
              askedAt: run.askedAt,
            },
            held,
          );
        if (!missing.length && !open.length) await goOnLater(tx, run.id);
        return new Waiting(run.id, open, missing, givenUp(rows[0].createdAt), told);
      },
      true,
    );
    if (waiting === "cancelled" || waiting === "erased") throw new Withdrawn(waiting);
    if (waiting === "lost") throw new Interrupted("the run was taken over, or has to start again");
    // Not to be tried again: the same would come of it.
    if (!waiting) throw new Error("the session log does not take that the run waits");
    return waiting;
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

  /** The runs of an inbox event, but for one that waits: that goes on in another. */
  private async runsOf(tx: Tx, event: string): Promise<string[]> {
    return (await pgTx(tx).query<{ id: string }>("SELECT id FROM runs WHERE event_id = $1 AND state <> 'waiting'", [event])).rows.map((r) => r.id);
  }

  /** In the transaction that gives an inbox event up. */
  async dead(tx: Tx, event: string): Promise<void> {
    await close(tx, "failed", "event_id = $1", [event]);
    await giveBack(tx, await this.runsOf(tx, event));
  }

  /**
   * In the transaction that completes an inbox event: what it left open, as when its route may no longer be asked here,
   * nobody goes on with. A run that waits does not need it any more. What was added to a run of which no answer was
   * stored, ended or not, has its own turn.
   */
  async done(tx: Tx, event: string): Promise<void> {
    const end = async () => {
      await close(tx, "cancelled", "event_id = $1 AND state <> 'waiting'", [event]);
      await giveBack(tx, await this.runsOf(tx, event));
    };
    if (this.runs === "resume") return end();
    const db = pgTx(tx);
    await db.query("SAVEPOINT runs_done");
    try {
      await end();
    } catch (err) {
      await db.query("ROLLBACK TO SAVEPOINT runs_done");
      this.o.log.warn({ err, what: "done" }, "session log: the database did not take this; the event is done without it");
    }
    await db.query("RELEASE SAVEPOINT runs_done");
  }

  /** Who may read what a job's end says. Ask before its transaction; `places.known` is what a caller that cannot has. */
  async jobAudience(job: Job): Promise<void> {
    const place = this.o.jobPlace?.(job);
    if (place) await this.places.source(place);
  }

  /** Holds the sessions that the ends of these jobs are written to: before the jobs' own rows. */
  async holdJobs(tx: Tx, jobs: readonly Job[]): Promise<void> {
    await this.sessions.holdAll(
      tx,
      jobs.flatMap((j) => this.o.jobKey?.(j) ?? []),
      jobs.map((j) => j.sessionId),
    );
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
      body: {
        job: job.id,
        kind: job.kind,
        state: job.state,
        ...(Object.fromEntries(Object.entries(text).filter(([, v]) => typeof v === "string" || typeof v === "number")) as { [key: string]: Json }),
      },
      visibility: place ? this.places.known(place) : { kind: "place", place: `session:${job.sessionId}` },
      dedupeKey: `job:${job.id}`,
      askedAt: job.createdAt,
    });
    await woke(tx, { kind: "job", id: job.id });
  }

  /** A proposal was made: its later steps are written where this one is, for whom this one is. */
  async proposed(tx: Tx, a: ActionStep, at: { key: string; visibility: Audience }): Promise<void> {
    await this.write(tx, { ...this.step(a), key: at.key, visibility: at.visibility });
  }

  /**
   * Holds the sessions of these actions: before their own rows. Returns what writes a step, once the action's row has it,
   * and wakes the runs that waited for its end. An action whose proposal is not in the log, or no longer, has no step
   * written.
   */
  async holdActions(tx: Tx, ids: readonly string[]): Promise<(a: ActionStep) => Promise<void>> {
    const { rows } = await pgTx(tx).query<{ dedupe_key: string; key: string; visibility: Audience; asked_at: Date }>(
      "SELECT dedupe_key, key, visibility, asked_at FROM session_entries WHERE dedupe_key = ANY($1) AND key IS NOT NULL",
      [ids.map((id) => `action:${id}:proposed`)],
    );
    await this.sessions.holdAll(
      tx,
      rows.map((r) => r.key),
    );
    const at = new Map(rows.map((r) => [r.dedupe_key, r]));
    return async (a) => {
      const p = at.get(`action:${a.id}:proposed`);
      if (p) await this.write(tx, { ...this.step(a), key: p.key, visibility: p.visibility, askedAt: p.asked_at });
      await woke(tx, { kind: "action", id: a.id });
    };
  }

  private step(a: ActionStep) {
    const { id, event, actor, type, cluster, namespace, name, at } = a;
    return { kind: "action", body: { action: id, event, actor, type, cluster, namespace, name }, dedupeKey: `action:${id}:${event}`, askedAt: at };
  }

  /**
   * Deletes the session's content, with what is open for it: its runs end, and nothing asked before the command starts
   * or is written after this. A run asked for later may have read what is deleted: if it can, it starts again. Refused:
   * `audience`, `job` while one is open, `run` while one goes that is not the actor's to stop.
   */
  async erase(tx: Tx, e: EraseRequest): Promise<{ entries: number } | { refused: string }> {
    const db = pgTx(tx);
    return this.sessions.erase(tx, e.sessionId, e.actor, e.may, {
      event: e.event,
      ...(e.askedAt && { askedAt: e.askedAt }),
      first: async (root, keys) => {
        const later = "(resumable AND asked_at > $2)";
        const at = [keys, e.askedAt ?? "infinity"];
        const { rows } = await db.query<{ asked_by: string | null }>(
          `SELECT DISTINCT asked_by FROM runs WHERE ${OPEN} AND keys && $1 AND NOT ${later} AND created_at > now() - make_interval(hours => $3)`,
          [...at, RUN_HOURS],
        );
        if (!rows.every((r) => e.mayStop(r.asked_by ?? undefined))) return "run";
        if (!(await this.endJobs(tx, root, keys))) return "job";
        const waited = await db.query<{ id: string; waiting: WaitingFor; later: boolean }>(
          `SELECT id, waiting_for AS waiting, ${later} AS later FROM runs WHERE state = 'waiting' AND keys && $1 ORDER BY id FOR UPDATE`,
          at,
        );
        // The epoch rises: what they still find is not written.
        const gone = await close(tx, "cancelled", `keys && $1 AND NOT ${later}`, at, "epoch = epoch + 1, ");
        const again = await db.query<{ id: string }>(`UPDATE runs SET state = 'queued', epoch = epoch + 1, ${AGAIN} WHERE ${OPEN} AND keys && $1 AND ${later} RETURNING id`, at);
        await forgetReplay(
          tx,
          again.rows.map((r) => r.id),
        );
        // What was said before the command is refused then, and whoever said it is told. Those that start again give
        // back what they had as they do.
        await giveBack(tx, gone);
        // The event of one that waits is done: nothing else would bring it back, or tell whoever asked that it is gone.
        await cancelTimers(tx, waited.rows);
        for (const r of waited.rows) await (r.later ? goOnLater(tx, r.id) : storeWoken(tx, r.id));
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
    const idle = await pgTx(tx).query<{ id: string; kind: JobKind; sessionId: string; flowId: string | null }>(
      `SELECT id, kind, session_id AS "sessionId", flow_id AS "flowId" FROM workspace_jobs WHERE id = ANY($1)
         AND (state = 'queued' AND changed_at < now() - interval '1 hour' OR state = 'running' AND lease_expires_at < now() - interval '1 hour') FOR UPDATE SKIP LOCKED`,
      [mine],
    );
    if (idle.rows.length < mine.length) return false;
    const { kinds = [], wake } = this.o.jobEnded ?? {};
    await pgTx(tx).query("UPDATE workspace_jobs SET state = CASE WHEN kind = ANY($2) THEN 'failed' ELSE 'cancelled' END, epoch = epoch + 1 WHERE id = ANY($1)", [mine, kinds]);
    for (const job of idle.rows) {
      if (kinds.includes(job.kind)) await wake?.(tx, job);
      await woke(tx, { kind: "job", id: job.id });
    }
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
   * A run's write: under its inbox event's lease, so that a Pod that lost it writes nothing; else, or not `leased`, in a
   * transaction of its own. Tried again while the database is away: `patient`, until the event is taken away, which
   * throws LeaseLost. One that still fails is left out: the answer matters more than its record.
   */
  private async attempt<T>(what: string, fn: (tx: Tx) => Promise<T>, patient = false, leased = true): Promise<T | undefined> {
    const run = inboxRun.getStore();
    const waits = [...(this.o.retryMs ?? RETRY_MS)];
    for (;;) {
      if (run?.failed !== undefined) throw run.failed;
      try {
        return await (run && leased ? run.write(fn) : this.o.db.transaction(fn));
      } catch (err) {
        if (err instanceof LeaseLost) {
          if (run) run.failed ??= err;
          throw err;
        }
        if (err instanceof Withdrawn || err instanceof Interrupted) throw err;
        if (patient && passes(err) && run) {
          if (run.signal.aborted) throw (run.failed ??= new LeaseLost(what));
          await delay(waits.shift() ?? PATIENT_MS);
          continue;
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

/**
 * For `startRetention`, also with the log off: ends the runs that nobody goes on with, and deletes old ones that no entry
 * names, and prompts that no run was sent.
 */
export const runRecords: Expiring = {
  async purge(tx) {
    await close(tx, "failed", "created_at <= now() - make_interval(hours => $1)", [RUN_HOURS]);
    await settleEnded(tx);
    await pgTx(tx).query("DELETE FROM run_prompts p WHERE used_at <= now() - make_interval(days => $1) AND NOT EXISTS (SELECT 1 FROM runs WHERE prompt = p.hash)", [RETENTION_DAYS]);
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
