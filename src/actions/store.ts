import { pgTx } from "../db/index.js";
import { flow } from "../sessions/cause.js";
import type { Json, Tx } from "../store/index.js";

export type ActionState = "shadow" | "waiting" | "pending" | "approved" | "rejected" | "expired" | "void" | "executing" | "succeeded" | "failed" | "unknown";

export interface Action {
  id: string;
  type: string;
  /** Empty but for a restart, as are `namespace` and `name`. */
  cluster: string;
  namespace: string;
  name: string;
  /** What proposed it: its approvers are read from the configuration when someone answers. */
  route: string;
  /** The type's parameters, frozen. */
  params: Json;
  targets: string[];
  production: boolean;
  /** The option chosen, of a question. */
  choice: string | null;
  paramsHash: string;
  service: string;
  environment: string;
  requester: string;
  reason: string;
  evidence: Json;
  channel: string;
  threadTs: string | null;
  /** The call of a run that proposed it (docs/design/033-session-log.md §5). */
  runCall: string | null;
  /** The flow it was proposed in. */
  flowId: string | null;
  createdAt: Date;
  expiresAt: Date;
  /** By the database's clock, when this was read. */
  expired: boolean;
  state: ActionState;
  cardTs: string | null;
  approver: string | null;
  decidedAt: Date | null;
  executor: string | null;
  /** What the Deployment ran at the proposal (the executor's hash of its Pod template). */
  version: string | null;
  /** The version may still be recorded. */
  versionDue: boolean;
}

export type AuditEvent =
  | "proposed"
  | "recorded"
  | "held"
  | "approved"
  | "rejected"
  | "refused"
  | "expired"
  | "voided"
  | "exempted"
  | "claimed"
  | "succeeded"
  | "failed"
  | "unknown"
  | "resolved"
  | "verified"
  | "rechecked";

export interface AuditEntry {
  at: Date;
  actionId: string;
  event: AuditEvent;
  actor: string;
  requester: string;
  approver: string | null;
  selfApproved: boolean | null;
  type: string;
  cluster: string;
  service: string;
  namespace: string;
  name: string;
  paramsHash: string;
  evidence: Json;
  detail: string | null;
}

export interface AuditFilter {
  actionId?: string;
  /** As actor, requester or approver. */
  user?: string;
  cluster?: string;
  service?: string;
  limit: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Later, a rollout since the proposal would pass for the proposed version.
const VERSION_DUE = "created_at > clock_timestamp() - interval '2 minutes'";

// What nobody approved (`auto`) does not expire: it waits until nothing holds it.
const TIMELY = "(expires_at > clock_timestamp() OR (state = 'approved' AND approver IS NULL))";
const LAPSED = `state IN ('pending', 'approved') AND NOT ${TIMELY}`;
const LOST = "state = 'executing' AND claimed_at <= clock_timestamp() - make_interval(secs => $1)";

// Generic actions have no namespace or name: NULL in the table, so the restart's lock index leaves them alone.
const COLUMNS = `id, type, cluster, coalesce(namespace, '') AS namespace, coalesce(name, '') AS name, route, params, targets, production, choice, params_hash AS "paramsHash", service, environment, requester, reason, evidence, channel,
  thread_ts AS "threadTs", run_call AS "runCall", flow_id AS "flowId", created_at AS "createdAt", expires_at AS "expiresAt", NOT ${TIMELY} AS expired, state,
  card_ts AS "cardTs", approver, decided_at AS "decidedAt", executor, target_version AS version, ${VERSION_DUE} AS "versionDue"`;

export type NewAction = Pick<
  Action,
  | "type"
  | "cluster"
  | "namespace"
  | "name"
  | "route"
  | "params"
  | "targets"
  | "production"
  | "paramsHash"
  | "service"
  | "environment"
  | "requester"
  | "reason"
  | "evidence"
  | "channel"
  | "threadTs"
  | "runCall"
>;

export class PgActions {
  /** `approved`: nobody is asked, and the queue's worker takes it at once. */
  async insert(tx: Tx, a: NewAction, ttlMinutes: number, state: "pending" | "approved" | "shadow" = "pending"): Promise<Action> {
    const { rows } = await pgTx(tx).query<Action>(
      `INSERT INTO actions (type, cluster, namespace, name, params_hash, service, environment, requester, reason, evidence, channel, thread_ts, run_call, flow_id, expires_at,
         route, params, targets, production, state, decided_at, due_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, clock_timestamp() + make_interval(mins => $15), $16, $17, $18, $19, $20,
         CASE WHEN $20 = 'approved' THEN clock_timestamp() END, CASE WHEN $20 = 'approved' THEN clock_timestamp() END) RETURNING ${COLUMNS}`,
      [
        a.type,
        a.cluster,
        a.namespace || null,
        a.name || null,
        a.paramsHash,
        a.service,
        a.environment,
        a.requester,
        a.reason,
        JSON.stringify(a.evidence),
        a.channel,
        a.threadTs,
        a.runCall ?? null,
        flow.getStore() ?? null,
        ttlMinutes,
        a.route,
        JSON.stringify(a.params),
        a.targets,
        a.production,
        state,
      ],
    );
    return rows[0]!;
  }

