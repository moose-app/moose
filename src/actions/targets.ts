import { createHash } from "node:crypto";
import { matchesGlob } from "../catalog/match.js";
import type { CatalogStore } from "../catalog/store.js";
import type { ActionsConfig } from "../config/actions.js";

// What an action acts on, decided by code: the cluster from the user, the alert's labels or the service catalog, never
// from a model; the service whose people approve it from the catalog.

/** The only action so far. */
export const RESTART = "restart_deployment";

export interface Params {
  type: typeof RESTART;
  cluster: string;
  namespace: string;
  name: string;
}

/** What an approval is of. */
export const paramsHash = (p: Params): string => createHash("sha256").update(JSON.stringify([p.type, p.cluster, p.namespace, p.name])).digest("hex").slice(0, 32);

export const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
export const DEPLOYMENT = /^(?=.{1,253}$)[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;

export type Catalogued = Pick<CatalogStore, "has" | "byService" | "byRuntime" | "runtimeClusters">;

/** The service in charge of a Deployment there: the one of its name that runs there, else the namespace's. */
export function serviceOf(catalog: Catalogued, cluster: string, namespace: string, name: string): string | undefined {
  // `has` first: a miss in `byService` counts as a catalog gap.
  const named = catalog.has(name) ? catalog.byService(name) : undefined;
  if (named?.matched && named.service.runtime.some((r) => matchesGlob(r.cluster, cluster) && r.namespaces.some((n) => matchesGlob(n, namespace)))) return named.service.name;
  const owner = catalog.byRuntime(cluster, namespace);
  return owner.matched ? owner.service.name : undefined;
}

export type Target = { ok: true; cluster: string; service: string; environment: string } | { ok: false; why: string; clusters: string[] };

/**
 * `chosen`: the cluster a person typed. `labelled`: the clusters the alert's labels name. With neither, the catalog
 * must name exactly one. `clusters` of a refusal is what a person may choose from.
 */
export function resolveTarget(
  o: { actions: ActionsConfig; catalog: Catalogued },
  t: { namespace: string; name: string; chosen?: string | undefined; labelled?: readonly string[] | undefined },
): Target {
  const { clusters } = o.actions;
  const configured = Object.keys(clusters);
  const known = o.catalog.runtimeClusters(t.namespace, t.name).flatMap((p) => (p.includes("*") ? configured.filter((c) => matchesGlob(p, c)) : [p]));
  const labelled = [...new Set(t.labelled?.filter(Boolean))];
  const usable = (c: string): string | undefined =>
    Object.hasOwn(clusters, c) && clusters[c]!.namespaces.includes(t.namespace) ? serviceOf(o.catalog, c, t.namespace, t.name) : undefined;
  const choices = [...new Set([...labelled, ...known])].filter((c) => usable(c) !== undefined);
  const refuse = (why: string): Target => ({ ok: false, why, clusters: choices });

  let cluster = t.chosen;
  if (cluster === undefined) {
    if (labelled.length > 1) return refuse("the alert names several clusters");
    const all = labelled.length ? labelled : [...new Set(known)];
    if (all.length !== 1) return refuse(all.length ? "the service catalog lists several clusters for it" : "no cluster is known for it");
    cluster = all[0]!;
  }
  const service = usable(cluster);
  if (service === undefined) {
    return refuse(
      !Object.hasOwn(clusters, cluster) || !clusters[cluster]!.namespaces.includes(t.namespace)
        ? "actions are not enabled for that cluster and namespace (actions.clusters)"
        : "the service catalog names no service in charge of it there",
    );
  }
  return { ok: true, cluster, service, environment: clusters[cluster]!.environment };
}
