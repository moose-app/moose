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
  delete(fp: string): Promise<void>;
  /** Remembers which fingerprint a decision id belongs to, for every decision handed out (cached or not). */
  link(id: string, fp: string): Promise<void>;
  /** The fingerprint of a decision id, for ID_TTL_SEC. */
  fpOf(id: string): Promise<string | undefined>;
}

export const MEMORY_CACHE_KEYS = 10_000;
export const ID_TTL_SEC = 86_400;

export class MemoryAdmissionCache implements AdmissionCache {
  private map = new Map<string, { v: CachedVerdict; until: number }>();
  private ids = new Map<string, { fp: string; until: number }>();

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

  async link(id: string, fp: string): Promise<void> {
    this.ids.delete(id);
    this.ids.set(id, { fp, until: Date.now() + ID_TTL_SEC * 1000 });
    if (this.ids.size > this.max) this.ids.delete(this.ids.keys().next().value!);
  }

  async delete(fp: string): Promise<void> {
    this.map.delete(fp);
  }

  async fpOf(id: string): Promise<string | undefined> {
    const e = this.ids.get(id);
    if (e && e.until > Date.now()) return e.fp;
    this.ids.delete(id);
    return undefined;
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

  async link(id: string, fp: string): Promise<void> {
    await this.memory.link(id, fp);
    try {
      await this.client.set(`admission:id:${id}`, fp, "EX", ID_TTL_SEC);
    } catch (err) {
      this.failed(err, "write");
    }
  }

  /** Throws when Redis does: the caller must know the verdict may still be cached. */
  async delete(fp: string): Promise<void> {
    await this.memory.delete(fp);
    await this.client.del(`admission:verdict:${fp}`);
  }

  async fpOf(id: string): Promise<string | undefined> {
    try {
      return (await this.client.get(`admission:id:${id}`)) ?? undefined;
    } catch (err) {
      this.failed(err, "read");
      return this.memory.fpOf(id);
    }
  }

  private failed(err: unknown, what: string): void {
    sharedStateErrors.admission++;
    this.log.warn({ err: (err as Error)?.message ?? String(err), op: "admission" }, `redis admission cache ${what} failed; using this pod's own state`);
  }
}
