import type { Logger } from "pino";
import { liveOrigins } from "../code-changes/store.js";
import type { Config } from "../config/index.js";
import { DatabaseUnavailable } from "../db/tx.js";
import { resolveRequesterIdentity, type SlackReader } from "../integrations/slack.js";
import { PgIncidentRecords } from "../incident-record/store.js";
import type { Transactor, Tx } from "../store/index.js";
import { sessionKey } from "../store/sessions.js";
import type { PgTasks } from "../tasks/store.js";
import type { Task } from "../task.js";
import { cause } from "./cause.js";
import type { SessionLog } from "./log.js";
import { PgSessions, SessionsChanged } from "./pg.js";
import { slackPlace } from "./places.js";
import { mayQuote, type Audience } from "./visibility.js";

// Slack `session merge|undo|delete`, typed in a thread (docs/database.md "Sessions"). Code only, never the model. No
// reply quotes a session's content or names its other keys, so none reveals a narrower audience's.

export const SESSION_TRIGGERS = ["session\\s+merge(?:\\s+<[^>]*>(?:\\s+confirm)?)?", "session\\s+undo", "session\\s+delete(?:\\s+confirm)?"];
export const SESSION_USAGE =
  "In a thread: `session merge <thread link>` joins that thread's session into this one's, `session undo` takes the latest merge back, `session delete` deletes the session's stored content. Merge and delete ask you to repeat them with `confirm`.";

const MERGE = /^\s*session\s+merge\s+<([^>|]+)(?:\|[^>]*)?>(\s+confirm)?[\s.!?]*$/i;
const PERMALINK = /^https:\/\/[^/]+\.slack\.com\/archives\/([CDG][A-Z0-9]+)\/p(\d+)(\d{6})(?:\?(.*))?$/;
const REFUSED = "Only company members can change sessions: not guests, external or app accounts.";
/** Slack's errors for a message that is not there to read. */
const NOT_FOUND = new Set(["message_not_found", "thread_not_found", "channel_not_found"]);
/** What a deletion leaves alone. */
const KEPT = "Slack messages, stored events and replies, triage records, tasks, handover notes and incident records are not part of it.";

/** The thread a Slack message link points at. */
export function threadOf(url: string): { channel: string; ts: string } | undefined {
  const m = PERMALINK.exec(url.replaceAll("&amp;", "&"));
  if (!m) return undefined;
  const root = new URLSearchParams(m[4]).get("thread_ts");
  return { channel: m[1]!, ts: root && /^\d+\.\d{6}$/.test(root) ? root : `${m[2]}.${m[3]}` };
}

export interface SessionCommandOptions {
  db: Transactor;
  tasks: Pick<PgTasks, "forSession" | "list">;
  /** identity.admins and writeControls.sre may undo anyone's merge and delete what they cannot see. */
  cfg: { identity: Pick<Config["identity"], "admins" | "emailDomains">; writeControls: Pick<Config["writeControls"], "sre"> };
  /** With sessionLog.enabled: a deletion then also ends what is open for the session. */
  sessionLog?: SessionLog | undefined;
  /** What else a deletion clears without `sessionLog`, which otherwise has its own `onErase`. */
  onErase?: (tx: Tx, keys: readonly string[]) => Promise<void>;
  log: Pick<Logger, "info" | "warn" | "error">;
}

interface Here {
  /** The command's event. */
  event: string;
  user: string;
  team: string;
  key: string;
  channel: string;
  audience: Audience;
}

export class SessionCommands {
  private sessions = new PgSessions();
  private records = new PgIncidentRecords();

  private admins: Set<string>;

  constructor(private o: SessionCommandOptions) {
    this.admins = new Set([...o.cfg.identity.admins, ...o.cfg.writeControls.sre]);
  }

  /** The reply, for the sender's eyes only. */
  async run(task: Task, slack: SlackReader): Promise<string> {
    try {
      return await this.dispatch(task, slack);
    } catch (err) {
      if (err instanceof SessionsChanged) return "Those sessions changed while I worked: check and send the command again.";
      if (!(err instanceof DatabaseUnavailable)) throw err;
      this.o.log.error({ err: err.message }, "session command failed");
      return "I can't reach the database right now; try again shortly.";
    }
  }

