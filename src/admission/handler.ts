import { createHash, randomUUID } from "node:crypto";
import type { Logger } from "pino";
import { z } from "zod";
import type { Config } from "../config/index.js";
import { HttpError } from "../entries/http.js";
import { admissionResultEvent, endAdmissionSpan, startAdmissionSpan } from "../telemetry/spans.js";
import type { AdmissionMetrics } from "./metrics.js";
import { AdmissionRequest, type AdmissionResponse, type Reason } from "./schema.js";

// POST /internal/v1/admissions (docs/design/013): every group is admitted; the checks and the model come later.

export interface AdmissionOptions {
  cfg: Config["admission"];
  metrics: AdmissionMetrics;
  log: Pick<Logger, "info" | "warn">;
}

const inScope = (s: Config["admission"]["scope"], r: AdmissionRequest): boolean =>
  (!s.orgs.length || s.orgs.includes(r.org)) && (!s.folderIds.length || s.folderIds.includes(r.alert.folder_id)) && (!s.alerts.length || s.alerts.includes(r.alert.name));

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/**
 * Reads and answers one request. The slot is taken before the body is read, so a request that finds the pool full is
 * still answered (admit, reason busy), not queued. `read` throws the 4xx HttpError for a bad body.
 */
export function createAdmission(o: AdmissionOptions) {
  const { cfg, metrics, log } = o;
  return async function handle(read: () => Promise<unknown>, traceparent?: string): Promise<AdmissionResponse> {
    const started = performance.now();
    const busy = metrics.inflight >= cfg.concurrency;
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
        budgetMs,
      });
      const reason: Reason = busy ? "busy" : inScope(cfg.scope, req) ? "none" : "out_of_scope";
      const results = req.groups.map((g) => ({
        group_key: g.group_key,
        id: `adm_${randomUUID().replaceAll("-", "")}`,
        verdict: "admit" as const,
        reason,
        source: "default" as const,
      }));
      for (const r of results) admissionResultEvent(span, { group_key: hash(r.group_key), verdict: r.verdict, reason: r.reason, source: r.source, id: r.id });
      metrics.decided("admit", "default", req.mode, results.length);
      const elapsed = performance.now() - started;
      const ms = Math.round(elapsed);
      metrics.observe("default", elapsed / 1000);
      if (busy) {
        metrics.shedBy("busy");
        log.warn({ org: req.org, alertId: req.alert.id, groups: results.length, reason: "busy" }, "admission shed");
      }
      log.info(
        { org: req.org, alertId: req.alert.id, groups: results.length, verdicts: `admit:${results.length}`, source: "default", ms, traceId: span.spanContext().traceId, mode: req.mode },
        "admission decided",
      );
      endAdmissionSpan(span, { verdicts: `admit:${results.length}`, source: "default", ...(busy && { shed: "busy" }) });
      return { v: 1, results };
    } finally {
      metrics.inflight--;
    }
  };
}
