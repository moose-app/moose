import { createHash } from "node:crypto";
import type { Logger } from "pino";
import { pgTx } from "../db/index.js";
import { Interrupted } from "../inbox/context.js";
import { redactJson } from "../integrations/redact.js";
import type { Beginning, RunJournal, Step, StoredStep, Transcript } from "../runs/journal.js";
import { addedPrompt } from "../runs/prompt.js";
import { isResult, PI_VERSION, sent, thinkingOf } from "../runs/resume.js";
import type { Json, Tx } from "../store/index.js";
import type { Task } from "../task.js";
import { PACKAGE_VERSION } from "../version.js";
import { addable, addedBy, addTo, wasAddedTo, type Adding, type Queued } from "./adding.js";
import { Withdrawn } from "./cause.js";
import { countMismatch, countUnwritten, observeWrite } from "./metrics.js";
import type { PgSessions } from "./pg.js";
import type { Sealer } from "./seal.js";
import type { Audience } from "./visibility.js";

// A run's messages in the session log (docs/design/033-session-log.md §2, §5): one entry each, written before anything
// follows from it. `data` is what may stay, redacted; `replay` the exact copy, where it differs, encrypted and only until
// the run ends.

/** A larger entry is left out: its row says so. */
export const MAX_ENTRY_BYTES = 256 * 1024;

type Fields = { [key: string]: Json };

/** The provider's and the deployment's names and ids; an id may look like a secret. */
const NAMES = new Set(["role", "api", "provider", "model", "responseModel", "responseId", "toolCallId", "toolName", "toolsAdded", "toolsRemoved"]);

function cleaned(message: Fields): Fields {
  const part = (c: Json): Json => {
    const { type, id, name } = c as Fields;
    return type === "toolCall" ? { ...(redactJson(c) as Fields), id: id!, name: name! } : redactJson(c);
  };
  return Object.fromEntries(Object.entries(message).map(([k, v]) => [k, NAMES.has(k) ? v : k === "content" && Array.isArray(v) ? v.map(part) : redactJson(v, k)]));
}

/** The columns of a step's entry, `replay` not yet sealed; without `data` when it is left out, which `body` then says. */
export function columnsOf(step: Step): { body: Fields; data?: Json; replay?: Json } {
  const m = step.message;
  const body: Fields = {
    role: m.role,
    turn: step.turn,
    ...(step.call !== undefined && { call: step.call }),
    ...(isResult(m) && { tool: m.toolName, isError: m.isError }),
    ...(step.last && { last: step.last }),
  };
  // As it will come back.
  const text = JSON.stringify(m);
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_ENTRY_BYTES) return { body: { ...body, omitted: "too large", bytes } };
  if (Array.isArray(m.content) && m.content.some((c) => c.type === "image")) return { body: { ...body, omitted: "image" } };
  const message = JSON.parse(text) as Fields;
  const data = cleaned(message);
  const replay = { ...(JSON.stringify(data) !== text && { message }), ...(step.thinking && { thinking: step.thinking as unknown as Json }) };
  return { body, data, ...(Object.keys(replay).length > 0 && { replay }) };
}

interface StepRow {
  seq: string;
  key: string;
  body: { turn: number; call?: number; last?: Step["last"] };
  data: Json;
  replay: unknown;
}

const stepOf = ({ seq, body, data }: StepRow, replay: { message?: Json; thinking?: Json } | undefined): StoredStep => ({
  id: seq,
  message: (replay?.message ?? data) as unknown as Step["message"],
  turn: body.turn,
  ...(body.call !== undefined && { call: body.call }),
  ...(body.last && { last: body.last }),
  ...(replay?.thinking !== undefined && { thinking: replay.thinking as unknown as NonNullable<Step["thinking"]> }),
});

/**
 * A run's steps since it began, or began again. Parallel calls end in any order, and are sent in the order they were
 * made. Undefined when an exact copy cannot be opened: the key is another than when it was stored.
 */
