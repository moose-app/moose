import type { CodingConfig } from "../src/config/harness.js";
import { PiAdapter } from "./pi.js";
import type { HarnessAdapter, HarnessLimits } from "./types.js";

export { PiAdapter } from "./pi.js";
export { runQueueRunner, type JobOutcome, type QueueRunnerOptions } from "./queue-client.js";
export { runHarness, type RunOptions } from "./run.js";
export * from "./types.js";

/** The adapter `coding.harness` names. */
export function createHarness(cfg: CodingConfig): HarnessAdapter {
  switch (cfg.harness) {
    case "pi":
      return new PiAdapter(cfg.pi.command);
  }
}

/** `coding.limits` in the runner's units. */
export function harnessLimits({ limits: l }: CodingConfig): HarnessLimits {
  return {
    wallClockMs: l.wallClockSec * 1000,
    maxTurns: l.maxTurns,
    maxTokens: l.maxTokens,
    ...(l.maxCostUsd !== undefined && { maxCostUsd: l.maxCostUsd }),
    commandTimeoutMs: l.commandTimeoutSec * 1000,
    maxPatchBytes: l.maxPatchBytes,
    killGraceMs: l.killGraceSec * 1000,
  };
}
