import type { Logger } from "pino";
import { sharedStateErrors } from "../entries/metrics.js";
import type { AdmissionRedis } from "./cache.js";
import type { SentRecord } from "./checks/types.js";

// Markers and windows the policy reads (docs/design/013 §3). Redis is shared across Pods; without it, or while it
// fails, this Pod's memory answers and a read that fails leans toward sending (released, rule off, tripwire open).

export interface AdmissionState {
  released(fp: string): Promise<boolean>;
  off(alertName: string): Promise<boolean>;
  tripwire(): Promise<boolean>;
  openTripwire(ttlMs: number): Promise<void>;
  /** Whether the fingerprint was sent within the ttl of `markSent`; false when that cannot be read, which sends. */
  sent(fp: string, now: number): Promise<boolean>;
  /** Never throws. */
  markSent(fp: string, ttlMs: number, now: number): Promise<void>;
  /** The newest `markRecent` within its ttl; undefined also when that cannot be read, which sends. */
  recent(key: string, now: number): Promise<SentRecord | undefined>;
  /** Never throws. */
  markRecent(key: string, send: SentRecord, ttlMs: number): Promise<void>;
  /**
   * When `key` (a fingerprint, with the firing's start) was first asked about (epoch ms), and whether this call made the
   * marker; `now` for the first caller. Undefined: no marker could be kept, so the ask is not held.
   */
  firstAsked(key: string, ttlMs: number, now: number): Promise<{ at: number; created: boolean } | undefined>;
}

/** Writers of the markers the policy reads; the Slack commands use them. Throw when Redis does. */
export interface AdmissionMarkers {
  setRelease(fp: string, ttlSec: number): Promise<void>;
  setOff(alertName: string, ttlSec: number): Promise<void>;
  clearOff(alertName: string): Promise<void>;
}

const LOCAL_FIRST_KEYS = 10_000;
const LOCAL_SENT_KEYS = 10_000;
const LOCAL_RECENT_KEYS = 10_000;

export class RedisAdmissionState implements AdmissionState, AdmissionMarkers {
  // Markers of this Pod, used only without Redis.
  private marks = new Map<string, number>();
  private local = new Map<string, { at: number; until: number }>();
  private tripUntil = 0;
  // In expiry order: the ttl is fixed and a refreshed key is re-inserted.
  private sentUntil = new Map<string, number>();
  private recents = new Map<string, { send: SentRecord; until: number }>();

  constructor(
    private redis: AdmissionRedis | undefined,
    private log: Pick<Logger, "warn">,
  ) {}

  private async read(key: string, otherwise: boolean): Promise<boolean> {
    if (!this.redis) return (this.marks.get(key) ?? 0) > Date.now();
    try {
      return (await this.redis.get(key)) !== null;
    } catch (err) {
      this.failed(err);
      return otherwise;
    }
  }

  private failed(err: unknown): void {
    sharedStateErrors.admission++;
    this.log.warn({ err: (err as Error)?.message ?? String(err), op: "admission" }, "redis admission state failed; using this pod's own state");
  }

  released = (fp: string) => this.read(`admission:release:${fp}`, true);
  off = (alertName: string) => this.read(`admission:off:${alertName}`, true);

  private async mark(key: string, ttlSec: number): Promise<void> {
    if (!this.redis) this.marks.set(key, Date.now() + ttlSec * 1000);
    else await this.redis.set(key, "1", "EX", ttlSec);
  }

  setRelease = (fp: string, ttlSec: number) => this.mark(`admission:release:${fp}`, ttlSec);
  setOff = (alertName: string, ttlSec: number) => this.mark(`admission:off:${alertName}`, ttlSec);

  async clearOff(alertName: string): Promise<void> {
    const key = `admission:off:${alertName}`;
    this.marks.delete(key);
    await this.redis?.del(key);
  }

  async tripwire(): Promise<boolean> {
    if (Date.now() < this.tripUntil) return true;
    return this.read("admission:tripwire", true);
  }

  async openTripwire(ttlMs: number): Promise<void> {
    this.tripUntil = Date.now() + ttlMs;
    try {
      await this.redis?.set("admission:tripwire", "1", "PX", ttlMs);
    } catch (err) {
      this.failed(err);
    }
  }

  async sent(fp: string, now: number): Promise<boolean> {
    const local = (this.sentUntil.get(fp) ?? 0) > now;
    if (!this.redis) return local;
    try {
      return (await this.redis.get(`admission:sent:${fp}`)) !== null || local;
    } catch (err) {
      this.failed(err);
      return false;
    }
  }

