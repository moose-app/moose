// The sweeper (docs/design/015-peer-agents.md §2b): one timer per Pod walks every configured peer's due tasks and
// ends or requeues the ones nobody moved. The `sweep` key keeps Pods from sweeping one peer at the same time; the
// store re-checks every task's timers against Redis time (or the injected clock) inside the sweep itself.

import type { Logger } from "pino";
import { PeerStoreUnavailable } from "./store.js";
import type { PeerTaskStore } from "./types.js";

/** How many due tasks one tick looks at; a tick every 10 s clears a backlog of 600/min per peer. */
const DUE_LIMIT = 100;
/** Two running leases: after a store error the sweeper grants grace this long, so a peer's work survives the gap. */
const GRACE_MS = 180_000;

/** What the sweeper needs of metrics: refresh the cached gauges from the store each tick (render is sync). */
export interface SweeperMetrics {
  refresh(store: PeerTaskStore, peers: readonly string[]): Promise<void>;
}

export interface SweeperOptions {
  store: PeerTaskStore;
  peers: readonly string[];
  pod: string;
  log: Pick<Logger, "info" | "warn">;
  metrics?: SweeperMetrics;
  intervalMs?: number;
}

/**
 * Sweeps every `intervalMs` (10 s). A tick that finds the store down skips itself — one warn per outage — and the
 * next 180 s of ticks sweep with `lapseGrace`, extending a lapsed running lease instead of failing the task, so a
 * brief Redis outage does not read as a dead peer.
 */
export function startPeerSweeper(o: SweeperOptions): { stop(): void } {
  const { store, peers, pod, log } = o;
  let stopped = false;
  let running = false;
  let down = false;
  let lastErrorAt = 0;

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    const lapseGrace = lastErrorAt > 0 && Date.now() - lastErrorAt < GRACE_MS;
    try {
      for (const peer of peers) {
        if (stopped) break;
        if (!(await store.sweepLock(peer, pod))) continue;
        for (const taskId of await store.due(peer, DUE_LIMIT)) {
          const r = await store.sweep(peer, taskId, { lapseGrace });
          // One line per changed task, the state machine's own `<from>><to>:<reason>`.
          if (r.changed) log.info({ peer, taskId, from: r.from, to: r.to, reason: r.reason }, `peer task ${r.from}>${r.to}:${r.reason}`);
        }
      }
      await o.metrics?.refresh(store, peers);
      down = false;
    } catch (err) {
      if (err instanceof PeerStoreUnavailable) lastErrorAt = Date.now();
      // One warn per outage, like the shared-state client; the next tick tries again.
      if (!down) {
        down = true;
        log.warn({ err: (err as Error)?.message ?? String(err) }, "peer sweeper: store unavailable, tick skipped");
      }
    } finally {
      running = false;
    }
  };

  const timer = setInterval(tick, o.intervalMs ?? 10_000);
  timer.unref();
  void tick();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
