import type { Logger } from "pino";
import type { WaitFor } from "../agent/parts.js";
import { pgTx } from "../db/index.js";
import { poll, type Poller } from "../db/poll.js";
import { PgInbox } from "../inbox/pg.js";
import { answerLang } from "../lang.js";
import type { Transactor, Tx } from "../store/index.js";
import { inFlow, type Waiting } from "./cause.js";

// Runs that wait (docs/design/033-session-log.md §6). Nothing of an outcome is kept here: what ended has it, and the
// run's call is made again to read it. So to wake a run once too often does no harm, and a second outcome finds none
// that waits.
//
// Locks: the action, job or timer, then the run.

/** The kind of the inbox event in which a run goes on. */
export const WOKEN = "run.woken";

/** A run is given up after a day, whatever became of its event. */
export const RUN_HOURS = 24;
export const givenUp = (createdAt: Date) => new Date(createdAt.getTime() + RUN_HOURS * 3_600_000);
const ALIVE = `created_at > now() - interval '${RUN_HOURS} hours'`;

/** `runs.waiting_for`. */
export interface WaitingFor {
  /** What has not ended yet. */
  for: WaitFor[];
  /** What did not load when it was to go on. */
  missing: string[];
  /** What was gone before it began to wait, so that it went on without. */
  without: string[];
  /** When it began to wait, by the database's clock. */
  at: string;
  /** Its event is stored, and has not gone on with it yet. */
  woken?: true;
}

const ENDED: Record<WaitFor["kind"], string> = {
  timer: "SELECT state <> 'pending' AS ended FROM timers WHERE id = $1 FOR SHARE",
  action: "SELECT state NOT IN ('pending', 'approved', 'executing', 'waiting') AS ended FROM actions WHERE id = $1::uuid FOR SHARE",
  job: "SELECT state NOT IN ('queued', 'running') AS ended FROM workspace_jobs WHERE id = $1::uuid FOR SHARE",
};

/** Whether it has ended, or is gone. Holds its row: if not, its end comes after this transaction, and sees its writes. */
async function ended(tx: Tx, { kind, id }: WaitFor): Promise<boolean> {
  return (await pgTx(tx).query<{ ended: boolean }>(ENDED[kind], [id])).rows[0]?.ended ?? true;
}

/** Those that have not ended. */
export async function stillOpen(tx: Tx, waits: readonly WaitFor[]): Promise<WaitFor[]> {
  const open: WaitFor[] = [];
  // In one order, as others take them.
  for (const w of [...waits].sort((a, b) => (`${a.kind}:${a.id}` < `${b.kind}:${b.id}` ? -1 : 1))) if (!(await ended(tx, w))) open.push(w);
  return open;
}

/** In the transaction that may have ended it: runs that waited for it, and now for nothing more, go on. */
export async function woke(tx: Tx, { kind, id }: WaitFor): Promise<void> {
  const db = pgTx(tx);
  const { rows } = await db.query<{ id: string; waiting: WaitingFor }>(
    `SELECT id, waiting_for AS waiting FROM runs WHERE state = 'waiting' AND ${ALIVE} AND waiting_for->'for' @> $1::jsonb ORDER BY id FOR UPDATE`,
    [JSON.stringify([{ kind, id }])],
  );
  if (!rows.length || !(await ended(tx, { kind, id }))) return;
  for (const run of rows) {
    const left = run.waiting.for.filter((w) => w.kind !== kind || w.id !== id);
    if (left.length) await db.query("UPDATE runs SET waiting_for = $2 WHERE id = $1", [run.id, JSON.stringify({ ...run.waiting, for: left })]);
    else await goOnLater(tx, run.id);
  }
}

/**
 * Stores the event in which a run that waits goes on, or its asker is told that it is dropped. It is the first one again,
 * under an inbox session and a key of its own, so that nothing in the thread holds it back and its replies are new ones.
 * `first` names the one that the run was started by.
 */
export async function storeWoken(tx: Tx, id: string): Promise<string | undefined> {
  const { rows } = await pgTx(tx).query<{ epoch: number; flowId: string | null; payload: { first?: string; asked?: { at?: string } }; source: string; key: string; at: Date }>(
    `SELECT r.epoch, r.flow_id AS "flowId", e.payload, e.source, e.dedupe_key AS key, e.created_at AS at FROM runs r JOIN inbox_events e ON e.id = r.event_id WHERE r.id = $1`,
    [id],
  );
  const run = rows[0];
  if (!run) return undefined;
  const payload = { ...run.payload, first: run.payload.first ?? `${run.source}:${run.key}`, asked: { ...run.payload.asked, at: run.payload.asked?.at ?? run.at.toISOString() } };
  return (await inFlow(run, () => new PgInbox().add(tx, { source: "run", dedupeKey: `${id}:${run.epoch}`, sessionId: `run:${id}`, kind: WOKEN, payload }))).id;
}

