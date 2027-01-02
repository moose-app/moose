import type { Logger } from "pino";
import { poll } from "../db/poll.js";
import { DatabaseUnavailable } from "../db/tx.js";
import type { Config } from "../config/index.js";
import { esc } from "../integrations/mrkdwn.js";
import { resolveRequesterIdentity, type SlackReader } from "../integrations/slack.js";
import type { Task } from "../task.js";
import { threadOf } from "./commands.js";
import { ARGUMENT, FlowQuery, REASONS, type Asked, type Flow, type Flows, type FlowsOptions, type Reason, type Status, type Step, type Wait } from "./flows.js";
import type { Places } from "./places.js";

// Slack `flow`, the task API's read and the metric `moose_flows_stuck` (docs/design/034-platform-boundaries.md §4). Code only, never the model.

export const FLOW_TRIGGERS = [`flow(?:\\s+(?:${ARGUMENT}))?`];
export const FLOW_USAGE = "`flow` in a thread says what its events have set off and what that waits for; `flow <id>`, `flow <ticket key>` and `flow <merge request link>` work anywhere.";

const COMMAND = new RegExp(`^\\s*flow(?:\\s+(${ARGUMENT}))?[\\s.!?]*$`, "i");
const NAMED = new RegExp(`^(?:${ARGUMENT})$`, "i");
const REFUSED = "Only company members can ask about flows: not guests, external or app accounts.";
/** One text for all of these, so that it does not confirm a flow that the asker may not see. */
const NONE = "I know of no flow for that. Either nothing of it is stored, or none of it is in a place whose content may be shown here.";
const MAX_FLOWS = 5;
const MAX_STEPS = 12;
const STATS_MS = 60_000;

const utc = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
const code = (s: string) => `\`${esc(s.replaceAll("`", "'"))}\``;

export interface FlowsConfig {
  identity: Pick<Config["identity"], "emailDomains">;
  gitlab?: Pick<NonNullable<Config["gitlab"]>, "baseUrl"> | undefined;
  github?: Pick<NonNullable<Config["github"]>, "webUrl"> | undefined;
}

export function createFlows(o: FlowsOptions & { places: Pick<Places, "team">; cfg: FlowsConfig; log: Pick<Logger, "info" | "error"> }) {
  const query = new FlowQuery(o);
  let stuck: Record<Reason, number> | undefined;
  const poller = poll(
    "stuck flows",
    STATS_MS,
    async () => {
      try {
        stuck = await query.stuck();
      } catch (err) {
        // An old count would pass for a healthy one.
        stuck = undefined;
        throw err;
      }
    },
    o.log,
  );

  async function run(task: Task, slack: SlackReader): Promise<string> {
    const asked = askedFor(task, o.cfg);
    if (!asked) return FLOW_USAGE;
    if (task.viaApp) return "That has to be typed by you in Slack, not posted by an app.";
    const who = await resolveRequesterIdentity(slack, task.actor.id, o.cfg.identity.emailDomains);
    if (!who.ok && who.reason !== "email_missing") {
      return who.reason === "lookup_failed" || who.reason === "lookup_unavailable" ? "I couldn't ask Slack about your account; try again shortly." : REFUSED;
    }
    const team = (await slack.botWorkspace?.().catch(() => undefined))?.teamId;
    if (!team) return "I couldn't ask Slack which workspace this is; try again shortly.";
    try {
      const { flows, more } = await query.find(asked, { team, channel: task.reply.channel });
      return render(flows, more, "thread" in asked);
    } catch (err) {
      if (!(err instanceof DatabaseUnavailable)) throw err;
      o.log.error({ err: err.message }, "flow command failed");
      return "I can't reach the database right now; try again shortly.";
    }
  }

  /** For the task API: as anyone in the company may read it, whoever asks. */
  async function read(about: string): Promise<Flows | "unclear" | "no_workspace"> {
    const asked = searched(about, o.cfg);
    if (!asked) return "unclear";
    const team = await o.places.team();
    if (!team) return "no_workspace";
    const { flows, more } = await query.find(asked, { team, company: true });
    // `more` alone would tell that there is something.
    return { flows: flows.map((f) => ({ ...f, steps: f.steps.map(unmentioned) })), more: more && flows.length > 0 };
  }

  return {
    run,
    read,
    stop: () => poller.stop(),
    /** As of the last minute; nothing while the database does not answer. */
    render: (): string[] =>
      stuck
        ? ["# HELP moose_flows_stuck Flows with a step that is stuck, by reason (all Pods).", "# TYPE moose_flows_stuck gauge", ...REASONS.map((r) => `moose_flows_stuck{reason="${r}"} ${stuck![r]}`)]
        : [],
  };
}

/** Undefined: neither in a thread nor about anything. */
export function askedFor(task: Pick<Task, "text" | "thread" | "reply">, cfg: Pick<FlowsConfig, "gitlab" | "github">): Asked | undefined {
  const about = COMMAND.exec(task.text)?.[1];
  if (!about) return task.thread && { thread: { channel: task.reply.channel, ts: task.thread.ts } };
  return named(about, cfg);
}

/** What the task API is asked for, in plain text: an id, a ticket key, or the link of a merge request or a Slack thread. */
export function searched(text: string, cfg: Pick<FlowsConfig, "gitlab" | "github">): Asked | undefined {
  const about = text.trim();
  // PostgreSQL refuses it.
  if (about.includes("\0")) return undefined;
  const thread = threadOf(about);
  if (thread) return { thread };
  return linked(about, cfg) ?? (NAMED.test(about) ? named(about, cfg) : undefined);
}

