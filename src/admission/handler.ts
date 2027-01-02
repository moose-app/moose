import { hostname } from "node:os";
import type { Logger } from "pino";
import { z } from "zod";
import type { Config } from "../config/index.js";
import { HttpError } from "../entries/http.js";
import { admissionResultEvent, endAdmissionSpan, spanTraceId, startAdmissionSpan, withSpan } from "../telemetry/spans.js";
import { type AdmissionCache, type AdmissionRedis, MemoryAdmissionCache, RedisAdmissionCache } from "./cache.js";
import { type Decide, decideAdmit, newId, type Override } from "./decide.js";
import { groupHash } from "./fingerprint.js";
import type { AdmissionMetrics, ShedReason } from "./metrics.js";
import { createResolver } from "./resolve.js";
import type { Router } from "./route.js";
import { AdmissionRequest, type AdmissionResponse, type Reason, type Source } from "./schema.js";

// POST /internal/v1/admissions (docs/design/013): the cache, single-flight and deadline around `decide` (cases, checks and policy per group).

export interface AdmissionOptions {
  cfg: Config["admission"];
  metrics: AdmissionMetrics;
  log: Pick<Logger, "info" | "warn">;
  /** The decision per group; default admits. */
  decide?: Decide;
  /** Re-checks a cached suppress against the markers and windows; default: `decide.override`. */
  override?: Override;
  /** Shared verdict cache and single-flight lock across Pods; absent: this Pod's memory. */
  redis?: AdmissionRedis;
  pod?: string;
  /** The verdict cache, shared with the Slack commands; default: built from `redis`. */
  cache?: AdmissionCache;
  /** Adds each group's owner to the answer (§11); absent without a service catalog. */
  route?: Router;
}

/** The most one request spends on routes, which hold the event loop. */
const ROUTE_MS = 50;

const inScope = (s: Config["admission"]["scope"], r: AdmissionRequest): boolean =>
  !s.excludeFolderIds.includes(r.alert.folder_id) &&
  (!s.orgs.length || s.orgs.includes(r.org)) &&
  (!s.folderIds.length || s.folderIds.includes(r.alert.folder_id)) &&
  (!s.alerts.length || s.alerts.includes(r.alert.name));

/**
 * Reads and answers one request. A request that finds the pool full, or has no time left, is still answered (admit,
 * reason busy), not queued. `read` throws the 4xx HttpError for a bad body.
 */
