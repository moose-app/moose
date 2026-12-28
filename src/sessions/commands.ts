import type { Logger } from "pino";
import { DatabaseUnavailable } from "../db/tx.js";
import { resolveRequesterIdentity, type SlackReader } from "../integrations/slack.js";
import { PgIncidentRecords } from "../incident-record/store.js";
import type { Transactor, Tx } from "../store/index.js";
import { sessionKey } from "../store/sessions.js";
import type { PgTasks } from "../tasks/store.js";
import type { Task } from "../task.js";
import { PgSessions } from "./pg.js";
import { mayQuote, type Audience } from "./visibility.js";

// Slack `session merge|undo|delete`, typed in a thread (docs/database.md "Sessions"). Code only, never the model. No
// reply quotes a session's content or names its other keys, so none reveals a narrower audience's.

export const SESSION_TRIGGERS = ["session\\s+merge(?:\\s+<[^>]*>(?:\\s+confirm)?)?", "session\\s+undo", "session\\s+delete(?:\\s+confirm)?"];
export const SESSION_USAGE =
  "In a thread: `session merge <thread link>` joins that thread's session into this one's, `session undo` takes the latest merge back, `session delete` deletes the session's stored content. Merge and delete ask you to repeat them with `confirm`.";

const MERGE = /^\s*session\s+merge\s+<([^>|]+)(?:\|[^>]*)?>(\s+confirm)?[\s.!?]*$/i;
const PERMALINK = /^https:\/\/[^/]+\.slack\.com\/archives\/([CDG][A-Z0-9]+)\/p(\d+)(\d{6})(?:\?(.*))?$/;
const REFUSED = "Only company members can change sessions: not guests, external or app accounts.";
/** What a deletion leaves alone. */
const KEPT = "Slack messages, stored events and replies, tasks, handover notes and incident records are not part of it.";

/** The thread a Slack message link points at. */
export function threadOf(url: string): { channel: string; ts: string } | undefined {
  const m = PERMALINK.exec(url.replaceAll("&amp;", "&"));
  if (!m) return undefined;
  const root = new URLSearchParams(m[4]).get("thread_ts");
  return { channel: m[1]!, ts: root && /^\d+\.\d{6}$/.test(root) ? root : `${m[2]}.${m[3]}` };
}

export interface SessionCommandOptions {
  db: Transactor;
  tasks: Pick<PgTasks, "forSession">;
  /** Slack users who may undo anyone's merge and delete what they cannot see: identity admins and SREs. */
  admins: readonly string[];
  emailDomains: readonly string[];
  log: Pick<Logger, "info" | "error">;
}

interface Here {
  user: string;
  team: string;
  key: string;
  channel: string;
  audience: Audience;
}

export class SessionCommands {
  private sessions = new PgSessions();
  private records = new PgIncidentRecords();

  constructor(private o: SessionCommandOptions) {}

  /** The reply, for the sender's eyes only. */
  async run(task: Task, slack: SlackReader): Promise<string> {
    try {
      return await this.dispatch(task, slack);
    } catch (err) {
      if (!(err instanceof DatabaseUnavailable)) throw err;
      this.o.log.error({ err: err.message }, "session command failed");
      return "I can't reach the database right now; try again shortly.";
    }
  }

  private async dispatch(task: Task, slack: SlackReader): Promise<string> {
    if (!task.thread) return SESSION_USAGE;
    if (task.viaApp) return "That has to be typed by you in Slack, not posted by an app.";
    const who = await resolveRequesterIdentity(slack, task.actor.id, this.o.emailDomains);
    if (!who.ok && who.reason !== "email_missing") {
      return who.reason === "lookup_failed" || who.reason === "lookup_unavailable" ? "I couldn't ask Slack about your account; try again shortly." : REFUSED;
    }
    const team = (await slack.botWorkspace?.().catch(() => undefined))?.teamId;
    if (!team) return "I couldn't ask Slack which workspace this is; try again shortly.";
    const { channel } = task.reply;
    const { kind } = await slack.channel(channel);
    const audience: Audience = kind === "public" ? { kind: "org" } : { kind: "place", place: `slack:${team}:${channel}` };
    const here: Here = { user: task.actor.id, team, channel, audience, key: sessionKey.slack(team, channel, task.thread.ts) };

    const [, verb, arg] = task.text.trim().toLowerCase().replace(/[\s.!?]+$/, "").split(/\s+/);
    if (verb === "undo") return this.undo(here);
    if (verb === "delete") return this.erase(here, arg === "confirm");
    const m = MERGE.exec(task.text);
    return m ? this.merge(here, m[1]!, !!m[2], slack) : SESSION_USAGE;
  }