  async markSent(fp: string, ttlMs: number, now: number): Promise<void> {
    if (this.redis) {
      try {
        await this.redis.set(`admission:sent:${fp}`, "1", "PX", ttlMs);
        return;
      } catch (err) {
        // Kept in the Pod below, or every repeat would be sent while writes fail.
        this.failed(err);
      }
    }
    this.sentUntil.delete(fp);
    for (const [k, until] of this.sentUntil) {
      if (until > now) break;
      this.sentUntil.delete(k);
    }
    // Past the cap no marker is kept, so the next repeat is sent.
    if (this.sentUntil.size < LOCAL_SENT_KEYS) this.sentUntil.set(fp, now + ttlMs);
  }

  async recent(key: string, now: number): Promise<SentRecord | undefined> {
    const e = this.recents.get(key);
    const local = e && e.until > now ? e.send : undefined;
    if (!this.redis) return local;
    try {
      const raw = await this.redis.get(`admission:recent:${key}`);
      const stored = raw === null ? undefined : (JSON.parse(raw) as SentRecord);
      // The Pod's is the newer one when a write to Redis failed.
      return local && (!stored || local.at > stored.at) ? local : stored;
    } catch (err) {
      this.failed(err);
      return undefined;
    }
  }

  async markRecent(key: string, send: SentRecord, ttlMs: number): Promise<void> {
    if (this.redis) {
      try {
        await this.redis.set(`admission:recent:${key}`, JSON.stringify(send), "PX", ttlMs);
        return;
      } catch (err) {
        this.failed(err);
      }
    }
    this.recents.delete(key);
    for (const [k, v] of this.recents) {
      if (v.until > send.at) break;
      this.recents.delete(k);
    }
    // Past the cap no marker is kept, so the next one is sent.
    if (this.recents.size < LOCAL_RECENT_KEYS) this.recents.set(key, { send, until: send.at + ttlMs });
  }

  async firstAsked(fp: string, ttlMs: number, now: number): Promise<{ at: number; created: boolean } | undefined> {
    const key = `admission:first:${fp}`;
    if (this.redis) {
      try {
        if ((await this.redis.set(key, String(now), "PX", ttlMs, "NX")) === "OK") return { at: now, created: true };
        const t = Number(await this.redis.get(key));
        if (Number.isFinite(t) && t > 0) return { at: t, created: false };
      } catch (err) {
        this.failed(err);
      }
    }
    const e = this.local.get(fp);
    if (e && e.until > now) return { at: e.at, created: false };
    for (const [k, v] of this.local) if (v.until <= now) this.local.delete(k);
    // Live markers are never evicted: past the cap this ask is not held.
    if (this.local.size >= LOCAL_FIRST_KEYS) return undefined;
    this.local.set(fp, { at: now, until: now + ttlMs });
    return { at: now, created: true };
  }
}

const LOCAL_ONCE_KEYS = 10_000;

/** Suppress share of the decisions in a sliding window (per Pod). */
export class Tripwire {
  private samples: { at: number; suppressed: boolean }[] = [];
  // In expiry order: the window is fixed and an expired key is re-inserted.
  private seen = new Map<string, number>();

  constructor(private o: { windowSec: number; maxSuppressRatio: number; minSamples: number }) {}

  /** Whether `key` has no sample from this window yet, and notes it. */
  once(key: string, now: number): boolean {
    for (const [k, until] of this.seen) {
      if (until > now) break;
      this.seen.delete(k);
    }
    if (this.seen.has(key)) return false;
    // Past the cap a repeat counts again, which leans toward sending.
    if (this.seen.size < LOCAL_ONCE_KEYS) this.seen.set(key, now + this.o.windowSec * 1000);
    return true;
  }

  /** Records a decision; true when the window now holds too many suppressed ones (and starts it over). */
  record(suppressed: boolean, now: number): boolean {
    this.samples.push({ at: now, suppressed });
    const from = now - this.o.windowSec * 1000;
    while (this.samples[0] && this.samples[0].at < from) this.samples.shift();
    const n = this.samples.length;
    if (n < this.o.minSamples || this.samples.filter((s) => s.suppressed).length / n <= this.o.maxSuppressRatio) return false;
    this.samples = [];
    return true;
  }
}

/** Distinct groups asked about per cluster in a sliding window (per Pod). */
export class Storm {
  private seen = new Map<string, Map<string, number>>();

  constructor(private o: { windowSec: number; maxPerCluster: number }) {}

  /** Adds the groups of one cluster; true when the cluster is in a storm. */
  add(cluster: string, fps: string[], now: number): boolean {
    let m = this.seen.get(cluster);
    if (!m) this.seen.set(cluster, (m = new Map()));
    for (const fp of fps) m.set(fp, now);
    const from = now - this.o.windowSec * 1000;
    for (const [k, at] of m) if (at < from) m.delete(k);
    for (const [c, mm] of this.seen) if (!mm.size) this.seen.delete(c);
    return m.size > this.o.maxPerCluster;
  }
}
