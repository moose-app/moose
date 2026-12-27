import { webApi } from "@slack/bolt";
import type { Logger } from "pino";
import type { Transactor } from "../store/index.js";
import type { Sessions } from "../store/sessions.js";
import { startDelivery } from "./delivery.js";
import { slackReplySender, type ReplySlackApi } from "./slack.js";
import { PgReplyOutbox } from "./store.js";

/** Delivers the reply outbox until stopped. */
export function createReplyDelivery(o: { db: Transactor; slackToken: string; holder: string; log: Logger; sessions?: Sessions }) {
  // No retries of its own: a post retried after Slack got it shows up twice.
  const slack = new webApi.WebClient(o.slackToken, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 10_000 });
  return startDelivery({
    db: o.db,
    outbox: new PgReplyOutbox(),
    senders: { slack: slackReplySender(slack as unknown as ReplySlackApi, o.log) },
    ...(o.sessions && { sessions: o.sessions }),
    holder: o.holder,
    log: o.log,
  });
}
