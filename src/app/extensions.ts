import type { Logger } from "pino";
import type { z } from "zod";
import type { Transactor } from "../db/tx.js";
import type { Route } from "../entries/http.js";
import { createAuditFeed } from "./audit-feed.js";
import type { Extension, ExtensionParts } from "./extension.js";

// What the bot does with its extensions (docs/design/026-extensions.md): checks them before anything is opened, sets
// them up, starts and stops them.

const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const ENV_SUFFIX = /^[A-Z][A-Z0-9_]*$/;
/** Below an extension's own prefix: plain segments, so that no proxy in front reads the path as another one. */
const SUB_PATH = /^(?:[A-Za-z0-9_~-][A-Za-z0-9._~-]*(?:\/|$))*$/;
/**
 * For each extension's `stop`: they stop one after another. All of them together, a `setup` or `start` waited for
 * included, get twice this, which fits in a failed start's release and the grace period.
 */
const STOP_TIMEOUT_MS = 5_000;

export interface CheckedExtension {
  extension: Extension;
  config: unknown;
}

/** What is wrong, without the value: zod's messages can be the schema's own, and quote it. */
function describe(name: string, issue: z.core.$ZodIssue): string {
  const path = ["extensions", name, ...issue.path.map(String)].join(".");
  const wants =
    issue.code === "invalid_type" ? ` (expected ${issue.expected})`
    : issue.code === "invalid_format" ? ` (expected ${issue.format})`
    : issue.code === "too_small" ? ` (minimum ${issue.minimum})`
    : issue.code === "too_big" ? ` (maximum ${issue.maximum})`
    : issue.code === "unrecognized_keys" ? ` (${issue.keys.join(", ")})`
    : "";
  return `${path}: ${issue.code}${wants}`;
}

/** Each extension with its checked section of the config file. Throws on the first thing that is wrong. */
export async function checkExtensions(extensions: readonly Extension[], sections: Readonly<Record<string, unknown>>): Promise<CheckedExtension[]> {
  const names = new Set<string>();
  for (const { name } of extensions) {
    if (typeof name !== "string" || !NAME.test(name)) throw new Error(`extension name ${JSON.stringify(name)} is not valid: it must match ${NAME.source}`);
    if (names.has(name)) throw new Error(`extension "${name}" is registered twice`);
    names.add(name);
  }
  for (const name of Object.keys(sections)) {
    if (!names.has(name)) throw new Error(`extensions.${name}: this build has no extension of that name`);
  }
  const checked: CheckedExtension[] = [];
  for (const extension of extensions) {
    const { name, configSchema } = extension;
    const section = Object.hasOwn(sections, name) ? sections[name] : undefined;
    if (!configSchema) {
      if (Object.hasOwn(sections, name)) throw new Error(`extensions.${name}: this extension takes no configuration`);
      checked.push({ extension, config: undefined });
      continue;
    }
    // The error of a schema that throws is not passed on: it may quote the value.
    const r = await configSchema.safeParseAsync(section).catch(() => {
      throw new Error(`extensions.${name}: its schema failed on this section`);
    });
    if (!r.success) throw new Error(`invalid configuration: ${r.error.issues.map((i) => describe(name, i)).join("; ")}`);
    checked.push({ extension, config: r.data });
  }
  return checked;
}

