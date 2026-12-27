import type { Logger } from "pino";
import { DatabaseUnavailable } from "../db/tx.js";
import { poll } from "../db/poll.js";
import { authorize } from "../guardrails/policy.js";
import { PgIdentities } from "../identity/store.js";
import { resolveRequesterIdentity, slackText, type SlackReader } from "../integrations/slack.js";
import type { LlmClient } from "../llm/client.js";
import type { SlackTarget } from "../replies/slack.js";
import { PgSessions } from "../sessions/pg.js";
import { mayQuote, type Audience } from "../sessions/visibility.js";
import { fitToBudget, prepare, transcriptOf } from "../skills/kb-collect/prepare.js";
import type { Transactor, Tx } from "../store/index.js";
import type { ReplyOutbox } from "../store/replies.js";
import { sessionKey } from "../store/sessions.js";
import type { PgTasks, Task as TaskRecord } from "../tasks/store.js";
import type { Task } from "../task.js";
import type { TriageMemory } from "../triage/followup.js";
import { clean, draftNote, FIELDS, type Field, type Note } from "./draft.js";
import { PgHandovers, type Handover } from "./store.js";

// Slack `handover`: a task passes to a colleague. Code decides who may do what; the model only drafts the note's text.
// Until the receiver accepts, the owner stays. A handover moves the task's owner and nothing else: no approval right.

export const HANDOVER_TRIGGERS = [
  "handover",
  "handover\\s+(?:list|show|edit|send|withdraw|accept|reject)\\b[\\s\\S]*",
  "handover\\s+(?:(?:all|[0-9a-f-]{36})\\s+)?<@[UW][A-Z0-9]+(?:\\|[^>]*)?>(?:\\s+team=[\\w.-]+)?",
];
export const HANDOVER_USAGE =
  "`handover @user [team=name]` in a task's thread (or `handover <task id> @user`, `handover all @user`) drafts a note; " +
  "`handover edit <id> <goal|conclusion|done|ruled-out|questions|next|deadline> <text>`, then `handover send <id|all>` or `handover withdraw <id>`. " +
  "The receiver answers with `handover accept <id>` or `handover reject <id> [reason]`; `handover list` and `handover show <id>`.";

export const REMIND_AFTER_MS = 30 * 60_000;
const REMIND_POLL_MS = 10_000;
/** Drafts `handover all` makes at once: each takes a model call. */
const MAX_BULK = 10;
/** Threads of one task a draft reads. */
const MAX_THREADS = 3;
const TRANSCRIPT_CHARS = 20_000;
const OPEN = ["waiting_human", "waiting_external", "running", "queued", "failed"] as const;

const EDITABLE: Record<string, Field> = {
  goal: "goal",
  conclusion: "conclusion",
  done: "done",
  "ruled-out": "ruledOut",
  questions: "openQuestions",
  next: "nextStep",
  deadline: "deadline",
};
const HEADINGS: Record<Field, string> = {
  goal: "Goal",
  conclusion: "Conclusion",
  done: "Done",
  ruledOut: "Ruled out",
  openQuestions: "Open questions",
  nextStep: "Next step",
  deadline: "Deadline",
};

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function renderNote(title: string, n: Note): string {
  return [
    `*${escape(title)}*`,
    ...FIELDS.map((f) => `*${HEADINGS[f]}:* ${n[f] ? escape(n[f]) : "_not set_"}`),
    ...(n.evidence.length ? ["*Evidence:*", ...n.evidence.map((e) => `• [${e.id}] ${escape(e.label)}`)] : []),
    ...(n.hidden ? [`:lock: Hidden: ${n.hidden} private thread(s) of this task. Nothing from them, evidence included, is in this note.`] : []),
    ...n.threads.map((url) => `<${url}|Thread>`),
  ].join("\n");
}

export interface HandoverOptions {
  db: Transactor;
  tasks: PgTasks;
  outbox: ReplyOutbox;
  /** Delivers what was just written without waiting for the next poll. */
  wake(): void;
  llm?: LlmClient;
  /** The latest triage a thread shows; absent without triage. */
  memory(messages: Awaited<ReturnType<SlackReader["thread"]>>, botUserId: string): Promise<TriageMemory | undefined>;
  allowedUsers: string[];
  emailDomains: readonly string[];
  log: Pick<Logger, "info" | "warn" | "error">;
}

