import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { sharedStateErrors } from "../entries/metrics.js";
import type { Reason, Source, Verdict } from "./schema.js";

// Verdicts by fingerprint (docs/design/013 §3). Redis is shared across Pods; this Pod's memory takes over while it fails.

export interface CachedVerdict {
  id: string;
  verdict: Verdict;
  reason: Reason;
  note?: string;
  source: Source;
  at: number;
}

export interface AdmissionCache {
  get(fp: string): Promise<CachedVerdict | undefined>;
  set(fp: string, v: CachedVerdict, ttlSec: number): Promise<void>;
}

export const MEMORY_CACHE_KEYS = 10_000;

export class MemoryAdmissionCache implements AdmissionCache {
  private map = new Map<string, { v: CachedVerdict; until: number }>();

  constructor(private max = MEMORY_CACHE_KEYS) {}

  async get(fp: string): Promise<CachedVerdict | undefined> {
    const e = this.map.get(fp);
    if (!e) return undefined;
    if (e.until > Date.now()) return e.v;
    this.map.delete(fp);
    return undefined;
  }

  async set(fp: string, v: CachedVerdict, ttlSec: number): Promise<void> {
    this.map.delete(fp);
    this.map.set(fp, { v, until: Date.now() + ttlSec * 1000 });
    // Oldest first: Map keeps insertion order.
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
  }
}

export type AdmissionRedis = Pick<Redis, "get" | "set" | "del">;
type Log = Pick<Logger, "warn">;

export class RedisAdmissionCache implements AdmissionCache {
  private memory = new MemoryAdmissionCache();

  constructor(
    private client: AdmissionRedis,
    private log: Log,
  ) {}

  async get(fp: string): Promise<CachedVerdict | undefined> {
    try {
      const raw = await this.client.get(`admission:verdict:${fp}`);
      return raw === null ? undefined : (JSON.parse(raw) as CachedVerdict);
    } catch (err) {
      this.failed(err, "read");
      return this.memory.get(fp);
    }
  }

  async set(fp: string, v: CachedVerdict, ttlSec: number): Promise<void> {
    // Always kept here too: it is what get() reads while Redis fails.
    await this.memory.set(fp, v, ttlSec);
    try {
      await this.client.set(`admission:verdict:${fp}`, JSON.stringify(v), "EX", ttlSec);
    } catch (err) {
      this.failed(err, "write");
    }
  }

  private failed(err: unknown, what: string): void {
    sharedStateErrors.admission++;
    this.log.warn({ err: (err as Error)?.message ?? String(err), op: "admission" }, `redis admission cache ${what} failed; using this pod's own state`);
  }
}