  private async dispatch(task: Task, slack: SlackReader): Promise<string> {
    if (!task.thread) return SESSION_USAGE;
    if (task.viaApp) return "That has to be typed by you in Slack, not posted by an app.";
    const who = await resolveRequesterIdentity(slack, task.actor.id, this.o.cfg.identity.emailDomains);
    if (!who.ok && who.reason !== "email_missing") {
      return who.reason === "lookup_failed" || who.reason === "lookup_unavailable" ? "I couldn't ask Slack about your account; try again shortly." : REFUSED;
    }
    const team = (await slack.botWorkspace?.().catch(() => undefined))?.teamId;
    if (!team) return "I couldn't ask Slack which workspace this is; try again shortly.";
    const { channel } = task.reply;
    const { kind, shared } = await slack.channel(channel);
    const audience: Audience = kind === "public" && !shared ? { kind: "org" } : { kind: "place", place: slackPlace(team, channel), ...((shared || kind === "unknown") && { external: true }) };
    const here: Here = { event: task.id, user: task.actor.id, team, channel, audience, key: sessionKey.slack(team, channel, task.thread.ts) };

    const [, verb, arg] = task.text
      .trim()
      .toLowerCase()
      .replace(/[\s.!?]+$/, "")
      .split(/\s+/);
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
    let link: string;
    try {
      link = await slack.permalink(other.channel, other.ts);
    } catch (err) {
      const code = (err as { data?: { error?: string } }).data?.error;
      if (code && NOT_FOUND.has(code)) return "I can't find that message.";
      this.o.log.warn({ err: (err as Error).message, channel: other.channel }, "session merge: linked message not read");
      return "I couldn't ask Slack about that message; try again shortly.";
    }
    // A reply's link may lack thread_ts; Slack's own names the thread's root.
    const otherKey = sessionKey.slack(here.team, other.channel, threadOf(link)?.ts ?? other.ts);
    // Whether the merge could be run from the linked thread, with this one as the link.
    const reversible = here.audience.kind === "org" || other.channel === here.channel;
    return this.o.db.transaction(async (tx) => {
      // A preview creates no session.
      const id = async (key: string) => (confirmed ? (await this.sessions.resolve(tx, key)).sessionId : this.sessions.find(tx, key));
      const into = await id(here.key);
      const from = await id(otherKey);
      if (here.key === otherKey || (into && into === from)) return "Those are one session already.";
      // Before the checks: a task, record or change under way is committed first, or waits.
      if (confirmed) await this.sessions.lockPair(tx, [from!, into!]);
      const no = from && (await this.refusal(tx, from, into, reversible));
      if (no) return no;
      if (!confirmed) {
        return `This joins that thread's session, with its threads and alerts, into this one's. \`session undo\` takes it back. To go ahead: \`session merge <${url}> confirm\``;
      }
      const { mergeId } = await this.sessions.merge(tx, { from: from!, into: into!, confirmedBy: `slack:${here.user}` });
      this.o.log.info({ mergeId, from, into, by: here.user }, "sessions merged");
      return "Merged: both threads are one session now. `session undo` takes it back.";
    });
  }

  /** A session has at most one task; its incident record and code changes are found by its own id only. */
  private async refusal(tx: Tx, from: string, into: string | undefined, reversible: boolean): Promise<string | undefined> {
    if (into && (await this.o.tasks.forSession(tx, from)) && (await this.o.tasks.forSession(tx, into))) {
      return "Both sessions have a task, and a session has at most one: I can't merge them.";
    }
    const hidden = await this.ownRecords(tx, from);
    if (!hidden) return undefined;
    const why = `That thread's session has ${hidden}, which the merge would hide`;
    const ours = into && (await this.ownRecords(tx, into));
    if (ours) return `${why}, and this one has ${ours}: I can't merge them.`;
    return reversible ? `${why}: run the merge from that thread instead.` : `${why}, and this thread can't be linked from there: I can't merge them now.`;
  }

  private async ownRecords(tx: Tx, sessionId: string): Promise<string> {
    const record = await this.records.get(tx, sessionId);
    return [...(record && record.state !== "discarded" ? ["an incident record"] : []), ...((await liveOrigins(tx, sessionId)).length ? ["an open code change"] : [])].join(" and ");
  }

