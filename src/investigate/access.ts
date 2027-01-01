import { createHash } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Logger } from "pino";
import type { RunPart } from "../agent/parts.js";
import type { Config } from "../config/index.js";
import type { LiveOptions } from "../mcp/promql.js";
import type { CodeCalls } from "./calls.js";
import type { AllowedRepo } from "./protocol.js";
import { CODE_NOTE, type CodeAccess, codeTools } from "./tool.js";
import { type Ran, type RanVersions, ranVersions } from "./versions.js";

// What a triage may read of the investigation workspace (docs/design/036 §5, §9), worked out by code when its run
// starts: the repositories by the channels of its threads, their versions by the metrics.

const VERSIONS_MS = 15_000;
/** Nearer than this to an end of the time that was looked at, a version ran past it. */
const EDGE_MS = 20 * 60_000;
const DAY_MS = 24 * 3_600_000;

export interface CodeQuestion {
  /** Names the triage, e.g. its record: its checkouts are shared with no other. */
  triage: string;
  /** Every channel in which its reply is, or may be, read. */
  channels: readonly string[];
  /** The O2 server that holds the metrics of the alert's clusters. */
  server: string;
  /** The alert's clusters; none asks for all of them. */
  clusters: readonly string[];
  /** When the alert fired, epoch ms. */
  at: number;
}

/** What one run gets. */
export interface CodeRun {
  /** RunInput.runTools; none while offline. */
  tools(part?: Pick<RunPart, "earlier">): AgentTool<any>[];
  /** For the run's notes, in code's words. */
  notes: string[];
  /** No executor is there: the run gets no tools, and the reply says so. */
  offline: boolean;
  /** A text of the run's answer without code blocks and without lines that a call brought. */
  clean(text: string): string;
}

export interface Investigator {
  /** Undefined when those channels may read no repository. */
  open(q: CodeQuestion): Promise<CodeRun | undefined>;
  /** Whether all of these repositories may be read in this channel. */
  readable(repos: readonly string[], channel: string): boolean;
}

export function createInvestigator(
  o: Pick<LiveOptions, "hub" | "captureContent"> & {
    cfg: NonNullable<Config["investigate"]>;
    calls: Pick<CodeCalls, "call" | "up">;
    /** Of one result (agent.toolOutputChars). */
    maxChars: number;
    log: Pick<Logger, "info" | "warn">;
    now?: () => number;
  },
): Investigator {
  const { cfg } = o;
  const now = o.now ?? Date.now;
  const readable = (repos: readonly string[], channel: string) => repos.every((r) => cfg.repos[r]?.channels.includes(channel));

  async function versionsOf(q: CodeQuestion, repos: readonly string[], until: number): Promise<RanVersions | undefined> {
    try {
      return await ranVersions(o, cfg, { server: q.server, repos, clusters: q.clusters, at: q.at, until }, AbortSignal.timeout(VERSIONS_MS));
    } catch (err) {
      o.log.warn({ server: q.server, err: err instanceof Error ? err.message : String(err) }, "investigate: the running versions could not be read");
      return undefined;
    }
  }

  return {
    readable,
    async open(q) {
      const names = Object.keys(cfg.repos).filter((name) => q.channels.length > 0 && q.channels.every((c) => readable([name], c)));
      if (!names.length) return undefined;
      if (!(await o.calls.up())) {
        o.log.warn({ triage: q.triage }, "investigate: no executor is there; the triage goes on without source code");
        return { tools: () => [], notes: ["Source code and configuration cannot be read now: what would need them is missing from this triage, so do not guess at it."], offline: true, clean: (text) => text };
      }
      const until = Math.max(now(), q.at);
      const pinned = names.filter((n) => cfg.repos[n]!.images);
      const asked = await versionsOf(q, pinned, until);
      const ran = asked?.ran;
      const repos = names.map((name): AllowedRepo => (cfg.repos[name]!.at ? { name, versions: [], at: new Date(q.at).toISOString() } : { name, versions: (ran?.get(name) ?? []).map((r) => r.version) }));
      const access: CodeAccess = { workspace: `t-${createHash("sha256").update(q.triage).digest("hex").slice(0, 32)}`, repos };
      o.log.info({ triage: q.triage, repos: repos.map((r) => ({ name: r.name, versions: r.versions.length, ...(r.at && { at: r.at }) })) }, "investigate: repositories offered");
      const { tools, clean } = codeTools({ cfg, calls: o.calls, access, maxChars: o.maxChars });
      return { tools, clean, offline: false, notes: [CODE_NOTE, [`The repositories of this triage${ran ? (asked.partial ? " (the metrics that name the running versions were read in part only: others may have run)" : "") : " (the metrics that name the running versions could not be read)"}:`, ...repos.map((r) => line(r, ran?.get(r.name) ?? [], q.at - DAY_MS, until))].join("\n")] };
    },
  };

  /** A repository for the run's notes. Versions are checked names without spaces; the rest is configuration. */
  function line(r: AllowedRepo, ran: readonly Ran[], from: number, until: number): string {
    const { description } = cfg.repos[r.name]!;
    const minute = (ms: number) => `${new Date(ms).toISOString().slice(0, 16)}Z`;
    const when = (v: Ran) => [v.from > from + EDGE_MS && `from ${minute(v.from)}`, v.to < until - EDGE_MS && `until ${minute(v.to)}`, v.clusters.length > 1 && `in ${v.clusters.length} clusters`].filter(Boolean).join(", ");
    const versions = ran.map((v) => `${v.version}${when(v) ? ` (${when(v)})` : ""}`).join(", ");
    const at = r.at ? `its default branch as it was at ${r.at}` : versions ? `ran: ${versions}` : "no running version is known: name one with `version`, and say so in the answer";
    return `- ${r.name}${description ? `, ${description}` : ""}: ${at}`;
  }
}
