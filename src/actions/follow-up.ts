import type { Logger } from "pino";
import { RESTARTED } from "../action-executor/protocol.js";
import { pgTx } from "../db/index.js";
import { poll, type Poller } from "../db/poll.js";
import { redact } from "../integrations/redact.js";
import { inFlow } from "../sessions/cause.js";
import type { SessionLog } from "../sessions/log.js";
import type { Transactor, Tx } from "../store/index.js";
import { esc } from "../integrations/mrkdwn.js";
import { quoted, who, type Card } from "./card.js";
import type { ActionService, Cards } from "./service.js";
import { stepsOf } from "./steps.js";
import { PgActions, type Action } from "./store.js";
import type { AlertCheck, AlertRef, ClusterCheck } from "./verify.js";

// The checks after a restart (docs/actions.md): one soon after the executor's result, one later. The first is told in
// the card's thread; the second only when something changed. Nothing here proposes or runs an action.

const POLL_MS = 5_000;
/** A check that another replica may take over after this. */
const CLAIM_SEC = 120;
/** A result older than this is left unchecked: the checks were off, or Moose was. */
const STALE_HOURS = 24;
/** Tries to check and tell before the check is only recorded. */
const MAX_TRIES = 5;

export interface Seen {
  cluster: ClusterCheck["status"];
  alert: AlertCheck["status"];
  /** Its message could not be posted: the next check tells, changed or not. */
  untold?: true;
}

export interface FollowUpOptions {
  db: Transactor;
  service: Pick<ActionService, "onCall">;
  cards: Pick<Cards, "post">;
  cluster: (a: Action) => Promise<ClusterCheck>;
  alert: (alert: AlertRef, restartedAt: number, a: Action) => Promise<AlertCheck>;
  settleMinutes: number;
  recheckMinutes: number;
  /** With sessionLog.enabled: that a check was made is written there. */
  sessionLog?: SessionLog | undefined;
  log: Pick<Logger, "info" | "warn" | "error">;
}

interface Due {
  id: string;
  alert: AlertRef | null;
  checks: number;
  state: Seen | null;
  tries: number;
  event: "succeeded" | "failed" | "unknown";
  detail: string | null;
  finishedAt: Date;
}

const bad = (s: Seen) => s.cluster === "bad" || s.alert === "firing";

/**
 * A change for the worse: the cluster or the alert turned bad. Losing sight of either is a change, not this; nor is
 * seeing what was unknown turn out bad when the last check already said "Not recovered".
 */
export const worse = (was: Seen, now: Seen): boolean => {
  const turned = (from: string, to: string, badly: string) => to === badly && from !== badly && !(from === "unknown" && bad(was));
  return turned(was.cluster, now.cluster, "bad") || turned(was.alert, now.alert, "firing");
};

const CLUSTER_TEXT = { ok: "rolled out, Pods ready", bad: "not healthy", unknown: "not checked" };
const ALERT_TEXT = { clear: "no longer firing", firing: "still firing", unknown: "cannot tell" };

const headline = (s: Seen) => (s.cluster === "ok" && s.alert === "clear" ? "*Recovered.*" : bad(s) ? "*Not recovered.*" : "*Cannot tell whether it recovered.*");

function next(d: Due, a: Action, s: Seen): string | undefined {
  // A person may have resolved it since the executor reported.
  if (d.event === "unknown" && a.state === "unknown") return `The executor's result is unknown: check the Deployment, then \`action resolve ${a.id} succeeded|failed reason=<what you saw>\`.`;
  if (s.cluster === "bad") return "Look at the Pods' events and previous logs: another restart will not fix an image, configuration or capacity fault. Rolling back is up to you.";
  if (s.alert === "firing") return "The restart did not clear the alert, so the cause is likely elsewhere: look again before proposing another restart.";
  if (s.cluster === "unknown" || s.alert === "unknown") return "Check what could not be read by hand.";
  return undefined;
}

export class FollowUps {
  private store = new PgActions();

  constructor(private o: FollowUpOptions) {}

  start(ms = POLL_MS): Poller {
    return poll("action follow-ups", ms, async (stopped) => {
      while (!stopped() && (await this.runOne()));
    }, this.o.log);
  }

  /** Takes one due check and runs it; false when none is due. */
  async runOne(): Promise<boolean> {
    const d = await this.o.db.transaction((tx) => this.claim(tx));
    if (!d) {
      await this.o.db.transaction((tx) => this.retire(tx));
      return false;
    }
    const a = (await this.o.db.transaction((tx) => this.store.get(tx, d.id)))!;
    await inFlow(a, () => this.check(d, a));
    return true;
  }

