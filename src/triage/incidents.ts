import { pgTx } from "../db/index.js";
import { attach } from "../sessions/attach.js";
import type { Transactor, Tx } from "../store/index.js";
import { sessionKey, type Sessions } from "../store/sessions.js";
import type { AlertEvent } from "./event.js";

// Incidents (docs/design/006-alert-triage.md §3): the alerts one triage answers for, in PostgreSQL. An incident's id
// is its session's id (019 §2), and each member's firing is a key of that session.

/** How long an incident is kept: past any split or merge a person still asks for. */
const KEEP_DAYS = 30;

export interface Member {
  id: string;
  incidentId: string;
  firing: string;
  alert: AlertEvent;
  /** A link to the alert's post, when Slack gave one. */
  link?: string;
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
}

export interface NewMember {
  firing: string;
  alert: AlertEvent;
  link?: string;
}

export interface Incidents {
  /**
   * The firing's place: where it is already, else a member of the open incident whose primary `matches` (the earliest
   * onset; never one an alert of the same rule was split from), else the primary of its own. Concurrent joins of one
   * platform and org are serialized.
   */
  join(m: NewMember, matches: (primary: AlertEvent) => boolean): Promise<{ member: Member; primary: Member }>;
  get(incidentId: string): Promise<Incident | undefined>;
  find(firing: string): Promise<Incident | undefined>;
  /** Moves a member into an incident of its own; undefined for a primary or an unknown id. */
  split(memberId: string): Promise<{ member: Member; from: string } | undefined>;
  /** Moves all of `from`'s alerts into `into`, as members. */
  merge(from: string, into: string): Promise<void>;
  /** Records the firings the shown conclusion covers, and with `update`, a run spent on it. */
  conclude(incidentId: string, firings: string[], update?: boolean): Promise<void>;
  /** No alert joins it anymore. */
  close(incidentId: string): Promise<void>;
  /** True for the one caller that may edit the finished reply, until `release` or `ms` pass. */
  claim(incidentId: string, ms: number): Promise<boolean>;
  release(incidentId: string): Promise<void>;
}

interface Row {
  id: string;
  incident_id: string;
  firing: string;
  alert: AlertEvent;
  link: string | null;
  is_primary: boolean;
}

const COLUMNS = "m.id, m.incident_id, m.firing, m.alert, m.link, m.is_primary";
const member = (r: Row): Member => ({ id: r.id, incidentId: r.incident_id, firing: r.firing, alert: r.alert, primary: r.is_primary, ...(r.link && { link: r.link }) });
const scopeOf = (a: AlertEvent) => `${a.baseUrl}|${a.org}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PgIncidents implements Incidents {
  constructor(
    private db: Transactor,
    private sessions: Sessions,
  ) {}

  join(m: NewMember, matches: (primary: AlertEvent) => boolean) {
    return this.db.transaction(async (tx) => {
      const scope = scopeOf(m.alert);
      await pgTx(tx).query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`incident:${scope}`]);
      await pgTx(tx).query("DELETE FROM alert_incidents WHERE created_at < now() - make_interval(days => $1)", [KEEP_DAYS]);
      const known = await this.memberOf(tx, m.firing);
      if (known) return { member: known, primary: known.primary ? known : (await this.read(tx, known.incidentId))!.primary };
      const { rows } = await pgTx(tx).query<Row>(
        `SELECT ${COLUMNS} FROM alert_incident_members m JOIN alert_incidents i ON i.id = m.incident_id
         WHERE i.scope = $1 AND NOT i.closed AND m.is_primary
           AND NOT EXISTS (SELECT 1 FROM alert_incident_members s WHERE s.split_from = i.id AND s.alert->>'alertId' = $2)
         ORDER BY (m.alert->>'firingStartedAt')::bigint, m.alert->>'alertId'`,
        [scope, m.alert.alertId],
      );
      const primary = rows.map(member).find((p) => matches(p.alert));
      const key = sessionKey.alert(m.alert.org, m.firing);
      const incidentId = primary?.incidentId ?? (await attach(tx, this.sessions, [key])).sessionId;
      if (primary) await this.move(tx, key, incidentId);
      else await this.create(tx, incidentId, scope);
      const added = await pgTx(tx).query<Row>(
        `INSERT INTO alert_incident_members AS m (incident_id, firing, alert, link, is_primary) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
        [incidentId, m.firing, JSON.stringify(m.alert), m.link ?? null, !primary],
      );
      const me = member(added.rows[0]!);
      return { member: me, primary: primary ?? me };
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

  async split(memberId: string) {
    if (!UUID.test(memberId)) return undefined;
    return this.db.transaction(async (tx) => {
      const { rows } = await pgTx(tx).query<Row>(`SELECT ${COLUMNS} FROM alert_incident_members m WHERE m.id = $1 AND NOT m.is_primary FOR UPDATE`, [memberId]);
      if (!rows[0]) return undefined;
      const m = member(rows[0]);
      const key = sessionKey.alert(m.alert.org, m.firing);
      await this.sessions.unbind(tx, m.incidentId, key);
      const { sessionId } = await this.sessions.resolve(tx, key);
      await this.create(tx, sessionId, scopeOf(m.alert));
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

  claim(incidentId: string, ms: number) {
    return this.db.transaction(async (tx) => {
      const r = await pgTx(tx).query(
        "UPDATE alert_incidents SET claimed_until = now() + make_interval(secs => $2) WHERE id = $1 AND (claimed_until IS NULL OR claimed_until < now())",
        [incidentId, ms / 1000],
      );
      return !!r.rowCount;
    });
  }

  async release(incidentId: string) {
    await this.db.transaction((tx) => pgTx(tx).query("UPDATE alert_incidents SET claimed_until = NULL WHERE id = $1", [incidentId]));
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

  private async create(tx: Tx, id: string, scope: string) {
    await pgTx(tx).query("INSERT INTO alert_incidents (id, scope) VALUES ($1, $2)", [id, scope]);
  }

  private async memberOf(tx: Tx, firing: string): Promise<Member | undefined> {
    const { rows } = await pgTx(tx).query<Row>(`SELECT ${COLUMNS} FROM alert_incident_members m WHERE m.firing = $1`, [firing]);
    return rows[0] && member(rows[0]);
  }

  private async read(tx: Tx, id: string): Promise<Incident | undefined> {
    const head = (await pgTx(tx).query<{ concluded: string[]; updates: number }>("SELECT concluded, updates FROM alert_incidents WHERE id = $1", [id])).rows[0];
    if (!head) return undefined;
    const { rows } = await pgTx(tx).query<Row>(`SELECT ${COLUMNS} FROM alert_incident_members m WHERE m.incident_id = $1 ORDER BY m.joined_at, m.id`, [id]);
    const all = rows.map(member);
    const primary = all.find((m) => m.primary);
    return primary && { id, primary, members: all.filter((m) => !m.primary), concluded: head.concluded, updates: head.updates };
  }
}
