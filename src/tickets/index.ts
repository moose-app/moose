import type { Logger } from "pino";
import { poll, type Poller } from "../db/poll.js";
import { JiraError, safeParts, safeText, type JiraApi } from "../integrations/jira.js";
import { inFlow } from "../sessions/cause.js";
import type { Transactor, Tx } from "../store/index.js";
import { WriteRefused } from "../write-controls/gate.js";
import { PgTickets, type Issue, type Leased, type NewTicket, type TicketState } from "./store.js";

export type { Issue, NewTicket, TicketState } from "./store.js";

// Creates a Jira issue exactly once for whoever asks (docs/design/032 §4, "Creating once"). Jira has no idempotency key,
// so the row comes first, and after a lost answer the issue is looked for by a label made from the row's id.

const POLL_MS = 15_000;
/** Issues being created or looked for at once on a replica. */
const AT_ONCE = 4;
/** Past the write gate, a call of 15 s and what `saved` waits. */
const LEASE_MS = 2 * 60_000;
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
/** Between two searches, and between two tries under a stop. */
const AGAIN_MS = 60_000;
const SAVE_TRIES = 4;
/** Jira's limit, in UTF-16 units to be safe. */
const MAX_SUMMARY = 255;

/** What became of a ticket. */
export interface Settled {
  /** As `request` returned it. */
  id: string;
  /** `unknown`: it may exist, under the label `label`; it is not created again unless it is requested again a day later. */
  state: "created" | "failed" | "unknown";
  label: string;
  issue?: Issue;
  /** Redacted. */
  error?: string;
}

/**
 * Runs in the transaction that records the outcome. When it throws, the outcome is not recorded and is found again
 * later, so it may write but not call anyone. The ticket's row is locked: see `request`.
 */
export type OnSettled = (tx: Tx, s: Settled) => Promise<void>;

export interface TicketsOptions {
  db: Transactor;
  /** Behind `gateJira`: a stop holds the work. */
  jira: Pick<JiraApi, "create" | "findByLabel">;
  log: Pick<Logger, "info" | "warn" | "error">;
  /**
   * By `source`. Rows of any other source are left alone: in a rolling update, a replica that cannot tell a caller must
   * not take its ticket.
   */
  settled: Record<string, OnSettled>;
}

/** `queued`: it will be created. `waiting`: an earlier request still is. `over_limit`: nothing was stored. */
export type Requested = { outcome: "queued" | "waiting" | "unknown"; id: string } | { outcome: "created"; id: string; issue: Issue } | { outcome: "over_limit" };

const labelOf = (id: string) => `moose-ref-${id}`;

export class Tickets {
  private store = new PgTickets();

  constructor(private o: TicketsOptions) {}

  /** For a caller with a count of its own to hold while it asks. */
  async lock(tx: Tx, source: string): Promise<void> {
    await this.store.lock(tx, source);
  }

  /** The issue asked for under this key, its row locked; see `request` for the order of locks. `settled`: its outcome is recorded. */
  async find(tx: Tx, source: string, key: string): Promise<{ id: string; state: TicketState; settled: boolean; issue?: Issue } | undefined> {
    const row = await this.store.find(tx, source, key, DAY_MS);
    return row && { id: row.id, state: row.state, settled: row.settled, ...(row.issueKey && { issue: { id: row.issueId!, key: row.issueKey } }) };
  }

  /**
   * Asks for an issue in the caller's transaction. The same `source` and `key` again changes nothing, but for a failed
   * one, which is tried again with this text, and for one unknown for over a day, which is searched for once more and
   * then created. Within `perDay` issues of the source in any 24 hours; those that wait count too. Call it before
   * locking a row that `settled` writes: the other order can deadlock.
   */
  async request(tx: Tx, t: NewTicket, perDay: number): Promise<Requested> {
    const { source, key } = t;
    await this.store.lock(tx, source);
    const known = await this.store.find(tx, source, key, DAY_MS);
    if (known && !known.again) {
      if (known.state === "created") return { outcome: "created", id: known.id, issue: { id: known.issueId!, key: known.issueKey! } };
      return { outcome: known.state === "unknown" ? "unknown" : "waiting", id: known.id };
    }
    if ((await this.store.today(tx, source)) >= perDay) return { outcome: "over_limit" };
    const summary = safeText(t.summary).replace(/\s+/g, " ").trim();
    const cut = summary.slice(0, MAX_SUMMARY - 1).replace(/[\ud800-\udbff]$/, "");
    const put = { ...t, summary: summary.length > MAX_SUMMARY ? `${cut}…` : summary, description: safeParts(t.description) };
    const id = await this.store.put(tx, put, safeText(key));
    return { outcome: "queued", id };
  }

  start(ms = POLL_MS): Poller {
    return poll(
      "ticket creation",
      ms,
      async (stopped) => {
        while (!stopped() && (await this.runDue(stopped)));
      },
      this.o.log,
    );
  }

