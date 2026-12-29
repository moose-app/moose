import { pino } from "pino";
import { loadConfig, type Config } from "../config/index.js";
import { startServer, type Shutdown } from "../server.js";
import { startTelemetry } from "../telemetry/index.js";
import type { Extension } from "./extension.js";

export { pgTx } from "../db/index.js";
export type { AuditFeed, AuditFeedEntry, Extension, ExtensionContext, ExtensionParts } from "./extension.js";

// The bot as a library (docs/design/026-extensions.md): `createApp` for a caller that has its own process, `runApp` for
// a process that is the bot.

// What is left of the grace period after the drain, for exporting the last traces.
const TRACE_FLUSH_TIMEOUT_MS = 5_000;

export interface AppOptions {
  extensions?: Extension[];
  /** Default: read as the bot reads it, from MOOSE_CONFIG and the environment. */
  config?: Config;
}

export interface App {
  /** Drains and closes everything, once; resolves when done. What did not end cleanly is logged. */
  stop(): Promise<void>;
}

/**
 * Starts the bot in this process and resolves once it runs. When it cannot start, what it opened is closed and this
 * throws. Installs nothing process-wide: no signal handler, no tracing, and it never ends the process. If Slack refuses
 * the app token later on, the app logs that and stops by itself.
 */
export async function createApp({ extensions, config }: AppOptions = {}): Promise<App> {
  const cfg = config ?? loadConfig();
  const shutdown = await startServer({ cfg, log: pino({ level: cfg.logLevel }), ...(extensions && { extensions }) });
  return {
    async stop() {
      // Some of what a shutdown waits for does not keep a process alive; a caller that awaits this must get its answer.
      const hold = setInterval(() => {}, 1000);
      try {
        await shutdown("stop");
      } finally {
        clearInterval(hold);
      }
    },
  };
}

/** The bot as a process: `createApp` with tracing, stopped by SIGTERM or SIGINT, after which the process exits. */
export async function runApp({ extensions, config }: AppOptions = {}): Promise<void> {
  const cfg = config ?? loadConfig();
  const log = pino({ level: cfg.logLevel });
  const telemetry = startTelemetry({ log });
  if (telemetry) log.info({ captureContent: cfg.telemetry.captureContent }, "tracing to OTLP");
  // Registered before anything listens: a SIGTERM during startup (the agent API is already taking runs while Slack
  // connects) still drains instead of killing runs mid-flight.
  const onStoppable = (shutdown: Shutdown) => {
    for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void shutdown(sig));
  };
  const onStopped = async (code: number) => {
    if (telemetry) {
      const timeout = new Promise<"timeout">((r) => setTimeout(r, TRACE_FLUSH_TIMEOUT_MS, "timeout").unref());
      const flushed = await Promise.race([telemetry.shutdown().then(() => "ok" as const), timeout]).catch((err: unknown) => {
        log.warn({ err }, "failed to flush traces");
        return "failed" as const;
      });
      if (flushed === "timeout") log.warn("timed out flushing traces");
    }
    process.exit(code);
  };
  await startServer({ cfg, log, ...(extensions && { extensions }), onStoppable, onStopped });
}
