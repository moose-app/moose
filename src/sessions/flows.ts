import { LEASE_MS } from "../action-executor/protocol.js";
import { PgActions, type Action } from "../actions/store.js";
import { pgTx } from "../db/index.js";
import { redact } from "../integrations/redact.js";
import type { Json, Transactor, Tx } from "../store/index.js";
import type { Job } from "../store/jobs.js";
import { sessionKey } from "../store/sessions.js";
import { cause } from "./cause.js";
import { PgSessions, TREE } from "./pg.js";
import { membersOf, slackPlace, type Places } from "./places.js";
import { mayQuote, type Audience } from "./visibility.js";

// Where a flow stands (docs/design/034-platform-boundaries.md §4): computed from the rows that carry its id, for one
// reader. What the reader may not see is left out here, so no caller can show it.

/** Why a step is stuck; also the labels of `moose_flows_stuck`. */
export const REASONS = ["unclaimed", "lease_lost", "dead", "unknown", "failed"] as const;
export type Reason = (typeof REASONS)[number];
export type Status = "stuck" | "running" | "waiting" | "ended";

export interface Wait {
  for: "time" | "people" | "slot" | "turn" | "ticket" | "answer" | "resume" | "hold" | "outcome";
  until?: Date;
  /** Who may answer, in mrkdwn, as on the action's card. */
  people?: string;
}

export interface Step {
  /** Agent or type, and what it is about. */
  what: string;
  state: string;
  status: Status;
  /** In this state. */
  since: Date;
  reason?: Reason;
  waits?: Wait;
  /** Redacted and cut. */
  error?: string;
}

export interface Flow {
  /** Null: steps stored without one. */
  id: string | null;
  status: Status;
  /** Oldest first: those the reader may see. */
  steps: Step[];
  /** Of the others nothing but this: the states there are, each once. */
  private: Status[];
  /** No stored event has its id. */
  noEvent: boolean;
  /** Flows that share a ticket with it. */
  meets: string[];
}

export type Asked = { flow: string } | { thread: { channel: string; ts: string } } | { ticket: string } | { request: { provider: "gitlab" | "github"; host: string; project: string; iid: number } };

/** What follows `flow` in a message. The lookahead keeps a long link linear. */
export const ARGUMENT = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z][a-z0-9_]*-\\d+|<(?=[^<>\\s]*/(?:merge_requests|pull)/\\d)[^<>\\s]+>";
/** A stored `flow` request, which is no step of anything. */
const QUESTION = `kind = 'slack.task' AND payload::text ~* '"text":"\\s*flow(?:\\s+(?:${ARGUMENT}))?[\\s.!?]*"'`;

export interface Flows {
  flows: Flow[];
  /** There is more than was read. */
  more: boolean;
}

/** How long work that is due may lie before nobody is taken to come for it. */
const LATE = "now() - interval '10 minutes'";
/** What ended badly counts in the metric for this long: nothing changes such a row again. */
const RECENT = "now() - interval '1 day'";
const MAX_ROWS = 300;
const MAX_FLOWS = 20;
const ERROR_CHARS = 200;

const LIVE = "coalesce(l.held AND l.expires_at > now(), false)";
/** A session's events go in order: one that waits for its retry holds back the rest. */
const RETRY = "(SELECT max(o.not_before) FROM inbox_events o WHERE o.session_id = t.session_id AND o.state = 'queued')";

/** Why an approved action was held, if it was: recorded at the approval, or when its turn came. Nothing records the end. */
const HOLD = `(SELECT CASE WHEN s.event = 'held' OR (s.event = 'approved' AND s.detail ~ '^(by reaction; )?held: ') THEN s.detail END
  FROM action_audit s WHERE s.action_id = t.id AND s.event IN ('approved', 'held', 'exempted') ORDER BY s.seq DESC LIMIT 1)`;
/** By that, or by another on its target. */
const HELD = `(${HOLD} IS NOT NULL OR EXISTS (SELECT 1 FROM actions o WHERE o.targets && t.targets AND o.id <> t.id AND o.state IN ('executing', 'unknown')))`;
/** Those of the session that stands for the job's now: a merge moves the keys, and the job keeps its session's id. */
const JOB_KEYS = `ARRAY(WITH RECURSIVE up AS (SELECT id, merged_into FROM sessions WHERE id = t.session_id UNION SELECT s.id, s.merged_into FROM sessions s JOIN up ON s.id = up.merged_into)
  SELECT k.key FROM up JOIN session_keys k ON k.session_id = up.id WHERE up.merged_into IS NULL)`;
/** Where a code job's change was asked for, which an undone merge does not move. A session has one change of a repository at a time, and only its latest names a job. */
const ORIGIN = `(SELECT c.origin FROM code_changes c WHERE t.kind = 'code' AND c.session_id = t.session_id AND c.repo = t.spec->>'repo' AND c.created_at <= t.created_at ORDER BY c.created_at DESC LIMIT 1)`;

