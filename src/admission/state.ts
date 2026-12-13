import type { Logger } from "pino";
import { sharedStateErrors } from "../entries/metrics.js";
import type { AdmissionRedis } from "./cache.js";

// Markers and windows the policy reads (docs/design/013 §3). Redis is shared across Pods; without it, or while it
// fails, this Pod's memory answers and a read that fails leans toward sending (released, rule off, tripwire open).

export interface AdmissionState {
  released(fp: string): Promise<boolean>;
  off(alertName: string): Promise<boolean>;
  tripwire(): Promise<boolean>;
  openTripwire(ttlMs: number): Promise<void>;
  /** When `key` (a fingerprint, with the firing's start) was first asked about (epoch ms): `now` for the first caller. */
  firstAsked(key: string, ttlMs: number, now: number): Promise<number>;
}

const LOCAL_FIRST_KEYS = 10_000;

export class RedisAdmissionState implements AdmissionState {
  private local = new Map<string, { at: number; until: number }>();
  private tripUntil = 0;

  constructor(
    private redis: AdmissionRedis | undefined,
    private log: Pick<Logger, "warn">,
  ) {}

  private async read(key: string, otherwise: boolean): Promise<boolean> {
    if (!this.redis) return false;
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

  async firstAsked(fp: string, ttlMs: number, now: number): Promise<number> {
    const key = `admission:first:${fp}`;
    if (this.redis) {
      try {
        if ((await this.redis.set(key, String(now), "PX", ttlMs, "NX")) === "OK") return now;
        const t = Number(await this.redis.get(key));
        if (Number.isFinite(t) && t > 0) return t;
      } catch (err) {
        this.failed(err);
      }
    }
    const e = this.local.get(fp);
    if (e && e.until > now) return e.at;
    for (const [k, v] of this.local) if (v.until <= now) this.local.delete(k);
    this.local.set(fp, { at: now, until: now + ttlMs });
    // Oldest first: Map keeps insertion order.
    if (this.local.size > LOCAL_FIRST_KEYS) this.local.delete(this.local.keys().next().value!);
    return now;
  }
}

/** Suppress share of the decisions in a sliding window (per Pod). */
export class Tripwire {
  private samples: { at: number; suppressed: boolean }[] = [];

  constructor(private o: { windowSec: number; maxSuppressRatio: number; minSamples: number }) {}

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