async function stepsOf(tx: Tx, runId: string, sealer: Sealer): Promise<StoredStep[] | undefined> {
  const { rows } = await pgTx(tx).query<StepRow>(
    `SELECT e.seq, e.dedupe_key AS key, e.body, e.data, e.replay FROM session_entries e JOIN runs r ON r.id = e.run_id WHERE r.id = $1 AND e.kind = 'model' AND e.seq > r.from_seq AND e.data IS NOT NULL`,
    [runId],
  );
  const steps: StoredStep[] = [];
  for (const row of rows) {
    const replay = row.replay === null ? undefined : sealer.open(row.replay, row.key);
    if (row.replay !== null && replay === undefined) return undefined;
    steps.push(stepOf(row, replay as { message?: Json; thinking?: Json } | undefined));
  }
  return steps.sort((a, b) => a.turn - b.turn || (a.call ?? -1) - (b.call ?? -1));
}

/** Undefined when nothing is stored of it yet, or not readable with this key. */
export async function transcriptOf(tx: Tx, runId: string, sealer: Sealer): Promise<Transcript | undefined> {
  const { rows } = await pgTx(tx).query<{ system: Transcript["system"]; activeMs: string; versions: Transcript["versions"] }>(
    `SELECT p.body AS system, r.active_ms AS "activeMs", r.versions FROM runs r JOIN run_prompts p ON p.hash = r.prompt WHERE r.id = $1`,
    [runId],
  );
  const run = rows[0];
  const steps = run && (await stepsOf(tx, runId, sealer));
  return steps && { system: run.system, steps, activeMs: Number(run.activeMs), versions: run.versions };
}

/** In the transaction that ends the runs or has them start again. */
export const forgetReplay = (tx: Tx, runs: string[]) => pgTx(tx).query("UPDATE session_entries SET replay = NULL WHERE run_id = ANY($1) AND replay IS NOT NULL", [runs]);

export interface JournalOptions {
  run: { id: string; epoch: number };
  /** The session key its entries go through. */
  key: string;
  visibility: Audience;
  askedAt: Date;
  /** The run may go on from this: a step that cannot be stored ends its part here. Without it, the run just goes unrecorded. */
  resumable: boolean;
  /** Compares the log with what was sent at the run's end. */
  check: boolean;
  before?: Transcript | undefined;
  waitUntil?: Date | undefined;
  waited?: RunJournal["waited"] | undefined;
  /** The run may be given what waits behind its `event`. `by`: whom it is for. */
  adding?: (Adding & { event: string; by: string | undefined }) | undefined;
  sessions: PgSessions;
  /** For the exact copies. */
  sealer: Sealer;
  /** `SessionLog.attempt`, without the inbox's lease: the epoch does as much, for one statement less. Undefined when the database did not take it. */
  attempt: <T>(what: string, fn: (tx: Tx) => Promise<T>) => Promise<T | undefined>;
  log: Pick<Logger, "warn" | "info">;
}

export class SessionJournal implements RunJournal {
  readonly before?: Transcript;
  readonly waited?: NonNullable<RunJournal["waited"]>;
  readonly check?: NonNullable<RunJournal["check"]>;
  /** Set when the run is not to go on here: Withdrawn when it is not to at all. */
  stopped?: Error;
  private abort = new AbortController();
  private count = 0;
  private off = false;
  /** The key's session at the last step. */
  private sessionId?: string;
  /** One write at a time: calls that end together do not take a connection each. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(private o: JournalOptions) {
    if (o.before) this.before = o.before;
    if (o.waited) this.waited = o.waited;
    if (o.check) this.check = (s) => this.compare(s);
  }

  /** Aborts with `stopped`. */
  get signal(): AbortSignal {
    return this.abort.signal;
  }

  /** Not once a message of the run is missing: it would start again after its wait. */
  get waitUntil(): Date | undefined {
    return this.off || this.stopped ? undefined : this.o.waitUntil;
  }