  private async undo(here: Here): Promise<string> {
    const { event } = here;
    return this.o.db.transaction(async (tx) => {
      if (await this.sessions.undoneBy(tx, event)) return "Undone: that merge is taken back.";
      const sessionId = await this.sessions.find(tx, here.key);
      const last = sessionId && (await this.sessions.lastMerge(tx, sessionId));
      if (!last) return "This thread's session has no merge to undo.";
      if (last.confirmedBy !== `slack:${here.user}` && !this.admins.has(here.user)) {
        return "Only whoever confirmed the latest merge, or an admin, can undo it.";
      }
      await this.sessions.lockPair(tx, [last.from, last.into]);
      // A merge may have committed before the lock: what was authorized is no longer the latest.
      if ((await this.sessions.lastMerge(tx, last.into))?.mergeId !== last.mergeId) throw new SessionsChanged();
      // Left behind, the change would be lost to the leaving thread, which could then ask for a second one.
      const leaving = new Set(last.keys);
      const changes = await liveOrigins(tx, last.into);
      if (changes.some((o) => o.kind === "slack" && leaving.has(sessionKey.slack(String(o.team), String(o.channel), String(o.threadTs))))) {
        return "A thread that would leave has an open code change: merge or close its merge request (or let it finish), then undo.";
      }
      await this.sessions.unmerge(tx, { mergeId: last.mergeId, actor: `slack:${here.user}`, event });
      this.o.log.info({ mergeId: last.mergeId, by: here.user }, "session merge undone");
      // After the undo, the absorbing session's tree no longer holds the leaving one's records.
      const taskId = await this.o.tasks.forSession(tx, last.into);
      const [task] = taskId ? await this.o.tasks.list(tx, { id: taskId }) : [];
      const record = await this.records.get(tx, last.into);
      const stays = [...(task && new Date(task.createdAt) >= last.at ? ["a task"] : []), ...(record && record.state !== "discarded" && record.updatedAt >= last.at ? ["an incident record"] : [])];
      return `Undone: the latest merged session is on its own again. Anything added or changed since the merge stays with the session that had absorbed it${stays.length ? `, including ${stays.join(" and ")}` : ""}.`;
    });
  }

  /**
   * With the log: who reads the places its entries came from now. An entry stored while its place could not be read has
   * the narrowest audience, and would keep everyone but an admin from deleting it.
   */
  private async audiencesNow(here: Here): Promise<Map<string, Audience>> {
    const now = new Map<string, Audience>();
    const log = this.o.sessionLog;
    if (!log) return now;
    const stored = await this.o.db.transaction(async (tx) => {
      const sessionId = await this.sessions.find(tx, here.key);
      return sessionId ? this.sessions.audiences(tx, sessionId) : [];
    });
    const places = new Set(stored.flatMap((a) => (a.kind === "place" ? [a.place] : [])));
    await Promise.all([...places].map(async (place) => void now.set(place, await log.places.source(place))));
    // This channel's own, however it was read.
    now.set(slackPlace(here.team, here.channel), here.audience);
    return now;
  }

  /** Anyone may delete what this channel may show them all of; otherwise an admin. */
  private async erase(here: Here, confirmed: boolean): Promise<string> {
    const now = await this.audiencesNow(here);
    const may = (source: Audience) => this.admins.has(here.user) || mayQuote(source.kind === "place" ? (now.get(source.place) ?? source) : source, here.audience);
    const no = "This session holds content from a narrower audience than this channel's: only an admin can delete it.";
    const actor = `slack:${here.user}`;
    const asked = cause.getStore()?.at;
    return this.o.db.transaction(async (tx) => {
      const sessionId = await this.sessions.find(tx, here.key);
      if (!sessionId) return `This thread has no session, so no stored content. ${KEPT}`;
      if (!confirmed) {
        const audiences = await this.sessions.audiences(tx, sessionId);
        if (!audiences.every(may)) return no;
        return `This session stores ${audiences.length} entries, merged threads included. Deleting can't be undone. ${KEPT} To go ahead: \`session delete confirm\``;
      }
      const out = this.o.sessionLog
        ? await this.o.sessionLog.erase(tx, {
            sessionId,
            actor,
            may,
            event: here.event,
            ...(asked && { askedAt: new Date(asked) }),
            // Nobody's: an alert started it, for everyone in its channel.
            mayStop: (by) => by === undefined || by === here.user || this.admins.has(here.user),
          })
        : await this.sessions.erase(tx, sessionId, actor, may, { first: async (_root, keys) => void (await this.o.onErase?.(tx, keys)) });
      if ("refused" in out) {
        if (out.refused === "job")
          return "A coding or review job of this session is still going, or its result is on its way. Send this again when it is done; one that no runner has touched for an hour does not count.";
        if (out.refused === "run") return "I'm still working on someone else's request in this session. Send this again when I have answered it, or ask an admin.";
        return no;
      }
      const { entries } = out;
      this.o.log.info({ sessionId, entries, by: here.user }, "session content deleted");
      return `Deleted ${entries} stored entries of this session.${this.o.sessionLog ? " Questions asked before this that still wait are left out." : ""} ${KEPT}`;
    });
  }
}