/** The person who sent a command. */
interface Sender {
  user: string;
  /** Every way a task may name them as its owner. */
  aliases: string[];
  team: string;
}

const REFUSED = "Only company members can hand tasks over: not guests, external or app accounts.";
const UNKNOWN = "I know no such handover of yours.";

export class HandoverCommands {
  private handovers = new PgHandovers();
  private sessions = new PgSessions();
  private identities = new PgIdentities();

  constructor(private o: HandoverOptions) {}

  /** The reply, for the sender's eyes only. */
  async run(task: Task, slack: SlackReader): Promise<string> {
    try {
      const who = await resolveRequesterIdentity(slack, task.actor.id, this.o.emailDomains);
      if (!who.ok && who.reason !== "email_missing") return who.reason === "lookup_failed" || who.reason === "lookup_unavailable" ? "I couldn't ask Slack about your account; try again shortly." : REFUSED;
      const team = (await slack.botWorkspace?.().catch(() => undefined))?.teamId;
      if (!team) return "I couldn't ask Slack which workspace this is; try again shortly.";
      const user = task.actor.id;
      const owner = await this.o.db.transaction((tx) => this.ownerOf(tx, user));
      const me: Sender = { user, team, aliases: [...new Set([owner, `slack:${user}`, ...(who.ok ? [who.email] : [])])] };
      return await this.dispatch(task, slack, me);
    } catch (err) {
      if (!(err instanceof DatabaseUnavailable)) throw err;
      this.o.log.error({ err: err.message }, "handover command failed");
      return "I can't reach the database right now; try `handover list` shortly.";
    }
  }

  private async dispatch(task: Task, slack: SlackReader, me: Sender): Promise<string> {
    const words = task.text.trim().split(/\s+/);
    const [, verb = "list", id = ""] = words;
    const rest = () => task.text.trim().replace(new RegExp(`^(?:\\S+\\s+){${verb.toLowerCase() === "edit" ? 4 : 3}}`), "");
    switch (verb.toLowerCase()) {
      case "list":
        return this.list(me);
      case "show":
        return this.show(id, me);
      case "edit": {
        const field = EDITABLE[words[3]?.toLowerCase() ?? ""];
        return field && words.length > 4 ? this.edit(id, field, clean(slackText(rest())), me) : HANDOVER_USAGE;
      }
      case "send":
        return this.send(id, me);
      case "withdraw":
        return this.withdraw(id, me);
      case "accept":
        return this.accept(id, me);
      case "reject":
        return this.reject(id, words.length > 3 ? clean(slackText(rest())) : "", me);
    }
    const m = /^\s*handover\s+(?:(all|[0-9a-f-]{36})\s+)?<@([UW][A-Z0-9]+)(?:\|[^>]*)?>(?:\s+team=([\w.-]+))?[\s.!?]*$/i.exec(task.text);
    return m ? this.start(task, slack, me, m[1]?.toLowerCase(), m[2]!, m[3] ?? null) : HANDOVER_USAGE;
  }

  private async start(task: Task, slack: SlackReader, me: Sender, which: string | undefined, to: string, toTeam: string | null): Promise<string> {
    if (to === me.user) return "You can't hand a task to yourself.";
    const receiver = await resolveRequesterIdentity(slack, to, this.o.emailDomains);
    const usable = (receiver.ok || receiver.reason === "email_missing") && authorize({ allowedChannels: [], allowedUsers: this.o.allowedUsers }, "", to).ok;
    if (!usable) return `I can't hand a task to <@${to}>: they must be a company member who may use me.`;

    const found = await this.o.db.transaction(async (tx) => {
      if (which === "all") {
        const mine: TaskRecord[] = [];
        for (const owner of me.aliases) mine.push(...(await this.o.tasks.list(tx, { owner, state: OPEN, limit: MAX_BULK + 1 })));
        return mine;
      }
      let id = which;
      if (!id && task.thread) {
        const sessionId = await this.sessions.find(tx, sessionKey.slack(me.team, task.reply.channel, task.thread.ts));
        id = sessionId && (await this.o.tasks.forSession(tx, sessionId));
      }
      return id ? this.o.tasks.list(tx, { id }) : [];
    });
    if (!found.length) return which === "all" ? "You own no open task." : "There is no task here. Make this thread one with `tasks add`, or name the task's id.";

    const drafts: string[] = [];
    for (const t of found.slice(0, MAX_BULK)) drafts.push(await this.draft(t, slack, me, to, toTeam, task.botUserId ?? ""));
    if (found.length > MAX_BULK) drafts.push(`Only ${MAX_BULK} drafts at once; run it again after sending these.`);
    return drafts.join("\n\n");
  }

