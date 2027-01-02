import { createHash } from "node:crypto";
import { z } from "zod";
import type { CreateTicketSettings } from "../config/create-ticket.js";
import { pgTx } from "../db/index.js";
import type { JiraApi, JiraPart } from "../integrations/jira.js";
import { redact } from "../integrations/redact.js";
import type { CommandRun } from "../runs/types.js";
import { jiraTarget } from "../replies/jira.js";
import type { Json, Transactor, Tx } from "../store/index.js";
import type { ReplyOutbox } from "../store/replies.js";
import type { OnSettled, Tickets } from "../tickets/index.js";
import { rulePart } from "../tickets/patterns.js";
import { factsText, MAX_FACTS } from "./card.js";
import type { ActionService, Proposed } from "./service.js";
import { Retry, type ActionCard, type ActionType, type Queued } from "./types.js";

// The action type `create_ticket` (docs/design/034-platform-boundaries.md §5). A model gives the text; code gives the
// project, the labels, the key and the limits. One issue per key, then at most one comment a day.

export const CREATE_TICKET = "create_ticket";
const ISSUE_TYPE = "Task";
const DAY_MS = 24 * 3600_000;
const MAX_SUMMARY = 200;
/** With the other facts, within what a card shows: what is approved is shown whole. */
const MAX_DESCRIPTION = 2000;

const params = z.strictObject({
  agent: z.string(),
  event: z.string(),
  about: z.string(),
  project: z.string(),
  labels: z.array(z.string()),
  // For `accept`: the subject of the conclusion it rests on, and where its alert is from.
  subject: z.string().max(200).optional(),
  alert: z.strictObject({ baseUrl: z.string(), org: z.string() }).optional(),
  summary: z.string().max(MAX_SUMMARY),
  description: z.string().max(MAX_DESCRIPTION),
});
export type TicketParams = z.infer<typeof params>;

export interface CreateTicketDeps {
  db: Transactor;
  /** Of the source `create_ticket`, whose `settled` is `ticketSettled`. */
  tickets: Tickets;
  /** Behind `gateJira`. */
  jira: Pick<JiraApi, "issue">;
  /** Delivers the comments, with the `jira` sender. */
  outbox: Pick<ReplyOutbox, "add">;
  /** The agents' settings, as configured now. */
  agents: Record<string, CreateTicketSettings>;
  accept?: ActionType<TicketParams>["accept"];
}

