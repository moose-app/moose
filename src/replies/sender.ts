import type { Receipt, Reply } from "../store/replies.js";

/** A platform the delivery worker posts to, chosen by `target.kind`. */
export interface ReplySender {
  /** The reply's channel, as `target.kind` and `target.channel` pace it; throws SendError for one never postable. */
  lane(reply: Reply): string;
  /**
   * The earlier post carrying the reply's marker; undefined when it certainly is not there, `unsure` when the search
   * could not cover everything. Throws SendError when the search fails. `onPage` runs before each further request and
   * may throw to end the search.
   */
  find(reply: Reply, onPage?: () => Promise<void>): Promise<Receipt | "unsure" | undefined>;
  /** Posts the reply, marked with its idempotency key. Throws SendError. */
  send(reply: Reply): Promise<Receipt>;
  /** The session keys of the thread the receipt is in. */
  sessionKeys(reply: Reply, receipt: Receipt): string[];
}

export class SendError extends Error {
  constructor(
    message: string,
    /**
     * `rejected`: not posted, and will not be. `rate_limited` and `retry`: not posted. `held`: not posted, a stop holds
     * it. `unsure`: may have been.
     */
    public readonly outcome: "rejected" | "rate_limited" | "retry" | "held" | "unsure",
    public readonly retryAfterMs = 0,
  ) {
    super(message);
    this.name = "SendError";
  }
}