/** A comment asked for the job, or its key does not tell: a task's retry has one of its own. */
const NOTED = "t.idempotency_key ~ '^retry:|:note:[0-9]'";

interface Source {
  from: string;
  /** When it was stored. */
  began: string;
  since: string;
  /** Its Reason, or null. */
  stuck: string;
  /** Until when it waits, or null. */
  until: string;
  error: string;
  /** What the reader's rights and the label are made of. */
  more: string;
  /** For the metric: the rows that can be stuck, each by an index. */
  candidates: string[];
}

/** When the timers are due that a run waits for; null unless it waits for one. */
const RUN_DUE = "CASE WHEN t.state = 'waiting' THEN (SELECT max((w->>'at')::timestamptz) FROM jsonb_array_elements(t.waiting_for->'for') w) END";

const SOURCES = {
  inbox_events: {
    from: "inbox_events t LEFT JOIN session_leases l USING (session_id)",
    began: "t.created_at",
    since: "t.changed_at",
    stuck: `CASE WHEN t.state = 'dead' THEN 'dead' WHEN ${LIVE} THEN NULL WHEN t.state = 'claimed' AND coalesce(CASE WHEN l.held THEN l.expires_at ELSE l.changed_at END, t.changed_at) <= ${LATE} THEN 'lease_lost'
      WHEN t.state = 'queued' AND greatest(t.changed_at, ${RETRY}) <= ${LATE} THEN 'unclaimed' END`,
    until: `CASE WHEN t.state = 'queued' THEN ${RETRY} END`,
    // A dropped one is done without the lease it was claimed under.
    error: "CASE WHEN t.state IN ('queued', 'dead') OR (t.state = 'done' AND t.epoch IS NULL) THEN t.last_error END",
    more: `t.kind, t.source, t.payload, ${LIVE} AS live, EXISTS (SELECT 1 FROM runs r WHERE r.event_id = t.id AND r.private) AS private,
      EXISTS (SELECT 1 FROM runs r WHERE r.event_id = t.id OR r.flow_id = t.flow_id AND r.waiting_for IS NOT NULL AND starts_with(r.origin, t.source || ':' || t.dedupe_key || ':')) AS ran,
      (SELECT s.visibility FROM session_entries s WHERE s.dedupe_key = t.source || ':' || t.dedupe_key) AS visibility`,
    candidates: ["t.state IN ('queued', 'claimed')", `t.state = 'dead' AND t.changed_at > ${RECENT}`],
  },
  runs: {
    from: "runs t",
    began: "t.created_at",
    since: "coalesce(t.ended_at, t.created_at)",
    // While its event is open it is tried again; of one given up, the event says so.
    stuck: `CASE WHEN ${RUN_DUE} <= ${LATE} THEN 'unclaimed' WHEN t.state = 'failed' AND NOT EXISTS (SELECT 1 FROM inbox_events e WHERE e.id = t.event_id AND e.state <> 'done')
      AND NOT EXISTS (SELECT 1 FROM runs o WHERE o.event_id = t.event_id AND o.created_at > t.created_at) THEN 'failed' END`,
    until: RUN_DUE,
    error: `CASE WHEN t.state = 'failed' THEN (SELECT s.body->>'errorType' FROM session_entries s WHERE s.run_id = t.id AND s.kind = 'result' ORDER BY s.seq DESC LIMIT 1) END`,
    more: "t.route, t.phase, t.keys, t.private",
    candidates: ["t.state = 'waiting'", `t.state = 'failed' AND t.ended_at > ${RECENT}`],
  },
  actions: {
    from: "actions t LEFT JOIN tickets k ON k.id = t.ticket_id",
    began: "t.created_at",
    since: `CASE t.state WHEN 'pending' THEN t.created_at WHEN 'approved' THEN t.decided_at WHEN 'executing' THEN t.claimed_at
      ELSE coalesce((SELECT max(at) FROM action_audit WHERE action_id = t.id AND event NOT IN ('refused', 'verified', 'rechecked')), t.decided_at, t.created_at) END`,
    // A queue's has `due_at`, which each try moves, held or not. Any other that is held ends when it expires.
    stuck: `CASE WHEN t.state = 'unknown' THEN 'unknown'
      WHEN CASE t.state WHEN 'pending' THEN t.expires_at WHEN 'approved' THEN coalesce(t.due_at, CASE WHEN ${HELD} THEN t.expires_at ELSE t.decided_at END) END <= ${LATE} THEN 'unclaimed'
      WHEN t.state = 'executing' AND t.claimed_at <= now() - interval '${LEASE_MS} milliseconds' THEN 'lease_lost' END`,
    until: "CASE WHEN t.state = 'pending' OR (t.state = 'approved' AND t.approver IS NOT NULL) THEN t.expires_at END",
    error: `CASE WHEN t.state IN ('failed', 'unknown') THEN (SELECT detail FROM action_audit WHERE action_id = t.id AND event NOT IN ('refused', 'verified', 'rechecked') ORDER BY seq DESC LIMIT 1) WHEN t.state = 'approved' THEN 'held earlier: ' || regexp_replace(${HOLD}, '^(by reaction; )?held: ', '') END`,
    // A `due_at` ahead: the queue tried it, and it still waits.
    more: `t.type, t.channel, t.ticket_id, k.issue_key, t.state = 'approved' AND (${HELD} OR coalesce(t.due_at > now(), false)) AS held`,
    candidates: ["t.state IN ('pending', 'approved', 'executing', 'unknown')"],
  },
  workspace_jobs: {
    from: "workspace_jobs t",
    began: "t.created_at",
    since: "t.changed_at",
    stuck: `CASE WHEN t.state = 'queued' AND t.changed_at <= ${LATE} THEN 'unclaimed' WHEN t.state = 'running' AND t.lease_expires_at <= ${LATE} THEN 'lease_lost'
      WHEN t.state = 'failed' AND NOT EXISTS (SELECT 1 FROM inbox_events e WHERE e.source = 'job' AND e.dedupe_key = t.id::text AND e.state <> 'done')
        AND NOT EXISTS (SELECT 1 FROM workspace_jobs o WHERE o.session_id = t.session_id AND o.kind = t.kind AND o.seq > t.seq) THEN 'failed' END`,
    until: "NULL::timestamptz",
    error: "CASE WHEN t.state = 'failed' THEN coalesce(t.result->>'reason', t.result->>'status', 'it ended without a result') END",
    more: `t.kind, t.spec - 'context' - 'prompt' AS spec, ${JOB_KEYS} AS keys, ${ORIGIN} AS origin, ${NOTED} AS noted`,
    candidates: ["t.state IN ('queued', 'running')", `t.state = 'failed' AND t.changed_at > ${RECENT}`],
  },
  timers: {
    // Of a run that waits, its own row tells.
    from: "(SELECT * FROM timers WHERE purpose <> 'run') t",
    began: "t.changed_at",
    since: "t.changed_at",
    stuck: `CASE WHEN t.state = 'pending' AND t.due_at <= ${LATE} THEN 'unclaimed' END`,
    until: "CASE WHEN t.state = 'pending' THEN t.due_at END",
    error: "NULL",
    more: "t.purpose, t.data",
    candidates: [`t.state = 'pending' AND t.due_at <= ${LATE}`],
  },
  tickets: {
    from: "tickets t",
    began: "t.created_at",
    since: "CASE t.state WHEN 'unknown' THEN coalesce(t.settled_at, t.lost_at, t.since) WHEN 'creating' THEN coalesce(t.called_at, t.since) ELSE coalesce(t.settled_at, t.since) END",
    // An unknown one is searched for while it has `due_at`.
    stuck: `CASE WHEN t.state = 'unknown' AND t.due_at IS NULL THEN 'unknown' WHEN t.state = 'creating' AND t.due_at <= ${LATE} THEN 'lease_lost'
      WHEN t.state IN ('pending', 'unknown') AND t.due_at <= ${LATE} THEN 'unclaimed' END`,
    until: "CASE WHEN t.state IN ('pending', 'unknown') THEN t.due_at END",
    error: "t.error",
    more: "t.project, t.issue_key",
    candidates: ["t.state IN ('pending', 'creating', 'unknown')"],
  },
  reply_outbox: {
    from: "reply_outbox t",
    began: "t.created_at",
    since: "t.changed_at",
    stuck: `CASE WHEN t.state IN ('unknown', 'failed') THEN t.state WHEN t.state = 'sending' AND t.expires_at <= ${LATE} THEN 'lease_lost'
      WHEN t.state = 'pending' AND greatest(t.changed_at, t.retry_at, t.held_at) <= ${LATE} THEN 'unclaimed' END`,
    until: "CASE WHEN t.state = 'pending' THEN t.retry_at END",
    error: "CASE WHEN t.state <> 'sent' THEN coalesce(t.error, t.skip) END",
    more: `t.target, coalesce(t.held_at > ${LATE}, false) AS held`,
    candidates: ["t.state IN ('pending', 'sending')", `t.state IN ('unknown', 'failed') AND t.changed_at > ${RECENT}`],
  },
  a2a_tasks: {
    from: "a2a_tasks t",
    began: "t.created_at",
    since: "coalesce(t.ended_at, t.created_at)",
    stuck: `CASE WHEN t.ended_at IS NULL AND t.deadline_at <= ${LATE} THEN 'unclaimed' END`,
    until: "CASE WHEN t.ended_at IS NULL THEN t.deadline_at END",
    error: "NULL",
    more: "t.agent, t.thread, CASE WHEN t.ended_at IS NULL THEN 'waiting' ELSE 'ended' END AS state",
    candidates: ["t.ended_at IS NULL"],
  },
} satisfies Record<string, Source>;
type Table = keyof typeof SOURCES;
const TABLES = Object.keys(SOURCES) as Table[];

