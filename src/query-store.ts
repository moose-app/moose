import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { sharedStateErrors, type SharedStateOp } from "./entries/metrics.js";

// Queries waiting for a component that dials out (a cluster's reader, docs/design/020-cluster-reader.md §4; a
// private network's connector, docs/design/027 §4; an investigation workspace's executor, docs/design/036 §4) and the
// results waiting for their caller. A query lives for seconds, so there are no leases and no retries. It is handed out
// once; what is lost on the way is the caller's to judge when it stops waiting.

/** A component is up while it has polled within this time. */
export const UP_MS = 60_000;
/** How long a caller waits between two looks for its result. */
const POLL_MS = 250;
/** Queries waiting per component. */
export const MAX_QUEUED = 20;

/** Redis is configured and did not answer. There is no memory fallback: another Pod's reader would never see it. */
export class QueryStoreUnavailable extends Error {
  constructor(what: string, cause: unknown) {
    super(`the ${what} query store is unavailable`, { cause });
    this.name = "QueryStoreUnavailable";
  }
}

export interface Taken {
  id: string;
  query: unknown;
  /** What is left of the time the query was submitted with. */
  leftMs: number;
}

/** Everything is keyed by component, and the caller's key decides which: an id of another one does not exist. */
export interface QueryStore<Q, R> {
  /** The component polled. */
  seen(cluster: string): Promise<void>;
  up(cluster: string): Promise<boolean>;
  /** Queues a query for `ttlMs`; undefined when the queue is full. */
  submit(cluster: string, query: Q, ttlMs: number): Promise<string | undefined>;
  /** Hands out the oldest query still waited for, once. */
  take(cluster: string): Promise<Taken | undefined>;
  /** Stores a result, once; false when nobody waits for it. */
  complete(cluster: string, id: string, result: R): Promise<boolean>;
  result(cluster: string, id: string): Promise<R | undefined>;
  /** The caller stopped waiting; true when the query was still queued, so nobody ever had it. */
  forget(cluster: string, id: string): Promise<boolean>;
}

/** A component's result, or why none came. */
export type Asked<R> = { ok: true; result: R } | { ok: false; message: string };

/** Submits one query to `name` and waits for its result, at most `timeoutMs`. `who`: the component, in messages. */
export async function askStore<Q, R>(store: QueryStore<Q, R>, name: string, query: Q, o: { timeoutMs: number; who: string; signal?: AbortSignal }): Promise<Asked<R>> {
  const none = (message: string): Asked<R> => ({ ok: false, message });
  const until = Date.now() + o.timeoutMs;
  let id: string | undefined;
  try {
    if (!(await store.up(name))) return none(`${o.who} is offline (no contact in the last ${UP_MS / 1000} s)`);
    id = await store.submit(name, query, o.timeoutMs);
    if (!id) return none(`too many queries are waiting for ${o.who}`);
  } catch (err) {
    if (err instanceof QueryStoreUnavailable) return none(err.message);
    throw err;
  }
  try {
    while (Date.now() < until && !o.signal?.aborted) {
      await new Promise((r) => setTimeout(r, Math.min(POLL_MS, Math.max(1, until - Date.now()))));
      // A failed look is not an answer: the next one may be, until the time is up.
      const result = await store.result(name, id).catch(() => undefined);
      if (result !== undefined) return { ok: true, result };
    }
    return none(o.signal?.aborted ? "the run was stopped" : `${o.who} did not answer within ${o.timeoutMs / 1000} s`);
  } finally {
    // Best effort: it expires by itself.
    void store.forget(name, id).catch(() => {});
  }
}

/** Without Redis: one replica, as the chart enforces. */
export class MemoryQueryStore<Q, R> implements QueryStore<Q, R> {
  private seenAt = new Map<string, number>();
  private open = new Map<string, { cluster: string; query: Q; until: number; taken: boolean; result?: R }>();

  constructor(private now: () => number = Date.now) {}

  async seen(cluster: string): Promise<void> {
    this.seenAt.set(cluster, this.now());
  }

  async up(cluster: string): Promise<boolean> {
    return this.now() - (this.seenAt.get(cluster) ?? -Infinity) < UP_MS;
  }

  async submit(cluster: string, query: Q, ttlMs: number): Promise<string | undefined> {
    const waiting = [...this.open.values()].filter((q) => q.cluster === cluster && !q.taken && q.until > this.now());
    if (waiting.length >= MAX_QUEUED) return undefined;
    const id = randomUUID();
    this.open.set(id, { cluster, query, until: this.now() + ttlMs, taken: false });
    return id;
  }

  async take(cluster: string): Promise<Taken | undefined> {
    for (const [id, q] of this.open) {
      const leftMs = q.until - this.now();
      if (q.cluster !== cluster || q.taken || leftMs <= 0) continue;
      q.taken = true;
      return { id, query: q.query, leftMs };
    }
    return undefined;
  }

