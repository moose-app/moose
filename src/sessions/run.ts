import { inboxRun, Interrupted } from "../inbox/context.js";
import type { RunManager, SubmitResult } from "../runs/manager.js";
import type { RunInput, RunObserver, RunResult } from "../runs/types.js";
import type { Json, Tx } from "../store/index.js";
import { cause, Withdrawn } from "./cause.js";
import type { RunSpec, SessionLog } from "./log.js";

export type StartedRun =
  /** `result` rejects with Withdrawn, Interrupted or Waiting; then no answer is posted. `logged`: its id in the log. */
  { ok: true; result: Promise<RunResult>; given?: Json; logged?: string } | Extract<SubmitResult, { ok: false }>;

/** Who is told that the run has ended (src/agents/completed.ts). */
export interface RunEnd {
  /** What tells them in the transaction that records the result; undefined: nobody, or not there. */
  storing(r: RunResult): Promise<StoreEnd | undefined>;
  /** Set once that has committed. */
  stored: boolean;
}
/** `keys`: the run's, whose sessions the transaction holds. */
export type StoreEnd = (tx: Tx, keys: [string, ...string[]]) => Promise<void>;

/**
 * Submits an agent run for what is being handled, with its record in the session log: `spec`, unless its thread has none.
 * Handling an inbox event again goes on with its run, or gives back what that had ended with. When the event is taken
 * away from this Pod, or the Pod stops, the run is interrupted and its event handled again: as long as the cause names
 * that event. Without one, handling it again would not bring the run back, and a Pod that stops ends it. `given` is `RunSpec.given`,
 * and comes back as it was when the run began.
 */
export async function startRun(o: {
  runs: Pick<RunManager, "submit">;
  log: SessionLog | undefined;
  spec: Omit<RunSpec, "given" | "outputSchema"> | undefined;
  given?: Json | undefined;
  input: RunInput;
  /** Whether what it was given came from source code: what was stored when it began, not what the caller has now. */
  confidential?: (given: Json) => boolean;
  observer?: RunObserver;
  end?: RunEnd | undefined;
}): Promise<StartedRun> {
  const { log } = o;
  const event = cause.getStore()?.event && inboxRun.getStore();
  const logged = o.spec && (await log?.start({ ...o.spec, ...(o.given !== undefined && { given: o.given }), ...(o.input.outputSchema && { outputSchema: o.input.outputSchema }) }).catch(fail));
  const was = logged ? logged.given : o.given;
  const started = { ...(was !== undefined && { given: was }), ...(logged && { logged: logged.id }) };
  // Either may reach the model: a run that goes on may have nothing stored but what it was given.
  const marked = [was, o.given].filter((g) => g !== undefined && o.confidential?.(g));
  const input: RunInput = marked.length ? { ...o.input, confidential: true } : o.input;
  if (logged?.ended) {
    input.keep?.restore(logged.ended.saved);
    return { ok: true, result: Promise.resolve(logged.ended.result), ...started };
  }
  const journal = logged?.journal;
  // A call under way stores nothing until it ends: a stop has to reach it all the same.
  const stop = new AbortController();
  const watch =
    log &&
    logged &&
    setInterval(
      () =>
        void log.cancelled(logged).then((why) => {
          if (why && !stop.signal.aborted) stop.abort(new Withdrawn(why));
        }),
      log.watchMs,
    );
  watch?.unref();
  const interrupted = async (): Promise<never> => {
    // The run may be over for good: stopped, or its session's content deleted.
    if (stop.signal.aborted) throw stop.signal.reason;
    if (journal?.stopped) throw journal.stopped;
    await log?.interrupted(logged).catch(() => {});
    throw new Interrupted("this Pod stops, or its lease on the event is lost");
  };
  const signals = [event?.signal, journal?.signal, logged && stop.signal].filter((s) => s !== undefined);
  const submitted = o.runs.submit(input, o.observer, { ...(signals.length > 0 && { signal: AbortSignal.any(signals) }), ...(journal && { journal }) });
  if (!submitted.ok) {
    clearInterval(watch);
    if (event && submitted.code === "shutting_down") return interrupted().catch(fail);
    await log?.notStarted(logged);
    return submitted;
  }
  const result = submitted.run.result
    .then(async (r) => {
      if (stop.signal.aborted || journal?.stopped || (event && r.errorType === "interrupted")) return interrupted();
      if (log && logged && r.state === "waiting") throw await log.wait(logged, r);
      const storing = logged && (await o.end?.storing(r));
      if ((await log?.finish(logged, r, storing)) && storing) o.end!.stored = true;
      return r;
    })
    .catch(fail)
    .finally(() => clearInterval(watch));
  // Whoever started it may do something else before waiting for it.
  result.catch(() => {});
  return { ok: true, result, ...started };

  /** Whatever the caller makes of it, the event is not done. */
  function fail(err: unknown): never {
    if (event && err instanceof Interrupted) event.failed ??= err;
    throw err;
  }
}