/** The flows that have a stuck step, by its reason; a stuck row without a flow counts as one. */
export const STUCK_SQL = `WITH s AS MATERIALIZED (${TABLES.flatMap((name) => {
  const s: Source = SOURCES[name];
  return s.candidates.map((where) => `SELECT t.flow_id::text AS flow, t.id::text AS id, ${s.stuck} AS reason, ${s.since} AS since FROM ${s.from} WHERE ${where}`);
}).join("\nUNION ALL ")})
  SELECT reason, count(DISTINCT coalesce(flow, id))::int AS n FROM s WHERE (reason IN ('unclaimed', 'lease_lost') OR (reason IS NOT NULL AND since > ${RECENT}))
  AND NOT EXISTS (SELECT 1 FROM inbox_events q WHERE q.id = s.flow::uuid AND ${QUESTION}) GROUP BY reason`;

/** Compiling these takes longer than they run. */
const NO_JIT = "SET LOCAL jit = off";

type Fields = { [field: string]: Json };
interface Row {
  table: Table;
  id: string;
  flow: string | null;
  state: string;
  began: Date;
  since: Date;
  reason: Reason | null;
  until: Date | null;
  error: string | null;
  kind?: string;
  source?: string;
  payload?: Json;
  live?: boolean;
  private?: boolean;
  /** It has a run, which says whether it was private. */
  ran?: boolean;
  visibility?: Audience | null;
  route?: string;
  phase?: string | null;
  keys?: string[];
  type?: string;
  channel?: string;
  ticket_id?: string | null;
  issue_key?: string | null;
  spec?: Json;
  origin?: Json;
  noted?: boolean;
  purpose?: string;
  data?: Json;
  project?: string;
  target?: Json;
  held?: boolean;
  agent?: string;
  thread?: Json;
}
interface Ref {
  table: Table;
  id: string;
  flow: string | null;
}
/** An action and the ticket it names, which another flow may have created. */
interface Link {
  ticket: string;
  flow: string | null;
  channel: string;
}

