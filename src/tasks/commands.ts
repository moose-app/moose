import type { Logger } from "pino";
import { DatabaseUnavailable } from "../db/tx.js";
import { PgIdentities } from "../identity/store.js";
import type { SlackReader } from "../integrations/slack.js";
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
}

export class TaskCommands {
  private sessions = new PgSessions();
  private identities = new PgIdentities();

  constructor(private o: TaskCommandOptions) {}

  /** The reply, for the sender's eyes only. */
  async run(task: Task, slack: Pick<SlackReader, "botWorkspace"> | undefined): Promise<string> {
    const add = /^\s*tasks\s+add\b([\s\S]*)$/i.exec(task.text);
    try {
      if (add) return await this.add(task, add[1]!.trim(), slack);
      if (!/^\s*tasks[\s.!?]*$/i.test(task.text)) return TASKS_USAGE;
      return await this.list();
    } catch (err) {
      if (!(err instanceof DatabaseUnavailable)) throw err;
      this.o.log.error({ err: err.message }, "tasks command failed");
      return "I can't reach the database right now; try again shortly.";
    }
  }

  private async list(): Promise<string> {
    const open = await this.o.db.transaction((tx) =>
      this.o.tasks.list(tx, { state: ["waiting_human", "waiting_external", "running", "queued", "failed"], limit: LISTED + 1 }),
    );
    if (!open.length) return "No open tasks.";
    const lines = open.slice(0, LISTED).map((t) => {
      const next = t.nextStep ? `, next: ${escape(t.nextStep.text)}` : "";
      return `• *${t.state.replace("_", " ")}* ${escape(t.title)} (${t.owner ? escape(t.owner) : "no owner"}${next}) \`${t.id}\``;
    });
    if (open.length > LISTED) lines.push(`…and more: only the first ${LISTED} are shown.`);
    return lines.join("\n");
  }

  private async add(task: Task, title: string, slack: Pick<SlackReader, "botWorkspace"> | undefined): Promise<string> {
    if (!task.thread) return "Send `tasks add [title]` in the thread to follow up.";
    const team = (await slack?.botWorkspace?.().catch(() => undefined))?.teamId;
    if (!team) return "I couldn't ask Slack which workspace this is; try again shortly.";
    const { channel } = task.reply;
    const key = sessionKey.slack(team, channel, task.thread.ts);
    const user = task.actor.id;
    const made = await this.o.db.transaction(async (tx) => {
      const { sessionId } = await this.sessions.resolve(tx, key);
      // A link a code made authorizes nothing and names no one for sure.
      const link = await this.identities.find(tx, { platform: "slack", account: user });
      const owner = link && link.source !== "self" ? link.email : `slack:${user}`;
      // Never from the thread's text: the channel may be private.
      return this.o.tasks.create(tx, { sessionId, title: title || `Slack thread in channel ${channel}`, source: "slack", owner, actor: `slack:${user}` });
    });
    return made.created ? `Made this thread a task: \`${made.id}\`.` : `This thread is a task already: \`${made.id}\`.`;
  }
}
