import { createHash } from "node:crypto";
import type { Logger } from "pino";
import type { Config } from "../config/index.js";
import { poll, type Poller } from "../db/poll.js";
import { redact } from "../integrations/redact.js";
import type { SlackReader } from "../integrations/slack.js";
import type { Transactor } from "../store/index.js";
import { firingKey, type AlertEvent } from "../triage/event.js";
import type { TriageOutput } from "../triage/output.js";
import type { AlertThread } from "../triage/state.js";
import type { Replay, ReplayedFiring } from "./replay.js";
import { ruleKey } from "./rules.js";
import { PgRuleTickets, type Due, type Result } from "./store.js";

// Tickets for faulty alert rules (docs/design/032-ticket-driven-fixes.md), phase 1a: the shadow. A full triage that
// blames the alert's rule is stored; ten minutes later the rule is replayed and the result recorded. It writes to
// PostgreSQL and the log only.

/** Time for an incident update or a person to contradict the triage. */
const WAIT_MS = 10 * 60_000;
const POLL_MS = 15_000;
/** Replays at once on a replica. */
const AT_ONCE = 4;
/** Past the longest replay: two rounds of calls of 30 s. */
const LEASE_MS = 3 * 60_000;
const DAY_MS = 24 * 3600_000;
const RETRY_MS = 5 * 60_000;
const MAX_RETRY_MS = 3600_000;
/** A row left longer, as with the mode off meanwhile: O2 may no longer have the data, which would look like "does not fire". */
const STALE_MS = 2 * DAY_MS;
/** Tries to save what ends a row's wait: nothing sends it again. */
const TRIES = 4;

/** Slack's client may wait out a rate limit for minutes. */
const CHANNEL_MS = 5_000;

/** Ratings that say the triage was wrong. */
const AGAINST = new Set(["down", "real", "wrong"]);

/** What the full run, or an incident's update, answered. */
export interface Conclusion {
  event: AlertEvent;
  /** The triage's run record. */
  record: string;
  out: TriageOutput;
  /** A cluster is listed as unread. */
  unread: boolean;
  /** The Slack threads that show the answer, the alert's own when absent. */
  threads?: AlertThread[];
  /** `threads` joined after the triage had concluded: the firing is recorded unless it is already. */
  late?: boolean;
  /** When `triage again` asked for this triage, in seconds; absent for the alert's own. */
  asked?: number;
}

/** Whether the triage alone calls for a ticket (§2). That the alert is its incident's primary, the store checks. */
export const qualifies = ({ event, out, unread }: Conclusion): boolean =>
  out.verdict === "false_positive" && out.confidence === "high" && out.rule_fault === "defect" && !!out.rule?.trim() && event.identity === "o2" && !unread;

/** Whether the channel's content may be kept. A kind Slack does not tell counts as private. */
export const mayKeep = async (cfg: { slack: Pick<Config["slack"], "allowPrivateChannels"> }, slack: Pick<SlackReader, "channel">, channel: string): Promise<boolean> =>
  cfg.slack.allowPrivateChannels || (await slack.channel(channel)).kind === "public";

export interface RuleTicketsOptions {
  cfg: Pick<Config, "ruleTickets" | "triage">;
  db: Transactor;
  /** The replay (replay.ts). */
  replay: (f: ReplayedFiring) => Promise<Replay>;
  /** `mayKeep`. */
  allowed: (channel: string) => Promise<boolean>;
  /** The record name of a firing. */
  idOf: (e: AlertEvent) => string;
  log: Pick<Logger, "info" | "warn" | "error">;
  waitMs?: number;
  retryMs?: number;
}

export class RuleTickets {
  private store = new PgRuleTickets();
  private tickets = new Map<string, number>();
  private replays = new Map<string, number>();
  private saving = new Set<Promise<void>>();

  constructor(private o: RuleTicketsOptions) {}

  start(ms = POLL_MS): Poller {
    return poll("rule replays", ms, async (stopped) => {
      while (!stopped() && (await this.runDue()));
    }, this.o.log);
  }

  /**
   * Never throws. One that qualifies is tried once: the rule's next firing is another chance. Any other may have to end
   * a row's wait, so it is tried again, for longer than a reply should wait.
   */
  concluded(c: Conclusion): Promise<void> {
    // A thread someone asked about is no firing.
    if (c.event.identity === "request") return Promise.resolve();
    // A late thread shows an answer of an unknown time: any other is newer.
    const saving = this.conclude(c, c.late ? 0 : Date.now()).finally(() => this.saving.delete(saving));
    this.saving.add(saving);
    return saving;
  }

