import type { Batch, Handler } from "../inbox/worker.js";
import { LeaseLost } from "../store/index.js";
import type { Inbox, InboxEvent } from "../store/inbox.js";
import type { Json, Tx } from "../store/index.js";
import type { ReplyOutbox } from "../store/replies.js";
import { sessionKey, type Sessions } from "../store/sessions.js";
import type { Arrival, PeerThread } from "../peers/contract.js";
import { RELAYED_EVENT } from "../replies/relayed.js";
import { wellFormed } from "../review/output.js";
import type { ExtensionParts, SessionWaker } from "./extension.js";

// Waking a conversation from an extension (docs/design/026-extensions.md §3): an inbox event of the extension's own
// kind, whose handler posts the text `onWake` returns through the reply outbox, or hands on an agent's answer for a run.

export const wakeKind = (extension: string) => `ext:${extension}`;

/** Over the usual tries: Slack may be out for longer, and somebody waits for what the wake brings. */
const BACKOFF_MS = [2_000, 10_000, 60_000, 300_000, 900_000];
/** Slack's client goes on trying for half an hour; a wake that waits for it would hold a slot of the inbox. */
const TEAM_TIMEOUT_MS = 10_000;

/** The outbox cuts a message at 38,000 characters anyway; no answer needs to be near that. */
const MAX_REPLY_CHARS = 20_000;
/** Capped, and without what jsonb does not take: NUL, and half of a character that was cut. */
const storable = (s: string) => wellFormed((s.length > MAX_REPLY_CHARS ? `${s.slice(0, MAX_REPLY_CHARS)}…` : s).replaceAll("\0", ""));

/** Its inbox session is the extension's own for the thread: a wake never holds back the conversation's other events. */
export function createWaker(o: { extension: string; inbox: Pick<Inbox, "add"> }): SessionWaker {
  const kind = wakeKind(o.extension);
  return {
    async wake(tx: Tx, e: { key: string; thread: PeerThread; data: Json }) {
      const { channel, threadTs, asked } = e.thread;
      const { duplicate } = await o.inbox.add(tx, {
        source: kind,
        dedupeKey: e.key,
        sessionId: `${kind}:${channel}:${threadTs}`,
        kind,
        payload: { thread: { channel, threadTs, ...(asked && { asked: { ...asked } }) }, data: e.data },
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
  /** Stores an agent's answer in `tx`, for a run that goes on with the request; once for a key. */
  goOn(tx: Tx, a: { key: string; team: string; arrival: Arrival }): Promise<void>;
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
    const got = await o.onWake({ key: e.dedupeKey, thread, data, signal: batch.signal });
    if (!got) return batch.complete([e]);
    const inTeam = await team();
    const { asked } = thread;
    if (typeof got !== "string" && asked) {
      const arrival = { thread: { ...thread, asked }, from: got.from, text: storable(got.text), post: storable(got.post) };
      return batch.complete([e], (tx) => o.goOn(tx, { key: `${wakeKind(o.extension)}:${e.dedupeKey}`, team: inTeam, arrival }));
    }
    const text = typeof got === "string" ? got : got.post;
    await batch.complete([e], async (tx) => {
      const { sessionId } = await o.sessions.resolve(tx, sessionKey.slack(inTeam, thread.channel, thread.threadTs));
      await o.outbox.add(tx, {
        idempotencyKey: `${wakeKind(o.extension)}:${e.dedupeKey}`,
        sessionId,
        target: { kind: "slack", team: inTeam, channel: thread.channel, threadTs: thread.threadTs },
        body: { text: storable(text), metadata: { event_type: RELAYED_EVENT, event_payload: { from: o.extension } } },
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
