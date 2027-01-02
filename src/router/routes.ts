import type { Logger } from "pino";
import type { CodeSkill, SkillAction, SkillContext } from "../skills/types.js";
import type { Notifier, Task } from "../task.js";
import type { SlackMessage } from "../integrations/slack.js";
import type { Arrival } from "../peers/contract.js";
import type { FollowUp } from "../triage/followup.js";
import { CHANGE_TRIGGERS, type CodeChanges } from "../code-changes/index.js";
import { ADMISSION_TRIGGERS, ADMISSION_USAGE, parseAdmissionCommand, type AdmissionCommand } from "../admission/commands.js";
import { IDENTITY_TRIGGERS, USAGE as IDENTITY_USAGE, type IdentityCommands, type SlackIdentityReader } from "../identity/commands.js";
import { TASKS_TRIGGERS, TASKS_USAGE, type TaskCommands } from "../tasks/commands.js";
import { HANDOVER_TRIGGERS, HANDOVER_USAGE } from "../handover/commands.js";
import { SESSION_TRIGGERS, SESSION_USAGE } from "../sessions/commands.js";
import { FLOW_TRIGGERS, FLOW_USAGE } from "../sessions/flow-command.js";
import { INCIDENT_TRIGGERS, INCIDENT_USAGE } from "../incident-record/commands.js";
import { OWNER_QUESTIONS } from "../skills/service-owner/questions.js";
import { MERGE_COMMAND, SPLIT_COMMAND, TRIAGE_COMMAND, type TriageCommand } from "../triage/service.js";

/**
 * What handles a route: a code skill (code drives, one-shot LLM calls), alert triage (code that starts agent
 * runs), or a configured agent run with its skill packs (the model drives).
 */
export type RouteKind = "code" | "triage" | "agent";

/** What the router knows about where a request was posted; read once, before any route is chosen. */
export interface RouteContext {
  channel: string;
  dm: boolean;
  /** The Slack user who asked. */
  user: string;
  /** The thread's messages, oldest first; empty outside a thread or when Slack refused the read. Untrusted. */
  messages: SlackMessage[];
  /** Files uploaded with the request, or else shared anywhere in its thread. */
  files: number;
  /** A thread of a channel in `triage.channels`. */
  triageChannel: boolean;
  /** The thread has a triage reply of this bot. */
  boundTriage: boolean;
  /** The thread's first message is an O2 alert post (`o2_alert` metadata). */
  alertRoot: boolean;
  /** The request's run has waited and goes on: it was sent the thread as it was then. */
  goesOn?: boolean;
}

export interface Route {
  /** Stable id; also the Slack action-id prefix (`<name>:<action>`). */
  name: string;
  kind: RouteKind;
  /** One line the router LLM uses to decide when this route applies. */
  description: string;
  /** What to type, for a route the LLM may not choose whose description doesn't say it. */
  command?: string;
  /** What this route does not answer, shown to the router LLM next to the description (`Not for: ...`). */
  notFor?: string;
  /** A peer route in shadow mode: a pick is logged and counted, then the router decides again without it. */
  shadow?: boolean;
  /** Checked against the whole request before the LLM, in registry order; a match skips the LLM. */
  triggers: RegExp[];
  /** False: a matching trigger does not take this request. */
  claims?(match: RegExpExecArray): boolean;
  /** Whether the route can be chosen here at all; one that can't is neither offered nor matched. */
  available(c: RouteContext): boolean;
  /** Whether the LLM may choose it here, when available; default yes. False keeps it to its triggers. */
  offered?(c: RouteContext): boolean;
  /** Receives questions no other route claims, instead of "none" (the first available one that says so). */
  defaultFor?(c: RouteContext): boolean;
  /** `match` is the trigger's match when a trigger chose the route. */
  run(task: Task, c: RouteContext, match?: RegExpExecArray): Promise<void>;
  /**
   * Answers `task` again, now with what another team's agent says to it. False when no answer came of it: nothing was
   * posted. Throws to be tried again.
   */
  goOn?(task: Task, c: RouteContext, a: Arrival): Promise<boolean>;
  /** Handle a button click; the returned text replaces the original message. */
  onAction?(action: SkillAction): Promise<string | undefined>;
}

