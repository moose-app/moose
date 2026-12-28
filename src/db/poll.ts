import type { Logger } from "pino";

const ERROR_WAIT_MS = 30_000;

export interface Poller {
  /** No further tick; resolves when the one running has ended. */
  stop(): Promise<void>;
}

/** Runs `tick` again `everyMs` after it ends, and 30 s after a failure; a run of failures is logged once. */
export function poll(name: string, everyMs: number, tick: (stopped: () => boolean) => Promise<void>, log: Pick<Logger, "info" | "error">): Poller {
  let stopped = false;
  let failing = false;
  let timer: NodeJS.Timeout;
  let running: Promise<void> = Promise.resolve();
  const again = (ms: number) => {
    if (!stopped) timer = setTimeout(() => (running = run()), ms).unref();
  };
  const run = async () => {
    try {
      await tick(() => stopped);
      if (failing) log.info({ worker: name }, "worker recovered");
      failing = false;
      again(everyMs);
    } catch (err) {
      if (!failing) log.error({ worker: name, err }, "worker failed; retrying");
      failing = true;
      again(ERROR_WAIT_MS);
    }
  };
  again(0);
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      return running;
    },
  };
}
