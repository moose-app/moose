import type { Logger } from "pino";
import { DatabaseUnavailable } from "../db/tx.js";
import { PgIdentities } from "../identity/store.js";
import { resolveRequesterIdentity, slackText, type SlackReader } from "../integrations/slack.js";
import { PgSessions } from "../sessions/pg.js";
import type { Transactor } from "../store/index.js";
import { sessionKey } from "../store/sessions.js";
import type { Task } from "../task.js";
import type { PgTasks } from "./store.js";

// Slack `tasks` (the open ones) and `tasks add [title]` (this thread becomes a task). Code only, never the model.

export const TASKS_TRIGGERS = ["tasks", "tasks\\s+add(?:\\s+[\\s\\S]+)?"];
export const TASKS_USAGE = "`tasks` lists the open tasks; `tasks add [title]` in a thread makes it a task. Everyone who lists tasks sees the title.";

const LISTED = 20;
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface TaskCommandOptions {
  db: Transactor;
  tasks: PgTasks;
  log: Pick<Logger, "error">;
  /** identity.emailDomains: an account with an email of another domain is not the company's. */
  emailDomains: readonly string[];
}

export type TaskSlackReader = Pick<SlackReader, "userIdentity" | "botWorkspace">;

const REFUSED = "Only company members can use tasks: not guests, external or app accounts.";

export class TaskCommands {
  private sessions = new PgSessions();
  private identities = new PgIdentities();

  constructor(private o: TaskCommandOptions) {}

  /** The reply, for the sender's eyes only. */
  async run(task: Task, slack: TaskSlackReader | undefined): Promise<string> {
    const add = /^\s*tasks\s+add\b([\s\S]*)$/i.exec(task.text);
    try {
      // Titles, owners and next steps are for the company alone; a member without an email still is one.
      const who = await resolveRequesterIdentity(slack, task.actor.id, this.o.emailDomains);
      if (!who.ok && who.reason !== "email_missing") {
        return who.reason === "lookup_failed" || who.reason === "lookup_unavailable" ? "I couldn't ask Slack about your account; try again shortly." : REFUSED;
      }
      if (add)
        return await this.add(
          task,
          slackText(add[1]!)
            .replace(/^[\s.!?]+$/, "")
            .trim(),
          slack,
          who.ok ? who.email : undefined,
        );
      // Anything else a configured trigger brought here asks for the list.
      return await this.list();
    } catch (err) {
      if (!(err instanceof DatabaseUnavailable)) throw err;
      this.o.log.error({ err: err.message }, "tasks command failed");
      return "I can't reach the database right now; try again shortly.";
    }
  }

  private async list(): Promise<string> {
    const open = await this.o.db.transaction((tx) => this.o.tasks.list(tx, { state: ["waiting_human", "waiting_external", "running", "queued", "failed"], limit: LISTED + 1 }));
    if (!open.length) return "No open tasks.";
    const lines = open.slice(0, LISTED).map((t) => {
      const next = t.nextStep ? `, next: ${escape(t.nextStep.text)}` : "";
      return `• *${t.state.replace("_", " ")}* ${escape(t.title)} (${t.owner ? escape(t.owner) : "no owner"}${next}) \`${t.id}\``;
    });
    if (open.length > LISTED) lines.push(`…and more: only the first ${LISTED} are shown.`);
    return lines.join("\n");
  }

  private async add(task: Task, title: string, slack: TaskSlackReader | undefined, email: string | undefined): Promise<string> {
    if (!task.thread) return "Send `tasks add [title]` in the thread to follow up.";
    const team = (await slack?.botWorkspace?.().catch(() => undefined))?.teamId;
    if (!team) return "I couldn't ask Slack which workspace this is; try again shortly.";
    const { channel } = task.reply;
    const key = sessionKey.slack(team, channel, task.thread.ts);
    const user = task.actor.id;
    const made = await this.o.db.transaction(async (tx) => {
      const { sessionId } = await this.sessions.resolve(tx, key);
      const account = { platform: "slack", account: user } as const;
      // The email Slack verifies now is recorded, so that the owner can be found by it; an admin's link stands.
      // Without one: a link a code made authorizes nothing and names no one for sure.
      const link = email ? undefined : await this.identities.find(tx, account);
      const owner = email ? await this.identities.recognize(tx, account, email) : link && link.source !== "self" ? link.email : `slack:${user}`;
      // Never from the thread's text: the channel may be private.
      return this.o.tasks.create(tx, { sessionId, title: title || `Slack thread in channel ${channel}`, source: "slack", owner, actor: `slack:${user}` });
    });
    if (made.reopened) return `Reopened this thread's cancelled task: \`${made.id}\`.`;
    return made.created ? `Made this thread a task: \`${made.id}\`.` : `This thread is a task already: \`${made.id}\`.`;
  }
}
