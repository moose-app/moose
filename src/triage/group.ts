import { matchesGlob } from "../catalog/match.js";
import type { Config } from "../config/index.js";
import type { AlertEvent } from "./event.js";

// Which alerts belong to one incident (docs/design/006-alert-triage.md §3). Pure and deterministic: no model decides.

type Grouping = Pick<Config["triage"]["grouping"], "windowSec" | "parents">;
/** The service an alert belongs to, when something knows it. */
export type ServiceOf = (e: AlertEvent) => string | undefined;

const label = (e: AlertEvent, ...names: string[]) => names.map((n) => e.groupLabels[n]).find((v) => !!v);
const differ = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a !== b;

/**
 * Whether `e` belongs to the incident `primary` leads: same O2 platform and org, onset within the window of the
 * primary's, and either a configured parent rule, or the first identity both have (host, then cluster, then dc with
 * service) is the same. A shared cluster is not enough when the two name different services or namespaces.
 */
export function related(primary: AlertEvent, e: AlertEvent, g: Grouping, serviceOf: ServiceOf = () => undefined): boolean {
  if (primary.identity !== "o2" || e.identity !== "o2" || primary.baseUrl !== e.baseUrl || primary.org !== e.org) return false;
  if (Math.abs(primary.firingStartedAt - e.firingStartedAt) > g.windowSec * 1_000_000) return false;
  const is = (globs: string[], x: AlertEvent) => globs.some((p) => matchesGlob(p, x.alertName));
  for (const r of g.parents) {
    const linked = (parent: AlertEvent, child: AlertEvent) => matchesGlob(r.parent, parent.alertName) && is(r.children, child);
    const value = primary.groupLabels[r.on];
    if (value && value === e.groupLabels[r.on] && (linked(primary, e) || linked(e, primary))) return true;
  }
  const service = (x: AlertEvent) => label(x, "service", "service_name") ?? serviceOf(x);
  const host = (x: AlertEvent) => label(x, "host", "node");
  if (host(primary) && host(e)) return host(primary) === host(e);
  const cluster = (x: AlertEvent) => label(x, "cluster", "k8s_cluster_name");
  if (cluster(primary) && cluster(e)) {
    return cluster(primary) === cluster(e) && !differ(service(primary), service(e)) && !differ(label(primary, "namespace", "k8s_namespace_name"), label(e, "namespace", "k8s_namespace_name"));
  }
  const dc = label(primary, "dc");
  return !!dc && dc === label(e, "dc") && !!service(primary) && service(primary) === service(e);
}