  private async conclude(c: Conclusion, at: number): Promise<void> {
    const { event, record } = c;
    const good = qualifies(c);
    const listed = (c.threads ?? [event]).filter((t) => this.o.cfg.ruleTickets.channels.includes(t.channel));
    if (!listed[0] && good && !c.late) count(this.tickets, "unlisted_channel");
    // Only O2's alerts have rows that wait.
    const overturns = !good && !c.late && event.identity === "o2";
    const ctx = { ...(listed[0] && { channel: listed[0].channel, ts: listed[0].ts }), record };
    try {
      await tried(overturns ? TRIES : 1, async () => {
        // Whatever the channel, and before Slack is asked about it.
        if (overturns && (await this.o.db.transaction((tx) => this.store.overturn(tx, { id: this.o.idOf(event), asked: c.asked ?? 0, at })))) {
          count(this.tickets, "dropped");
          this.o.log.info(ctx, "rule ticket: dropped, a newer conclusion does not call for one");
        }
        if (listed[0]) await this.record(c, good, at, listed);
      });
    } catch (err) {
      count(this.tickets, "error");
      this.o.log.error({ err, ...ctx, qualifies: good }, "rule ticket: firing not recorded");
    }
  }

  private async record(c: Conclusion, good: boolean, at: number, listed: AlertThread[]): Promise<void> {
    const { event, record, out } = c;
    const asked = await Promise.allSettled(listed.map((t) => inTime(this.o.allowed(t.channel))));
    const shown = listed[asked.findIndex((a) => a.status === "fulfilled" && a.value)];
    if (!shown) {
      const failed = asked.find((a) => a.status === "rejected");
      if (failed) throw failed.reason;
      if (good) count(this.tickets, "private_channel");
      this.o.log.warn({ channel: listed[0]!.channel, ts: listed[0]!.ts, record }, "rule ticket: the channel is private or cannot be seen, and slack.allowPrivateChannels does not allow it; nothing recorded");
      return;
    }
    const { channel, ts } = shown;
    const key = safeKey(ruleKey(this.o.cfg.ruleTickets.rules, event));
    const text = (s: string) => redact(s).text;
    const answer = good && { summary: text(out.summary), cause: text(out.cause), rule: text(out.rule!), actions: out.actions.map((a) => ({ action: text(a.action), who: text(a.who) })) };
    const id = this.o.idOf(event);
    // Exact for O2's alerts: it finds the alert in its incident, and holds the group's labels, which are kept too.
    const firing = event.identity === "o2" ? firingKey(event) : name(firingKey(event));
    const done = await this.o.db.transaction((tx) =>
      this.store.conclude(tx, { id, firing, record, ruleKey: key, alertName: name(event.alertName), event, channel, ts, late: c.late ?? false, asked: c.asked ?? 0, at, verdict: out.verdict, ruleFault: out.rule_fault, ...(answer && { answer }) }, this.o.waitMs ?? WAIT_MS),
    );
    if (done === "known") return;
    if (done !== "recorded") count(this.tickets, done);
    this.o.log.info({ channel, ts, record, rule: key, verdict: out.verdict, ruleFault: out.rule_fault, result: done }, "rule ticket: firing recorded");
  }

  /** A person's rating of a triage; one that says it was wrong ends the wait. Never throws. */
  async rated(record: string, rating: string): Promise<void> {
    if (!AGAINST.has(rating)) return;
    // The reply may be up before its firing is saved.
    await Promise.all(this.saving);
    try {
      if (await tried(TRIES, () => this.o.db.transaction((tx) => this.store.rated(tx, record, rating)))) {
        count(this.tickets, "dropped");
        this.o.log.info({ record, rating }, "rule ticket: dropped, a person rated the triage as wrong");
      }
    } catch (err) {
      this.o.log.error({ err, record, rating }, "rule ticket: rating not saved");
    }
  }

  /** Replays the rows that are due; false when there is none. */
  async runDue(): Promise<boolean> {
    const due = await this.o.db.transaction((tx) => this.store.claim(tx, AT_ONCE, LEASE_MS));
    await Promise.all(due.map((d) => this.run(d)));
    return due.length > 0;
  }