  /** The action a run's call proposed, whatever its state. */
  async byRunCall(tx: Tx, runCall: string): Promise<Action | undefined> {
    return (await pgTx(tx).query<Action>(`SELECT ${COLUMNS} FROM actions WHERE run_call = $1`, [runCall])).rows[0];
  }

  /** The newest action of the route whose parameters contain `params`, but for one that failed or was voided. */
  async proposed(tx: Tx, type: string, route: string, params: Json): Promise<Action | undefined> {
    const { rows } = await pgTx(tx).query<Action>(
      `SELECT ${COLUMNS} FROM actions WHERE type = $1 AND route = $2 AND params @> $3 AND state NOT IN ('void', 'failed') ORDER BY created_at DESC LIMIT 1`,
      [type, route, JSON.stringify(params)],
    );
    return rows[0];
  }

  /** Has the checks after it run (actions.verify). */
  async followUp(tx: Tx, id: string, alert: Json | null): Promise<void> {
    await pgTx(tx).query("INSERT INTO action_follow_ups (action_id, alert) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, alert === null ? null : JSON.stringify(alert)]);
  }

  /** The cluster's open actions whose version is still awaited. */
  async unversioned(tx: Tx, cluster: string): Promise<Pick<Action, "id" | "namespace" | "name">[]> {
    const { rows } = await pgTx(tx).query<Pick<Action, "id" | "namespace" | "name">>(
      `SELECT id, namespace, name FROM actions WHERE cluster = $1 AND state IN ('pending', 'approved') AND target_version IS NULL
         AND expires_at > clock_timestamp() AND ${VERSION_DUE} ORDER BY created_at LIMIT 20`,
      [cluster],
    );
    return rows;
  }

  /** Once: the database refuses a second value. */
  async setVersion(tx: Tx, id: string, version: string): Promise<void> {
    await pgTx(tx).query("UPDATE actions SET target_version = $2 WHERE id = $1", [id, version]);
  }

  /** The action's newest audit entry that says where it stands: not a refused click or a later check. */
  async lastStep(tx: Tx, id: string): Promise<{ event: AuditEvent; detail: string | null } | undefined> {
    const { rows } = await pgTx(tx).query<{ event: AuditEvent; detail: string | null }>(
      "SELECT event, detail FROM action_audit WHERE action_id = $1 AND event NOT IN ('refused', 'verified', 'rechecked') ORDER BY seq DESC LIMIT 1",
      [id],
    );
    return rows[0];
  }

  /** `lock`: the row is this transaction's until it ends. */
  async get(tx: Tx, id: string, lock = false): Promise<Action | undefined> {
    // Checked here: a failed cast would abort the caller's transaction.
    if (!UUID.test(id)) return undefined;
    return (await pgTx(tx).query<Action>(`SELECT ${COLUMNS} FROM actions WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [id])).rows[0];
  }

  /** The other actions that share a target and are not over, oldest first. */
  async sameTarget(tx: Tx, a: Action): Promise<Action[]> {
    const { rows } = await pgTx(tx).query<Action>(
      `SELECT ${COLUMNS} FROM actions WHERE targets && $1 AND id <> $2
         AND (state IN ('executing', 'unknown') OR (state IN ('pending', 'approved') AND ${TIMELY})) ORDER BY created_at`,
      [a.targets, a.id],
    );
    return rows;
  }

  /** One proposal of these parameters in a channel at a time, so two cannot both find none pending. */
  async lockProposal(tx: Tx, a: Pick<NewAction, "paramsHash" | "channel">): Promise<void> {
    await pgTx(tx).query("SELECT pg_advisory_xact_lock(hashtextextended('moose.actions.propose:' || $1 || ':' || $2, 0))", [a.paramsHash, a.channel]);
  }

  /** An action of the same parameters in the same thread that has yet to end: pending, approved or running. */
  async open(tx: Tx, a: Pick<NewAction, "paramsHash" | "channel" | "threadTs">): Promise<Action | undefined> {
    const { rows } = await pgTx(tx).query<Action>(
      `SELECT ${COLUMNS} FROM actions WHERE (state IN ('executing', 'waiting') OR (state IN ('pending', 'approved') AND ${TIMELY}))
         AND params_hash = $1 AND channel = $2 AND thread_ts IS NOT DISTINCT FROM $3 ORDER BY created_at DESC LIMIT 1`,
      [a.paramsHash, a.channel, a.threadTs],
    );
    return rows[0];
  }

  /** Claims of one queue (a cluster's, or the bot's) take turns, so two cannot both find a target free. */
  async lockQueue(tx: Tx, queue: string): Promise<void> {
    await pgTx(tx).query("SELECT pg_advisory_xact_lock(hashtextextended('moose.actions.claim:' || $1, 0))", [queue]);
  }

  /** The approved actions of `types` on `cluster` (empty: the bot's), not locked. */
  async approvedIds(tx: Tx, cluster: string, types: readonly string[]): Promise<string[]> {
    return (await pgTx(tx).query<{ id: string }>("SELECT id FROM actions WHERE cluster = $1 AND type = ANY($2) AND state = 'approved'", [cluster, types])).rows.map((r) => r.id);
  }

  /** Those, of `ids` if given, first approved first, locked. */
  async approved(tx: Tx, cluster: string, types: readonly string[], ids?: readonly string[]): Promise<Action[]> {
    return (
      await pgTx(tx).query<Action>(
        `SELECT ${COLUMNS} FROM actions WHERE cluster = $1 AND type = ANY($2) AND state = 'approved' AND ($3::uuid[] IS NULL OR id = ANY($3)) ORDER BY decided_at FOR UPDATE`,
        [cluster, types, ids ?? null],
      )
    ).rows;
  }

  /** The action whose card this message is. */
  async byCard(tx: Tx, channel: string, ts: string): Promise<Action | undefined> {
    return (await pgTx(tx).query<Action>(`SELECT ${COLUMNS} FROM actions WHERE channel = $1 AND card_ts = $2`, [channel, ts])).rows[0];
  }

  /** Whether a reaction of `user` was refused already: it never counts later. */
  async refusedReaction(tx: Tx, id: string, user: string): Promise<boolean> {
    const { rowCount } = await pgTx(tx).query("SELECT 1 FROM action_audit WHERE action_id = $1 AND actor = $2 AND event = 'refused' AND starts_with(detail, 'by reaction') LIMIT 1", [id, user]);
    return rowCount === 1;
  }

  async set(tx: Tx, id: string, state: ActionState, more: { approver?: string; executor?: string; choice?: string } = {}): Promise<void> {
    await pgTx(tx).query(
      `UPDATE actions SET state = $2, approver = COALESCE($3, approver), executor = COALESCE($4, executor), choice = COALESCE($5, choice),
         claimed_at = CASE WHEN $2 = 'executing' THEN clock_timestamp() ELSE claimed_at END,
         decided_at = CASE WHEN $2 IN ('approved', 'rejected') OR $5::text IS NOT NULL THEN clock_timestamp() ELSE decided_at END WHERE id = $1`,
      [id, state, more.approver ?? null, more.executor ?? null, more.choice ?? null],
    );
  }

  /**
   * A queue's action that is due: approved and to be run, or moved and its card to be shown. Due again in `ms` unless
   * \`settled\` clears it; \`lease\` tells whether anything set it since.
   */
  async claimDue(tx: Tx, types: readonly string[], ms: number): Promise<(Action & { lease: string }) | undefined> {
    const { rows } = await pgTx(tx).query<Action & { lease: string }>(
      `UPDATE actions SET due_at = clock_timestamp() + make_interval(secs => $2)
       WHERE id = (SELECT id FROM actions WHERE due_at <= clock_timestamp() AND type = ANY($1) ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING ${COLUMNS}, due_at::text AS lease`,
      [types, ms / 1000],
    );
    return rows[0];
  }

  async due(tx: Tx, id: string): Promise<void> {
    await pgTx(tx).query("UPDATE actions SET due_at = clock_timestamp() WHERE id = $1", [id]);
  }

  async later(tx: Tx, id: string, lease: string, ms: number): Promise<void> {
    await pgTx(tx).query("UPDATE actions SET due_at = clock_timestamp() + make_interval(secs => $3) WHERE id = $1 AND due_at = $2::timestamptz", [id, lease, ms / 1000]);
  }

  async settled(tx: Tx, id: string, lease: string): Promise<void> {
    await pgTx(tx).query("UPDATE actions SET due_at = NULL WHERE id = $1 AND due_at = $2::timestamptz", [id, lease]);
  }

  async setTicket(tx: Tx, id: string, ticketId: string): Promise<void> {
    await pgTx(tx).query("UPDATE actions SET ticket_id = $2 WHERE id = $1", [id, ticketId]);
  }

  /** The actions that wait for this ticket, not locked. */
  async waitingOn(tx: Tx, ticketId: string): Promise<string[]> {
    return (await pgTx(tx).query<{ id: string }>("SELECT id FROM actions WHERE ticket_id = $1 AND state = 'waiting'", [ticketId])).rows.map((r) => r.id);
  }

  /** True when this caller may post the card: none is posted, nor being posted (a minute covers one that died). */
  async claimCard(tx: Tx, id: string): Promise<boolean> {
    const { rowCount } = await pgTx(tx).query(
      `UPDATE actions SET card_claimed_at = clock_timestamp() WHERE id = $1 AND card_ts IS NULL
         AND (card_claimed_at IS NULL OR card_claimed_at < clock_timestamp() - interval '1 minute')`,
      [id],
    );
    return rowCount === 1;
  }

  /** What `lapsed` and `lost` would return, not locked. */
  async overdueIds(tx: Tx, leaseMs: number): Promise<string[]> {
    const { rows } = await pgTx(tx).query<{ id: string }>(`(SELECT id FROM actions WHERE ${LAPSED} LIMIT 50) UNION ALL (SELECT id FROM actions WHERE ${LOST} LIMIT 50)`, [leaseMs / 1000]);
    return rows.map((r) => r.id);
  }

  /** Pending and approved actions past their expiry, of `ids` if given, locked; another replica's are skipped. */
  async lapsed(tx: Tx, ids?: readonly string[]): Promise<Action[]> {
    return (await pgTx(tx).query<Action>(`SELECT ${COLUMNS} FROM actions WHERE ${LAPSED} AND ($1::uuid[] IS NULL OR id = ANY($1)) LIMIT 50 FOR UPDATE SKIP LOCKED`, [ids ?? null])).rows;
  }

  /** Actions taken `leaseMs` ago with no result since, of `ids` if given, locked; another replica's are skipped. */
  async lost(tx: Tx, leaseMs: number, ids?: readonly string[]): Promise<Action[]> {
    return (await pgTx(tx).query<Action>(`SELECT ${COLUMNS} FROM actions WHERE ${LOST} AND ($2::uuid[] IS NULL OR id = ANY($2)) LIMIT 50 FOR UPDATE SKIP LOCKED`, [leaseMs / 1000, ids ?? null])).rows;
  }

  async setCard(tx: Tx, id: string, ts: string): Promise<void> {
    await pgTx(tx).query("UPDATE actions SET card_ts = $2 WHERE id = $1", [id, ts]);
  }

  /** `a` as it was read; `approver` when this step gives or changes it. */
  async audit(tx: Tx, a: Action, event: AuditEvent, actor: string, detail?: string, approver = a.approver): Promise<void> {
    await pgTx(tx).query(
      `INSERT INTO action_audit (action_id, event, actor, requester, approver, self_approved, type, cluster, service, namespace, name, params_hash, evidence, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        a.id,
        event,
        actor,
        a.requester,
        approver,
        approver === null ? null : approver === a.requester,
        a.type,
        a.cluster,
        a.service,
        a.namespace || null,
        a.name || null,
        a.paramsHash,
        JSON.stringify(a.evidence),
        detail ?? null,
      ],
    );
  }

  /** The newest `limit` entries that match, oldest first. */
  async log(tx: Tx, f: AuditFilter): Promise<AuditEntry[]> {
    if (f.actionId !== undefined && !UUID.test(f.actionId)) return [];
    const { rows } = await pgTx(tx).query<AuditEntry>(
      `SELECT * FROM (
         SELECT seq, at, action_id AS "actionId", event, actor, requester, approver, self_approved AS "selfApproved", type, cluster, service, coalesce(namespace, '') AS namespace,
           coalesce(name, '') AS name, params_hash AS "paramsHash", evidence, detail FROM action_audit
         WHERE ($1::uuid IS NULL OR action_id = $1) AND ($2::text IS NULL OR $2 IN (actor, requester, approver))
           AND ($3::text IS NULL OR cluster = $3) AND ($4::text IS NULL OR service = $4)
         ORDER BY seq DESC LIMIT $5) t ORDER BY seq`,
      [f.actionId ?? null, f.user ?? null, f.cluster ?? null, f.service ?? null, f.limit],
    );
    return rows;
  }
}
