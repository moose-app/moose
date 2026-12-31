import { inboxRun, Interrupted } from "../inbox/context.js";
import type { RunManager, SubmitResult } from "../runs/manager.js";
import type { RunInput, RunObserver, RunResult } from "../runs/types.js";
import type { RunSpec, SessionLog } from "./log.js";

export type StartedRun =
  /** `result` rejects with SessionErased or Interrupted; then nothing is posted. */
  { ok: true; result: Promise<RunResult> } | Extract<SubmitResult, { ok: false }>;

/**
 * Submits an agent run for what is being handled, with its record in the session log: `spec`, unless its thread has none.
 * Handling an inbox event again goes on with its run, or gives back what that had ended with. When the event is taken
 * away from this Pod, or the Pod stops, the run is interrupted and its event handled again.
 */
export async function startRun(o: { runs: Pick<RunManager, "submit">; log: SessionLog | undefined; spec: RunSpec | undefined; input: RunInput; observer?: RunObserver }): Promise<StartedRun> {
  const { log, input } = o;
  const event = inboxRun.getStore();
  const logged = o.spec && (await log?.start(o.spec));
  if (logged?.ended) {
    input.keep?.restore(logged.ended.saved);
    return { ok: true, result: Promise.resolve(logged.ended.result) };
  }
  const journal = logged?.journal;
  const interrupted = async (): Promise<never> => {
    // The run may be over for good, its session's content deleted.
    if (journal?.stopped) throw journal.stopped;
    await log?.interrupted(logged).catch(() => {});
    throw new Interrupted("this Pod stops, or its lease on the event is lost");
  };
  const signals = [event?.signal, journal?.signal].filter((s) => s !== undefined);
  const submitted = o.runs.submit(input, o.observer, { ...(signals.length > 0 && { signal: AbortSignal.any(signals) }), ...(journal && { journal }) });
  if (!submitted.ok) {
    if (event && submitted.code === "shutting_down") return interrupted().catch(fail);
    await log?.notStarted(logged);
    return submitted;
  }
  const result = submitted.run.result.then(async (r) => {
    if (journal?.stopped || (event && r.errorType === "interrupted")) return interrupted();
    await log?.finish(logged, r);
    return r;
  }).catch(fail);
  // Whoever started it may do something else before waiting for it.
  result.catch(() => {});
  return { ok: true, result };

  /** Whatever the caller makes of it, the event is not done. */
  function fail(err: unknown): never {
    if (event && err instanceof Interrupted) event.failed ??= err;
    throw err;
  }
}