  private async draft(t: TaskRecord, slack: SlackReader, me: Sender, to: string, toTeam: string | null, botUserId: string): Promise<string> {
    const refusal = (x: TaskRecord) =>
      !x.owner || !me.aliases.includes(x.owner)
        ? `Only its owner can hand over \`${x.id}\`.`
        : x.state === "done" || x.state === "cancelled"
          ? `\`${x.id}\` is ${x.state}.`
          : undefined;
    const no = refusal(t);
    if (no) return no;
    const note = await this.note(t, slack, me.team, botUserId);
    const made = await this.o.db.transaction(async (tx) => {
      const now = await this.o.tasks.locked(tx, t.id);
      const why = now ? refusal(now) : `\`${t.id}\` is gone.`;
      if (why) return why;
      if (await this.handovers.offeredFor(tx, t.id)) return `\`${t.id}\` is already offered; \`handover list\`, then withdraw it first.`;
      const toOwner = await this.ownerOf(tx, to);
      const h = await this.handovers.draft(tx, { taskId: t.id, team: me.team, fromUser: me.user, fromOwner: now!.owner!, toUser: to, toOwner, toTeam, note });
      await this.o.tasks.recordHandover(tx, t.id, `slack:${me.user}`, { step: "drafted", handover: h.id, to: toOwner });
      return h;
    });
    if (typeof made === "string") return made;
    return `Draft for <@${to}>, not sent yet:\n${renderNote(t.title, made.note)}\nCheck it, then \`handover send ${made.id}\` (or \`handover edit ${made.id} <field> <text>\`, \`handover withdraw ${made.id}\`).`;
  }

  /** Reads only the task's public-channel threads: a narrower one is counted, and nothing of it is read or kept. */
  private async note(t: TaskRecord, slack: SlackReader, team: string, botUserId: string): Promise<Note> {
    const keys = (await this.o.db.transaction((tx) => this.o.tasks.get(tx, t.id)))?.keys ?? [];
    const company: Audience = { kind: "org" };
    const transcripts: string[] = [];
    const threads: string[] = [];
    let hidden = 0;
    let memory: TriageMemory | undefined;
    for (const key of keys) {
      const [platform, workspace, channel, ts] = key.split(":");
      // A key of a user's channel is one of my own direct messages about a handover.
      if (platform !== "slack" || workspace !== team || !channel || !ts || /^[UW]/.test(channel)) continue;
      if (threads.length + hidden >= MAX_THREADS) break;
      const kind = await slack.channel(channel).then((c) => c.kind, () => "unknown" as const);
      const source: Audience = kind === "public" ? company : { kind: "place", place: `slack:${team}:${channel}` };
      const url = await slack.permalink(channel, ts).catch(() => undefined);
      if (!mayQuote(source, company)) {
        hidden++;
        if (url) threads.push(url);
        continue;
      }
      if (url) threads.push(url);
      try {
        const messages = await slack.thread(channel, ts);
        transcripts.push(transcriptOf(fitToBudget(prepare(messages), TRANSCRIPT_CHARS).msgs));
        memory = (await this.o.memory(messages, botUserId)) ?? memory;
      } catch (err) {
        this.o.log.warn({ err, channel }, "handover: thread not read");
      }
    }
    const drafted = await draftNote(
      this.o.llm,
      { title: t.title, ...(t.nextStep?.by === "person" && { personNextStep: t.nextStep.text }), transcripts, ...(memory && { memory }) },
      (err) => this.o.log.warn({ err, taskId: t.id }, "handover: note drafted from records only"),
    );
    return { ...drafted, hidden, threads };
  }