/** Slack's markup for a person or a group says nothing outside Slack. */
function unmentioned(s: Step): Step {
  if (!s.waits?.people?.includes("<")) return s;
  const { people: _, ...waits } = s.waits;
  return { ...s, waits };
}

function named(about: string, cfg: Pick<FlowsConfig, "gitlab" | "github">): Asked | undefined {
  if (about.startsWith("<")) return linked(about.slice(1, -1).split("|")[0]!, cfg);
  return /^[0-9a-f]{8}-.*-.*-/i.test(about) ? { flow: about.toLowerCase() } : { ticket: about.toUpperCase() };
}

function linked(link: string, cfg: Pick<FlowsConfig, "gitlab" | "github">): Asked | undefined {
  for (const [provider, base, end] of [
    ["gitlab", cfg.gitlab?.baseUrl, /^(.+?)\/-\/merge_requests\/(\d{1,9})(?:[/?#].*)?$/],
    ["github", cfg.github?.webUrl, /^([^/]+\/[^/]+)\/pull\/(\d{1,9})(?:[/?#].*)?$/],
  ] as const) {
    const root = base && `${base.replace(/\/+$/, "")}/`;
    const m = root && link.startsWith(root) && end.exec(link.slice(root.length));
    if (m) return { request: { provider, host: new URL(root).host, project: m[1]!, iid: Number(m[2]) } };
  }
  return undefined;
}

/** What matters first is kept first; the order in time stays. */
function keep<T extends { status: Status }>(all: readonly T[], max: number): T[] {
  const rank = { stuck: 0, running: 1, waiting: 1, ended: 2 };
  const kept = new Set(
    all
      .map((x, i) => ({ x, i }))
      .sort((a, b) => rank[a.x.status] - rank[b.x.status] || b.i - a.i)
      .slice(0, max)
      .map(({ x }) => x),
  );
  return all.filter((x) => kept.has(x));
}

export function render(flows: readonly Flow[], more: boolean, thread: boolean): string {
  const bare = thread ? flows.filter((f) => f.steps.length === 1 && !f.private.length && f.status === "ended" && f.steps[0]!.what.startsWith("event ")) : [];
  const all = flows.filter((f) => !bare.includes(f));
  const shown = keep(all, MAX_FLOWS);
  const notes = [
    ...(all.length > shown.length ? [`${all.length - shown.length} more that you may see are left out, those that have ended first.`] : []),
    ...(bare.length ? [`Left out: ${bare.length} ${bare.length === 1 ? "request" : "requests"} that ended with nothing stored after the event itself.`] : []),
    ...(more ? ["There is more than I read: only the newest are here."] : []),
  ];
  if (!shown.length && !bare.length) return NONE;
  return [...shown.map(block), ...(notes.length ? [notes.join("\n")] : [])].join("\n\n");
}

function block(f: Flow): string {
  if (!f.steps.length) return `*Private steps*: ${f.private.join(", ")}`;
  const steps = keep(f.steps, MAX_STEPS);
  const left = f.steps.length - steps.length;
  const head = f.id === null ? "*Steps without a flow id*" : `*Flow* ${code(f.id)}`;
  return [
    `${head}: ${standing(f)}`,
    ...(f.id === null ? ["_Stored by an older version or outside an event, so what belongs together is not known._"] : []),
    ...(f.noEvent ? ["_No stored event has this id, as for a review of new commits._"] : []),
    ...steps.map((s, i) => `${i + 1}. ${line(s)}`),
    ...(left ? [`…and ${left} more, those that have ended first.`] : []),
    ...(f.private.length ? [`• a private step, or several: ${f.private.join(", ")}`] : []),
    ...(f.meets.length ? [`Shares a ticket with flow ${f.meets.map(code).join(", ")}.`] : []),
  ].join("\n");
}

function standing(f: Flow): string {
  const of = (status: Status) => f.steps.filter((s) => s.status === status);
  const named = (status: Status) =>
    of(status)
      .slice(-2)
      .map((s) => esc(s.what))
      .join(" and ") || "a private step";
  if (f.status === "stuck") return `*is stuck* at ${named("stuck")}`;
  if (f.status === "running") return `is running: ${named("running")}`;
  if (f.status === "waiting") return `waits for ${named("waiting")}`;
  return "has ended";
}

const SAYS: Record<Reason, string> = {
  unclaimed: "due for 10 minutes, and nobody has taken it",
  lease_lost: "whoever had it is gone, and nobody has taken it over",
  dead: "given up",
  unknown: "its outcome is not known",
  failed: "not tried again",
};

const line = (s: Step): string =>
  `${esc(s.what)}: ${s.reason ? `*stuck*, ${s.state} (${SAYS[s.reason]})` : s.state} since ${utc(s.since)}${s.waits ? `, waits ${awaited(s.waits)}` : ""}${s.error ? `; ${code(s.error)}` : ""}`;

function awaited(w: Wait): string {
  const until = w.until ? ` until ${utc(w.until)}` : "";
  switch (w.for) {
    case "time":
      return until.trim();
    case "people":
      return `for ${w.people ?? "its approvers"}${until}`;
    case "slot":
      return `for a free slot${until}`;
    case "turn":
      return "for what is before it in its thread";
    case "ticket":
      return "for its ticket";
    case "answer":
      return `for the answer${until}`;
    case "resume":
      return "for a stop to be lifted";
    case "hold":
      return `for its next try or the end of what holds it${w.until ? `, at most${until}` : ""}`;
    case "outcome":
      return "for an outcome";
  }
}