interface KeyRow {
  generation: number;
  commentedAt: Date | null;
  declinedAt: Date | null;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const KEY = `SELECT generation, commented_at AS "commentedAt", declined_at AS "declinedAt" FROM ticket_keys WHERE key_hash = $1`;

const card = (p: TicketParams): ActionCard => ({
  title: "Create a Jira ticket",
  subject: p.project,
  facts: [
    ["Summary", p.summary],
    ["Description", p.description],
    ["Labels", p.labels.join(", ") || "none"],
    ["About", p.about],
  ],
  summary: `Create a ticket in ${p.project}: ${p.summary}`,
});

export function createTicketType(d: CreateTicketDeps): ActionType<TicketParams> {
  // src/tickets/ gets the sum; each agent's own limit is counted from its actions.
  const total = Object.values(d.agents).reduce((n, s) => n + s.maxPerDay, 0);

  async function prepare(p: TicketParams, actionId: string): Promise<(tx: Tx) => Promise<Queued>> {
    const s = Object.hasOwn(d.agents, p.agent) ? d.agents[p.agent] : undefined;
    const id = hash(p.about);
    const at = (generation: number) => `${p.about}#${generation}`;
    const read = await d.db.transaction(async (tx) => {
      const generation = (await pgTx(tx).query<KeyRow>(KEY, [id])).rows[0]?.generation ?? 0;
      return { generation, ticket: await d.tickets.find(tx, CREATE_TICKET, at(generation)) };
    });
    // A failed read is no answer: it throws, and the action is tried again.
    const issue = read.ticket?.state === "created" ? await d.jira.issue(read.ticket.issue!.id) : undefined;

    return async (tx) => {
      const db = pgTx(tx);
      await db.query("INSERT INTO ticket_keys (key_hash, key) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, p.about]);
      const key = (await db.query<KeyRow>(`${KEY} FOR UPDATE`, [id])).rows[0]!;
      await d.tickets.lock(tx, CREATE_TICKET);
      const ticket = await d.tickets.find(tx, CREATE_TICKET, at(key.generation));
      if (key.generation !== read.generation || ticket?.state !== read.ticket?.state) throw new Retry();
      if (!s) return { state: "failed", detail: "nothing was done: the agent files no tickets any more" };

      let generation = key.generation;
      // It ends with that ticket, so this thread learns what became of it.
      if (ticket?.state === "pending" || ticket?.state === "creating" || (ticket?.state === "unknown" && !ticket.settled))
        return { state: "waiting", ticketId: ticket.id, detail: "a ticket for this is being filed already" };
      if (ticket?.state === "created") {
        const known = ticket.issue!;
        // The action names the ticket, so that `flow` finds both flows.
        const done = (detail: string): Queued => ({ state: "succeeded", ticketId: ticket.id, detail });
        const old = known.key;
        const here = issue?.project === p.project;
        if (here && !issue.done) {
          const recent = key.commentedAt && Date.now() - key.commentedAt.getTime() < DAY_MS;
          await db.query("UPDATE ticket_keys SET declined_at = NULL, commented_at = $2 WHERE key_hash = $1", [id, recent ? key.commentedAt : new Date()]);
          if (recent) return done(`${old} is open and had a comment within a day: nothing added`);
          const parts: JiraPart[] = [{ md: "Reported again (not reviewed):" }, { text: p.summary }, { text: p.description }];
          await d.outbox.add(tx, { idempotencyKey: `create_ticket:${actionId}`, sessionId: `ticket:${id}`, target: jiraTarget(known.id), body: { parts } as unknown as Json });
          return done(`${old} is open: a comment is queued`);
        }
        if (here && issue.resolution && s.again.fixedResolutions.includes(issue.resolution)) {
          if (!issue.resolvedAt || Date.now() - issue.resolvedAt.getTime() < DAY_MS) return done(`${old} was fixed within a day: nothing done`);
        } else {
          // Closed otherwise, deleted, moved or not visible: someone decided so.
          const since = key.declinedAt ?? new Date();
          await db.query("UPDATE ticket_keys SET declined_at = $2 WHERE key_hash = $1", [id, since]);
          const until = new Date(since.getTime() + s.again.declinedDays * DAY_MS);
          if (Date.now() < until.getTime()) return done(`not filed: ${old} was closed or is gone, which holds until ${until.toISOString().slice(0, 10)}`);
        }
        generation++;
      }

      // Under the source's lock, as `request` counts its own.
      const { rows } = await db.query<{ n: number }>(
        `SELECT count(DISTINCT t.id)::int AS n FROM actions a JOIN tickets t ON t.id = a.ticket_id
         WHERE a.type = 'create_ticket' AND a.route = $1 AND a.state IN ('waiting', 'succeeded', 'unknown')
           AND (t.state IN ('pending', 'creating') OR (t.state IN ('unknown', 'created') AND t.called_at > clock_timestamp() - interval '1 day'))
           -- Not the actions that only joined a ticket: their step says so.
           AND EXISTS (SELECT 1 FROM action_audit u WHERE u.action_id = a.id AND u.event = 'claimed' AND u.detail IS NULL)`,
        [p.agent],
      );
      const over: Queued = { state: "failed", detail: `nothing was filed: the agent is at its maxPerDay (${s.maxPerDay})` };
      if (rows[0]!.n >= s.maxPerDay) return over;
      const before = generation > 0 ? (await d.tickets.find(tx, CREATE_TICKET, at(generation - 1)))?.issue?.key : undefined;
      const description: JiraPart[] = [{ md: "Proposed by an agent; the text below is not reviewed." }, { text: p.description }, ...(before ? [{ md: `Filed before as ${before}.` }] : [])];
      const r = await d.tickets.request(tx, { source: CREATE_TICKET, key: at(generation), project: p.project, type: ISSUE_TYPE, summary: p.summary, description, labels: p.labels }, total);
      if (r.outcome === "over_limit") return over;
      if (r.outcome !== "queued") return { state: "failed", detail: `nothing was done: an earlier try may have created an issue (label moose-ref-${r.id})` };
      await db.query("UPDATE ticket_keys SET generation = $2, commented_at = NULL, declined_at = NULL WHERE key_hash = $1", [id, generation]);
      return { state: "waiting", ticketId: r.id };
    };
  }

  return {
    name: CREATE_TICKET,
    params,
    targets: () => [],
    scope: () => ({ environment: "", production: false }),
    approvers: { from: "route" },
    unattended: true,
    // A retried run words it anew: one per agent, event and key.
    once: ({ event, about }) => ({ event, about }),
    ...(d.accept && { accept: d.accept }),
    card,
    run: { by: "queue", prepare },
  };
}

/** `settled` of the source `create_ticket`: ends the actions that wait for the issue. */
export const ticketSettled =
  (service: () => ActionService): OnSettled =>
  (tx, s) =>
    service().settle(
      tx,
      s.id,
      s.state === "created"
        ? { outcome: "succeeded", detail: `filed as ${s.issue!.key}` }
        : s.state === "failed"
          ? { outcome: "failed", detail: s.error ?? "Jira did not create it" }
          : { outcome: "unknown", detail: `it may exist, under the label ${s.label}: ${s.error ?? "no answer"}` },
    );

/** What code knows of the event that started the run. */
export interface TicketEvent {
  id: string;
  alert?: { baseUrl: string; org: string; alertName: string };
  /** Of an event that is no alert: what its schema names as its subject. */
  subject?: string;
}

/** Why `requires` is not met. The latest matching command counts, and only what it said of this event. */
export function unmet(requires: CreateTicketSettings["requires"], commands: readonly CommandRun[], eventId: string): string | undefined {
  for (const r of requires) {
    const what = `\`${r.argv.join(" ")}\` of the pack ${r.pack}`;
    const ran = commands.findLast((c) => c.pack === r.pack && r.argv.every((a, i) => c.argv[i] === a));
    if (!ran) return `${what} has not run`;
    const out = ran.stdout.trimEnd();
    let said: unknown;
    try {
      said = JSON.parse(out.slice(out.lastIndexOf("\n") + 1));
    } catch {
      said = undefined;
    }
    const { check, event } = (said ?? {}) as { check?: unknown; event?: unknown };
    // One that did not run to its end may have no digest.
    if (ran.exitCode !== -1 && ran.digest !== r.digest) return `the pack ${r.pack} has changed since its check was reviewed`;
    if (ran.exitCode !== 0 || check !== "passed" || event !== eventId) return `${what} did not pass for this event`;
  }
  return undefined;
}

/** One key per rule, else per alert. Only code's fields: no model names any of them. */
export function ticketKey(about: string, rules: CreateTicketSettings["key"]["rules"], event: TicketEvent): string | undefined {
  const a = event.alert;
  // A subject is an object here, so that it equals no key of a rule or an alert.
  if (!a) return event.subject ? JSON.stringify([about, { subject: event.subject }]) : undefined;
  for (const r of rules) {
    if ((r.platform && r.platform !== a.baseUrl) || !r.orgs.includes(a.org)) continue;
    for (const pattern of r.names) {
      const rule = rulePart(pattern, a.alertName);
      if (rule !== undefined) return JSON.stringify([about, r.id, rule]);
    }
  }
  return JSON.stringify([about, a.baseUrl, a.org, a.alertName]);
}

export interface TicketProposal {
  agent: string;
  settings: CreateTicketSettings;
  /** `triage.platforms`: an alert from any other is no ground for a write. */
  platforms: readonly { baseUrl: string; orgs: Record<string, unknown> }[];
  event: TicketEvent;
  /** The subject of the conclusion that started the run, if one did. */
  subject?: string | undefined;
  /** The model's. */
  summary: string;
  description: string;
  commands: readonly CommandRun[];
  channel: string;
  threadTs?: string | undefined;
  runCall?: string | undefined;
}

/** Whether the platforms list the alert's platform and org. */
export const listed = (platforms: TicketProposal["platforms"], a: { baseUrl: string; org: string }): boolean => platforms.some((p) => p.baseUrl === a.baseUrl && Object.hasOwn(p.orgs, a.org));

export async function proposeTicket(service: ActionService, o: TicketProposal): Promise<Proposed> {
  const refuse = (why: string): Proposed => {
    service.count(CREATE_TICKET, o.settings.mode, "refused");
    return { ok: false, message: `No proposal: ${why}.` };
  };
  const { alert } = o.event;
  if (alert && !listed(o.platforms, alert)) return refuse("the alert's platform and org are not configured");
  const summary = redact(o.summary.replace(/\s+/g, " ").trim()).text;
  const description = redact(o.description.trim()).text;
  if (!summary || !description) return refuse("a ticket needs a summary and a description");
  if (summary.length > MAX_SUMMARY || description.length > MAX_DESCRIPTION) return refuse(`a summary has at most ${MAX_SUMMARY} characters and a description ${MAX_DESCRIPTION}`);
  const why = unmet(o.settings.requires, o.commands, o.event.id);
  if (why) return refuse(why);
  const key = ticketKey(o.settings.about ?? o.agent, o.settings.key.rules, o.event);
  if (!key) return refuse("the event names nothing a ticket could be about");
  // Where redaction changes it, a hash keeps two apart that differ only there.
  const shown = redact(key).text;
  const about = shown === key ? key : `${shown}#${hash(key).slice(0, 8)}`;
  const p: TicketParams = {
    agent: o.agent,
    event: o.event.id,
    ...(o.subject !== undefined && { subject: o.subject }),
    ...(alert && { alert: { baseUrl: alert.baseUrl, org: alert.org } }),
    about,
    project: o.settings.project,
    labels: o.settings.labels,
    summary,
    description,
  };
  const over = factsText(card(p)).length - MAX_FACTS;
  if (over > 0) return refuse(`its text does not fit on a card: shorten the description by ${over} characters or more (\`<\`, \`>\` and \`&\` each count as several)`);
  return service.proposeAction({ type: CREATE_TICKET, params: p, route: o.agent, requester: o.agent, reason: summary, channel: o.channel, threadTs: o.threadTs, runCall: o.runCall });
}