const fields = (v: unknown): Fields => (v && typeof v === "object" && !Array.isArray(v) ? (v as Fields) : {});
const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
/** Redacted before the cut, which could leave half a secret that no pattern finds. */
const shown = (error: string) => {
  const s = oneLine(redact(error.slice(0, 20_000)).text);
  return s.length > ERROR_CHARS ? `${s.slice(0, ERROR_CHARS)}…` : s;
};
const AGENT_KIND = /^agent(?:\.subject)?:(.+)$/;
const RUNNING = new Set(["claimed", "running", "executing", "creating", "sending"]);
/** `unknown` without a reason: a ticket that is still searched for. */
const WAITING = new Set(["queued", "waiting", "pending", "approved", "unknown"]);

export interface FlowsOptions {
  db: Transactor;
  places: Pick<Places, "source" | "destination">;
  /** Whose code a job is about (`Places`). */
  jobPlace: (job: Pick<Job, "spec">) => string | undefined;
  /** The merge requests that Moose opened, each with its job: of these jobs, or the one named. */
  opened?: (tx: Tx, of: { jobs: string[] } | { project: string; iid: number }) => Promise<{ jobId: string; project: string; iid: number }[]>;
  /** Who may approve, in mrkdwn. */
  approvers?: (a: Action) => string;
}

export class FlowQuery {
  private sessions = new PgSessions();
  private actions = new PgActions();

  constructor(private o: FlowsOptions) {}

