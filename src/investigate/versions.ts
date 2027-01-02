import { type LiveOptions, type Matrix, quoted, rangeQuery, type Series } from "../mcp/promql.js";
import type { InvestigateConfig } from "../config/investigate.js";
import { versionName } from "./protocol.js";

// Which versions ran (docs/design/036 §5): asked of the metrics once, by code. A query that a model writes can return
// any text as a version.

/** Before the alert: a cause may have been rolled out, and rolled back, since. */
const BACK_MS = 24 * 3_600_000;
/** How often the metric is looked at; a version that ran for less may be missed. */
const STEP_MIN = 10;
/** Per repository, as a call may have; the newest stay. */
const MAX_VERSIONS = 20;

/** A version as the repository's tags have it, and when its image was first and last seen in that time, epoch ms. */
export interface Ran {
  version: string;
  clusters: string[];
  from: number;
  to: number;
}

export interface RanVersions {
  ran: Map<string, Ran[]>;
  /** O2 looked at part of the metrics only: others may have run. */
  partial: boolean;
}

const escaped = (s: string) => s.replace(/[.+*?^${}()|[\]\\]/g, "\\$&");

/** `<registry>/<name>:<tag>[@<digest>]` in its two parts; undefined without a tag. */
export function splitImage(image: string): { name: string; tag: string } | undefined {
  const named = image.replace(/@sha256:.*$/, "");
  const colon = named.lastIndexOf(":");
  return colon > named.lastIndexOf("/") ? { name: named.slice(0, colon), tag: named.slice(colon + 1) } : undefined;
}

/**
 * The versions of each of `repos` that has images, newest first, from a day before `at` to `until`. Throws when the
 * metrics cannot be asked; a repository that none of them names is missing.
 */
export async function ranVersions(
  o: Pick<LiveOptions, "hub" | "captureContent">,
  cfg: Pick<InvestigateConfig, "versions" | "repos">,
  q: { server: string; repos: readonly string[]; clusters: readonly string[]; at: number; until: number },
  signal: AbortSignal,
): Promise<RanVersions> {
  const byImage = new Map(q.repos.flatMap((name) => (cfg.repos[name]?.images ?? []).map((image) => [image, name] as const)));
  const found = new Map<string, Ran[]>();
  if (!byImage.size) return { ran: found, partial: false };
  const { metric, cluster, image } = cfg.versions;
  const where = [
    `${image}=~${quoted(`(?:${[...byImage.keys()].map(escaped).join("|")}):.+`)}`,
    ...(q.clusters.length ? [`${cluster}=~${quoted([...new Set(q.clusters)].map(escaped).join("|"))}`] : []),
  ].join(",");
  const minutes = Math.ceil((q.until - q.at + BACK_MS) / 60_000);
  const end = Math.floor(q.until / 1000);
  const ask = (edge: "min" | "max"): Promise<Matrix> => {
    const promql = `${edge} by (${cluster}, ${image}) (${edge}_over_time(timestamp(${metric}{${where}})[${minutes}m:${STEP_MIN}m]))`;
    return rangeQuery(o, { id: `versions-${edge}`, server: q.server, promql, start: end, end, step: "60s" }, signal);
  };
  const [firsts, lasts] = await Promise.all([ask("min"), ask("max")]);

  const timeOf = (s: Series): number => Math.round(Number(s.values.at(-1)?.[1]) * 1000);
  for (const [edge, { series }] of [
    ["from", firsts],
    ["to", lasts],
  ] as const) {
    for (const s of series) {
      const at = timeOf(s);
      const split = splitImage(s.metric[image] ?? "");
      const repo = split && byImage.get(split.name);
      if (!split || !repo || !Number.isFinite(at)) continue;
      const version = cfg.repos[repo]!.tag?.replace("{version}", () => split.tag) ?? split.tag;
      if (!versionName.safeParse(version).success) continue;
      const all = found.get(repo) ?? [];
      found.set(repo, all);
      let ran = all.find((r) => r.version === version);
      if (!ran) all.push((ran = { version, clusters: [], from: at, to: at }));
      ran[edge] = edge === "from" ? Math.min(ran.from, at) : Math.max(ran.to, at);
      const where = s.metric[cluster];
      if (where && !ran.clusters.includes(where)) ran.clusters.push(where);
    }
  }
  for (const [repo, all] of found) found.set(repo, all.sort((a, b) => b.to - a.to || b.from - a.from).slice(0, MAX_VERSIONS));
  return { ran: found, partial: firsts.partial || lasts.partial };
}
