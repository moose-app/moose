import type { Reason, Source, Verdict } from "./schema.js";

// The admission metrics of GET /metrics (docs/design/013 §5); every label value is from a fixed set.

const BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 3];
export type ShedReason = "busy" | "degraded" | "deadline";

export class AdmissionMetrics {
  inflight = 0;
  private decisions = new Map<string, number>();
  private shed = new Map<ShedReason, number>();
  private tripwire = 0;
  private duration = new Map<Source, { counts: number[]; sum: number; n: number }>();

  decided(verdict: Verdict, reason: Reason, source: Source, mode: string, groups = 1): void {
    const k = `verdict="${verdict}",reason="${reason}",source="${source}",mode="${mode}"`;
    this.decisions.set(k, (this.decisions.get(k) ?? 0) + groups);
  }

  shedBy(reason: ShedReason): void {
    this.shed.set(reason, (this.shed.get(reason) ?? 0) + 1);
  }

  tripwireOpened(): void {
    this.tripwire++;
  }

  observe(source: Source, seconds: number): void {
    const h = this.duration.get(source) ?? { counts: BUCKETS.map(() => 0), sum: 0, n: 0 };
    BUCKETS.forEach((le, i) => seconds <= le && h.counts[i]!++);
    h.sum += seconds;
    h.n++;
    this.duration.set(source, h);
  }

  render(): string[] {
    return [
      "# HELP neotags_admission_decisions_total Admission decisions (one per group), by verdict, reason, source and the caller's mode.",
      "# TYPE neotags_admission_decisions_total counter",
      ...[...this.decisions].map(([k, n]) => `neotags_admission_decisions_total{${k}} ${n}`),
      "# HELP neotags_admission_duration_seconds Time to answer an admission request, by the source of its verdicts.",
      "# TYPE neotags_admission_duration_seconds histogram",
      ...[...this.duration].flatMap(([source, h]) => [
        ...BUCKETS.map((le, i) => `neotags_admission_duration_seconds_bucket{source="${source}",le="${le}"} ${h.counts[i]}`),
        `neotags_admission_duration_seconds_bucket{source="${source}",le="+Inf"} ${h.n}`,
        `neotags_admission_duration_seconds_sum{source="${source}"} ${h.sum}`,
        `neotags_admission_duration_seconds_count{source="${source}"} ${h.n}`,
      ]),
      "# HELP neotags_admission_inflight Admission requests being served.",
      "# TYPE neotags_admission_inflight gauge",
      `neotags_admission_inflight ${this.inflight}`,
      "# HELP neotags_admission_shed_total Requests answered admit because of load, by reason.",
      "# TYPE neotags_admission_shed_total counter",
      ...[...this.shed].map(([r, n]) => `neotags_admission_shed_total{reason="${r}"} ${n}`),
      "# HELP neotags_admission_tripwire_total Times the suppress-share tripwire opened.",
      "# TYPE neotags_admission_tripwire_total counter",
      `neotags_admission_tripwire_total ${this.tripwire}`,
    ];
  }
}