  /**
   * The flows that what is asked for belongs to, oldest first, as someone reads them in `at`. Only those of which a step
   * that answers the question is theirs to see: of any other nothing tells that it exists, unless it is asked about in
   * its own thread, where all such are one entry without an id. `company`: read outside Slack, by anyone in the company.
   */
  async find(asked: Asked, at: { team: string } & ({ channel: string } | { company: true })): Promise<Flows> {
    const read = await this.o.db.transaction(async (tx) => {
      await pgTx(tx).query(NO_JIT);
      // The question being asked, in whatever words.
      const now = cause.getStore()?.event?.id;
      const refs = "flow" in asked ? [] : (await this.refs(tx, asked, at.team)).filter((r) => r.id !== now);
      const named = "flow" in asked ? [asked.flow] : [...new Set(refs.flatMap((r) => r.flow ?? []))];
      const questions = new Set((await pgTx(tx).query<{ id: string }>(`SELECT id FROM inbox_events WHERE id = ANY($1::uuid[]) AND ${QUESTION}`, [named])).rows.map((r) => r.id));
      const ids = named.filter((id) => id !== now && !questions.has(id));
      const rows = await this.rows(
        tx,
        ids.slice(0, MAX_FLOWS),
        refs.filter((r) => r.flow === null),
      );
      return { refs, rows: rows.rows, more: rows.more || ids.length > MAX_FLOWS, ...(await this.about(tx, rows.rows)) };
    });
    const { team } = at;
    const here = "channel" in at ? slackPlace(team, at.channel) : undefined;
    const to: Audience = here === undefined ? { kind: "org" } : await this.o.places.destination(here);
    const jobs = new Map(read.rows.filter((r) => r.table === "workspace_jobs").map((r) => [r.id, r]));
    const placesOf = (r: Row): string[] | undefined => this.placesOf(r, team, { jobs, subjects: read.subjects });
    // Only a run tells whether a request was ephemeral.
    const untold = (r: Row) => r.table === "inbox_events" && r.kind === "slack.task" && !r.ran;
    const placeOf = (r: Row) => {
      const places = r.private ? undefined : placesOf(r);
      return untold(r) && !places?.every((p) => p === here) ? undefined : places;
    };
    const places = new Map(read.rows.map((r) => [r, placeOf(r)]));
    // A ticket names no place: each action of its own flow that asked for it does.
    const linkPlace = (l: Link) => slackPlace(team, l.channel);
    const audiences = new Map<string, Audience>();
    await Promise.all([...new Set([...[...places.values()].flatMap((p) => p ?? []), ...read.links.map(linkPlace)])].map(async (p) => void audiences.set(p, await this.o.places.source(p))));
    const open = (place: string) => mayQuote(audiences.get(place)!, to);
    const mayRead = (places: string[] | undefined) => !!places?.length && places.every(open);

    const answers = new Set(read.refs.map((r) => `${r.table}:${r.id}`));
    // A delivery about a subject does not name its thread: what is kept of the subject does.
    const inThread = (r: Row) => {
      const e = fields(read.subjects.get(r.id)?.event);
      return "thread" in asked && e.channel === asked.thread.channel && e.threadTs === asked.thread.ts;
    };
    const flows: Flow[] = [];
    const unseen = new Set<Status>();
    for (const id of new Set(read.rows.map((r) => r.flow))) {
      const rows = read.rows.filter((r) => r.flow === id);
      const seen = rows.filter((r) => (r.table === "tickets" ? read.links.some((l) => l.ticket === r.id && l.flow === r.flow && open(linkPlace(l))) : mayRead(places.get(r))));
      if (!seen.some((r) => "flow" in asked || answers.has(`${r.table}:${r.id}`) || inThread(r))) {
        if ("thread" in asked && here !== undefined) for (const r of rows) unseen.add(statusOf(r));
        continue;
      }
      // What is kept of a subject has its newest place: the error may be from another.
      const steps = seen.map((r) => this.step(untold(r) || read.subjects.has(r.id) ? { ...r, error: null } : r, read));
      const hidden = new Set(rows.filter((r) => !seen.includes(r)).map(statusOf));
      const all = new Set([...steps.map((s) => s.status), ...hidden]);
      const tickets = new Set(seen.flatMap((r) => (r.table === "tickets" ? r.id : (r.ticket_id ?? []))));
      const meets = read.links.filter((l) => tickets.has(l.ticket) && open(linkPlace(l))).map((l) => l.flow);
      flows.push({
        id,
        status: ORDER.find((s) => all.has(s))!,
        steps,
        private: ORDER.filter((s) => hidden.has(s)),
        noEvent: id !== null && !read.more && !rows.some((r) => r.table === "inbox_events" && r.id === id),
        meets: [...new Set(meets)].filter((f): f is string => f !== null && f !== id),
      });
    }
    const hidden = ORDER.filter((s) => unseen.has(s));
    if (hidden.length) flows.push({ id: null, status: hidden[0]!, steps: [], private: hidden, noEvent: false, meets: [] });
    return { flows, more: read.more };
  }

  /** How many flows are stuck, by reason. */
  async stuck(): Promise<Record<Reason, number>> {
    const { rows } = await this.o.db.transaction(async (tx) => {
      await pgTx(tx).query(NO_JIT);
      return pgTx(tx).query<{ reason: Reason; n: number }>(STUCK_SQL);
    });
    return { ...(Object.fromEntries(REASONS.map((r) => [r, 0])) as Record<Reason, number>), ...Object.fromEntries(rows.map((r) => [r.reason, r.n])) };
  }

