import type { Logger } from "pino";
import { type CatalogStore, loggedLabels } from "../catalog/store.js";
import { redact } from "../integrations/redact.js";
import type { AdmissionRequest, AdmissionResponse, Route } from "./schema.js";

// Who owns each group's alert, from the service catalog, never a model (docs/design/013 §11). Recorded only: nothing
// about where an alert is sent depends on it.

/** Distinct lines remembered a day; past it they are forgotten and may repeat. */
const MAX_SEEN = 10_000;

export interface RouterOptions {
  catalog: Pick<CatalogStore, "route">;
  log: Pick<Logger, "info" | "warn">;
  now?: () => number;
}

/** Sets `route` on the results, which are in the order of the request's groups. `until`: a `performance.now()` to stop at. */
export type Router = (req: AdmissionRequest, results: AdmissionResponse["results"], until: number) => void;

export function createRouter({ catalog, log, now = Date.now }: RouterOptions): Router {
  const seen = new Set<string>();
  let day = "";

  return (req, results, until) => {
    const today = new Date(now()).toISOString().slice(0, 10);
    if (today !== day) {
      seen.clear();
      day = today;
    }
    let failed: unknown;
    for (const [i, group] of req.groups.entries()) {
      if (performance.now() >= until) {
        // Or the weekly list would read as complete.
        log.warn({ org: req.org, alertId: req.alert.id, unrouted: req.groups.length - i }, "admission routes cut off");
        break;
      }
      try {
        const labels = { ...group.labels, alertname: req.alert.name };
        const { lookup, by } = catalog.route(labels);
        const route: Route = { team: lookup.owner.team, channel: lookup.owner.channels[0]!, basis: lookup.matched ? by : lookup.reason };
        results[i]!.route = route;
        // Once a day per distinct answer, not per evaluation: what the weekly list and the spot check read.
        const line = {
          org: req.org,
          alertId: req.alert.id,
          alert: redact(req.alert.name).text.slice(0, 200),
          labels: loggedLabels(group.labels),
          ...(lookup.matched && { service: lookup.service.name }),
          ...route,
        };
        const key = JSON.stringify(line);
        if (seen.has(key)) continue;
        if (seen.size >= MAX_SEEN) seen.clear();
        seen.add(key);
        log.info({ ...line, id: results[i]!.id }, "admission route");
      } catch (err) {
        failed = err;
      }
    }
    if (failed) log.warn({ org: req.org, alertId: req.alert.id, err: (failed as Error)?.message ?? String(failed) }, "admission route failed; left out");
  };
}