/** A configured trigger: the whole request (after the mention), case-insensitive, trailing punctuation allowed. */
export function trigger(source: string): RegExp {
  return new RegExp(`^\\s*(?:${source})[\\s.!?]*$`, "i");
}

/** Built-in triggers, before the configured ones (routes.<name>.triggers). */
export const DEFAULT_TRIGGERS: Partial<Record<string, string[]>> = {
  admission: ADMISSION_TRIGGERS,
  identity: IDENTITY_TRIGGERS,
  tasks: TASKS_TRIGGERS,
  "code-change": CHANGE_TRIGGERS,
  handover: HANDOVER_TRIGGERS,
  session: SESSION_TRIGGERS,
  flow: FLOW_TRIGGERS,
  "incident-record": INCIDENT_TRIGGERS,
  "ticket-create": ["(?:create|file|open|draft)(?: a| the)?(?: jira)?(?: ticket| task| issue)(?: for this| from this| from this thread)?", "建单", "提单", "建(?:个|一个)?(?:jira|工单|任务)(?:单)?"],
  "service-owner": OWNER_QUESTIONS,
  "kb-collect": ["record(?: this| it| this thread| the thread)?", "save (?:this|it|this thread) to (?:the )?kb"],
};

/** A code skill as a route. Its context is built per request; without one (no LLM) the skill can't run. */
export function codeRoute(skill: CodeSkill, context: () => SkillContext | undefined, triggers: RegExp[], notifier: Notifier): Route {
  return {
    name: skill.name,
    kind: "code",
    description: skill.description,
    triggers,
    ...(skill.claims && {
      claims: (match: RegExpExecArray) => {
        const ctx = context();
        return !ctx || skill.claims!(match, ctx);
      },
    }),
    available: () => true,
    ...(skill.defaultForQuestions && { defaultFor: (c: RouteContext) => !c.boundTriage }),
    async run(task) {
      const ctx = context();
      if (!ctx) return notifier.reply(task.reply, "That skill is not available right now: its dependencies are not configured.");
      await skill.run(task, ctx);
    },
    ...(skill.onAction && {
      async onAction(action: SkillAction) {
        const ctx = context();
        return ctx ? skill.onAction!(action, ctx) : undefined;
      },
    }),
  };
}

/** Alert triage's mention handlers (src/triage/service.ts); read on each request, since triage starts after the router. */
export interface TriageRouteHooks {
  onCommand(c: TriageCommand): Promise<void>;
  /** Whether alerts are grouped into incidents (triage.grouping). */
  readonly grouping?: boolean;
  /** True when the thread has a triage and the follow-up was taken. */
  onFollowUp(f: FollowUp): Promise<boolean>;
}

export const FOLLOW_UP_MISSING = "I couldn't find this thread's triage to follow up on. `triage again` runs a new one.";

/**
 * `triage` (triage this thread now) and `triage-followup` (a question about the thread's triage). Both only in a thread
 * of a triage channel, with triage running; the follow-up only once the thread is bound to a triage, where it takes
 * the questions no other route claims.
 */