/** Queues a run that waits, with its event. The caller holds its row. */
export async function goOnLater(tx: Tx, id: string): Promise<void> {
  const event = await storeWoken(tx, id);
  if (event) await pgTx(tx).query(`UPDATE runs SET state = 'queued', event_id = $2, waiting_for = waiting_for || '{"for": [], "woken": true}' WHERE id = $1`, [id, event]);
}

/** Cancels the timers of runs that wait for them no longer. One that fires at this moment wakes nobody. */
export async function cancelTimers(tx: Tx, runs: readonly { waiting: WaitingFor | null }[]): Promise<void> {
  const ids = runs.flatMap((r) => r.waiting?.for.filter((w) => w.kind === "timer").map((w) => w.id) ?? []);
  if (ids.length) await pgTx(tx).query("UPDATE timers SET state = 'cancelled' WHERE id IN (SELECT id FROM timers WHERE id = ANY($1) AND state = 'pending' FOR UPDATE SKIP LOCKED)", [ids]);
}

/** How long a run that misses something waits before it looks again: a deployment or a server has to bring that back. */
const AGAIN_MINUTES = 5;
const BATCH = 20;

/** Has those that missed something look again. */
export async function tryAgain(tx: Tx, minutes = AGAIN_MINUTES): Promise<number> {
  const { rows } = await pgTx(tx).query<{ id: string }>(
    `SELECT id FROM runs WHERE state = 'waiting' AND ${ALIVE} AND waiting_for->'missing' <> '[]' AND (waiting_for->>'at')::timestamptz <= clock_timestamp() - make_interval(mins => $1)
     ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED`,
    [minutes, BATCH],
  );
  for (const { id } of rows) await goOnLater(tx, id);
  return rows.length;
}

export const startWaking = (db: Transactor, log: Pick<Logger, "info" | "error">): Poller =>
  poll(
    "waiting runs",
    60_000,
    async (stopped) => {
      while (!stopped() && (await db.transaction((tx) => tryAgain(tx))) === BATCH);
    },
    log,
  );

/** In the reader's own time zone; for a client that cannot, in UTC. */
const time = (at: Date) => `<!date^${Math.floor(at.getTime() / 1000)}^{date_short_pretty} {time}|${at.toISOString().slice(0, 16).replace("T", " ")} UTC>`;
/** Of a server that is away, every tool is missing. */
const MAX_NAMED = 5;

/**
 * What the thread is told of a run that waits, in the language of its request, with a button that cancels it. Undefined
 * when there is nothing to tell: what it waited for has ended already, or it was said before.
 */
export function waitingNotice(w: Waiting, request: string, cancelAction: string): { text: string; blocks: unknown[] } | undefined {
  if (w.told || (!w.waits.length && !w.missing.length)) return undefined;
  const zh = answerLang(request) === "zh";
  const until = time(w.until);
  const named = [...w.missing.slice(0, MAX_NAMED).map((m) => `\`${m}\``), ...(w.missing.length > MAX_NAMED ? ["…"] : [])].join(", ");
  const due = w.waits
    .flatMap((x) => (x.kind === "timer" && x.at ? [x.at] : []))
    .sort()
    .at(-1);
  const things = [
    ...(due ? [time(new Date(due))] : []),
    ...w.waits.flatMap((x) => (x.kind === "action" ? [`${zh ? "操作" : "action"} \`${x.id}\``] : x.kind === "job" ? [`${zh ? "代码任务" : "coding job"} \`${x.id}\``] : [])),
  ].join(zh ? "、" : ", ");
  const text = w.missing.length
    ? zh
      ? `暂时无法继续：这里缺少 ${named}。我每隔几分钟会再检查一次，最晚到 ${until}。`
      : `I can't go on yet: ${named} ${w.missing.length > 1 ? "are" : "is"} missing here. I look again every few minutes, until ${until} at the latest.`
    : zh
      ? `正在等待：${things}。之后我会在这里自动继续，最晚到 ${until}。`
      : `Waiting for: ${things}. Then I go on here by myself, until ${until} at the latest.`;
  const button = { type: "button", action_id: cancelAction, value: `${w.run}|${zh ? "zh" : "en"}`, text: { type: "plain_text", text: zh ? "取消" : "Cancel" } };
  return {
    text,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text } },
      { type: "actions", elements: [button] },
    ],
  };
}
