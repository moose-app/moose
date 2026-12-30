import type { Handler } from "../inbox/worker.js";
import type { Inbox } from "../store/inbox.js";
import type { Json, Tx } from "../store/index.js";
import type { ReplyOutbox } from "../store/replies.js";
import { sessionKey, type Sessions } from "../store/sessions.js";
import type { PeerThread } from "../peers/contract.js";
import type { ExtensionParts, SessionWaker } from "./extension.js";

// Waking a conversation from an extension (docs/design/026-extensions.md §3): an inbox event of the extension's own
// kind, whose handler posts what `onWake` returns through the reply outbox.

export const wakeKind = (extension: string) => `ext:${extension}`;

/** The outbox cuts a message at 38,000 characters anyway; no answer needs to be near that. */
const MAX_REPLY_CHARS = 20_000;

/** Its inbox session is the extension's own for the thread: a wake never holds back the conversation's other events. */
export function createWaker(o: { extension: string; inbox: Pick<Inbox, "add"> }): SessionWaker {
  const kind = wakeKind(o.extension);
  return {
    async wake(tx: Tx, e: { key: string; thread: PeerThread; data: Json }) {
      const { channel, threadTs } = e.thread;
      const { duplicate } = await o.inbox.add(tx, {
        source: kind,
        dedupeKey: e.key,
        sessionId: `${kind}:${channel}:${threadTs}`,
        kind,
        payload: { thread: { channel, threadTs }, data: e.data },
      });
      return { duplicate };
    },
  };
}

export function wakeHandler(o: {
  extension: string;
  onWake: NonNullable<ExtensionParts["onWake"]>;
  outbox: Pick<ReplyOutbox, "add">;
  sessions: Pick<Sessions, "resolve">;
  /** The Slack workspace's id; undefined while Slack does not say. */
  team: () => Promise<string | undefined>;
}): Handler {
  return {
    async run(batch) {
      for (const e of batch.events) {
        if (batch.signal.aborted) return;
        const { thread, data } = e.payload as unknown as { thread: PeerThread; data: Json };
        const text = await o.onWake({ key: e.dedupeKey, thread, data, signal: batch.signal });
        if (!text) {
          await batch.complete([e]);
          continue;
        }
        const team = await o.team();
        if (!team) throw new Error("Slack did not say which workspace this is");
        // Each on its own: a later wake that fails does not have this one posted again.
        await batch.complete([e], async (tx) => {
          const { sessionId } = await o.sessions.resolve(tx, sessionKey.slack(team, thread.channel, thread.threadTs));
          await o.outbox.add(tx, {
            idempotencyKey: `${wakeKind(o.extension)}:${e.dedupeKey}`,
            sessionId,
            target: { kind: "slack", team, channel: thread.channel, threadTs: thread.threadTs },
            body: { text: text.length > MAX_REPLY_CHARS ? `${text.slice(0, MAX_REPLY_CHARS)}…` : text },
          });
        });
      }
    },
  };
}