  add(step: Step, o: { activeMs: number; begin?: Beginning }): Promise<string | undefined> {
    const started = performance.now();
    const stored = this.last.then(() => this.store(step, o)).finally(() => observeWrite((performance.now() - started) / 1000));
    this.last = stored;
    return stored;
  }

  added(turn: number, { activeMs }: { activeMs: number }): Promise<Step["message"] | undefined> {
    const stored = this.last.then(() => this.take(turn, activeMs));
    this.last = stored;
    return stored;
  }

  async restart(): Promise<void> {
    const { id, epoch } = this.o.run;
    await this.write("restart", async (tx) => {
      await this.mine(tx, "from_seq = coalesce((SELECT max(seq) FROM session_entries WHERE run_id = $1), 0)", [id, epoch]);
      await forgetReplay(tx, [id]);
    });
  }

  /** A write of this run's. False when the database did not take it, or the run is no longer this Pod's. */
  private async write<T>(what: string, fn: (tx: Tx) => Promise<T>): Promise<{ got: T } | undefined> {
    if (this.stopped || this.off) return undefined;
    try {
      const done = await this.o.attempt(what, async (tx) => ({ got: await fn(tx) }));
      if (done) return done;
      countUnwritten();
      // Without this step the run cannot go on from the log: another Pod has to begin again, and has to know.
      if (this.o.resumable && !(await this.o.attempt(what, async (tx) => (await this.mine(tx, "resumable = false", [this.o.run.id, this.o.run.epoch]), true))))
        throw new Interrupted("the session log does not take what the run does");
      this.off = true;
    } catch (err) {
      this.stop(err);
    }
    return undefined;
  }

  private stop(err: unknown): void {
    this.stopped = err instanceof Error ? err : new Error(String(err));
    this.abort.abort(this.stopped);
  }

  /** `values` begin with the run's id and epoch. */
  private async mine(tx: Tx, set: string, values: unknown[]): Promise<void> {
    const db = pgTx(tx);
    if ((await db.query(`UPDATE runs SET ${set} WHERE id = $1 AND epoch = $2 AND state = 'running'`, values)).rowCount) return;
    const why = await this.o.sessions.cancelled(tx, this.o.run.id);
    if (why) throw new Withdrawn(why);
    throw new Interrupted("the run was taken over, or has to start again");
  }