export function triageRoutes(hooks: () => TriageRouteHooks | undefined, notifier: Notifier, log: Logger): Route[] {
  const where = (task: Task) => ({ eventId: task.id, channel: task.reply.channel, ts: task.thread?.ts, user: task.actor.id });
  return [
    {
      name: "triage",
      kind: "triage",
      description:
        "Start an investigation of the alert or issue this thread reports, with OpenObserve logs, metrics and alert history, and post a verdict (e.g. 'triage this', 'look into this alert').",
      // Named to the user where the LLM may not choose the route: in a triaged thread.
      command: "triage again",
      triggers: [TRIAGE_COMMAND],
      available: (c) => c.triageChannel && !!hooks(),
      // In a triaged thread a question is a follow-up; a new triage there takes the `triage again` command.
      offered: (c) => !c.boundTriage,
      async run(task) {
        const h = hooks();
        if (!h || !task.thread || !task.triggerTs) return;
        log.info({ type: "app_mention", ...where(task) }, "triage: slack event");
        await h.onCommand({ channel: task.reply.channel, threadTs: task.thread.ts, ts: task.triggerTs, user: task.actor.id, again: !!TRIAGE_COMMAND.exec(task.text)?.[1] });
      },
    },
    {
      name: "triage-group",
      kind: "triage",
      description: "`split` takes this thread's alert out of its incident; `merge <link to another alert's thread>` joins this one to it.",
      triggers: [SPLIT_COMMAND, MERGE_COMMAND],
      available: (c) => c.triageChannel && !!hooks()?.grouping,
      // By its command only: a model never regroups alerts.
      offered: () => false,
      async run(task) {
        const h = hooks();
        if (!h || !task.thread || !task.triggerTs || !task.botUserId) return;
        const m = MERGE_COMMAND.exec(task.text);
        // A link to a reply names its thread.
        const root = m?.[4] && /[?&](?:amp;)?thread_ts=(\d+\.\d+)/.exec(m[4])?.[1];
        const group = m ? { op: "merge" as const, channel: m[1]!, threadTs: root || `${m[2]}.${m[3]}` } : { op: "split" as const };
        log.info({ type: "app_mention", ...where(task), group: group.op }, "triage: slack event");
        await h.onCommand({ channel: task.reply.channel, threadTs: task.thread.ts, ts: task.triggerTs, user: task.actor.id, again: false, botUserId: task.botUserId, group });
      },
    },
    {
      name: "triage-followup",
      kind: "triage",
      description: "A question or remark about this thread's triage or its alert (cause, impact, evidence, what to check next).",
      triggers: [],
      available: (c) => c.triageChannel && c.boundTriage && !!hooks(),
      defaultFor: (c) => c.boundTriage,
      async run(task) {
        const h = hooks();
        if (!h || !task.thread || !task.triggerTs || !task.botUserId) return;
        log.info({ type: "app_mention", ...where(task), followUp: true }, "triage: slack event");
        const taken = await h.onFollowUp({
          channel: task.reply.channel,
          threadTs: task.thread.ts,
          ts: task.triggerTs,
          user: task.actor.id,
          text: task.text,
          botUserId: task.botUserId,
        });
        if (!taken) await notifier.reply(task.reply, FOLLOW_UP_MISSING);
      },
    },
  ];
}

/** `admission release|off|on|review` (src/admission/commands.ts): operators only, answered to the sender alone, never by the model. */
export function admissionRoute(hooks: () => { run(c: AdmissionCommand | { error: string }, user: string): Promise<string> } | undefined, notifier: Notifier): Route {
  return {
    name: "admission",
    kind: "code",
    description: "Alert admission commands for operators: `admission release <adm_id>`, `admission off <rule> [2h]`, `admission on <rule>`, `admission review <correct|wrong|unsure> <adm_id>...`.",
    triggers: [],
    available: () => !!hooks(),
    offered: () => false,
    async run(task) {
      const h = hooks();
      if (!h) return;
      // A request that only matched a configured trigger is answered with the usage, after the permission check.
      await replyToSender(notifier, task, await h.run(parseAdmissionCommand(task.text) ?? { error: ADMISSION_USAGE }, task.actor.id));
    },
  };
}

/** `identity whoami|link|unlink` (src/identity/commands.ts), answered to the sender alone, never chosen by the model. */
export function identityRoute(hooks: () => Pick<IdentityCommands, "run"> | undefined, slack: SlackIdentityReader | undefined, notifier: Notifier): Route {
  return {
    name: "identity",
    kind: "code",
    description: `Link your accounts to your company email: ${IDENTITY_USAGE}`,
    triggers: [],
    available: () => !!hooks(),
    offered: () => false,
    async run(task) {
      const h = hooks();
      if (h) await replyToSender(notifier, task, await h.run(task.text, task.actor.id, slack, !!task.dm));
    },
  };
}

