import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { sharedStateErrors } from "../entries/metrics.js";
import type { ClusterQuery, ClusterResult } from "./schema.js";

// Queries waiting for a cluster's reader and the results waiting for their run (docs/design/020-cluster-reader.md §4).
// Much smaller than the peer task store: a query is a read that lives 10 s, so there are no leases and no retries. It is
// handed out once, and one that is lost on the way ends as "unavailable" when its run stops waiting.

/** A reader is up while it has polled within this time (as for peers, 015 §5.2). */
export const UP_MS = 60_000;
/** Queries waiting per cluster. */
export const MAX_QUEUED = 20;

/** Redis is configured and did not answer. There is no memory fallback: another Pod's reader would never see it. */
export class ClusterStoreUnavailable extends Error {
  constructor(cause: unknown) {
    super("the cluster query store is unavailable", { cause });
    this.name = "ClusterStoreUnavailable";
  }
}

export interface Taken {
  id: string;
  query: unknown;
  /** What is left of the time the query was submitted with. */
  leftMs: number;
}

/** Everything is keyed by cluster, and the caller's key decides the cluster: an id of another one does not exist. */
export interface ClusterStore {
  /** The cluster's reader polled. */
  seen(cluster: string): Promise<void>;
  up(cluster: string): Promise<boolean>;
  /** Queues a query for `ttlMs`; undefined when the queue is full. */
  submit(cluster: string, query: ClusterQuery, ttlMs: number): Promise<string | undefined>;
  /** Hands out the oldest query still waited for, once. */
  take(cluster: string): Promise<Taken | undefined>;
  /** Stores a result, once; false when nobody waits for it. */
  complete(cluster: string, id: string, result: ClusterResult): Promise<boolean>;
  result(cluster: string, id: string): Promise<ClusterResult | undefined>;
  /** The run stopped waiting. */
  forget(cluster: string, id: string): Promise<void>;
}

/** Without Redis: one replica, as the chart enforces. */
export class MemoryClusterStore implements ClusterStore {
  private seenAt = new Map<string, number>();
  private open = new Map<string, { cluster: string; query: ClusterQuery; until: number; taken: boolean; result?: ClusterResult }>();

  constructor(private now: () => number = Date.now) {}

  async seen(cluster: string): Promise<void> {
    this.seenAt.set(cluster, this.now());
  }

  async up(cluster: string): Promise<boolean> {
    return this.now() - (this.seenAt.get(cluster) ?? -Infinity) < UP_MS;
  }

  async submit(cluster: string, query: ClusterQuery, ttlMs: number): Promise<string | undefined> {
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

  async complete(cluster: string, id: string, result: ClusterResult): Promise<boolean> {
    const q = this.open.get(id);
    if (!q || q.cluster !== cluster || q.result || q.until <= this.now()) return false;
    q.result = result;
    return true;
  }

  async result(cluster: string, id: string): Promise<ClusterResult | undefined> {
    const q = this.open.get(id);
    return q?.cluster === cluster ? q.result : undefined;
  }

  async forget(cluster: string, id: string): Promise<void> {
    if (this.open.get(id)?.cluster === cluster) this.open.delete(id);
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
const FORGET = `redis.call("lrem", KEYS[1], 0, ARGV[1])
return redis.call("del", KEYS[2], KEYS[3])`;
/** How long a result waits for its run, which polls several times a second. */
const RESULT_TTL_MS = 10_000;

/** Shared by the replicas: the run can wait on one Pod while the reader polls another. */
export class RedisClusterStore implements ClusterStore {
  private down = false;

  constructor(
    private r: Redis,
    private log: Pick<Logger, "info" | "warn">,
  ) {}

  private key = (cluster: string, rest: string) => `cluster:{${cluster}}:${rest}`;

  private async op<T>(f: () => Promise<T>): Promise<T> {
    try {
      const v = await f();
      if (this.down) this.log.info({ op: "cluster_read" }, "redis cluster query store available again");
      this.down = false;
      return v;
    } catch (err) {
      sharedStateErrors.cluster_read++;
      if (!this.down) this.log.warn({ err: (err as Error)?.message ?? String(err), op: "cluster_read" }, "redis cluster query store failed; no memory fallback");
      this.down = true;
      throw new ClusterStoreUnavailable(err);
    }
  }

  async seen(cluster: string): Promise<void> {
    await this.op(() => this.r.set(this.key(cluster, "seen"), "1", "PX", UP_MS));
  }

  async up(cluster: string): Promise<boolean> {
    return (await this.op(() => this.r.exists(this.key(cluster, "seen")))) === 1;
  }

  async submit(cluster: string, query: ClusterQuery, ttlMs: number): Promise<string | undefined> {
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
        // Expired, or its run stopped waiting: the next one.
        if (query !== null && leftMs > 0) return { id, query: JSON.parse(query) as unknown, leftMs };
      }
    });
  }

  async complete(cluster: string, id: string, result: ClusterResult): Promise<boolean> {
    return (await this.op(() => this.r.eval(COMPLETE, 2, this.key(cluster, `query:${id}`), this.key(cluster, `result:${id}`), JSON.stringify(result), RESULT_TTL_MS))) === 1;
  }

  async result(cluster: string, id: string): Promise<ClusterResult | undefined> {
    const v = await this.op(() => this.r.get(this.key(cluster, `result:${id}`)));
    return v === null ? undefined : (JSON.parse(v) as ClusterResult);
  }

  async forget(cluster: string, id: string): Promise<void> {
    // Off the queue too, or abandoned ids fill it while the reader is slow.
    await this.op(() => this.r.eval(FORGET, 3, this.key(cluster, "q"), this.key(cluster, `query:${id}`), this.key(cluster, `result:${id}`), id));
  }
}
