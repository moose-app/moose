import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "pino";
import { sharedStateErrors } from "../entries/metrics.js";
import type { AdmissionCache, AdmissionRedis, CachedVerdict } from "./cache.js";
import { type Decide, type Decision, type Override, newId } from "./decide.js";
import { fingerprint } from "./fingerprint.js";
import type { AdmissionRequest } from "./schema.js";

// Cache, single-flight and deadline around `decide` (docs/design/013 §3).

export const POLL_MS = 50;

export interface ResolverOptions {
  decide: Decide;
  /** A cached suppress passes through it before it is returned. */
  override?: Override;
  cache: AdmissionCache;
  /** With Redis, one Pod per (org, alert_id) computes and the others read its verdicts. */
  redis?: AdmissionRedis;
  pod: string;
  flightTtlMs: number;
  ttlSec: { suppress: number; admit: number };
  log: Pick<Logger, "warn">;
}

const aborted = (signal: AbortSignal) => new Promise<undefined>((resolve) => (signal.aborted ? resolve(undefined) : signal.addEventListener("abort", () => resolve(undefined), { once: true })));

/** Verdicts by group_key; a group the deadline cut off is absent. */
export function createResolver(o: ResolverOptions) {
  const { cache, redis } = o;
  // Requests of this Pod computing an alert's groups now; the verdicts by fingerprint, when done or at the deadline.
  const local = new Map<string, Promise<Map<string, CachedVerdict>>>();

  // Only a suppress can be released. Off the request path: a slow Redis must not hold the answer.
  const link = (v: CachedVerdict, fp: string) => {
    if (v.verdict === "suppress") void cache.link(v.id, fp).catch((err: Error) => o.log.warn({ err: err.message, op: "admission" }, "admission id link failed"));
  };

  const redisFailed = (err: unknown) => {
    sharedStateErrors.admission++;
    o.log.warn({ err: (err as Error)?.message ?? String(err), op: "admission" }, "redis admission flight failed; computing here");
  };

  /** `deadlineAt`: epoch ms at which `signal` aborts. */
  return async function resolve(req: AdmissionRequest, signal: AbortSignal, deadlineAt?: number): Promise<Map<string, CachedVerdict>> {
    const { org, alert } = req;
    const ctx = { req, signal, ...(deadlineAt !== undefined && { deadlineAt }) };
    // One listener per request, however many waits.
    const gone = aborted(signal);
    const before = <T>(p: Promise<T>) => Promise.race([p, gone]);
    // Without updated_at an edit of the rule cannot be seen, so nothing is read from or written to the cache.
    const cacheable = alert.updated_at !== null;
    const fp = new Map(req.groups.map((g) => [g.group_key, fingerprint(org, alert.id, alert.updated_at, g.labels)]));
    const out = new Map<string, CachedVerdict>();
    const pending = () => req.groups.filter((g) => !out.has(g.group_key));
    const fromCache = async () => {
      await Promise.all(
        pending().map(async (g) => {
          const v = await cache.get(fp.get(g.group_key)!);
          if (!v) return;
          if (v.verdict !== "suppress" || !o.override) return void out.set(g.group_key, v.source === "holdout" ? v : { ...v, source: "cache" });
          const d = await o.override(g, ctx, v).catch((): Decision => ({ verdict: "admit", reason: "degraded", source: "default" }));
          const decided = d ? { id: newId(), ...d, at: Date.now() } : { ...v, source: "cache" as const };
          out.set(g.group_key, decided);
          if (d) link(decided, fp.get(g.group_key)!);
        }),
      );
    };

    // Every wait is bounded by the deadline, Redis included (a command can take its 500 ms timeout).
    if (cacheable) await before(fromCache());
    if (!pending().length) return out;

    const key = `${org}:${alert.id}`;
    // A flight that ends without our groups leaves us to start the next one, so the others wait on it, not on a dead entry.
    for (let running = local.get(key); running; running = local.get(key)) {
      const shared = await before(running);
      for (const g of pending()) {
        const v = shared?.get(fp.get(g.group_key)!);
        if (v) out.set(g.group_key, v);
      }
      if (!pending().length) return out;
      if (signal.aborted) return new Map(out);
    }
    if (signal.aborted) return new Map(out);

    // No await since local.get: the first of concurrent requests registers before the others look.
    const computed = new Map<string, CachedVerdict>();
    let finish!: (m: Map<string, CachedVerdict>) => void;
    const flight = new Promise<Map<string, CachedVerdict>>((r) => (finish = r));
    local.set(key, flight);
    const lockKey = `admission:flight:${key}`;
    let locked = false;
    try {
      if (cacheable && redis) {
        try {
          // Cut off by the deadline: not known to be ours, so it is left to expire.
          const got = await before(redis.set(lockKey, o.pod, "PX", o.flightTtlMs, "NX"));
          locked = got !== undefined && got !== null;
          // Another Pod computes: take its verdicts until it is done (its lock is gone) or the deadline.
          while (!locked && !signal.aborted && pending().length && (await before(redis.get(lockKey))) !== null) {
            await sleep(POLL_MS, undefined, { signal }).catch(() => {});
            await before(fromCache());
          }
          // Another Pod may have stored the verdict since the first read; this covers the lock being won just after.
          await before(fromCache());
          if (signal.aborted) return new Map(out);
        } catch (err) {
          redisFailed(err);
        }
      }
      const work = pending().map(async (g) => {
        const d = await o.decide(g, ctx);
        const v: CachedVerdict = { id: newId(), ...d, at: Date.now() };
        out.set(g.group_key, v);
        computed.set(fp.get(g.group_key)!, v);
        link(v, fp.get(g.group_key)!);
        // Deferred and duplicate hold for one firing, recovered and recently_sent for one moment: not for the TTL.
        if (cacheable && d.reason !== "degraded" && d.reason !== "deferred" && d.reason !== "duplicate" && d.reason !== "recovered" && d.reason !== "recently_sent")
          await cache.set(fp.get(g.group_key)!, v, d.verdict === "suppress" ? o.ttlSec.suppress : o.ttlSec.admit);
      });
      await before(Promise.all(work));
    } finally {
      if (local.get(key) === flight) local.delete(key);
      // Verdicts read from the cache too, so local waiters need not look again.
      for (const g of req.groups) {
        const v = out.get(g.group_key);
        if (v) computed.set(fp.get(g.group_key)!, v);
      }
      finish(computed);
      // Not awaited: a slow Redis must not hold the answer.
      if (locked) void redis!.del(lockKey).catch(redisFailed);
    }
    return new Map(out);
  };
}