  /** The rows that what is asked for names, newest first. */
  private async refs(tx: Tx, asked: Exclude<Asked, { flow: string }>, team: string): Promise<Ref[]> {
    const found: (Ref & { at: Date })[] = [];
    const add = async (table: Table, where: string, values: unknown[]) => {
      const { rows } = await pgTx(tx).query<{ id: string; flow: string | null; at: Date }>(
        `SELECT t.id::text AS id, t.flow_id AS flow, ${SOURCES[table].began} AS at FROM ${table} t WHERE ${where} ORDER BY 3 DESC LIMIT ${MAX_ROWS}`,
        values,
      );
      found.push(...rows.map((r) => ({ table, ...r })));
    };
    if ("ticket" in asked) {
      await add("tickets", "t.issue_key = $1", [asked.ticket]);
      await add("actions", "t.ticket_id = ANY($1)", [found.map((t) => t.id)]);
    } else if ("thread" in asked) {
      const { channel, ts } = asked.thread;
      const key = sessionKey.slack(team, channel, ts);
      const sessions = await this.sessionsOf(tx, [key]);
      // Its text, since a payload may have what PostgreSQL refuses to read a field beside. Quotes within a value are escaped.
      const here = `t.payload::text LIKE '%"channel":"' || $1 || '"%' AND (t.payload::text LIKE '%"threadTs":"' || $2 || '"%' OR t.payload::text LIKE '%"ts":"' || $2 || '"%')`;
      await add("inbox_events", `t.state IN ('done', 'dead') AND t.session_id = ANY($3) AND ${here}`, [channel, ts, [...sessions, `alert:${channel}:${ts}`, `text:${channel}:${ts}`]]);
      // An agent's delivery has a session of its own.
      await add("inbox_events", `t.source = 'agent' AND substring(t.payload::text from '"threadTs":"([^"]*)"') = $2 AND ${here}`, [channel, ts]);
      // One that nobody has handled may have left nothing else here.
      await add("inbox_events", `t.state IN ('queued', 'claimed') AND ${here}`, [channel, ts]);
      await add("inbox_events", `t.state = 'dead' AND ${here}`, [channel, ts]);
      await add("timers", `t.state = 'pending' AND t.data->'payload'->'event'->>'channel' = $1 AND t.data->'payload'->'event'->>'threadTs' = $2`, [channel, ts]);
      await add("runs", "t.keys && $1", [[key]]);
      await add("actions", "t.channel = $1 AND t.thread_ts = $2", [channel, ts]);
      // The ticket's own row names no thread.
      await add("tickets", "t.flow_id IS NULL AND t.id IN (SELECT a.ticket_id FROM actions a WHERE a.flow_id IS NULL AND a.channel = $1 AND a.thread_ts = $2)", [channel, ts]);
      await add("workspace_jobs", "t.session_id = ANY($1::uuid[])", [sessions]);
      await add("reply_outbox", "t.session_id = ANY($3) AND t.target->>'channel' = $1 AND t.target->>'threadTs' = $2", [channel, ts, sessions]);
      await add("a2a_tasks", "t.thread->>'channel' = $1 AND t.thread->>'threadTs' = $2", [channel, ts]);
    } else {
      const { provider, host, project, iid } = asked.request;
      const key = provider === "github" ? sessionKey.githubPr(host, project, iid) : sessionKey.gitlabMr(host, project, iid);
      // Reviews of it and questions about it each have a session of their own.
      const sessions = await this.sessionsOf(tx, [key, `${key}:review`, `${key}:ask`]);
      // Each has its index.
      for (const states of ["'queued', 'claimed'", "'done', 'dead'"]) await add("inbox_events", `t.state IN (${states}) AND t.session_id = ANY($1) AND t.source = $2`, [sessions, provider]);
      await add("workspace_jobs", "t.session_id = ANY($1::uuid[]) AND t.spec->>'project' = $2 AND t.spec->>'iid' = $3", [sessions, project, String(iid)]);
      await add("reply_outbox", "t.session_id = ANY($1) AND t.target->>'kind' = $2 AND t.target->>'project' = $3 AND t.target->>'iid' = $4", [sessions, provider, project, String(iid)]);
      if (provider === "gitlab") await add("workspace_jobs", "t.id = ANY($1::uuid[])", [((await this.o.opened?.(tx, { project, iid })) ?? []).map((c) => c.jobId)]);
    }
    return found.sort((a, b) => b.at.getTime() - a.at.getTime());
  }

