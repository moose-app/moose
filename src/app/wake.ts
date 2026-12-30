import type { Batch, Handler } from "../inbox/worker.js";
import { LeaseLost } from "../store/index.js";
import type { Inbox, InboxEvent } from "../store/inbox.js";
import type { Json, Tx } from "../store/index.js";
import type { ReplyOutbox } from "../store/replies.js";
import { sessionKey, type Sessions } from "../store/sessions.js";
import type { PeerThread } from "../peers/contract.js";
import { RELAYED_EVENT } from "../replies/relayed.js";
import { wellFormed } from "../review/output.js";
import type { ExtensionParts, SessionWaker } from "./extension.js";

// Waking a conversation from an extension (docs/design/026-extensions.md §3): an inbox event of the extension's own
// kind, whose handler posts what `onWake` returns through the reply outbox.

export const wakeKind = (extension: string) => `ext:${extension}`;

/** Over the usual tries: Slack may be out for longer, and somebody waits for what the wake brings. */
const BACKOFF_MS = [2_000, 10_000, 60_000, 300_000, 900_000];
/** Slack's client goes on trying for half an hour; a wake that waits for it would hold a slot of the inbox. */
const TEAM_TIMEOUT_MS = 10_000;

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
  backoffMs?: number[];
}): Handler {
  async function team(): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((r) => void (timer = setTimeout(() => r(undefined), TEAM_TIMEOUT_MS)));
    const id = await Promise.race([o.team(), late]).finally(() => clearTimeout(timer));
    if (!id) throw new Error("Slack did not say which workspace this is");
    return id;
  }

  async function one(batch: Batch, e: InboxEvent): Promise<void> {
    const { thread, data } = e.payload as unknown as { thread: PeerThread; data: Json };
    const text = await o.onWake({ key: e.dedupeKey, thread, data, signal: batch.signal });
    if (!text) return batch.complete([e]);
    const inTeam = await team();
    await batch.complete([e], async (tx) => {
      const { sessionId } = await o.sessions.resolve(tx, sessionKey.slack(inTeam, thread.channel, thread.threadTs));
      await o.outbox.add(tx, {
        idempotencyKey: `${wakeKind(o.extension)}:${e.dedupeKey}`,
        sessionId,
        target: { kind: "slack", team: inTeam, channel: thread.channel, threadTs: thread.threadTs },
        // What jsonb does not take: NUL, and half of a character that was cut.
        body: { text: wellFormed((text.length > MAX_REPLY_CHARS ? `${text.slice(0, MAX_REPLY_CHARS)}…` : text).replaceAll("\0", "")), metadata: { event_type: RELAYED_EVENT, event_payload: { from: o.extension } } },
      });
    });
  }

  return {
    backoffMs: o.backoffMs ?? BACKOFF_MS,
    async run(batch) {
      let failed: { err: unknown } | undefined;
      // Each on its own: one that fails is tried again alone, and has neither the others wait nor given up with it.
      for (const e of batch.events) {
        if (batch.signal.aborted) return;
        try {
          await one(batch, e);
        } catch (err) {
          if (err instanceof LeaseLost) throw err;
          failed ??= { err };
        }
      }
      if (failed) throw failed.err;
    },
  };
}
