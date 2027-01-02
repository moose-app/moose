import type { Logger } from "pino";
import type { Config } from "../config/index.js";
import type { Transactor } from "../store/index.js";
import { sessionKey } from "../store/sessions.js";
import type { SessionLog } from "./log.js";
import { SessionsChanged } from "./pg.js";
import { slackPlace } from "./places.js";

// `cancel` typed in a thread stops what the bot is doing there (docs/design/033-session-log.md §6). Answered by code
// before the inbox, where it would wait behind the run it is to stop. Not `stop`: that is the switch for all writes.

/** The whole message, so that "cancel the deployment" stays a request. */
const CANCEL = /^\s*(cancel|取消)[\s.!。！]*$/i;

export const isCancel = (text: string): boolean => CANCEL.test(text);

/** What the router lists, since it is answered before it. */
export const CANCEL_USAGE = "Cancel what the bot is doing in this thread: the one word `cancel`, sent in the thread.";

export interface CancelMessage {
  /** The Slack event. */
  event: string;
  text: string;
  user: string;
  team: string;
  channel: string;
  threadTs: string;
  /** Posted by an app under the person's name, perhaps an AI agent: for what that person asked, without an admin's right. */
  viaApp: boolean;
}

export interface CancelOptions {
  db: Transactor;
  sessionLog: SessionLog;
  /** identity.admins and writeControls.sre may stop anyone's. */
  cfg: { identity: Pick<Config["identity"], "admins">; writeControls: Pick<Config["writeControls"], "sre"> };
  log: Pick<Logger, "info" | "error">;
}

/**
 * The reply, or undefined when the message is no `cancel`. For those whom the allowlists let use the bot in that channel:
 * they may stop what they asked for themselves and what an alert started.
 */
export function createCancel(o: CancelOptions) {
  const admins = new Set([...o.cfg.identity.admins, ...o.cfg.writeControls.sre]);
  return async (m: CancelMessage): Promise<string | undefined> => {
    const word = CANCEL.exec(m.text)?.[1];
    if (!word) return undefined;
    const zh = word === "取消";
    const key = sessionKey.slack(m.team, m.channel, m.threadTs);
    try {
      const visibility = await o.sessionLog.places.source(slackPlace(m.team, m.channel));
      const { stopped, others } = await o.db.transaction((tx) =>
        o.sessionLog.cancel(tx, { key, user: m.user, admin: !m.viaApp && admins.has(m.user), event: m.event, visibility }),
      );
      o.log.info({ by: m.user, channel: m.channel, stopped, others }, "cancel");
      if (stopped) {
        const rest = others ? (zh ? "这里还有别人发起的任务在继续，只有发起人或管理员可以取消。" : " Something that somebody else asked for goes on here: only they or an admin can cancel it.") : "";
        return zh ? `已取消。已经执行的操作不会撤回。${rest}` : `Cancelled. What was carried out already stays.${rest}`;
      }
      if (others) return zh ? "这里正在进行的任务是别人发起的，只有发起人或管理员可以取消。" : "What goes on here was asked for by somebody else: only they or an admin can cancel it.";
      // True also where another thread of the session has something that this person may not stop.
      return zh ? "这里没有你可以取消的任务。" : "There is nothing here that you can cancel.";
    } catch (err) {
      if (err instanceof SessionsChanged) return zh ? "这个话题刚刚被合并或拆分，请再发送一次。" : "This thread was just merged or separated: send that again.";
      o.log.error({ err, user: m.user }, "cancel failed");
      // A failed commit may have happened or not: claim neither.
      return zh ? ":warning: 取消失败，不能确定是否已经停止，请再发送一次。" : ":warning: That failed, and I cannot tell whether it was cancelled: send it again.";
    }
  };
}

export type CancelHandler = ReturnType<typeof createCancel>;