  private async list(me: Sender): Promise<string> {
    const lines = await this.o.db.transaction(async (tx) => {
      const out: string[] = [];
      for (const h of await this.handovers.open(tx, me.user)) {
        const [t] = await this.o.tasks.list(tx, { id: h.taskId });
        out.push(`• \`${h.id}\` ${h.state}: ${escape(t!.title)}, <@${h.fromUser}> to <@${h.toUser}>`);
      }
      return out;
    });
    return lines.length ? lines.join("\n") : `No open handover. ${HANDOVER_USAGE}`;
  }

  /** The note, to its two people; the receiver sees it once it is sent. */
  private async show(id: string, me: Sender): Promise<string> {
    return this.o.db.transaction(async (tx) => {
      const h = await this.handovers.get(tx, id);
      if (!h || (h.fromUser !== me.user && !(h.toUser === me.user && (h.state === "offered" || h.state === "accepted")))) return UNKNOWN;
      const [t] = await this.o.tasks.list(tx, { id: h.taskId });
      return `${h.state}: <@${h.fromUser}> to <@${h.toUser}>\n${renderNote(t!.title, h.note)}`;
    });
  }

  private async edit(id: string, field: Field, text: string, me: Sender): Promise<string> {
    return this.o.db.transaction(async (tx) => {
      const h = await this.handovers.get(tx, id, true);
      if (!h || h.fromUser !== me.user) return UNKNOWN;
      if (h.state !== "draft") return `It is ${h.state}: only a draft can be edited.`;
      const note = { ...h.note, [field]: text };
      await this.handovers.setNote(tx, h.id, note);
      const [t] = await this.o.tasks.list(tx, { id: h.taskId });
      return `${renderNote(t!.title, note)}\n\`handover send ${h.id}\` when it is right.`;
    });
  }

  private async send(id: string, me: Sender): Promise<string> {
    const ids = id === "all" ? (await this.o.db.transaction((tx) => this.handovers.open(tx, me.user))).filter((h) => h.state === "draft" && h.fromUser === me.user).map((h) => h.id) : [id];
    if (!ids.length) return "You have no draft to send.";
    const answers: string[] = [];
    for (const each of ids) answers.push(await this.sendOne(each, me));
    this.o.wake();
    return answers.join("\n");
  }

  private sendOne(id: string, me: Sender): Promise<string> {
    return this.change(id, me, "from", ["draft"], async (tx, h, t) => {
      if (!me.aliases.includes(t.owner ?? "") || t.owner !== h.fromOwner) return `Only its owner can hand over \`${t.id}\`.`;
      if (t.state === "done" || t.state === "cancelled") return `\`${t.id}\` is ${t.state}.`;
      await this.handovers.move(tx, h.id, "offered");
      await this.o.tasks.recordHandover(tx, t.id, `slack:${me.user}`, { step: "offered", handover: h.id, to: h.toOwner });
      await this.dm(tx, h, h.toUser, "offer", `<@${h.fromUser}> wants to hand a task over to you.\n${renderNote(t.title, h.note)}\nAnswer with \`handover accept ${h.id}\` or \`handover reject ${h.id} <reason>\`.`);
      return `Sent to <@${h.toUser}>. You stay responsible until they accept. \`handover withdraw ${h.id}\` takes it back.`;
    });
  }

  private async withdraw(id: string, me: Sender): Promise<string> {
    const answer = await this.change(id, me, "from", ["draft", "offered"], async (tx, h, t) => {
      await this.handovers.move(tx, h.id, "withdrawn");
      await this.o.tasks.recordHandover(tx, t.id, `slack:${me.user}`, { step: "withdrawn", handover: h.id });
      if (h.state === "offered") await this.dm(tx, h, h.toUser, "withdraw", `<@${h.fromUser}> withdrew the handover of *${escape(t.title)}*.`);
      return "Withdrawn. The task is still yours.";
    });
    this.o.wake();
    return answer;
  }

