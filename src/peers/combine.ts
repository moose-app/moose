// Joins the peer sources (built-in relay, A2A, extensions) into one consult for a run (docs/design/031). A source that
// is down or slow to resolve is left out and logged, so one unreachable transport never hides the others.

import type { Logger } from "pino";
import type { PeerConsult, RunConsult } from "./contract.js";

export function combineConsults(sources: readonly PeerConsult[], log: Pick<Logger, "warn">): PeerConsult | undefined {
  const active = sources.filter((s): s is PeerConsult => !!s);
  if (!active.length) return undefined;
  if (active.length === 1) return active[0];
  return {
    async forRun(request) {
      const settled = await Promise.allSettled(active.map((source) => source.forRun(request)));
      const parts: RunConsult[] = [];
      for (const s of settled) {
        if (s.status === "fulfilled") {
          if (s.value) parts.push(s.value);
        } else {
          log.warn({ err: s.reason }, "peer consult source failed");
        }
      }
      if (!parts.length) return undefined;
      if (parts.length === 1) return parts[0];
      return {
        notes: parts.flatMap((p) => p.notes),
        peers: [...new Set(parts.flatMap((p) => p.peers))],
        images: () => parts.flatMap((p) => p.images()).slice(0, 4),
        ...(parts.some((p) => p.tools) && {
          tools: (run) => {
            const out = [];
            const seen = new Set<string>();
            for (const part of parts) {
              for (const tool of part.tools?.(run) ?? []) {
                if (seen.has(tool.name)) {
                  log.warn({ tool: tool.name }, "peer tool name duplicated; keeping the first");
                  continue;
                }
                seen.add(tool.name);
                out.push(tool);
              }
            }
            return out;
          },
        }),
      };
    },
  };
}
