import { pgTx } from "../db/index.js";
import type { Added } from "../runs/prompt.js";
import type { Tx } from "../store/index.js";
import type { Task } from "../task.js";

// Messages added to a run (docs/design/033-session-log.md §6): what is said in a thread while a run works there waits
// behind it in the inbox. The run is given it, and its answer is the message's too: `added_to` names the run until that
// answer is stored. If none is, or the run starts again, the message waits for its turn as if nothing had taken it.
//
// Locks: the sessions, the run, then the messages' events.

/** The kind of the inbox event of a mention or DM. */
export const TASK = "slack.task";
export type TaskPayload = { task: Task; team: string };

/** For a run that may be given messages. */
export interface Adding {
  /** Whether it is for no command and no fixed trigger, which keep their turn. */
  free(task: Task): boolean;
  /** The run has it. */
  taken(task: Task): void;
}

/** At most this many for one run, and this many bytes of them as stored: what is more waits. */
const MAX_MESSAGES = 20;
const MAX_BYTES = 64 * 1024;

/** A message that waits, with the id of its event. */
export interface Queued {
  id: string;
  task: Task;
}

interface Row {
  id: string;
  kind: string;
  payload: Partial<TaskPayload> & { asked?: { keys: string[]; by?: string | null } };
  bytes: number;
  fresh: boolean;
}

/**
 * The messages that wait behind `event` and may be added to its run, oldest first, up to the first that keeps its turn:
 * a command, one with files, one of another thread of the session, one that was tried before or that a person stopped.
 * With `run` their rows are the caller's until its transaction ends, and what that run has already counts.
 */
export async function addable(tx: Tx, o: { event: string; key: string; free: Adding["free"] }, run?: string): Promise<Queued[]> {
  const db = pgTx(tx);
  const { rows } = await db.query<Row>(
    `SELECT e.id, e.kind, e.payload, octet_length(e.payload::text) AS bytes, e.attempts = 0 AND NOT EXISTS (SELECT 1 FROM runs WHERE event_id = e.id)
       AND NOT EXISTS (SELECT 1 FROM run_stops s WHERE s.flow_id = e.flow_id AND s.asked_at > e.created_at) AS fresh
     FROM inbox_events e JOIN inbox_events r ON r.id = $1 AND r.session_id = e.session_id AND r.seq < e.seq
     WHERE e.state = 'queued' ORDER BY e.seq LIMIT $2${run === undefined ? "" : " FOR UPDATE OF e"}`,
    [o.event, MAX_MESSAGES],
  );
  const had =
    run === undefined
      ? undefined
      : await db.query<{ n: number; bytes: number }>("SELECT count(*)::int AS n, coalesce(sum(octet_length(payload::text)), 0)::int AS bytes FROM inbox_events WHERE added_to = $1", [run]);
  let { n, bytes } = had?.rows[0] ?? { n: 0, bytes: 0 };
  const found: Queued[] = [];
  for (const { id, kind, payload, fresh, ...row } of rows) {
    const { task, asked } = payload;
    if (!fresh || kind !== TASK || !task || !asked?.keys.includes(o.key) || !task.text.trim() || task.files || !o.free(task)) break;
    n++;
    bytes += row.bytes;
    if (n > MAX_MESSAGES || bytes > MAX_BYTES) break;
    found.push({ id, task });
  }
  return found;
}

/** As the run's model is told of it. What an app posts under a person's name may be a program's. */
export const addedBy = (task: Task, askedBy: string | undefined): Added => ({ own: task.actor.id === askedBy && !task.viaApp, text: task.text });

/** The run has these messages: nobody handles them any more. */
export async function addTo(tx: Tx, run: string, messages: readonly Queued[]): Promise<void> {
  await pgTx(tx).query("UPDATE inbox_events SET state = 'done', added_to = $2 WHERE id = ANY($1::uuid[])", [messages.map((m) => m.id), run]);
}

/** Whether the run has them already: a commit whose answer was lost. Ask while holding the run. */
export async function wasAddedTo(tx: Tx, run: string, messages: readonly Queued[]): Promise<boolean> {
  return !!(await pgTx(tx).query("SELECT 1 FROM inbox_events WHERE id = ANY($1::uuid[]) AND added_to = $2 LIMIT 1", [messages.map((m) => m.id), run])).rowCount;
}

/** The messages these runs were given wait for their turn once more, but for those of an answer that is stored. */
export async function giveBack(tx: Tx, runs: readonly string[]): Promise<void> {
  if (runs.length) await pgTx(tx).query("UPDATE inbox_events SET state = 'queued', epoch = NULL, added_to = NULL WHERE added_to = ANY($1::uuid[])", [runs]);
}

/**
 * What runs that have ended still have, once their own event is over. Done: the run waited until its day was over, or
 * an older version posted its answer, and nothing more comes. Given up, and nobody took note of that: they are given
 * back. While the event is open, whoever handles it sees to them.
 */
export async function settleEnded(tx: Tx): Promise<void> {
  const { rows } = await pgTx(tx).query<{ id: string; state: string }>(
    `SELECT DISTINCT r.id, own.state FROM inbox_events e JOIN runs r ON r.id = e.added_to JOIN inbox_events own ON own.id = r.event_id
     WHERE e.added_to IS NOT NULL AND r.ended_at IS NOT NULL`,
  );
  for (const { id, state } of rows) {
    if (state === "done") await settle(tx, id);
    if (state === "dead") await giveBack(tx, [id]);
  }
}

/** In the transaction that stores the answer of this run: nothing is given back after it. */
export async function settle(tx: Tx, run: string): Promise<void> {
  await pgTx(tx).query("UPDATE inbox_events SET added_to = NULL WHERE added_to = $1", [run]);
}
