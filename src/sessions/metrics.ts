// What the session log does for agent runs (docs/design/033-session-log.md §5), on this Pod.

const WRITE_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5];

const resumed = { continued: 0, ended: 0, restarted: 0 };
const writes = { buckets: WRITE_BUCKETS.map(() => 0), count: 0, sum: 0 };
let mismatches = 0;
let unwritten = 0;
let triageFallbacks = 0;

/** `continued`: a run went on. `ended`: its stored result was used. `restarted`: it could not go on and began again. */
export const countResumed = (outcome: keyof typeof resumed): void => void resumed[outcome]++;
export const countMismatch = (): void => void mismatches++;
export const countUnwritten = (): void => void unwritten++;
export const countTriageFallback = (): void => void triageFallbacks++;

/** What storing one message added to its run. */
export function observeWrite(seconds: number): void {
  writes.count++;
  writes.sum += seconds;
  WRITE_BUCKETS.forEach((le, i) => {
    if (seconds <= le) writes.buckets[i]!++;
  });
}

export const renderSessionLogMetrics = (): string[] => [
  "# HELP moose_runs_resumed_total Runs whose inbox event was handled again, by what became of them.",
  "# TYPE moose_runs_resumed_total counter",
  ...Object.entries(resumed).map(([outcome, n]) => `moose_runs_resumed_total{outcome="${outcome}"} ${n}`),
  "# HELP moose_session_log_mismatch_total Runs that the session log would not have given back as they were sent (sessionLog.runs: record).",
  "# TYPE moose_session_log_mismatch_total counter",
  `moose_session_log_mismatch_total ${mismatches}`,
  "# HELP moose_session_log_unwritten_total Runs of which a message could not be stored.",
  "# TYPE moose_session_log_unwritten_total counter",
  `moose_session_log_unwritten_total ${unwritten}`,
  "# HELP moose_session_log_triage_fallback_total Triage state reads and writes that the database did not take (sessionLog.triage): Redis, or the Pod, carried on.",
  "# TYPE moose_session_log_triage_fallback_total counter",
  `moose_session_log_triage_fallback_total ${triageFallbacks}`,
  "# HELP moose_session_log_write_seconds Time a run waited for one of its messages to be stored.",
  "# TYPE moose_session_log_write_seconds histogram",
  ...WRITE_BUCKETS.map((le, i) => `moose_session_log_write_seconds_bucket{le="${le}"} ${writes.buckets[i]}`),
  `moose_session_log_write_seconds_bucket{le="+Inf"} ${writes.count}`,
  `moose_session_log_write_seconds_sum ${writes.sum}`,
  `moose_session_log_write_seconds_count ${writes.count}`,
];
