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
  const admins = adminsOf(o);
  return async (m: CancelMessage): Promise<string | undefined> => {
    const word = CANCEL.exec(m.text)?.[1];
    if (!word) return undefined;
    const { event, user, channel } = m;
    const admin = !m.viaApp && admins.has(user);
    const { text } = await stop(o, { key: sessionKey.slack(m.team, channel, m.threadTs), event, user, channel, place: slackPlace(m.team, channel), admin, zh: word === "取消" });
    return text;
  };
}

/** The Cancel button of a run that waits (`waitingNotice`), which may go on by the time of the click. */
export function createCancelButton(o: CancelOptions) {
  const admins = adminsOf(o);
  return async (click: { value: string; user: string; channel: string }): Promise<{ stopped: boolean; text: string; threadTs?: string }> => {
    const [run = "", lang] = click.value.split("|");
    const zh = lang === "zh";
    const { user, channel } = click;
    let keys: string[];
    try {
      keys = await o.db.transaction((tx) => o.sessionLog.keysOf(tx, run));
    } catch (err) {
      o.log.error({ err, user }, "cancel failed");
      return { stopped: false, text: UNKNOWN(zh) };
    }
    // Of the thread it was asked in, which has the button.
    const key = keys.find((k) => k.startsWith("slack:") && k.split(":")[2] === channel);
    if (!key) return { stopped: false, text: NOTHING(zh) };
    const [, team = "", , threadTs = ""] = key.split(":");
    return { ...(await stop(o, { key, run, event: `click:${run}:${user}`, user, channel, place: slackPlace(team, channel), admin: admins.has(user), zh })), threadTs };
  };
}

const adminsOf = ({ cfg }: CancelOptions) => new Set([...cfg.identity.admins, ...cfg.writeControls.sre]);

/** True also where another thread of the session has something that this person may not stop. */
const NOTHING = (zh: boolean) => (zh ? "这里没有你可以取消的任务。" : "There is nothing here that you can cancel.");

/** A failed commit may have happened or not: claims neither. */
const UNKNOWN = (zh: boolean) => (zh ? ":warning: 取消失败，不能确定是否已经停止，请再试一次。" : ":warning: That failed, and I cannot tell whether it was cancelled: try again.");

async function stop(
  o: CancelOptions,
  c: { key: string; run?: string; event: string; user: string; channel: string; place: string; admin: boolean; zh: boolean },
): Promise<{ stopped: boolean; text: string }> {
  const { zh, user, channel } = c;
  const no = (text: string) => ({ stopped: false, text });
  try {
    const visibility = await o.sessionLog.places.source(c.place);
    const { stopped, others } = await o.db.transaction((tx) => o.sessionLog.cancel(tx, { key: c.key, ...(c.run && { run: c.run }), user, admin: c.admin, event: c.event, visibility }));
    o.log.info({ by: user, channel, stopped, others, ...(c.run && { run: c.run }) }, "cancel");
    if (stopped) {
      const rest = others ? (zh ? "这里还有别人发起的任务在继续，只有发起人或管理员可以取消。" : " Something that somebody else asked for goes on here: only they or an admin can cancel it.") : "";
      return { stopped: true, text: zh ? `已取消。已经执行的操作不会撤回。${rest}` : `Cancelled. What was carried out already stays.${rest}` };
    }
    if (others) return no(zh ? "这里正在进行的任务是别人发起的，只有发起人或管理员可以取消。" : "What goes on here was asked for by somebody else: only they or an admin can cancel it.");
    return no(NOTHING(zh));
  } catch (err) {
    if (err instanceof SessionsChanged) return no(zh ? "这个话题刚刚被合并或拆分，请再试一次。" : "This thread was just merged or separated: try again.");
    o.log.error({ err, user }, "cancel failed");
    return no(UNKNOWN(zh));
  }
}

export type CancelHandler = ReturnType<typeof createCancel>;
export type CancelButton = ReturnType<typeof createCancelButton>;
