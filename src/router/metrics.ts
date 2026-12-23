// Router decision metrics of GET /metrics: the routing distribution, by route and mode (the shadow pick and the
// live pick that ran). Labels are fixed: a route name, or "none", and "live" or "shadow".

export type RouteDecisionMode = "live" | "shadow";

const decisions = new Map<string, number>();

const escapeLabel = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

/** Count one route decision: `shadow` for a route picked in shadow mode, `live` for the route that ran (or none). */
export function recordRouteDecision(route: string, mode: RouteDecisionMode): void {
  const k = `${route}\0${mode}`;
  decisions.set(k, (decisions.get(k) ?? 0) + 1);
}

export function renderRouteDecisionMetrics(): string[] {
  const keys = [...decisions.keys()].sort();
  return [
    "# HELP neotags_route_decisions_total Router decisions, by route and mode (shadow pick or live route).",
    "# TYPE neotags_route_decisions_total counter",
    ...keys.map((k) => {
      const [route, mode] = k.split("\0") as [string, RouteDecisionMode];
      return `neotags_route_decisions_total{route="${escapeLabel(route)}",mode="${mode}"} ${decisions.get(k)}`;
    }),
  ];
}