  private async merge(here: Here, url: string, confirmed: boolean, slack: SlackReader): Promise<string> {
    const other = threadOf(url);
    if (!other) return "That is not a link to a Slack message.";
    // The sender reads this channel and every public one; of any other I can't tell.
    if (other.channel !== here.channel && (await slack.channel(other.channel)).kind !== "public") {
      return "I only join a thread of this channel or of a public one.";
    }
    if (!(await slack.permalink(other.channel, other.ts).catch(() => undefined))) return "I can't find that message.";
    const otherKey = sessionKey.slack(here.team, other.channel, other.ts);
    const answer = await this.o.db.transaction(async (tx) => {
      // A preview creates no session.
      const id = async (key: string) => (confirmed ? (await this.sessions.resolve(tx, key)).sessionId : this.sessions.find(tx, key));
      const into = await id(here.key);
      const from = await id(otherKey);
      if (here.key === otherKey || (into && into === from)) return "Those are one session already.";
      const no = from && (await this.refusal(tx, from, into));
      if (no) return no;
      if (!confirmed) {
        return `This joins that thread's session, with its threads and alerts, into this one's. \`session undo\` takes it back. To go ahead: \`session merge <${url}> confirm\``;
      }
      const { mergeId } = await this.sessions.merge(tx, { from: from!, into: into!, confirmedBy: `slack:${here.user}` });
      this.o.log.info({ mergeId, from, into, by: here.user }, "sessions merged");
      return "Merged: both threads are one session now. `session undo` takes it back.";
    });
    return answer;
  }

  /** A session has at most one task, and its incident record is found by its own id only. */
  private async refusal(tx: Tx, from: string, into: string | undefined): Promise<string | undefined> {
    if (into && (await this.o.tasks.forSession(tx, from)) && (await this.o.tasks.forSession(tx, into))) {
      return "Both sessions have a task, and a session has at most one: I can't merge them.";
    }
    const record = await this.records.get(tx, from);
    if (record && record.state !== "discarded") return "That thread's session has an incident record, which the merge would hide: run the merge from that thread instead.";
    return undefined;
  }

  private async undo(here: Here): Promise<string> {
    return this.o.db.transaction(async (tx) => {
      const sessionId = await this.sessions.find(tx, here.key);
      const last = sessionId && (await this.sessions.lastMerge(tx, sessionId));
      if (!last) return "This thread's session has no merge to undo.";
      if (last.confirmedBy !== `slack:${here.user}` && !this.o.admins.includes(here.user)) {
        return "Only whoever confirmed the latest merge, or an admin, can undo it.";
      }
      await this.sessions.unmerge(tx, { mergeId: last.mergeId, actor: `slack:${here.user}` });
      this.o.log.info({ mergeId: last.mergeId, by: here.user }, "session merge undone");
      return "Undone: the latest merged session is on its own again.";
    });
  }

  /** Anyone may delete what this channel may show them all of; otherwise an admin. */
  private async erase(here: Here, confirmed: boolean): Promise<string> {
    const may = (source: Audience) => this.o.admins.includes(here.user) || mayQuote(source, here.audience);
    const no = "This session holds content from a narrower audience than this channel's: only an admin can delete it.";
    return this.o.db.transaction(async (tx) => {
      const sessionId = await this.sessions.find(tx, here.key);
      if (!sessionId) return `This thread has no session, so no stored content. ${KEPT}`;
      if (!confirmed) {
        const audiences = await this.sessions.audiences(tx, sessionId);
        if (!audiences.every(may)) return no;
        return `This session stores ${audiences.length} entries, merged threads included. Deleting can't be undone. ${KEPT} To go ahead: \`session delete confirm\``;
      }
      const entries = await this.sessions.erase(tx, sessionId, `slack:${here.user}`, may);
      if (entries === undefined) return no;
      this.o.log.info({ sessionId, entries, by: here.user }, "session content deleted");
      return `Deleted ${entries} stored entries of this session. ${KEPT}`;
    });
  }
}
