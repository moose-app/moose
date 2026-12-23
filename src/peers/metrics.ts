// The peer metrics of GET /metrics (docs/design/015-peer-agents.md §9, G17). Outcome counters are per Pod; task
// counts and up-ness come from the shared store, cached by the sweeper because render() is synchronous.

import type { PeerTaskStore } from "./types.js";

export type PeerOutcomeLabel = "completed" | "needs_input" | "failed" | "rejected" | "canceled" | "timeout" | "unavailable" | "busy";

const OUTCOMES: readonly PeerOutcomeLabel[] = ["completed", "needs_input", "failed", "rejected", "canceled", "timeout", "unavailable", "busy"];
const STATES = ["queued", "leased", "running", "canceling"] as const;
const SOURCES = ["triage", "slack", "o2"] as const;
type PeerCounts = { up: boolean; queued: number; leased: number; running: number; canceling: number };

const escapeLabel = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

export class PeerMetrics {
  private peers = new Set<string>();
  private totals = new Map<string, number>();
  private offeredRuns = new Map<string, number>();
  private counts = new Map<string, PeerCounts>();

  ended(peer: string, outcome: PeerOutcomeLabel): void {
    this.peers.add(peer);
    const k = `${peer}\0${outcome}`;
    this.totals.set(k, (this.totals.get(k) ?? 0) + 1);
  }

  /** One run was offered ask_peer for this peer from this source (run source); task rate per source = tasks/offered. */
  offered(peer: string, source: (typeof SOURCES)[number]): void {
    this.peers.add(peer);
    const k = `${peer}\0${source}`;
    this.offeredRuns.set(k, (this.offeredRuns.get(k) ?? 0) + 1);
  }

  /** Refresh the cached store-backed gauges for every configured peer; a failing read keeps the last known counts. */
  async refresh(store: PeerTaskStore, peers: readonly string[]): Promise<void> {
    await Promise.all(
      peers.map(async (peer) => {
        this.peers.add(peer);
        try {
          this.counts.set(peer, await store.counts(peer));
        } catch {
          // Metrics must never fail the sweeper's pass; a stale count is better than none.
        }
      }),
    );
  }

  render(): string[] {
    const peers = [...this.peers].sort();
    return [
      "# HELP neotags_peer_tasks_total Peer tasks ended on this Pod, by peer and outcome.",
      "# TYPE neotags_peer_tasks_total counter",
      ...peers.flatMap((peer) => {
        const p = escapeLabel(peer);
        return OUTCOMES.map((outcome) => `neotags_peer_tasks_total{peer="${p}",outcome="${outcome}"} ${this.totals.get(`${peer}\0${outcome}`) ?? 0}`);
      }),
      "# HELP neotags_peer_offered_runs_total Runs offered ask_peer for this peer, by peer and source.",
      "# TYPE neotags_peer_offered_runs_total counter",
      ...peers.flatMap((peer) => {
        const p = escapeLabel(peer);
        return SOURCES.map((source) => `neotags_peer_offered_runs_total{peer="${p}",source="${source}"} ${this.offeredRuns.get(`${peer}\0${source}`) ?? 0}`);
      }),
      "# HELP neotags_peer_tasks Peer tasks in the shared store, by peer and state.",
      "# TYPE neotags_peer_tasks gauge",
      ...peers.flatMap((peer) => {
        const p = escapeLabel(peer);
        const c = this.counts.get(peer);
        return STATES.map((state) => `neotags_peer_tasks{peer="${p}",state="${state}"} ${c?.[state] ?? 0}`);
      }),
      "# HELP neotags_peer_up 1 while the peer has pulled within the last minute.",
      "# TYPE neotags_peer_up gauge",
      ...peers.map((peer) => `neotags_peer_up{peer="${escapeLabel(peer)}"} ${this.counts.get(peer)?.up ? 1 : 0}`),
    ];
  }
}
