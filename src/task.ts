/** Where a task's result should be delivered. */
export interface ReplyTarget {
  kind: "slack";
  channel: string;
  /** thread to reply in; absent = top-level post */
  threadTs?: string;
}

/** Origin-agnostic unit of work; skills never see the transport. */
export interface Task {
  id: string;
  source: "slack";
  actor: { id: string };
  /** Message text with the bot mention removed. */
  text: string;
  reply: ReplyTarget;
  /** The message that triggered the task, if any (for reactions). */
  triggerTs?: string;
  /** Present when the mention was posted inside an existing thread (the thread root's ts). */
  thread?: { ts: string };
  /** Number of files uploaded with the triggering message; lets the router see an attachment the text only alludes to. */
  files?: number;
  /** Posted through an app, under a person's name or not: it may be a program's. */
  viaApp?: boolean;
  /** True when the task came from a 1:1 DM with the bot: no mention, and no channel thread to record. */
  dm?: boolean;
  /** The bot's own Slack user id: only its messages bind a thread to a triage. */
  botUserId?: string;
  /**
   * The route that listens in this channel (`routes.<name>.listen`), for a message that did not mention the bot: it
   * goes straight there, and nobody waits for an answer. Set by the entry's code.
   */
  listen?: string;
}

export interface Notifier {
  /**
   * `text` is the plain fallback; `blocks` (Slack Block Kit) carry the rich layout and buttons. `checked`: code wrote it
   * and judged every value in it, so it is delivered as it is: redacted again, it could hide what people must read.
   */
  reply(target: ReplyTarget, text: string, blocks?: unknown[], o?: { checked?: boolean }): Promise<void>;
  /** Visible only to `user`. `blocks` carry the rich layout like `reply`. */
  ephemeral?(target: ReplyTarget, user: string, text: string, blocks?: unknown[]): Promise<void>;
  react(target: ReplyTarget, ts: string, emoji: string): Promise<void>;
}