/** `handover` (src/handover/commands.ts), answered to the sender alone, never chosen by the model. */
export function handoverRoute(hooks: () => { run(task: Task): Promise<string> } | undefined, notifier: Notifier): Route {
  return {
    name: "handover",
    kind: "code",
    description: `Hand a task over to a colleague: ${HANDOVER_USAGE}`,
    triggers: [],
    available: () => !!hooks(),
    offered: () => false,
    async run(task) {
      const h = hooks();
      if (h) await replyToSender(notifier, task, await h.run(task));
    },
  };
}

/** `session merge|undo|delete` (src/sessions/commands.ts), answered to the sender alone, never chosen by the model. */
export function sessionRoute(hooks: () => { run(task: Task): Promise<string> } | undefined, notifier: Notifier): Route {
  return {
    name: "session",
    kind: "code",
    description: `Join threads into one session, or delete a session's content: ${SESSION_USAGE}`,
    triggers: [],
    available: () => !!hooks(),
    offered: () => false,
    async run(task) {
      const h = hooks();
      if (h) await replyToSender(notifier, task, await h.run(task));
    },
  };
}

/** `flow` (src/sessions/flow-command.ts), answered to the sender alone, never chosen by the model. */
export function flowRoute(hooks: () => { run(task: Task): Promise<string> } | undefined, notifier: Notifier): Route {
  return {
    name: "flow",
    kind: "code",
    description: `Show what an event has set off and where that stands: ${FLOW_USAGE}`,
    triggers: [],
    available: () => true,
    offered: () => false,
    async run(task) {
      await replyToSender(notifier, task, (await hooks()?.run(task)) ?? "I keep no record of flows: that needs the database (`database` in the configuration).");
    },
  };
}

/** `write this up` (src/incident-record/commands.ts), answered to the sender alone, never chosen by the model. */
export function incidentRecordRoute(hooks: () => { run(task: Task): Promise<string[]> } | undefined, notifier: Notifier): Route {
  return {
    name: "incident-record",
    kind: "code",
    description: `Draft the record of an incident from this thread's evidence: ${INCIDENT_USAGE}`,
    triggers: [],
    available: () => !!hooks(),
    offered: () => false,
    async run(task) {
      for (const text of (await hooks()?.run(task)) ?? []) await replyToSender(notifier, task, text);
    },
  };
}

/** `tasks` (src/tasks/commands.ts), answered to the sender alone, never chosen by the model. */
export function tasksRoute(hooks: () => Pick<TaskCommands, "run"> | undefined, slack: Parameters<TaskCommands["run"]>[1], notifier: Notifier): Route {
  return {
    name: "tasks",
    kind: "code",
    description: `Follow things up: ${TASKS_USAGE}`,
    triggers: [],
    available: () => !!hooks(),
    offered: () => false,
    async run(task) {
      const h = hooks();
      if (h) await replyToSender(notifier, task, await h.run(task, slack));
    },
  };
}

/** Change code and open a draft merge request (src/code-changes/), answered in the thread, never chosen by the model. */
export function codeChangeRoute(hooks: () => Pick<CodeChanges, "request" | "mayAsk"> | undefined, slack: Parameters<CodeChanges["request"]>[2], notifier: Notifier): Route {
  return {
    name: "code-change",
    kind: "code",
    description: "Change code in an allowed repository and open a draft merge request (SREs only): `fix <what>`.",
    triggers: [],
    // Others' "fix …" goes to the routes that had it before.
    available: (c) => !!hooks()?.mayAsk(c.user),
    offered: () => false,
    async run(task, c) {
      const h = hooks();
      if (h) await notifier.reply(task.reply, await h.request(task, c.messages, slack));
    },
  };
}

async function replyToSender(notifier: Notifier, task: Task, text: string): Promise<void> {
  if (task.dm) return notifier.reply(task.reply, text);
  // Slack drops an ephemeral posted to a thread that has no replies, and still returns ok.
  const { threadTs, ...channel } = task.reply;
  await notifier.ephemeral?.(task.thread ? task.reply : channel, task.actor.id, text);
}
