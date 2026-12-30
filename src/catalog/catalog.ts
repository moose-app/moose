import { parse } from "yaml";
import type { z } from "zod";
import {
  compareRank,
  labelsOverlap,
  labelsRank,
  matchesGlob,
  matchesLabels,
  matchesPath,
  pathRank,
  pathSegments,
  pathsIntersect,
  type Matchers,
  type Rank,
} from "./match.js";
import { catalogFileSchema, type Ownership, type Service } from "./schema.js";

/** One file of a catalog, by the name errors use for it. */
export interface CatalogFile {
  name: string;
  text: string;
}

/** Everything wrong with a catalog, one line each. */
export class CatalogError extends Error {
  constructor(readonly issues: string[]) {
    super(`invalid service catalog:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "CatalogError";
  }
}

/**
 * The answer to a lookup. `owner` is always there: the service's own, or the catalog's default when nothing matched
 * (`not_found`) or equally specific rules of several services did (`conflict`; never a guess between them).
 */
export type Lookup =
  | { matched: true; service: Service; owner: Ownership }
  | { matched: false; reason: "not_found"; owner: Ownership }
  | { matched: false; reason: "conflict"; candidates: string[]; owner: Ownership };

interface Rule<T> {
  service: Service;
  /** The file it is in, for messages. */
  file: string;
  rank: Rank;
  on: T;
}

/** Conflicts are judged pair by pair. */
const UNSETTLED = "change one of the two patterns; a more specific third rule does not settle it";

/** A validated catalog. Lookups are pure: the same question gets the same answer, whatever the order of the files. */
export class Catalog {
  private constructor(
    /** Who answers for everything the catalog does not cover. */
    readonly fallback: Ownership,
    private readonly services: ReadonlyMap<string, Service>,
    private readonly alerts: readonly Rule<Matchers>[],
    private readonly runtimes: readonly Rule<Matchers>[],
    /** By project, lowercase. */
    private readonly repos: ReadonlyMap<string, readonly Rule<string>[]>,
    /** Overlaps that only some alerts would hit: worth a look, and a `conflict` at lookup if one does. */
    readonly warnings: readonly string[],
  ) {}

  /** Parse, validate and index the files; throws a CatalogError with every problem found. */
  static from(files: readonly CatalogFile[]): Catalog {
    const issues: string[] = [];
    const parsed: { file: string; data: z.infer<typeof catalogFileSchema> }[] = [];
    for (const { name, text } of files) {
      let raw: unknown;
      try {
        raw = parse(text) ?? {};
      } catch (err) {
        issues.push(`${name}: not valid YAML: ${(err as Error).message.trim()}`);
        continue;
      }
      const r = catalogFileSchema.safeParse(raw);
      if (r.success) parsed.push({ file: name, data: r.data });
      else issues.push(...r.error.issues.map((i) => `${name}: ${where(i.path, raw)}${i.message}`));
    }
    // Names and conflicts are judged on the whole catalog, so only once every file is readable.
    if (issues.length) throw new CatalogError(issues);

    const defaults = parsed.filter((p) => p.data.default);
    if (defaults.length !== 1) {
      issues.push(defaults.length ? `default is set in more than one file: ${defaults.map((d) => d.file).join(", ")}` : "no file sets default: it answers for everything the catalog does not cover");
    }
    const services = new Map<string, Service>();
    const fileOf = new Map<string, string>();
    const alerts: Rule<Matchers>[] = [];
    const runtimes: Rule<Matchers>[] = [];
    const repos = new Map<string, Rule<string>[]>();
    for (const { file, data } of parsed) {
      for (const service of data.services) {
        if (services.has(service.name)) {
          issues.push(`service "${service.name}" is defined twice: ${fileOf.get(service.name)} and ${file}`);
          continue;
        }
        services.set(service.name, service);
        fileOf.set(service.name, file);
        for (const { match } of service.alerts) alerts.push({ service, file, rank: labelsRank(match), on: match });
        for (const { cluster, namespaces } of service.runtime) {
          for (const namespace of namespaces) runtimes.push({ service, file, rank: labelsRank({ cluster, namespace }), on: { cluster, namespace } });
        }
        for (const { project, paths } of service.repos) {
          const key = project.toLowerCase();
          const rules = repos.get(key) ?? [];
          rules.push(...paths.map((p) => ({ service, file, rank: pathRank(p), on: p })));
          repos.set(key, rules);
        }
      }
    }

    const warnings: string[] = [];
    for (const [a, b] of ties(alerts)) {
      const overlap = labelsOverlap(a.on, b.on);
      if (overlap === "always") issues.push(`${pair(a, b)}: alert selectors ${labels(a.on)} and ${labels(b.on)} are equally specific and can match the same alert; ${UNSETTLED}`);
      if (overlap === "maybe") warnings.push(`${pair(a, b)}: alert selectors ${labels(a.on)} and ${labels(b.on)} are equally specific; an alert with all these labels goes to the default owner`);
    }
    for (const [a, b] of ties(runtimes)) {
      if (labelsOverlap(a.on, b.on) === "always") issues.push(`${pair(a, b)}: ${labels(a.on)} and ${labels(b.on)} are equally specific and can match the same namespace; ${UNSETTLED}`);
    }
    for (const [project, rules] of repos) {
      for (const [a, b] of ties(rules)) {
        if (pathsIntersect(a.on, b.on)) issues.push(`${pair(a, b)}: paths "${a.on}" and "${b.on}" of ${project} are equally specific and can match the same file; ${UNSETTLED}`);
      }
    }
    if (issues.length) throw new CatalogError(issues);
    return new Catalog(defaults[0]!.data.default!, services, alerts, runtimes, repos, warnings);
  }

  get size(): number {
    return this.services.size;
  }

  names(): string[] {
    return [...this.services.keys()];
  }

  has(name: string): boolean {
    return this.services.has(name.trim().toLowerCase());
  }

  byService(name: string): Lookup {
    const service = this.services.get(name.trim().toLowerCase());
    return service ? found(service) : this.missing();
  }

  /** The service whose alert selector fits an alert's labels best. */
  byAlert(alert: Readonly<Record<string, string>>): Lookup {
    return this.best(this.alerts.filter((r) => matchesLabels(r.on, alert)));
  }

  /** The service a path of a repository belongs to; without a path, the one that has the whole repository. */
  byRepo(project: string, path = ""): Lookup {
    const segments = pathSegments(path);
    const rules = this.repos.get(project.trim().toLowerCase()) ?? [];
    return this.best(segments ? rules.filter((r) => matchesPath(r.on, segments)) : []);
  }

  /**
   * The service a namespace belongs to. Without a cluster, the best rules of each cluster pattern must all name the same
   * service: ranking rules of different clusters against each other would be a guess.
   */
  byRuntime(cluster: string | undefined, namespace: string): Lookup {
    if (cluster !== undefined) return this.best(this.runtimes.filter((r) => matchesLabels(r.on, { cluster, namespace })));
    const byCluster = new Map<string, Rule<Matchers>[]>();
    for (const r of this.runtimes) {
      if (!matchesGlob(r.on.namespace!, namespace)) continue;
      const rules = byCluster.get(r.on.cluster!) ?? [];
      rules.push(r);
      byCluster.set(r.on.cluster!, rules);
    }
    return this.answer([...byCluster.values()].flatMap(mostSpecific));
  }

  /** The cluster patterns that run `namespace`: those of the service called `name`, when it has any, else everyone's. */
  runtimeClusters(namespace: string, name: string): string[] {
    const all = this.runtimes.filter((r) => matchesGlob(r.on.namespace!, namespace));
    const own = all.filter((r) => r.service.name === name);
    return [...new Set((own.length ? own : all).map((r) => r.on.cluster!))];
  }

  private missing(): Lookup {
    return { matched: false, reason: "not_found", owner: this.fallback };
  }

  private best(rules: readonly Rule<unknown>[]): Lookup {
    return this.answer(mostSpecific(rules));
  }

  private answer(top: readonly Rule<unknown>[]): Lookup {
    const names = [...new Set(top.map((r) => r.service.name))].sort();
    if (names.length > 1) return { matched: false, reason: "conflict", candidates: names, owner: this.fallback };
    return top.length ? found(top[0]!.service) : this.missing();
  }
}

/** The rules of the highest rank. */
function mostSpecific<T>(rules: readonly Rule<T>[]): Rule<T>[] {
  let top: Rule<T>[] = [];
  for (const r of rules) {
    const d = top.length ? compareRank(r.rank, top[0]!.rank) : 1;
    if (d > 0) top = [r];
    else if (d === 0) top.push(r);
  }
  return top;
}

const found = (service: Service): Lookup => ({ matched: true, service, owner: service });

/** The pairs of equally specific rules of different services. */
function* ties<T>(rules: readonly Rule<T>[]): Generator<[Rule<T>, Rule<T>]> {
  for (let i = 0; i < rules.length; i++) {
    for (let j = i + 1; j < rules.length; j++) {
      const a = rules[i]!;
      const b = rules[j]!;
      if (a.service !== b.service && compareRank(a.rank, b.rank) === 0) yield [a, b];
    }
  }
}

const pair = (a: Rule<unknown>, b: Rule<unknown>): string => `services "${a.service.name}" (${a.file}) and "${b.service.name}" (${b.file})`;

const labels = (m: Matchers): string => `{${Object.entries(m).map(([k, v]) => `${k}="${v}"`).join(", ")}}`;

/** An issue's path as people write it, a service by its name when it has one: `services[payment-api].repos[0].project: `. */
function where(path: readonly PropertyKey[], raw: unknown): string {
  let at = raw;
  let out = "";
  for (const key of path) {
    at = (at as Record<PropertyKey, unknown> | undefined)?.[key];
    const name = out === "services" ? (at as { name?: unknown } | null | undefined)?.name : undefined;
    out += typeof key === "number" ? `[${typeof name === "string" ? name : key}]` : `${out && "."}${String(key)}`;
  }
  return out && `${out}: `;
}