  /** Works on the rows that are due; false when there is none. */
  async runDue(stopped = () => false): Promise<boolean> {
    const sources = Object.keys(this.o.settled);
    if (!sources.length) return false;
    const due = await this.o.db.transaction((tx) => this.store.claim(tx, sources, AT_ONCE, LEASE_MS));
    await Promise.all(
      due.map((t) =>
        inFlow(t, () => this.run(t, stopped).catch((err: unknown) => this.o.log.error({ err, ticket: t.id, source: t.source }, "ticket: outcome not saved; looked for once the lease ends"))),
      ),
    );
    return due.length > 0;
  }

  private async run(t: Leased, stopped: () => boolean): Promise<unknown> {
    if (t.state === "creating") return this.create(t);
    let found: Awaited<ReturnType<JiraApi["findByLabel"]>>;
    try {
      found = await this.o.jira.findByLabel(labelOf(t.id));
    } catch (err) {
      // It proves nothing, so this may go on for longer than searches that find nothing.
      const error = safeText((err as Error).message);
      this.o.log.warn({ ...this.ctx(t), error }, "ticket: search failed; trying again");
      const waited = t.state === "pending" ? t.sinceMs : t.lostMs;
      if (waited > DAY_MS) return this.settle(t, { state: "unknown", error });
      return this.save(t, (tx) => this.store.search(tx, t, Math.max(AGAIN_MS, retryAfter(err)), error));
    }
    if (found?.id) return this.settle(t, { state: "created", issue: { id: found.id, key: found.key } });
    if (t.state === "pending") {
      // Shutdown has no time for another call.
      if (stopped()) return this.save(t, (tx) => this.store.later(tx, t, 0, "Moose restarted", true));
      if (!(await this.o.db.transaction((tx) => this.store.creating(tx, t, LEASE_MS)))) return;
      return this.create({ ...t, state: "creating" });
    }
    const error = "Jira gave no answer, and the issue is not found";
    if (t.lostMs > HOUR_MS) return this.settle(t, { state: "unknown", error });
    return this.save(t, (tx) => this.store.search(tx, t, AGAIN_MS, error));
  }

  private async create(t: Leased): Promise<unknown> {
    let issue: Awaited<ReturnType<JiraApi["create"]>>;
    try {
      issue = await this.o.jira.create({ project: t.project, type: t.type, summary: t.summary, description: t.description, labels: [...t.labels, labelOf(t.id)] });
      if (!issue.id) throw new JiraError("Jira's answer has no issue id");
    } catch (err) {
      const error = safeText((err as Error).message);
      if (err instanceof WriteRefused) return this.save(t, (tx) => this.store.later(tx, t, AGAIN_MS, error, true));
      const outcome = err instanceof JiraError ? err.outcome : "lost";
      this.o.log.warn({ ...this.ctx(t), error, outcome }, "ticket: not created, or not known to be");
      if (outcome === "refused" || (outcome === "later" && t.sinceMs > DAY_MS)) return this.settle(t, { state: "failed", error });
      if (outcome === "later") return this.save(t, (tx) => this.store.later(tx, t, wait(err, t), error, false));
      return this.save(t, (tx) => this.store.search(tx, t, AGAIN_MS, error));
    }
    return this.settle(t, { state: "created", issue: { id: issue.id, key: issue.key } });
  }

  private async settle(t: Leased, r: { state: Settled["state"]; issue?: Issue; error?: string }): Promise<void> {
    const saved = await this.save(t, async (tx) => {
      if (!(await this.store.settle(tx, t, r))) return false;
      await this.o.settled[t.source]!(tx, { id: t.id, label: labelOf(t.id), ...r });
      return true;
    });
    if (saved) this.o.log[r.state === "created" ? "info" : "error"]({ ...this.ctx(t), ...r }, `ticket: ${r.state}`);
  }

  /** Tries a few times: an outcome that is not saved costs an hour of searching, and maybe the ticket. */
  private async save(t: Leased, write: (tx: Tx) => Promise<boolean>): Promise<boolean> {
    for (let i = 1; ; i++) {
      try {
        const held = await this.o.db.transaction(write);
        if (!held) this.o.log.info(this.ctx(t), "ticket: taken over by another replica, or saved already");
        return held;
      } catch (err) {
        if (i >= SAVE_TRIES) throw err;
        await new Promise((r) => setTimeout(r, i * 1000).unref());
      }
    }
  }

  private ctx(t: Leased) {
    return { ticket: t.id, source: t.source, project: t.project, tries: t.tries };
  }
}

const retryAfter = (err: unknown) => (err instanceof JiraError ? (err.retryAfterMs ?? 0) : 0);

/** As long as Jira asks for, and longer with each try up to an hour. */
const wait = (err: unknown, t: Leased) => Math.max(retryAfter(err), Math.min(HOUR_MS, AGAIN_MS * 2 ** Math.min(t.tries - 1, 10)));
