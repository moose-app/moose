import { readFileSync } from "node:fs";
import type { Logger } from "pino";
import type { Config } from "../config/index.js";
import { ApiClient, reasonOf, type ApiConfig } from "./client.js";
import { ApiDocument, DocumentError } from "./document.js";
import { ApiRules, RulesError } from "./rules.js";

// The configured APIs, each with its document and rules (docs/design/024-api-operations.md §4 and §6). An API is on only
// while both are known and agree. The document belongs to somebody else and changes without notice, so it is fetched
// again every hour: an unreachable one keeps the last good version, one that no longer fits the rules turns the API off.

const REFRESH_MS = 60 * 60_000;
const RETRY_MS = 60_000;

export interface LoadedApi {
  name: string;
  cfg: ApiConfig;
  doc: ApiDocument;
  rules: ApiRules;
  client: ApiClient;
}

interface Entry {
  cfg: ApiConfig;
  loaded?: LoadedApi | undefined;
  /** Why it is off. */
  down?: string | undefined;
  timer?: NodeJS.Timeout | undefined;
}

export const lockPath = (rules: string): string => `${rules}.lock.json`;

export interface ApiStoreOptions {
  apis: Config["apis"];
  log: Pick<Logger, "info" | "warn" | "error">;
  env?: NodeJS.ProcessEnv;
  read?: (path: string) => string;
  fetch?: typeof fetch;
  refreshMs?: number;
  retryMs?: number;
}

export class ApiStore {
  private readonly entries: Map<string, Entry>;
  private stopped = false;

  constructor(private readonly o: ApiStoreOptions) {
    this.entries = new Map(Object.entries(o.apis).map(([name, cfg]) => [name, { cfg, down: "it is still starting" }]));
  }

  /** Loads every API; one that fails is off and tried again. Never throws: the bot answers without it. */
  async start(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((name) => this.refresh(name)));
  }

  stop(): void {
    this.stopped = true;
    for (const e of this.entries.values()) clearTimeout(e.timer);
  }

  /** The API, or why it cannot be used now. */
  get(name: string): LoadedApi | { down: string } {
    const e = this.entries.get(name);
    return e?.loaded ?? { down: e?.down ?? "it is not configured" };
  }

  async refresh(name: string): Promise<void> {
    const e = this.entries.get(name)!;
    clearTimeout(e.timer);
    const ok = await this.load(name, e);
    if (this.stopped) return;
    e.timer = setTimeout(() => void this.refresh(name), ok ? (this.o.refreshMs ?? REFRESH_MS) : (this.o.retryMs ?? RETRY_MS)).unref();
  }

  private async load(name: string, e: Entry): Promise<boolean> {
    let client: ApiClient;
    let doc: ApiDocument;
    try {
      client = new ApiClient(e.cfg, this.o.env ?? process.env, this.o.fetch);
      doc = ApiDocument.parse(await client.document(), { readHint: e.cfg.readHint });
    } catch (err) {
      const why = err instanceof DocumentError ? err.message : reasonOf(err);
      if (e.loaded) this.o.log.warn({ api: name, reason: why }, "api document not refreshed; the last good one stays in use");
      else this.off(name, e, "its document could not be read", why);
      return false;
    }
    try {
      const read = this.o.read ?? ((path: string) => readFileSync(path, "utf8"));
      const rules = ApiRules.load(read(e.cfg.rules), doc, read(lockPath(e.cfg.rules)));
      const first = !e.loaded;
      e.loaded = { name, cfg: e.cfg, doc, rules, client };
      e.down = undefined;
      if (first) this.o.log.info({ api: name, host: client.host, operations: doc.operations.length, reads: doc.operations.filter((op) => op.read).length }, "api ready");
      return true;
    } catch (err) {
      // Off, also when an earlier document fit: the API has changed under the rules, and nobody has looked at it.
      e.loaded = undefined;
      this.off(name, e, "its rules need a review", err instanceof RulesError ? err.problems.slice(0, 20) : reasonOf(err));
      return false;
    }
  }

  /** `why` goes to the log alone: it names operations and paths of the deployment. */
  private off(name: string, e: Entry, down: string, why: unknown): void {
    e.down = down;
    this.o.log.error({ api: name, problems: why }, `api is off: ${down}`);
  }
}
