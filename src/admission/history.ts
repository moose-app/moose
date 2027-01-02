import type { Logger } from "pino";
import type { McpHub } from "../mcp/index.js";
import { ToolSpans } from "../telemetry/spans.js";

// What O2's triggers stream says about an alert (docs/design/013 §3), read through the org's O2 MCP server (SearchSQL).
// A query that fails or times out is no evidence (undefined), never an error.

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_VALUE = /^[A-Za-z0-9._:-]{1,128}$/;
/** How recent a firing row must be for the alert to count as firing now. */
export const FIRING_RECENT_SEC = 600;

export interface HistoryOptions {
  hub: Pick<McpHub, "tools" | "guard">;
  /** The MCP server that queries an org, or undefined. */
  serverFor: (org: string) => string | undefined;
  cacheSec: number;
  timeoutMs: number;
  captureContent: boolean;
  log: Pick<Logger, "warn">;
  now?: () => number;
}

/** `*` globs on the rule name as a LIKE pattern over the stream's `key` (`<rule name>/<alert id>`). */
export const keyLike = (glob: string): string => `${glob.replaceAll("'", "''").replaceAll("*", "%")}/%`;

export const globToRegExp = (glob: string): RegExp => new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);

/** The label set of a group as one comparable string. */
export const labelsSig = (labels: Record<string, string>): string => JSON.stringify(Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

export interface History {
  /**
   * Flips (recovery and refire, two per gap) of each group of the alert that went at least `minFlips` in the last
   * `windowHours`, by `labelsSig`. A gap is a pause between two firing rows of the group longer than two evaluations, or after a
   * firing row longer than a silence plus one evaluation (O2 writes no rows while silenced). Suppressed rows count as matches.
   */
  flappingGroups(org: string, alertId: string, o: { frequencySec: number; silenceSec?: number; windowHours: number; minFlips: number }): Promise<Map<string, number> | undefined>;
  /** Alerts matching `globs` firing now on `cluster`, `excludeId` left out. */
  firingOnCluster(org: string, cluster: string, globs: readonly string[], excludeId: string): Promise<number | undefined>;
}

export function createHistory(o: HistoryOptions): History {
  const now = o.now ?? Date.now;
  const warned = new Set<string>();
  const cache = new Map<string, { until: number; value: Promise<unknown[] | undefined> }>();

  async function query(org: string, sql: string, rangeSec: number): Promise<unknown[] | undefined> {
    const server = o.serverFor(org);
    const name = server && `${server}__SearchSQL`;
    const tool = name && o.hub.tools().find((t) => t.name === name);
    if (!tool || !name) {
      if (!warned.has(org)) {
        warned.add(org);
        o.log.warn({ org, server }, "admission: no SearchSQL tool for the org's O2 server (o2Gateway.orgs, allowTools); the history checks have no evidence");
      }
      return undefined;
    }
    const spans = new ToolSpans({ captureContent: o.captureContent });
    const id = `admission-${now()}`;
    const end = now() * 1000;
    const args = o.hub.guard.prepare(name, { request_body: { query: { sql, start_time: end - rangeSec * 1e6, end_time: end, size: 50 } } });
    spans.start({ id, name, args });
    let output = "";
    try {
      const verdict = o.hub.guard.check({ name, args });
      if (!verdict.ok) throw new Error(verdict.reason);
      const res = await tool.execute(id, args, AbortSignal.timeout(o.timeoutMs));
      output = res.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      if (res.isError) throw new Error("the tool answered an error");
      const hits = (JSON.parse(output) as { hits?: unknown }).hits;
      if (!Array.isArray(hits)) throw new Error("no hits in the answer");
      spans.end({ id, isError: false, output });
      return hits;
    } catch (err) {
      spans.end({ id, isError: true, output });
      o.log.warn({ org, err: (err as Error)?.message ?? String(err) }, "admission history query failed; no evidence");
      return undefined;
    }
  }

  // One query per key for cacheSec, failures too, so a slow O2 is asked once per window.
  function cached(key: string, org: string, sql: string, rangeSec: number): Promise<unknown[] | undefined> {
    const t = now();
    const hit = cache.get(key);
    if (hit && hit.until > t) return hit.value;
    for (const [k, e] of cache) if (e.until <= t) cache.delete(k);
    const value = query(org, sql, rangeSec);
    cache.set(key, { until: t + o.cacheSec * 1000, value });
    return value;
  }

  return {
    async flappingGroups(org, alertId, { frequencySec, silenceSec = 0, windowHours, minFlips }) {
      if (!SAFE_ID.test(alertId)) return undefined;
      const plainUs = (2 * frequencySec + 30) * 1e6;
      // A delivered (firing) run starts a silence; a suppressed one does not.
      const silentUs = (Math.max(2 * frequencySec, silenceSec + frequencySec) + 30) * 1e6;
      const gaps = Math.ceil(minFlips / 2);
      const sql =
        "SELECT group_label, count(*) AS gaps FROM (SELECT group_label, _timestamp - lag(_timestamp) OVER (PARTITION BY group_label ORDER BY _timestamp) AS gap, " +
        "lag(status) OVER (PARTITION BY group_label ORDER BY _timestamp) AS prev " +
        `FROM triggers WHERE module='alert' AND key LIKE '%/${alertId}' AND status IN ('firing','suppressed')) ` +
        `WHERE gap > CASE WHEN prev = 'firing' THEN ${silentUs} ELSE ${plainUs} END GROUP BY group_label HAVING count(*) >= ${gaps} LIMIT 50`;
      const hits = await cached(`flap:${org}:${alertId}:${frequencySec}:${silenceSec}:${windowHours}:${minFlips}`, org, sql, windowHours * 3600);
      if (!hits) return undefined;
      const out = new Map<string, number>();
      for (const h of hits as { group_label?: unknown; gaps?: unknown }[]) {
        const n = Number(h.gaps);
        if (!Number.isFinite(n)) continue;
        const labels = Object.fromEntries(
          String(h.group_label ?? "")
            .split(",")
            .filter(Boolean)
            .map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]),
        );
        out.set(labelsSig(labels), 2 * n);
      }
      return out;
    },

    async firingOnCluster(org, cluster, globs, excludeId) {
      if (!SAFE_VALUE.test(cluster) || !globs.length) return undefined;
      const keys = globs.map((g) => `key LIKE '${keyLike(g)}'`).join(" OR ");
      const sql = `SELECT DISTINCT key, group_label FROM triggers WHERE module='alert' AND status='firing' AND (${keys}) ` + `AND group_label LIKE '%cluster=${cluster}%' LIMIT 20`;
      const hits = await cached(`cluster:${org}:${cluster}:${globs.join("|")}`, org, sql, FIRING_RECENT_SEC);
      if (!hits) return undefined;
      // The LIKE is a prefilter: the label is read exactly.
      return hits.filter((h) => {
        const { key, group_label } = h as { key?: unknown; group_label?: unknown };
        return typeof key === "string" && typeof group_label === "string" && !key.endsWith(`/${excludeId}`) && group_label.split(",").includes(`cluster=${cluster}`);
      }).length;
    },
  };
}
