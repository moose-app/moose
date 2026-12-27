import { matchesGlob } from "../catalog/match.js";
import type { Config } from "../config/index.js";
import type { AlertEvent } from "./event.js";

// Which alerts belong to one incident (docs/design/006-alert-triage.md §3). Pure and deterministic: no model decides.

type Grouping = Pick<Config["triage"]["grouping"], "windowSec" | "parents">;
/** The service an alert belongs to, when something knows it. */
export type ServiceOf = (e: AlertEvent) => string | undefined;

const label = (e: AlertEvent, ...names: string[]) => names.map((n) => e.groupLabels[n]).find((v) => !!v);
const differ = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a !== b;
const cluster = (x: AlertEvent) => label(x, "cluster", "k8s_cluster_name");
const namespace = (x: AlertEvent) => label(x, "namespace", "k8s_namespace_name");

/** Whether the alert names anything it could be grouped by. */
export const groupable = (e: AlertEvent, g: Grouping) =>
  !!(label(e, "host", "node") || cluster(e) || label(e, "dc") || g.parents.some((r) => e.groupLabels[r.on]));

/**
 * Whether `e` belongs to the incident `primary` leads: same channel, O2 platform and org, onset within the window of
 * the primary's, and either a configured parent rule, or the first identity both have (host, then cluster, then dc with
 * service) is the same. A host name repeats across clusters and datacentres, so those must not differ. In a shared
 * cluster, `e` may name no service or namespace but the primary's: members, compared with the primary only, then never
 * conflict with one another.
 */
export function related(primary: AlertEvent, e: AlertEvent, g: Grouping, serviceOf: ServiceOf = () => undefined): boolean {
  if (primary.identity !== "o2" || e.identity !== "o2" || primary.channel !== e.channel || primary.baseUrl !== e.baseUrl || primary.org !== e.org) return false;
  if (Math.abs(primary.firingStartedAt - e.firingStartedAt) > g.windowSec * 1_000_000) return false;
  const is = (globs: string[], x: AlertEvent) => globs.some((p) => matchesGlob(p, x.alertName));
  for (const r of g.parents) {
    const linked = (parent: AlertEvent, child: AlertEvent) => matchesGlob(r.parent, parent.alertName) && is(r.children, child);
    const value = primary.groupLabels[r.on];
    if (value && value === e.groupLabels[r.on] && (linked(primary, e) || linked(e, primary))) return true;
  }
  const service = (x: AlertEvent) => label(x, "service", "service_name") ?? serviceOf(x);
  const host = (x: AlertEvent) => label(x, "host", "node");
  if (host(primary) && host(e)) return host(primary) === host(e) && !differ(cluster(primary), cluster(e)) && !differ(label(primary, "dc"), label(e, "dc"));
  if (cluster(primary) && cluster(e)) {
    const covers = (of: (x: AlertEvent) => string | undefined) => of(e) === undefined || of(e) === of(primary);
    return cluster(primary) === cluster(e) && covers(service) && covers(namespace);
  }
  const dc = label(primary, "dc");
  return !!dc && dc === label(e, "dc") && !!service(primary) && service(primary) === service(e);
}