  /** The sessions of these keys and those merged into them, whose ids older rows still have. */
  private async sessionsOf(tx: Tx, keys: string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const key of keys) {
      const id = await this.sessions.find(tx, key);
      if (id) ids.push(...(await pgTx(tx).query<{ id: string }>(`${TREE} SELECT id FROM tree`, [id])).rows.map((r) => r.id));
    }
    return ids;
  }

  private async rows(tx: Tx, flows: string[], others: Ref[]): Promise<{ rows: Row[]; more: boolean }> {
    const all: Row[] = [];
    let more = false;
    for (const table of TABLES) {
      const s: Source = SOURCES[table];
      const own = others.filter((r) => r.table === table).map((r) => r.id);
      const { rows } = await pgTx(tx).query<Omit<Row, "table">>(
        `SELECT t.id::text AS id, t.flow_id AS flow, ${table === "a2a_tasks" ? "" : "t.state,"} ${s.began} AS began, ${s.since} AS since, ${s.stuck} AS reason, ${s.until} AS until, ${s.error} AS error, ${s.more}
         FROM ${s.from} WHERE t.flow_id = ANY($1::uuid[])${own.length ? ` OR t.id = ANY($2)` : ""} ORDER BY ${s.began} DESC LIMIT ${MAX_ROWS + 1}`,
        own.length ? [flows, own] : [flows],
      );
      more ||= rows.length > MAX_ROWS;
      all.push(
        ...rows
          .slice(0, MAX_ROWS)
          .reverse()
          .map((r) => ({ ...r, table }) as Row),
      );
    }
    return { rows: all.sort((a, b) => a.began.getTime() - b.began.getTime()), more };
  }

  /** What the rows name that is not in them. */
  private async about(tx: Tx, rows: Row[]) {
    const ofTable = (t: Table) => rows.filter((r) => r.table === t);
    const tickets = [...new Set([...ofTable("tickets").map((r) => r.id), ...ofTable("actions").flatMap((r) => r.ticket_id ?? [])])];
    const links = tickets.length ? (await pgTx(tx).query<Link>(`SELECT ticket_id AS ticket, flow_id AS flow, channel FROM actions WHERE ticket_id = ANY($1) LIMIT ${MAX_ROWS}`, [tickets])).rows : [];
    const people = new Map<string, string>();
    if (this.o.approvers) for (const r of ofTable("actions").filter((a) => a.state === "pending")) people.set(r.id, this.o.approvers((await this.actions.get(tx, r.id))!));
    const jobs = ofTable("workspace_jobs")
      .filter((j) => j.kind === "code")
      .map((j) => j.id);
    const opened = new Map(jobs.length ? (await this.o.opened?.(tx, { jobs }))?.map((c) => [c.jobId, `${c.project}!${c.iid}`]) : []);
    // A delivery about several conclusions names their subject; its event is kept with that.
    const subjects = new Map<string, Fields>();
    for (const r of rows) {
      const s = subjectOf(r);
      if (s) subjects.set(r.id, fields((await pgTx(tx).query<{ given: Json }>("SELECT given FROM agent_subjects WHERE agent = $1 AND subject = $2", s)).rows[0]?.given));
    }
    return { links, people, opened, subjects };
  }

  /** Where the step's session is, all of which its reader must be able to read; undefined when its row does not tell. */
  private placesOf(r: Row, team: string, o: { jobs: Map<string, Row>; subjects: Map<string, Fields> }): string[] | undefined {
    const slack = (channel: unknown, of: unknown = team) => (typeof channel === "string" && typeof of === "string" ? [slackPlace(of, channel)] : undefined);
    switch (r.table) {
      case "runs":
        return keyPlaces(r.keys!);
      case "actions":
        return slack(r.channel);
      case "tickets":
        return undefined;
      case "a2a_tasks":
        return slack(fields(r.thread).channel);
      case "workspace_jobs": {
        const code = this.o.jobPlace({ spec: r.spec! });
        const threads = keyPlaces(r.keys!);
        const { channel, team: of } = fields(r.origin);
        const asked = slack(channel, of);
        // A change is asked for in Slack; a review's session may have no thread.
        return code === undefined || !r.keys!.length || (r.kind === "code" && !(threads && asked))
          ? undefined
          : // The comment may have been an internal note: the job's row does not tell.
            [r.noted && code.startsWith("gitlab:") ? membersOf(code) : code, ...(threads ?? []), ...(asked ?? [])];
      }
      case "reply_outbox": {
        const t = fields(r.target);
        return t.kind === "slack" ? slack(t.channel, t.team) : this.requestPlace(t.kind, t.project, t.discussionId !== undefined || r.state === "skipped");
      }
      case "timers":
      case "inbox_events": {
        const p = fields(r.table === "timers" ? fields(r.data).payload : r.payload);
        if (r.kind === "job_done") {
          const job = o.jobs.get(text(p.jobId) ?? "");
          return job && this.placesOf(job, team, o);
        }
        if (r.source === "gitlab" || r.source === "github") {
          const v = r.visibility;
          // Without the log nothing tells an internal note from others.
          return this.requestPlace(r.source, p.project ?? p.repo, !v || (v.kind === "place" && v.place.endsWith(membersOf(""))));
        }
        const given = o.subjects.get(r.id) ?? p;
        const at = [given.event, p.alert, p.message, p.reply, fields(p.task).reply, fields(p.arrival).thread, p.thread].map(fields).find((x) => typeof x.channel === "string");
        return slack(at?.channel, given.team ?? p.team ?? team);
      }
    }
  }

  /** `members`: an answer in a discussion, or one left out, may be to an internal note, which GitLab alone has. */
  private requestPlace(provider: unknown, project: unknown, members: boolean): string[] | undefined {
    if ((provider !== "gitlab" && provider !== "github") || typeof project !== "string") return undefined;
    const place = this.o.jobPlace({ spec: { ...(provider === "github" && { provider }), project, iid: 1 } });
    return place === undefined ? undefined : [provider === "gitlab" && members ? membersOf(place) : place];
  }

  private step(r: Row, o: { people: Map<string, string>; opened: Map<string, string> }): Step {
    const status = statusOf(r);
    const waits = status === "waiting" ? waitOf(r, o.people.get(r.id)) : undefined;
    return {
      what: oneLine(redact(whatOf(r, o.opened.get(r.id))).text),
      state: r.state,
      status,
      since: r.since,
      ...(r.reason && { reason: r.reason }),
      ...(waits && { waits }),
      ...(r.error && { error: shown(r.error) }),
    };
  }
}