/** `settled` within `ms`: its outcome, or "timeout". */
export async function bounded<T>(settled: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((r) => (timer = setTimeout(r, ms, "timeout")));
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ExtensionsOptions {
  log: Logger;
  db?: Transactor;
  env?: NodeJS.ProcessEnv;
  stopTimeoutMs?: number;
}

/** The app's extensions, from setup to stop. */
export class Extensions {
  /** All extensions' routes, once set up; the prefixes are the extensions' own. */
  readonly routes: Record<string, Route> = {};
  private live: { name: string; log: Logger; parts: ExtensionParts; metricsFailed?: boolean }[] = [];
  /** The setup or start under way: `stop` waits for it before it stops that extension. */
  private busy: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(
    private checked: readonly CheckedExtension[],
    private o: ExtensionsOptions,
  ) {}

  /** In order. One that throws fails the start (not once `stop` was called); `stop` then stops those before it. */
  async setup(): Promise<void> {
    for (const { extension, config } of this.checked) {
      if (this.stopped) return;
      const { name } = extension;
      const log = this.o.log.child({ extension: name });
      await this.step(name, "setup", async () => {
        const parts = await extension.setup({ config, log, env: this.env(name), ...this.database() });
        // Before the routes are checked: what it opened is to be closed even if they are refused.
        this.live.push({ name, log, parts });
        for (const [prefix, route] of Object.entries(parts.routes ?? {})) this.routes[this.checkedPrefix(name, prefix)] = async (req, res) => route(req, res);
      });
    }
  }

  /** In order, after every setup and before the bot listens. */
  async start(): Promise<void> {
    for (const { name, log, parts } of this.live) {
      if (this.stopped) return;
      await this.step(name, "start", async () => parts.start?.());
    }
    if (this.live.length && !this.stopped) this.o.log.info({ extensions: this.live.map((e) => e.name) }, "extensions started");
  }

  /** In reverse order, each within its share of the time left. Never throws; false when one failed or did not end in time. */
  async stop(): Promise<boolean> {
    this.stopped = true;
    const ms = this.o.stopTimeoutMs ?? STOP_TIMEOUT_MS;
    const deadline = performance.now() + 2 * ms;
    // Its failure is the caller's of `setup` or `start`.
    await bounded(this.busy.catch(() => {}), ms);
    let ok = true;
    let left = this.live.length;
    for (const { log, parts } of this.live.toReversed()) {
      // An equal share of what is left, so that those that hang leave time for the rest.
      const share = Math.min(ms, Math.max(0, deadline - performance.now()) / left--);
      try {
        if ((await bounded((async () => parts.stop?.())(), share)) !== "timeout") continue;
        log.warn("extension did not stop in time");
      } catch (err) {
        log.error({ err }, "extension failed to stop");
      }
      ok = false;
    }
    return ok;
  }

  /** Prometheus lines for GET /metrics. One extension that fails is left out, and logged once until it works again. */
  render(): string[] {
    return this.live.flatMap((e) => {
      if (!e.parts.metrics) return [];
      try {
        const lines: unknown = e.parts.metrics();
        if (!Array.isArray(lines) || !lines.every((l) => typeof l === "string")) {
          // A promise that rejects with no handler would end the process.
          for (const l of Array.isArray(lines) ? lines : [lines]) void Promise.resolve(l).catch(() => {});
          throw new Error("metrics() did not return an array of strings");
        }
        e.metricsFailed = false;
        return lines as string[];
      } catch (err) {
        if (!e.metricsFailed) e.log.error({ err }, "extension metrics failed");
        e.metricsFailed = true;
        return [];
      }
    });
  }

  private async step(name: string, what: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await (this.busy = fn());
    } catch (err) {
      const failed = new Error(`extension "${name}" failed in ${what}`, { cause: err });
      // The bot is stopping anyway: failing now would end the process before its drains and the other `stop`s.
      if (!this.stopped) throw failed;
      this.o.log.error({ extension: name, err: failed }, `extension failed in ${what} while the bot stops`);
    }
  }

  private checkedPrefix(name: string, prefix: string): string {
    const own = `/ext/${name}/`;
    if (!prefix.startsWith(own) || !SUB_PATH.test(prefix.slice(own.length))) {
      throw new Error(`route ${JSON.stringify(prefix)} is refused: an extension's routes are plain paths below ${own}`);
    }
    return prefix;
  }

  /** Only what extensions are meant to use: not the pool, whose options hold the URL with its password. */
  private database() {
    const { db } = this.o;
    if (!db) return {};
    const transactor: Transactor = { transaction: (fn) => db.transaction(fn) };
    return { db: transactor, audit: createAuditFeed(transactor) };
  }

  private env(name: string): (suffix: string) => string | undefined {
    const upper = (s: string) => s.toUpperCase().replaceAll("-", "_");
    // EXT_A_B_KEY is `B_KEY` of extension `a` and `KEY` of `a-b`: with both there, it is the longer name's.
    const others = this.checked.map((c) => c.extension.name).filter((n) => n.startsWith(`${name}-`));
    return (suffix) => {
      if (!ENV_SUFFIX.test(suffix)) throw new Error(`env: ${JSON.stringify(suffix)} is not a suffix like API_TOKEN`);
      const key = `EXT_${upper(name)}_${suffix}`;
      const owner = others.find((n) => key.startsWith(`EXT_${upper(n)}_`));
      if (owner) throw new Error(`env: ${key} belongs to extension "${owner}"`);
      return (this.o.env ?? process.env)[key] || undefined;
    };
  }
}
