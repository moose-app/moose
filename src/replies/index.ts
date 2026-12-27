import { webApi } from "@slack/bolt";
import type { Logger } from "pino";
import { poll, type Poller } from "../db/poll.js";
import type { Transactor } from "../store/index.js";
import type { Sessions } from "../store/sessions.js";
import { replyDelivery } from "./delivery.js";
import { slackReplySender, type ReplySlackApi } from "./slack.js";
import { PgReplyOutbox } from "./store.js";

const POLL_MS = 2000;

/** Delivers the reply outbox until stopped. */
export function createReplyDelivery(o: { db: Transactor; slackToken: string; holder: string; log: Logger; sessions?: Sessions }): Poller {
  // No retries of its own: a post retried after Slack got it shows up twice.
  const slack = new webApi.WebClient(o.slackToken, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 10_000 });
  const tick = replyDelivery({
    db: o.db,
    outbox: new PgReplyOutbox(),
    senders: { slack: slackReplySender(slack as unknown as ReplySlackApi, o.log) },
    ...(o.sessions && { sessions: o.sessions }),
    holder: o.holder,
    log: o.log,
  });
  return poll("reply delivery", POLL_MS, tick, o.log);
}
