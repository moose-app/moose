import { pgTx } from "../db/index.js";
import { attach } from "../sessions/attach.js";
import type { Transactor, Tx } from "../store/index.js";
import { sessionKey, type Sessions } from "../store/sessions.js";
import type { AlertEvent } from "./event.js";

// Incidents (docs/design/006-alert-triage.md §3): the alerts one triage answers for, in PostgreSQL. An incident's id
// is its session's id (019 §2), and each member's firing is a key of that session.

/** How long an incident is kept: past any split or merge a person still asks for. */
const KEEP_DAYS = 30;
/** How long a claim outlives its holder; the holder renews it while it works. */
export const CLAIM_MS = 60_000;
/** The claim of the primary's own triage: the same on any Pod that runs the firing again. */
export const primaryClaim = (firing: string) => `primary:${firing}`;

export interface Member {
  id: string;
  incidentId: string;
  firing: string;
  alert: AlertEvent;
  /** A link to the alert's post, when Slack gave one. */
  link?: string;
  /** Its event's flow (src/sessions/cause.ts). Apart from `alert`, which is given to others. */
  flowId?: string;
  primary: boolean;
}

export interface Incident {
  id: string;
  primary: Member;
  /** The other alerts, in the order they joined. */
  members: Member[];
  /** The firings the triage's shown conclusion covers. */
  concluded: string[];
  /** Runs spent bringing the conclusion up to date. */
  updates: number;
  /** The primary got no answer. */
  closed: boolean;
  createdAt: Date;
}

export interface NewMember {
  firing: string;
  alert: AlertEvent;
  link?: string;
  flowId?: string;
}

/** Whether the firing may join this open incident; `concluded` once its primary's triage ended. Asked in the join's transaction. */
export type MayJoin = (primary: Member, concluded: boolean, tx: Tx) => Promise<boolean>;

export interface Incidents {
  /**
   * The firing's place: where it is already, else a member of the open incident whose primary `matches` (the earliest
   * onset of those within `windowUs` of its own; never one an alert of the same rule was split from), else the primary
   * of its own. An incident whose primary stopped before it concluded isn't open. `mayJoin` is asked of each matching
   * one, earliest first, until it takes one. `alerts` counts the incident's. Concurrent joins of one platform and org are serialized.
   */
  join(
    m: NewMember,
    matches: (primary: AlertEvent) => boolean,
    windowUs: number,
    mayJoin?: MayJoin,
  ): Promise<{ member: Member; primary: Member; alerts: number }>;
  /**
   * What a Pod that died left behind: `disband`, incidents with members and no conclusion to come; `refresh`, finished
   * ones whose editor let its claim run out.
   */
  stranded(): Promise<{ disband: string[]; refresh: string[] }>;
  get(incidentId: string): Promise<Incident | undefined>;
  find(firing: string): Promise<Incident | undefined>;
  /** The incident a member id is in. */
  of(memberId: string): Promise<Incident | undefined>;
  /** Moves a member into an incident of its own; undefined for a primary or an unknown id. */
  split(memberId: string): Promise<{ member: Member; from: string } | undefined>;
  /** Moves all of `from`'s alerts into `into`, as members. */
  merge(from: string, into: string): Promise<void>;
  /** Records the firings the shown conclusion covers, and with `update`, a run spent on it. */
  conclude(incidentId: string, firings: string[], update?: boolean): Promise<void>;
  /** No alert joins it anymore. */
  close(incidentId: string): Promise<void>;
  /** True when `owner` may edit the finished reply for `ms`; the holder calls it again to keep it. */
  claim(incidentId: string, owner: string, ms: number): Promise<boolean>;
  release(incidentId: string, owner: string): Promise<void>;
}

interface Row {
  id: string;
  incident_id: string;
  firing: string;
  alert: AlertEvent & { flowId?: string };
  link: string | null;
  is_primary: boolean;
}

