import { FIRING_RECENT_SEC, globToRegExp } from "../history.js";
import type { Check } from "./types.js";

export const collectionDown: Check = async (group, { org, alert, cfg, history }) => {
  const { alerts } = cfg.collectionDown;
  // The identity label must exist and be non-empty: two groups without one are not the same cluster.
  const cluster = group.labels.cluster;
  if (!cluster) return undefined;
  // An alert about the collection chain itself is not explained by another one.
  if (alerts.some((g) => globToRegExp(g).test(alert.name))) return undefined;
  const firing = await history.firingOnCluster(org, cluster, alerts, alert.id);
  if (firing === undefined) return undefined;
  return {
    hit: firing > 0,
    reason: "collection_down",
    note: "A collection-chain alert is firing on the same cluster.",
    evidence: `collection_alerts=${firing}`,
    ...(firing === 0 && { sentence: `no collection alert fired on this cluster in the last ${FIRING_RECENT_SEC / 60} min` }),
  };
};
