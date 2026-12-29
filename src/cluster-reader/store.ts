import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { MemoryQueryStore, type QueryStore, RedisQueryStore } from "../query-store.js";
import type { ClusterQuery, ClusterResult } from "./schema.js";

// The query store (src/query-store.ts) of the clusters' readers (docs/design/020-cluster-reader.md §4).

export { MAX_QUEUED, QueryStoreUnavailable as ClusterStoreUnavailable, type Taken, UP_MS } from "../query-store.js";
export type ClusterStore = QueryStore<ClusterQuery, ClusterResult>;
export const MemoryClusterStore = MemoryQueryStore<ClusterQuery, ClusterResult>;
export class RedisClusterStore extends RedisQueryStore<ClusterQuery, ClusterResult> {
  constructor(r: Redis, log: Pick<Logger, "info" | "warn">) {
    super(r, log, { prefix: "cluster", op: "cluster_read", what: "cluster" });
  }
}
