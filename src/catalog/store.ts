import { createHash } from "node:crypto";
import type { Logger } from "pino";
import type { Config } from "../config/index.js";
import { redact } from "../integrations/redact.js";
import { Catalog, type CatalogFile, type Lookup } from "./catalog.js";
import { readCatalogFiles } from "./files.js";
import type { Ownership } from "./schema.js";
import { CatalogMetrics, type LookupBy } from "./metrics.js";

/** The labels of an alert that say what the catalog is missing; the others stay out of the log. */
const LOGGED_LABELS = ["alertname", "service", "cluster", "namespace"];
const MAX_LOGGED = 200;

// Redacted first: a secret cut in half no longer matches its pattern.
const logged = (v: string): string => redact(v).text.slice(0, MAX_LOGGED);

/** An alert's labels as far as a log may show them. */
export const loggedLabels = (labels: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(LOGGED_LABELS.filter((l) => Object.hasOwn(labels, l)).map((l) => [l, logged(labels[l]!)]));

const digest = (files: readonly CatalogFile[]): string => createHash("sha256").update(JSON.stringify(files)).digest("hex");

/**
 * The running catalog: loaded at startup (a bad one throws), checked for changes since, and asked through here so that
 * every gap is counted and logged. A new version that is not valid is refused and the last good one keeps answering.
 */
export class CatalogStore {
  readonly metrics = new CatalogMetrics();
  private catalog: Catalog;
  /** The version in use, and the last one tried: a bad version is reported once, not on every check. */
  private loaded: string;
  private tried: string;
  private timer?: NodeJS.Timeout;

  constructor(private readonly d: { path: string; log: Pick<Logger, "info" | "warn" | "error">; read?: (path: string) => CatalogFile[] }) {
    const files = this.read();
    this.catalog = Catalog.from(files);
    this.loaded = this.tried = digest(files);
    this.report("service catalog loaded");
  }

  /** Check for a change every `sec` seconds; the timer never keeps the process alive. */
  watch(sec: number): this {
    this.timer ??= setInterval(() => this.reload(), sec * 1000).unref();
    return this;
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Read the files again and take a changed, valid version; otherwise keep the one in use. */
  reload(): void {
    let version: string | undefined;
    try {
      const files = this.read();
      version = digest(files);
      if (version === this.tried) return;
      // Back to the version in use, after a bad one or an unreadable mount.
      if (version !== this.loaded) {
        this.catalog = Catalog.from(files);
        this.loaded = version;
      }
      this.tried = version;
      this.metrics.reloaded(true);
      this.report("service catalog reloaded");
    } catch (err) {
      const failed = version ?? `unreadable: ${(err as Error).message}`;
      if (failed === this.tried) return;
      this.tried = failed;
      this.metrics.reloaded(false);
      this.d.log.error({ err, services: this.catalog.size }, "service catalog not reloaded; the last good version stays in use");
    }
  }

  /** The catalog's default owner. */
  get fallback(): Ownership {
    return this.catalog.fallback;
  }

  names(): string[] {
    return this.catalog.names();
  }

  has(name: string): boolean {
    return this.catalog.has(name);
  }

  byService(name: string): Lookup {
    return this.count("service", this.catalog.byService(name), () => ({ service: logged(name) }));
  }

  byAlert(labels: Readonly<Record<string, string>>): Lookup {
    return this.count("alert", this.catalog.byAlert(labels), () => loggedLabels(labels));
  }

  /**
   * The owner of an alert: by its selectors, else by its `cluster` and `namespace`. Admission asks at every evaluation,
   * so this only counts; the caller logs.
   */
  route(labels: Readonly<Record<string, string>>): { lookup: Lookup; by: "alert" | "runtime" } {
    let lookup = this.catalog.byAlert(labels);
    let by: "alert" | "runtime" = "alert";
    // Not after a conflict: the runtime would settle by guess what the selectors leave open.
    if (!lookup.matched && lookup.reason === "not_found" && labels.namespace) {
      lookup = this.catalog.byRuntime(labels.cluster || undefined, labels.namespace);
      by = "runtime";
    }
    this.metrics.lookup("route", lookup.matched ? "matched" : lookup.reason);
    return { lookup, by };
  }

  byRepo(project: string, path?: string): Lookup {
    return this.count("repo", this.catalog.byRepo(project, path), () => ({ project: logged(project), ...(path && { path: logged(path) }) }));
  }

  byRuntime(cluster: string | undefined, namespace: string): Lookup {
    return this.count("runtime", this.catalog.byRuntime(cluster, namespace), () => ({ ...(cluster !== undefined && { cluster: logged(cluster) }), namespace: logged(namespace) }));
  }

  runtimeClusters(namespace: string, name: string): string[] {
    return this.catalog.runtimeClusters(namespace, name);
  }

  /** A question that names no listed service: a gap too. The question itself stays out of the log. */
  unnamed(): Ownership {
    return this.count("service", { matched: false, reason: "not_found", owner: this.fallback }, () => ({})).owner;
  }

  private read(): CatalogFile[] {
    return (this.d.read ?? readCatalogFiles)(this.d.path);
  }

  private report(msg: string): void {
    this.metrics.services = this.catalog.size;
    this.d.log.info({ services: this.catalog.size }, msg);
    const { warnings } = this.catalog;
    // The check command lists them; here only that there are some.
    if (warnings.length) this.d.log.warn({ overlaps: warnings.length, first: warnings[0] }, "service catalog: alert selectors that may conflict");
  }

  private count(by: LookupBy, r: Lookup, asked: () => Record<string, string>): Lookup {
    this.metrics.lookup(by, r.matched ? "matched" : r.reason);
    if (!r.matched) {
      this.d.log.warn({ by, reason: r.reason, asked: asked(), ...(r.reason === "conflict" && { candidates: r.candidates }) }, "service catalog gap: answered with the default owner");
    }
    return r;
  }
}

/**
 * The configured catalog, watched for changes; undefined without `catalog.path`. Throws when it is not valid, unless
 * `optional`: then it is logged and the process runs without a catalog until restarted.
 */
export function createCatalog(cfg: Config["catalog"], log: Logger, optional = false): CatalogStore | undefined {
  if (!cfg.path) return undefined;
  try {
    return new CatalogStore({ path: cfg.path, log }).watch(cfg.reloadSec);
  } catch (err) {
    if (!optional) throw err;
    log.error({ err }, "service catalog not loaded; running without it until restarted");
    return undefined;
  }
}