export function createAdmission(o: AdmissionOptions) {
  const { cfg, metrics, log } = o;
  const cache = o.cache ?? (o.redis ? new RedisAdmissionCache(o.redis, log) : new MemoryAdmissionCache());
  // Requests that already counted a degraded decision: one count and one log line per request, however many groups fail.
  const degradedSeen = new WeakSet<AdmissionRequest>();
  const resolve = createResolver({
    decide: async (g, ctx) => {
      try {
        const d = await (o.decide ?? decideAdmit)(g, ctx);
        // A degraded answer (e.g. the model chain is down) counts like a failed decide: once per request.
        if (d.reason === "degraded" && !ctx.signal.aborted && !degradedSeen.has(ctx.req)) {
          degradedSeen.add(ctx.req);
          metrics.shedBy("degraded");
        }
        return d;
      } catch (err) {
        // A broken check must not fail the request: the alert goes out. Past the deadline it is shed as deadline, not degraded.
        if (!ctx.signal.aborted && !degradedSeen.has(ctx.req)) {
          degradedSeen.add(ctx.req);
          metrics.shedBy("degraded");
          log.warn({ org: ctx.req.org, alertId: ctx.req.alert.id, err: (err as Error)?.message ?? String(err) }, "admission decide failed");
        }
        return { verdict: "admit", reason: "degraded", source: "default" };
      }
    },
    cache,
    ...((o.override ?? (o.decide as { override?: Override } | undefined)?.override) && { override: (o.override ?? (o.decide as { override?: Override }).override)! }),
    ...(o.redis && { redis: o.redis }),
    pod: o.pod ?? hostname(),
    flightTtlMs: 2 * cfg.maxDeadlineMs,
    ttlSec: { suppress: cfg.cache.suppressTtlSec, admit: cfg.cache.admitTtlSec },
    log,
  });
  // Requests doing decision work; metrics.inflight also counts those still reading or being shed.
  let held = 0;
  return async function handle(read: () => Promise<unknown>, traceparent?: string): Promise<AdmissionResponse> {
    const started = performance.now();
    metrics.inflight++;
    try {
      const parsed = AdmissionRequest.safeParse(await read());
      if (!parsed.success) throw new HttpError(400, "bad_request", z.prettifyError(parsed.error));
      const req = parsed.data;
      const budgetMs = Math.min(req.deadline_ms, cfg.maxDeadlineMs) - cfg.marginMs;
      const span = startAdmissionSpan({
        ...(traceparent && { traceparent }),
        org: req.org,
        alertId: req.alert.id,
        alertName: req.alert.name,
        priority: req.alert.priority,
        groups: req.groups.length,
        mode: req.mode,
        deadlineMs: req.deadline_ms,
        budgetMs: Math.max(0, budgetMs),
      });
      let shed: ShedReason | undefined;
      let verdicts = "";
      let source: Source = "default";
      try {
        const admitAll = (reason: Reason) => req.groups.map((g) => ({ group_key: g.group_key, id: newId(), verdict: "admit" as const, reason, source: "default" as const }));
        let results: AdmissionResponse["results"];
        if (!inScope(cfg.scope, req)) results = admitAll("out_of_scope");
        else if (budgetMs <= 0) {
          shed = "deadline";
          results = admitAll("busy");
        } else if (held >= cfg.concurrency) {
          shed = "busy";
          results = admitAll("busy");
        } else {
          held++;
          try {
            const leftMs = Math.max(1, Math.floor(budgetMs - (performance.now() - started)));
            const decided = await withSpan(span, () => resolve(req, AbortSignal.timeout(leftMs), Date.now() + leftMs));
            const cut = admitAll("busy");
            results = req.groups.map((g, i) => {
              const d = decided.get(g.group_key);
              if (!d) return cut[i]!;
              const { at: _at, ...v } = d;
              return { group_key: g.group_key, ...v };
            });
            if (decided.size < req.groups.length) shed = "deadline";
          } finally {
            held--;
          }
        }
        // Past the verdicts and never cached with them: each request's own labels and the catalog in use. Takes a little
        // of the margin at most, so a request cut off by its deadline has routes too. A full pool sheds the work.
        if (o.route && budgetMs > 0 && shed !== "busy") {
          o.route(req, results, Math.min(performance.now() + ROUTE_MS, started + budgetMs + Math.min(ROUTE_MS, cfg.marginMs / 2)));
        }
        const startedAt = new Map(req.groups.map((g) => [g.group_key, g.firing_started_at]));
        for (const r of results) {
          const at = startedAt.get(r.group_key);
          // The firing's start lets repeated evaluations be counted once (docs/design/013 §5).
          admissionResultEvent(span, {
            group_key: groupHash(r.group_key),
            verdict: r.verdict,
            reason: r.reason,
            source: r.source,
            id: r.id,
            ...(r.source === "holdout" && { holdout: true }),
            ...(at != null && { firing_started_at: at }),
          });
          metrics.decided(r.verdict, r.source, req.mode);
        }
        const sources = new Set(results.map((r) => r.source));
        source = sources.size === 1 ? results[0]!.source : ([...sources].find((s) => s !== "cache") ?? "cache");
        const counts = new Map<string, number>();
        for (const r of results) counts.set(r.verdict, (counts.get(r.verdict) ?? 0) + 1);
        verdicts = [...counts]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([v, n]) => `${v}:${n}`)
          .join(",");
        const elapsed = performance.now() - started;
        metrics.observe(source, elapsed / 1000);
        if (shed) {
          metrics.shedBy(shed);
          log.warn({ org: req.org, alertId: req.alert.id, groups: results.length, reason: shed }, "admission shed");
        }
        const traceId = spanTraceId(span);
        log.info({ org: req.org, alertId: req.alert.id, groups: results.length, verdicts, source, ms: Math.round(elapsed), ...(traceId && { traceId }), mode: req.mode }, "admission decided");
        return { v: 1, results };
      } finally {
        endAdmissionSpan(span, { verdicts, source, ...(shed && { shed }) });
      }
    } finally {
      metrics.inflight--;
    }
  };
}