  /**
   * Gives the run the messages that wait behind its event, in one transaction: either it has them and nobody else
   * handles them, or they keep their turn. A database that does not take this costs the run nothing.
   */
  private async take(turn: number, activeMs: number): Promise<Step["message"] | undefined> {
    const { adding, key, run, sessions } = this.o;
    if (!adding || this.stopped || this.off) return undefined;
    const at = { event: adding.event, key, free: (t: Task) => adding.free(t) };
    const dedupeKey = this.nextKey();
    let given: { step: Step; messages: Queued[] } | undefined;
    try {
      const done = await this.o.attempt("added", async (tx) => {
        // Mostly there are none: then nothing is locked.
        if (!given && !(await addable(tx, at)).length) return undefined;
        const sessionId = (await sessions.holdAll(tx, [key])).get(key);
        if (sessionId === undefined) return undefined;
        await this.mine(tx, "active_ms = $3", [run.id, run.epoch, Math.round(activeMs)]);
        // Nobody heard of the commit of a try before this one. If it is taken, it has been by now: it held the run.
        if (given && (await wasAddedTo(tx, run.id, given.messages))) return given;
        const messages = await addable(tx, at, run.id);
        if (!messages.length) return undefined;
        const text = addedPrompt(messages.map((m) => addedBy(m.task, adding.by)));
        given = { messages, step: { message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() }, turn } };
        const { body, ...columns } = columnsOf(given.step);
        await this.insert(tx, sessionId, dedupeKey, { ...columns, body: { ...body, added: messages.map((m) => m.id) } });
        await addTo(tx, run.id, messages);
        return given;
      });
      if (!done) return undefined;
      this.o.log.info({ run: run.id, events: done.messages.map((m) => m.id) }, "session log: messages of the thread added to a run");
      for (const m of done.messages) adding.taken(m.task);
      return done.step.message;
    } catch (err) {
      this.stop(err);
      return undefined;
    }
  }

  private nextKey(): string {
    const { id, epoch } = this.o.run;
    return `run:${id}:${epoch}:${++this.count}`;
  }

  /** The entry of a step. Its id. */
  private insert(tx: Tx, sessionId: string, dedupeKey: string, { body, data, replay }: ReturnType<typeof columnsOf>): Promise<string> {
    return this.o.sessions.insert(tx, {
      sessionId,
      key: this.o.key,
      kind: "model",
      body,
      visibility: this.o.visibility,
      dedupeKey,
      runId: this.o.run.id,
      askedAt: this.o.askedAt,
      ...(data !== undefined && { data }),
      ...(replay !== undefined && { replay: this.o.sealer.seal(replay, dedupeKey) }),
    });
  }

  private async store(step: Step, { activeMs, begin }: { activeMs: number; begin?: Beginning }): Promise<string | undefined> {
    const { run, key, sessions } = this.o;
    const columns = columnsOf(step);
    const { body, data } = columns;
    const dedupeKey = this.nextKey();
    const system = begin && JSON.stringify(begin.system);
    const hash = system && createHash("sha256").update(system).digest("hex");
    /** False when the key has another session than `known`: nothing is written. */
    const insert = async (tx: Tx, known?: string): Promise<string | undefined | false> => {
      const db = pgTx(tx);
      if (known !== undefined && !(await sessions.holdAgain(tx, key, known))) return false;
      const sessionId = known ?? (await sessions.holdAll(tx, [key])).get(key);
      this.sessionId = sessionId;
      // A key taken off its session, as when alerts are regrouped, leaves nowhere to write.
      const kept = sessionId !== undefined && data !== undefined;
      await this.mine(tx, `active_ms = $3, resumable = resumable AND $4${begin ? ", prompt = $5, versions = $6" : ""}`, [
        run.id,
        run.epoch,
        Math.round(activeMs),
        kept,
        ...(begin ? [hash, JSON.stringify({ moose: PACKAGE_VERSION, pi: PI_VERSION, ...begin.versions })] : []),
      ]);
      if (sessionId === undefined) return undefined;
      const id = await this.insert(tx, sessionId, dedupeKey, columns);
      // Last: runs of other sessions share the row. Once a day is often enough to say that it is in use.
      if (begin) {
        await db.query("INSERT INTO run_prompts (hash, body) VALUES ($1, $2) ON CONFLICT (hash) DO UPDATE SET used_at = now() WHERE run_prompts.used_at < now() - interval '1 day'", [hash, system]);
      }
      return kept ? id : undefined;
    };
    let done = await this.write("step", (tx) => insert(tx, this.sessionId));
    if (done?.got === false) done = await this.write("step", (tx) => insert(tx));
    if (done && !done.got) {
      this.off = true;
      this.o.log.info({ run: run.id, omitted: body.omitted ?? "no session" }, "session log: a run's message is not stored; it would start again after a lost Pod");
    }
    return done?.got || undefined;
  }

  private async compare({ messages, thinking }: Parameters<NonNullable<RunJournal["check"]>>[0]): Promise<void> {
    const done = await this.write("check", (tx) => transcriptOf(tx, this.o.run.id, this.o.sealer));
    if (!done) return;
    const t = done.got;
    const logged = t ? sent([t.system, ...t.steps.map((s) => s.message)], thinkingOf(t.steps)) : [];
    const was = sent(messages, thinking);
    if (logged.length === was.length && logged.every((x, i) => x === was[i])) return;
    countMismatch();
    this.o.log.warn({ run: this.o.run.id, messages: was.length, logged: logged.length, at: was.findIndex((x, i) => x !== logged[i]) }, "session log: a run would not go on as it was sent");
  }
}