const COLUMNS = "m.id, m.incident_id, m.firing, m.alert, m.link, m.is_primary";
const member = ({ alert: { flowId, ...alert }, ...r }: Row): Member => ({
  id: r.id, incidentId: r.incident_id, firing: r.firing, alert, primary: r.is_primary, ...(r.link && { link: r.link }), ...(flowId && { flowId }),
});
const scopeOf = (a: AlertEvent) => `${a.baseUrl}|${a.org}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PgIncidents implements Incidents {
  constructor(
    private db: Transactor,
    private sessions: Sessions,
  ) {}

  join(m: NewMember, matches: (primary: AlertEvent) => boolean, windowUs: number, mayJoin: MayJoin = async () => true) {
    return this.db.transaction(async (tx) => {
      const scope = scopeOf(m.alert);
      await pgTx(tx).query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`incident:${scope}`]);
      await pgTx(tx).query("DELETE FROM alert_incidents WHERE created_at < now() - make_interval(days => $1)", [KEEP_DAYS]);
      const known = await this.memberOf(tx, m.firing);
      if (known) {
        const at = (await this.read(tx, known.incidentId))!;
        return { member: known, primary: at.primary, alerts: at.members.length + 1 };
      }
      const { rows } = await pgTx(tx).query<Row & { concluded: boolean }>(
        `SELECT ${COLUMNS}, i.concluded IS NOT NULL AS concluded FROM alert_incident_members m JOIN alert_incidents i ON i.id = m.incident_id
         WHERE i.scope = $1 AND NOT i.closed AND m.is_primary
           AND (i.concluded IS NOT NULL OR i.claimed_until > now())
           AND abs((m.alert->>'firingStartedAt')::bigint - $3::bigint) <= $4::bigint
           AND NOT EXISTS (SELECT 1 FROM alert_incident_members s WHERE s.split_from = i.id AND s.alert->>'alertId' = $2)
         ORDER BY (m.alert->>'firingStartedAt')::bigint, m.alert->>'alertId'`,
        [scope, m.alert.alertId, m.alert.firingStartedAt, Math.round(windowUs)],
      );
      let primary: Member | undefined;
      for (const r of rows) {
        const p = member(r);
        if (matches(p.alert) && (await mayJoin(p, r.concluded, tx))) {
          primary = p;
          break;
        }
      }
      const key = sessionKey.alert(m.alert.org, m.firing);
      const incidentId = primary?.incidentId ?? (await attach(tx, this.sessions, [key])).sessionId;
      if (primary) await this.move(tx, key, incidentId);
      else await this.create(tx, incidentId, scope, m.firing);
      const added = await pgTx(tx).query<Row>(
        `INSERT INTO alert_incident_members AS m (incident_id, firing, alert, link, is_primary) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
        [incidentId, m.firing, JSON.stringify({ ...m.alert, flowId: m.flowId }), m.link ?? null, !primary],
      );
      const me = member(added.rows[0]!);
      const alerts = (await this.read(tx, incidentId))!.members.length + 1;
      return { member: me, primary: primary ?? me, alerts };
    });
  }

  get(incidentId: string) {
    return this.db.transaction((tx) => this.read(tx, incidentId));
  }

  find(firing: string) {
    return this.db.transaction(async (tx) => {
      const m = await this.memberOf(tx, firing);
      return m && this.read(tx, m.incidentId);
    });
  }

  async of(memberId: string) {
    if (!UUID.test(memberId)) return undefined;
    return this.db.transaction(async (tx) => {
      const { rows } = await pgTx(tx).query<{ incident_id: string }>("SELECT incident_id FROM alert_incident_members WHERE id = $1", [memberId]);
      return rows[0] && this.read(tx, rows[0].incident_id);
    });
  }

  async split(memberId: string) {
    if (!UUID.test(memberId)) return undefined;
    return this.db.transaction(async (tx) => {
      const { rows } = await pgTx(tx).query<Row>(`SELECT ${COLUMNS} FROM alert_incident_members m WHERE m.id = $1 AND NOT m.is_primary FOR UPDATE`, [memberId]);
      if (!rows[0]) return undefined;
      const m = member(rows[0]);
      const key = sessionKey.alert(m.alert.org, m.firing);
      await this.sessions.unbind(tx, m.incidentId, key);
      const { sessionId } = await this.sessions.resolve(tx, key);
      await this.create(tx, sessionId, scopeOf(m.alert), m.firing);
      await pgTx(tx).query("UPDATE alert_incident_members SET incident_id = $2, is_primary = true, split_from = $3 WHERE id = $1", [m.id, sessionId, m.incidentId]);
      return { member: { ...m, incidentId: sessionId, primary: true }, from: m.incidentId };
    });
  }

  async merge(from: string, into: string) {
    if (from === into) return;
    await this.db.transaction(async (tx) => {
      const moved = await this.read(tx, from);
      if (!moved) return;
      for (const m of [moved.primary, ...moved.members]) await this.move(tx, sessionKey.alert(m.alert.org, m.firing), into);
      // A person's merge overrules an earlier split from this incident.
      await pgTx(tx).query("UPDATE alert_incident_members SET incident_id = $2, is_primary = false, split_from = NULL WHERE incident_id = $1", [from, into]);
      // What was split from the old incident stays apart from the one that took it over.
      await pgTx(tx).query("UPDATE alert_incident_members SET split_from = $2 WHERE split_from = $1 AND incident_id <> $2", [from, into]);
      await pgTx(tx).query("DELETE FROM alert_incidents WHERE id = $1", [from]);
    });
  }

  async conclude(incidentId: string, firings: string[], update = false) {
    await this.db.transaction((tx) =>
      pgTx(tx).query("UPDATE alert_incidents SET concluded = $2, updates = updates + $3 WHERE id = $1", [incidentId, JSON.stringify(firings), update ? 1 : 0]),
    );
  }

  async close(incidentId: string) {
    await this.db.transaction((tx) => pgTx(tx).query("UPDATE alert_incidents SET closed = true WHERE id = $1", [incidentId]));
  }

  stranded() {
    return this.db.transaction(async (tx) => {
      const { rows } = await pgTx(tx).query<{ id: string; disband: boolean }>(
        `SELECT id, disband FROM (
           SELECT i.id, i.closed, i.concluded, i.claimed_until,
             (i.closed OR (i.concluded IS NULL AND (i.claimed_until IS NULL OR i.claimed_until < now())))
               AND EXISTS (SELECT 1 FROM alert_incident_members m WHERE m.incident_id = i.id AND NOT m.is_primary) AS disband
           FROM alert_incidents i
           -- Older threads are left alone.
           WHERE i.created_at > now() - interval '24 hours'
         ) s WHERE disband OR (NOT closed AND concluded IS NOT NULL AND claimed_until < now())`,
      );
      return { disband: rows.filter((r) => r.disband).map((r) => r.id), refresh: rows.filter((r) => !r.disband).map((r) => r.id) };
    });
  }

  claim(incidentId: string, owner: string, ms: number) {
    return this.db.transaction(async (tx) => {
      const r = await pgTx(tx).query(
        `UPDATE alert_incidents SET claimed_by = $2, claimed_until = now() + make_interval(secs => $3)
         WHERE id = $1 AND (claimed_until IS NULL OR claimed_until < now() OR claimed_by = $2)`,
        [incidentId, owner, ms / 1000],
      );
      return !!r.rowCount;
    });
  }

  async release(incidentId: string, owner: string) {
    await this.db.transaction((tx) => pgTx(tx).query("UPDATE alert_incidents SET claimed_by = NULL, claimed_until = NULL WHERE id = $1 AND claimed_by = $2", [incidentId, owner]));
  }

  /**
   * The firing's key, into the incident's session. Only this key: an inbox event already gave the firing a session,
   * whose thread key and content stay there, since merging sessions is a person's act (019 §2).
   */
  private async move(tx: Tx, key: string, to: string) {
    const at = await this.sessions.find(tx, key);
    if (at === to) return;
    if (at) await this.sessions.unbind(tx, at, key);
    await this.sessions.bind(tx, to, key);
  }

  /** Claimed for its primary's triage from the start. */
  private async create(tx: Tx, id: string, scope: string, firing: string) {
    await pgTx(tx).query("INSERT INTO alert_incidents (id, scope, claimed_by, claimed_until) VALUES ($1, $2, $3, now() + make_interval(secs => $4))", [
      id,
      scope,
      primaryClaim(firing),
      CLAIM_MS / 1000,
    ]);
  }

  private async memberOf(tx: Tx, firing: string): Promise<Member | undefined> {
    const { rows } = await pgTx(tx).query<Row>(`SELECT ${COLUMNS} FROM alert_incident_members m WHERE m.firing = $1`, [firing]);
    return rows[0] && member(rows[0]);
  }

  private async read(tx: Tx, id: string): Promise<Incident | undefined> {
    const head = (
      await pgTx(tx).query<{ concluded: string[] | null; updates: number; closed: boolean; created_at: Date }>("SELECT concluded, updates, closed, created_at FROM alert_incidents WHERE id = $1", [id])
    ).rows[0];
    if (!head) return undefined;
    const { rows } = await pgTx(tx).query<Row>(`SELECT ${COLUMNS} FROM alert_incident_members m WHERE m.incident_id = $1 ORDER BY m.joined_at, m.id`, [id]);
    const all = rows.map(member);
    const primary = all.find((m) => m.primary);
    return (
      primary && { id, primary, members: all.filter((m) => !m.primary), concluded: head.concluded ?? [], updates: head.updates, closed: head.closed, createdAt: head.created_at }
    );
  }
}