  private async run(d: Due): Promise<void> {
    const ctx = { rule: d.ruleKey, record: d.record, channel: d.channel, tries: d.tries };
    const platform = this.o.cfg.triage.platforms.find((p) => p.baseUrl === d.baseUrl);
    const server = platform && Object.hasOwn(platform.orgs, d.org) ? platform.orgs[d.org] : undefined;
    let result: Result;
    if (!server) result = { outcome: "not_possible", reasons: ["its O2 platform and org are no longer in triage.platforms"] };
    else if (d.ageMs > STALE_MS) result = { outcome: "not_possible", reasons: ["not replayed in time"] };
    else {
      const r = await this.o.replay({ server, alertId: d.alertId, onset: d.onset, labels: d.labels });
      if (r.outcome === "early") return this.o.db.transaction((tx) => this.store.retry(tx, d, Math.max(0, r.until.getTime() - Date.now()), r.until));
      if (r.outcome === "down") {
        count(this.replays, "o2_down");
        if (d.ageMs < DAY_MS + (this.o.waitMs ?? WAIT_MS)) {
          const wait = Math.min(MAX_RETRY_MS, (this.o.retryMs ?? RETRY_MS) * 2 ** Math.min(d.tries - 1, 10));
          this.o.log.warn({ ...ctx, error: r.error, retryInSec: wait / 1000 }, "rule replay: O2 did not answer; trying again");
          return this.o.db.transaction((tx) => this.store.retry(tx, d, wait));
        }
        result = { outcome: "not_possible", reasons: [`O2 did not answer for a day: ${r.error}`] };
      } else {
        const refusals = r.outcome === "refused" ? r.refusals : [];
        for (const outcome of refusals.length ? new Set(refusals.map((x) => x.code)) : [r.outcome]) count(this.replays, outcome);
        result = {
          outcome: r.outcome === "refused" ? "not_possible" : r.outcome,
          reasons: refusals.map((x) => `${x.code}: ${x.detail}`),
          ...(r.settings && { settings: r.settings }),
          ...(r.checks && { checks: r.checks }),
        };
      }
    }
    const saved = await this.o.db.transaction((tx) => this.store.finish(tx, d, result));
    if (saved === "lost") return this.o.log.info(ctx, "rule ticket: replay result not kept, the firing was dropped or taken over meanwhile");
    if (saved === "dropped") {
      count(this.tickets, "dropped");
      return this.o.log.info(ctx, "rule ticket: dropped, the alert joined another one's incident");
    }
    count(this.tickets, TICKET_OUTCOME[result.outcome]);
    this.o.log.info({ ...ctx, project: this.o.cfg.ruleTickets.project, outcome: result.outcome, reasons: result.reasons, checks: result.checks }, `rule ticket (shadow): ${SAYS[result.outcome]}`);
  }

  /** Prometheus lines for GET /metrics. */
  render(): string[] {
    return [
      "# HELP moose_rule_tickets_total Triages that blame the alert's rule, by what became of the ticket (shadow: none is filed).",
      "# TYPE moose_rule_tickets_total counter",
      ...[...this.tickets].map(([outcome, n]) => `moose_rule_tickets_total{outcome="${outcome}"} ${n}`),
      "# HELP moose_rule_replays_total Replays of alert rules, by stage and outcome or why the rule is not covered.",
      "# TYPE moose_rule_replays_total counter",
      ...[...this.replays].map(([outcome, n]) => `moose_rule_replays_total{stage="ticket",outcome="${outcome}"} ${n}`),
    ];
  }
}

const name = (s: string) => redact(s, { names: true }).text;

/** The key as it is stored and logged. Where redaction changes it, a hash keeps two rules apart that differ only there. */
function safeKey(key: string): string {
  const safe = name(key);
  return safe === key ? key : `${safe}#${createHash("sha256").update(key).digest("hex").slice(0, 8)}`;
}

const TICKET_OUTCOME = { fires: "would_file", does_not_fire: "not_reproduced", not_possible: "not_possible" } as const;
const SAYS = { fires: "would be filed", does_not_fire: "not filed, the replay does not reproduce the firing", not_possible: "not filed, the rule cannot be replayed" } as const;

/** `run`, up to `tries` times, a second longer apart each time. */
async function tried<T>(tries: number, run: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await run();
    } catch (err) {
      if (i >= tries) throw err;
      await new Promise((r) => setTimeout(r, i * 1000).unref());
    }
  }
}

async function inTime<T>(p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("Slack did not say in time whether the channel is private")), CHANNEL_MS)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const count = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
