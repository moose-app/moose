// The catalog's part of GET /metrics; every label value is from a fixed set.

// route: admission's answer for a group, after alert selectors and runtime.
const BY = ["service", "alert", "repo", "runtime", "route"] as const;
export type LookupBy = (typeof BY)[number];
const OUTCOMES = ["matched", "not_found", "conflict"] as const;
export type LookupOutcome = (typeof OUTCOMES)[number];

export class CatalogMetrics {
  services = 0;
  private lookups = new Map<string, number>(BY.flatMap((by) => OUTCOMES.map((o): [string, number] => [`by="${by}",outcome="${o}"`, 0])));
  private reloads = { ok: 0, failed: 0 };
  /** The files hold a version that was refused, so the one in use is older. */
  private stale = false;

  /** `loadFailed`: the process runs without the catalog it was configured with. */
  constructor(private readonly loadFailed = false) {}

  lookup(by: LookupBy, outcome: LookupOutcome): void {
    const k = `by="${by}",outcome="${outcome}"`;
    this.lookups.set(k, this.lookups.get(k)! + 1);
  }

  reloaded(ok: boolean): void {
    this.reloads[ok ? "ok" : "failed"]++;
    this.stale = !ok;
  }

  render(): string[] {
    return [
      "# HELP neotags_catalog_services Services in the catalog in use.",
      "# TYPE neotags_catalog_services gauge",
      `neotags_catalog_services ${this.services}`,
      "# HELP neotags_catalog_lookups_total Service catalog lookups, by what was asked and outcome; all but matched got the default owner.",
      "# TYPE neotags_catalog_lookups_total counter",
      ...[...this.lookups].map(([k, n]) => `neotags_catalog_lookups_total{${k}} ${n}`),
      "# HELP neotags_catalog_reloads_total Changed versions of the catalog files, by result.",
      "# TYPE neotags_catalog_reloads_total counter",
      ...Object.entries(this.reloads).map(([r, n]) => `neotags_catalog_reloads_total{result="${r}"} ${n}`),
      "# HELP neotags_catalog_stale 1 while the catalog files hold a version that was refused.",
      "# TYPE neotags_catalog_stale gauge",
      `neotags_catalog_stale ${this.stale ? 1 : 0}`,
      "# HELP neotags_catalog_load_failed 1 while the process runs without its catalog; only a restart loads it.",
      "# TYPE neotags_catalog_load_failed gauge",
      `neotags_catalog_load_failed ${this.loadFailed ? 1 : 0}`,
    ];
  }
}