  private async check(d: Due, a: Action): Promise<void> {
    // Refused before any write: there is nothing to check. An executor not yet upgraded does not say it restarted
    // when the rollout passed its progress deadline.
    if (d.event === "failed" && !d.detail?.startsWith(RESTARTED) && d.detail !== "the rollout passed its progress deadline") {
      await this.o.db.transaction((tx) => this.done(tx, d, 2, null));
      return;
    }
    const first = d.checks === 0;
    const [cluster, alert] = await Promise.all([
      this.o.cluster(a),
      d.alert ? this.o.alert(d.alert, d.finishedAt.getTime(), a) : Promise.resolve<AlertCheck>({ status: "unknown", detail: "no alert is tied to this restart" }),
    ]);
    const seen: Seen = { cluster: cluster.status, alert: alert.status };
    const was = d.state;
    const changed = !was || was.untold || was.cluster !== seen.cluster || was.alert !== seen.alert;
    const got = was && worse(was, seen);
    let told = "";
    if (first || changed) {
      try {
        await this.o.cards.post(a.channel, a.threadTs ?? a.cardTs ?? undefined, this.message(d, a, seen, cluster, alert, !!got));
      } catch (err) {
        this.o.log.error({ err, actionId: a.id, tries: d.tries }, "action check not posted");
        if (d.tries < MAX_TRIES) return;
        told = "; its message could not be posted";
      }
    }
    const detail = `cluster=${cluster.status} (${cluster.detail}); alert=${alert.status} (${alert.detail})${cluster.pods.length ? `; not ready: ${cluster.pods.join(" | ")}` : ""}`;
    await this.o.db.transaction(async (tx) => {
      const step = await stepsOf(tx, this.store, this.o.sessionLog, [a.id]);
      // Another replica may have taken over a claim that ran out.
      if (!(await this.done(tx, d, d.checks + 1, told ? { ...seen, untold: true } : seen))) return;
      await step(a, first ? "verified" : "rechecked", "moose", redact(`${detail}${changed ? "" : "; unchanged"}${told}`).text.slice(0, 1000));
    });
    this.o.log.info({ actionId: a.id, check: d.checks + 1, ...seen, changed }, "action checked");
  }

  private message(d: Due, a: Action, seen: Seen, cluster: ClusterCheck, alert: AlertCheck, got: boolean): Card {
    const first = d.checks === 0;
    const lines = [
      `:mag: ${first ? "Check" : "Second check"} after restarting \`${esc(a.namespace)}/${esc(a.name)}\` on \`${esc(a.cluster)}\` (action \`${a.id}\`)`,
      headline(seen),
      ...(d.event === "failed" ? [`• The executor: ${quoted(d.detail ?? "failed", 300)}`] : []),
      `• Cluster: ${CLUSTER_TEXT[seen.cluster]} — ${quoted(cluster.detail, 300)}`,
      `• Alert${d.alert ? ` ${quoted(d.alert.name, 150)}` : ""}: ${ALERT_TEXT[seen.alert]} — ${quoted(alert.detail, 300)}`,
    ];
    const todo = next(d, a, seen);
    if (todo) lines.push(`*Next:* ${todo}`);
    if (got) lines.push(`:rotating_light: ${this.o.service.onCall(a.service).map(mention).join(" ")} this is not healthy, which the first check did not see. Nothing was run again.`);
    else if (first) {
      const at = new Date(Math.max(Date.now(), d.finishedAt.getTime() + this.o.recheckMinutes * 60_000)).toISOString().slice(11, 16);
      lines.push(`${a.approver ? `${who(a.approver)} ` : ""}I check again at ${at} UTC.`);
    }
    // Last, so that a long list cannot push out the next step or the on-call.
    if (cluster.pods.length) lines.push("• Pods not ready:", ...cluster.pods.map((p) => `    – ${quoted(p, 250)}`));
    while (lines.join("\n").length > 3000) lines.pop();
    const text = lines.join("\n");
    return { text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] };
  }

  /** Ends the rows that can never be due: actions that ended without running, and results left too long. */
  private async retire(tx: Tx): Promise<void> {
    await pgTx(tx).query(
      `UPDATE action_follow_ups f SET checks = 2 FROM actions a WHERE a.id = f.action_id AND f.checks < 2 AND (
         a.state IN ('rejected', 'expired', 'void') OR EXISTS (SELECT 1 FROM action_audit e WHERE e.action_id = f.action_id
           AND e.event IN ('succeeded', 'failed', 'unknown') AND e.at <= clock_timestamp() - make_interval(hours => $1)))`,
      [STALE_HOURS],
    );
  }

  private async claim(tx: Tx): Promise<Due | undefined> {
    const { rows } = await pgTx(tx).query<Due>(
      `WITH due AS (
         SELECT f.action_id, e.event, e.detail, e.at FROM action_follow_ups f
         CROSS JOIN LATERAL (SELECT event, detail, at FROM action_audit WHERE action_id = f.action_id AND event IN ('succeeded', 'failed', 'unknown') ORDER BY seq LIMIT 1) e
         WHERE f.checks < 2 AND (f.next_try_at IS NULL OR f.next_try_at <= clock_timestamp())
           AND e.at + make_interval(mins => CASE WHEN f.checks = 1 THEN $2::int WHEN e.event = 'failed' THEN 0 ELSE $1::int END) <= clock_timestamp()
           AND e.at > clock_timestamp() - make_interval(hours => $4)
         ORDER BY e.at LIMIT 1 FOR UPDATE OF f SKIP LOCKED
       )
       UPDATE action_follow_ups f SET next_try_at = clock_timestamp() + make_interval(secs => $3), tries = f.tries + 1
       FROM due WHERE f.action_id = due.action_id
       RETURNING f.action_id AS id, f.alert, f.checks, f.state, f.tries, due.event, due.detail, due.at AS "finishedAt"`,
      [this.o.settleMinutes, this.o.recheckMinutes, CLAIM_SEC, STALE_HOURS],
    );
    return rows[0];
  }

  private async done(tx: Tx, d: Due, checks: number, state: Seen | null): Promise<boolean> {
    const { rowCount } = await pgTx(tx).query("UPDATE action_follow_ups SET checks = $3, state = $4, next_try_at = NULL, tries = 0 WHERE action_id = $1 AND checks = $2", [
      d.id,
      d.checks,
      checks,
      state && JSON.stringify(state),
    ]);
    return rowCount === 1;
  }
}

/** A catalog id: a user, or a user group. */
const mention = (id: string) => (id.startsWith("S") ? `<!subteam^${id}>` : who(id));