  async complete(cluster: string, id: string, result: R): Promise<boolean> {
    const q = this.open.get(id);
    if (!q || q.cluster !== cluster || q.result || q.until <= this.now()) return false;
    q.result = result;
    return true;
  }

  async result(cluster: string, id: string): Promise<R | undefined> {
    const q = this.open.get(id);
    return q?.cluster === cluster ? q.result : undefined;
  }

  async forget(cluster: string, id: string): Promise<boolean> {
    const q = this.open.get(id);
    if (q?.cluster !== cluster) return false;
    this.open.delete(id);
    return !q.taken;
  }
}

const SUBMIT = `if redis.call("llen", KEYS[1]) >= tonumber(ARGV[4]) then return 0 end
redis.call("set", KEYS[2], ARGV[2], "PX", ARGV[3])
redis.call("rpush", KEYS[1], ARGV[1])
redis.call("pexpire", KEYS[1], ARGV[3])
return 1`;
// The query's key is what a result needs to be taken: deleted with it, so a second result finds nothing.
const COMPLETE = `if redis.call("del", KEYS[1]) == 0 then return 0 end
redis.call("set", KEYS[2], ARGV[1], "PX", ARGV[2])
return 1`;
const FORGET = `local queued = redis.call("lrem", KEYS[1], 0, ARGV[1])
redis.call("del", KEYS[2], KEYS[3])
return queued`;
/** How long a result waits for its caller, which polls several times a second. */
const RESULT_TTL_MS = 10_000;

/** Shared by the replicas: the caller can wait on one Pod while the component polls another. */
export class RedisQueryStore<Q, R> implements QueryStore<Q, R> {
  private down = false;

  constructor(
    private r: Redis,
    private log: Pick<Logger, "info" | "warn">,
    /** `prefix` starts every key; `op` counts and names the failures. */
    private o: { prefix: string; op: SharedStateOp; what: string },
  ) {}

  private key = (cluster: string, rest: string) => `${this.o.prefix}:{${cluster}}:${rest}`;

  private async op<T>(f: () => Promise<T>): Promise<T> {
    try {
      const v = await f();
      if (this.down) this.log.info({ op: this.o.op }, `redis ${this.o.what} query store available again`);
      this.down = false;
      return v;
    } catch (err) {
      sharedStateErrors[this.o.op]++;
      if (!this.down) this.log.warn({ err: (err as Error)?.message ?? String(err), op: this.o.op }, `redis ${this.o.what} query store failed; no memory fallback`);
      this.down = true;
      throw new QueryStoreUnavailable(this.o.what, err);
    }
  }

  async seen(cluster: string): Promise<void> {
    await this.op(() => this.r.set(this.key(cluster, "seen"), "1", "PX", UP_MS));
  }

  async up(cluster: string): Promise<boolean> {
    return (await this.op(() => this.r.exists(this.key(cluster, "seen")))) === 1;
  }

  async submit(cluster: string, query: Q, ttlMs: number): Promise<string | undefined> {
    const id = randomUUID();
    const ok = await this.op(() => this.r.eval(SUBMIT, 2, this.key(cluster, "q"), this.key(cluster, `query:${id}`), id, JSON.stringify(query), ttlMs, MAX_QUEUED));
    return ok === 1 ? id : undefined;
  }

  async take(cluster: string): Promise<Taken | undefined> {
    return this.op(async () => {
      for (;;) {
        const id = await this.r.lpop(this.key(cluster, "q"));
        if (id === null) return undefined;
        const key = this.key(cluster, `query:${id}`);
        const [query, leftMs] = await Promise.all([this.r.get(key), this.r.pttl(key)]);
        // Expired, or its caller stopped waiting: the next one.
        if (query !== null && leftMs > 0) return { id, query: JSON.parse(query) as unknown, leftMs };
      }
    });
  }

  async complete(cluster: string, id: string, result: R): Promise<boolean> {
    return (await this.op(() => this.r.eval(COMPLETE, 2, this.key(cluster, `query:${id}`), this.key(cluster, `result:${id}`), JSON.stringify(result), RESULT_TTL_MS))) === 1;
  }

  async result(cluster: string, id: string): Promise<R | undefined> {
    const v = await this.op(() => this.r.get(this.key(cluster, `result:${id}`)));
    return v === null ? undefined : (JSON.parse(v) as R);
  }

  async forget(cluster: string, id: string): Promise<boolean> {
    // Off the queue too, or abandoned ids fill it while the reader is slow.
    return (await this.op(() => this.r.eval(FORGET, 3, this.key(cluster, "q"), this.key(cluster, `query:${id}`), this.key(cluster, `result:${id}`), id))) === 1;
  }
}