  private async accept(id: string, me: Sender): Promise<string> {
    const answer = await this.change(id, me, "to", ["offered"], async (tx, h, t) => {
      // The owner changed, or the task ended, since the offer.
      if (t.owner !== h.fromOwner || t.state === "done" || t.state === "cancelled") {
        await this.handovers.move(tx, h.id, "withdrawn");
        await this.o.tasks.recordHandover(tx, t.id, "code", { step: "withdrawn", handover: h.id });
        return "That handover no longer applies: the task changed since it was offered.";
      }
      await this.handovers.move(tx, h.id, "accepted");
      await this.o.tasks.handOver(tx, t.id, { owner: h.toOwner, team: h.toTeam ?? t.team });
      await this.o.tasks.recordHandover(tx, t.id, `slack:${me.user}`, { step: "accepted", handover: h.id, owner: h.toOwner, ...(h.toTeam && { team: h.toTeam }) }, { owner: t.owner, team: t.team });
      await this.dm(tx, h, h.fromUser, "accept", `<@${h.toUser}> accepted *${escape(t.title)}*. It is theirs now.`);
      return `It is yours now.\n${renderNote(t.title, h.note)}\nAsk me about it in its thread.`;
    });
    this.o.wake();
    return answer;
  }

  private async reject(id: string, reason: string, me: Sender): Promise<string> {
    const answer = await this.change(id, me, "to", ["offered"], async (tx, h, t) => {
      await this.handovers.move(tx, h.id, "rejected");
      await this.o.tasks.recordHandover(tx, t.id, `slack:${me.user}`, { step: "rejected", handover: h.id });
      await this.dm(tx, h, h.fromUser, "reject", `<@${h.toUser}> rejected the handover of *${escape(t.title)}*${reason ? `: ${escape(reason)}` : ""}. The task is still yours.`);
      return "Rejected. The task stays with its owner.";
    });
    this.o.wake();
    return answer;
  }

  /** A change to a handover by its owner or receiver, with the task and then the handover held. */
  private change(
    id: string,
    me: Sender,
    side: "from" | "to",
    states: Handover["state"][],
    fn: (tx: Tx, h: Handover, t: TaskRecord) => Promise<string>,
  ): Promise<string> {
    return this.o.db.transaction(async (tx) => {
      const seen = await this.handovers.get(tx, id);
      if (!seen || (side === "from" ? seen.fromUser : seen.toUser) !== me.user) return UNKNOWN;
      // A receiver learns nothing of a draft.
      if (side === "to" && seen.state === "draft") return UNKNOWN;
      const t = (await this.o.tasks.locked(tx, seen.taskId))!;
      const h = (await this.handovers.get(tx, id, true))!;
      return states.includes(h.state) ? fn(tx, h, t) : `That handover is ${h.state}.`;
    });
  }

  /** Never a `self` link, which authorizes nothing. */
  private async ownerOf(tx: Tx, user: string): Promise<string> {
    const link = await this.identities.find(tx, { platform: "slack", account: user });
    return link && link.source !== "self" ? link.email : `slack:${user}`;
  }

  private async dm(tx: Tx, h: Handover, user: string, step: string, text: string): Promise<void> {
    const sessionId = await this.o.tasks.sessionOf(tx, h.taskId);
    const target: SlackTarget = { kind: "slack", team: h.team, channel: user };
    await this.o.outbox.add(tx, { idempotencyKey: `handover:${h.id}:${step}`, sessionId, target, body: { text, keepLinks: true } });
  }

  /** Reminds each owner once of an offer nobody answered. */
  async remind(afterMs = REMIND_AFTER_MS): Promise<void> {
    const due = await this.o.db.transaction(async (tx) => {
      const due = await this.handovers.due(tx, afterMs);
      for (const h of due) {
        const [t] = await this.o.tasks.list(tx, { id: h.taskId });
        await this.o.tasks.recordHandover(tx, h.taskId, "code", { step: "reminded", handover: h.id });
        await this.dm(tx, h, h.fromUser, "remind", `<@${h.toUser}> has not answered the handover of *${escape(t!.title)}*. You are still responsible; \`handover withdraw ${h.id}\` takes it back.`);
      }
      return due.length;
    });
    if (due) this.o.wake();
  }

  startReminders() {
    return poll("handover reminders", REMIND_POLL_MS, () => this.remind(), this.o.log);
  }
}
