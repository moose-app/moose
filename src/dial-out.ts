import { setTimeout as realSleep } from "node:timers/promises";
import type { Logger } from "pino";
import { z } from "zod";

// The poll loop of a component that dials out to Moose's relay and takes queries: the cluster reader
// (docs/design/020-cluster-reader.md) and the private network connector (docs/design/027). It never reads the bot's
// configuration.

/** Above Moose's longest poll (25 s), so an idle poll ends by Moose's answer. */
const POLL_TIMEOUT_MS = 35_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
/** For the queries under way on shutdown; under the Pod's grace period (30 s). */
const DRAIN_MS = 12_000;

export interface DialOutOptions<Q> {
  /** e.g. https://relay.example.com/clusters/v1 */
  base: string;
  key: string;
  /** Queries under way at once. */
  slots: number;
  reply: z.ZodType<{ queries: Q[] }>;
  /** Answers one query with `deliver`; `polledAt` is when the poll that brought it was sent. */
  handle: (query: Q, deliver: (id: string, result: unknown) => Promise<void>, polledAt: number) => Promise<void>;
  log: Pick<Logger, "info" | "warn" | "error">;
  signal: AbortSignal;
  /** Shown once connected. */
  url: string;
  fetch?: typeof fetch;
  /** Tests only, the clock of `polledAt`. */
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
  /** Extra fields merged into each poll's body, e.g. what the component is. */
  hello?: Readonly<Record<string, unknown>>;
}

/** A POST with the component's key. A redirect is an error: the key goes to the configured host only. */
export const keyedPost = (base: string, key: string, doFetch: typeof fetch) => (path: string, body: unknown, signal: AbortSignal) =>
  doFetch(`${base}${path}`, { method: "POST", redirect: "error", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body), signal });

/** Polls until `signal` aborts, then waits for the queries under way. */
export async function dialOut<Q extends { id: string }>(o: DialOutOptions<Q>): Promise<void> {
  const post = keyedPost(o.base, o.key, o.fetch ?? fetch);
  const sleep = o.sleep ?? ((ms, signal) => realSleep(ms, undefined, { signal }));
  const running = new Set<Promise<void>>();
  let backoff = BACKOFF_MIN_MS;
  let connected = false;
  /** The last message of a 409 refusal, logged once while it stays the same. */
  let refused: string | undefined;

  async function deliver(id: string, result: unknown): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      let why: string;
      try {
        const res = await post(`/results/${id}`, result, AbortSignal.timeout(POST_TIMEOUT_MS));
        await res.body?.cancel();
        // 404: Moose stopped waiting for it.
        if (res.ok || res.status === 404) return;
        // Busy with other results: soon, within the query's time.
        if (res.status === 429 && attempt < BUSY_ATTEMPTS) {
          await realSleep(BUSY_MS);
          continue;
        }
        why = `HTTP ${res.status}`;
        if (res.status < 500) attempt = 2;
      } catch (err) {
        why = reason(err);
      }
      if (attempt >= 2) return o.log.warn({ id, error: why }, "result not delivered");
    }
  }

  while (!o.signal.aborted) {
    if (running.size >= o.slots) {
      await Promise.race(running);
      continue;
    }
    try {
      const polledAt = (o.now ?? Date.now)();
      const res = await post("/poll", { slots: o.slots - running.size, ...o.hello }, AbortSignal.any([o.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]));
      if (!res.ok) {
        if (res.status === 409) throw new Refusal(refusal.safeParse(await res.json().catch(() => undefined)).data?.detail.message.slice(0, 300) ?? "HTTP 409");
        await res.body?.cancel();
        throw new Error(res.status === 401 ? "HTTP 401: Moose does not know this key" : `HTTP ${res.status}`);
      }
      const { queries } = o.reply.parse(await res.json());
      if (!connected) o.log.info({ url: o.url }, "connected to Moose");
      connected = true;
      refused = undefined;
      backoff = BACKOFF_MIN_MS;
      for (const q of queries) {
        const p: Promise<void> = o
          .handle(q, deliver, polledAt)
          .catch((err: unknown) => o.log.error({ id: q.id, error: reason(err) }, "query failed"))
          .finally(() => running.delete(p));
        running.add(p);
      }
    } catch (err) {
      if (o.signal.aborted) break;
      connected = false;
      // The same refusal again says nothing new.
      const why = err instanceof Refusal ? err.message : undefined;
      if (why === undefined || why !== refused) o.log.warn({ error: reason(err), retryInMs: backoff }, "poll failed");
      refused = why;
      await sleep(backoff * (0.5 + Math.random() / 2), o.signal).catch(() => {});
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
  }
  await Promise.race([Promise.all(running), realSleep(DRAIN_MS, undefined, { ref: false })]);
}

/** Moose takes no polls from this component as it is (409), and says why. */
class Refusal extends Error {}
const refusal = z.object({ detail: z.object({ message: z.string() }) });

const POST_TIMEOUT_MS = 5_000;
const BUSY_ATTEMPTS = 10;
const BUSY_MS = 500;

/** fetch hides the reason (ECONNREFUSED, a certificate) in `cause`. */
export function reason(err: unknown): string {
  const e = err as { message?: string; cause?: { code?: string; message?: string } };
  return [e?.message ?? String(err), e?.cause?.code ?? e?.cause?.message].filter(Boolean).join(": ").slice(0, 300);
}