/** The first of these that a step has is the flow's own. */
const ORDER: readonly Status[] = ["stuck", "running", "waiting", "ended"];
const statusOf = (r: Row): Status => (r.reason ? "stuck" : RUNNING.has(r.state) ? "running" : WAITING.has(r.state) ? "waiting" : "ended");

function keyPlaces(keys: string[]): string[] | undefined {
  const places = keys.flatMap((k) => /^slack:[^:]+:[^:]+(?=:)/.exec(k)?.[0] ?? []);
  return places.length ? [...new Set(places)] : undefined;
}

const subjectOf = (r: Row): [string, string] | undefined => {
  const { kind, payload } = r.table === "timers" ? fields(r.data) : { kind: r.kind, payload: r.payload };
  const [, agent] = AGENT_KIND.exec(text(kind) ?? "") ?? [];
  const subject = text(fields(payload).subject);
  return agent !== undefined && subject !== undefined ? [agent, subject] : undefined;
};

/** Agent or type. Ids and names that code wrote, never a payload's text. */
function whatOf(r: Row, opened: string | undefined): string {
  const on = (o: Fields) => (o.project === undefined || o.iid === undefined ? "" : ` ${String(o.project)}${(o.provider ?? o.kind) === "github" ? "#" : "!"}${String(o.iid)}`);
  const agent = (kind: string | undefined) => AGENT_KIND.exec(kind ?? "")?.[1];
  switch (r.table) {
    case "inbox_events":
      return agent(r.kind) !== undefined ? `agent ${agent(r.kind)}` : `event ${r.kind}`;
    case "runs":
      return `run of ${r.route}${r.phase ? ` (${r.phase})` : ""}`;
    case "actions":
      return `action ${r.type}${r.issue_key ? ` for ${r.issue_key}` : ""}`;
    case "workspace_jobs": {
      const spec = fields(r.spec);
      return `${r.kind} job${on(spec) || (text(spec.repo) ? ` in ${text(spec.repo)}` : "")}${opened ? `, ${opened}` : ""}`;
    }
    case "timers": {
      const name = agent(text(fields(r.data).kind));
      return name !== undefined ? `timer of agent ${name}` : `timer ${r.purpose}`;
    }
    case "tickets":
      return `ticket ${r.issue_key ?? `in ${r.project}`}`;
    case "reply_outbox":
      return `reply on ${String(fields(r.target).kind)}${on(fields(r.target))}`;
    case "a2a_tasks":
      return `question to agent ${r.agent}`;
  }
}

function waitOf(r: Row, people: string | undefined): Wait {
  const until = r.until && { until: r.until };
  if (r.table === "actions")
    return r.state === "pending" ? { for: "people", ...(people !== undefined && { people }), ...until } : r.state === "waiting" ? { for: "ticket" } : { for: r.held ? "hold" : "slot", ...until };
  if (r.table === "a2a_tasks") return { for: "answer", ...until };
  if (r.table === "runs" && r.state === "waiting") return r.until ? { for: "time", until: r.until } : { for: "outcome" };
  if (r.held) return { for: "resume" };
  if (r.live) return { for: "turn" };
  return r.until && r.until.getTime() > Date.now() ? { for: "time", until: r.until } : { for: "slot" };
}
