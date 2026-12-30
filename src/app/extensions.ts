import { createPrivateKey } from "node:crypto";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { z } from "zod";
import type { ArtifactStore } from "../artifacts/types.js";
import type { Secrets } from "../config/index.js";
import type { Transactor } from "../db/tx.js";
import type { Route } from "../entries/http.js";
import type { PeerConsult, PeerRoute } from "../peers/contract.js";
import type { Inbox } from "../store/inbox.js";
import { createAuditFeed } from "./audit-feed.js";
import type { BotInfo, Extension, ExtensionParts } from "./extension.js";
import { createWaker } from "./wake.js";

// What the bot does with its extensions (docs/design/026-extensions.md): checks them before anything is opened, sets
// them up, starts and stops them.

const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const ENV_SUFFIX = /^[A-Z][A-Z0-9_]*$/;
/** What the bot itself plugs in the way of an extension (`builtIn`). */
const BUILT_IN_NAMES = new Set(["relay", "a2a"]);
/** On the relay port: a word and a version, as the bot's own there. */
const RELAY_PREFIX = /^\/([a-z][a-z0-9-]*)\/v[0-9]+\/$/;
/** The bot's own words on the relay port, in any version and whether or not this deployment uses them. */
const RELAY_RESERVED = new Set(["runners", "clusters", "executors", "connectors", "ext"]);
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
    if (BUILT_IN_NAMES.has(name)) throw new Error(`extension name "${name}" is taken by a part of the bot`);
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

/** A part of the bot that is plugged in as an extension is: no section below `extensions`, no context. */
export const builtIn = (name: "relay" | "a2a", parts: ExtensionParts): CheckedExtension => ({ extension: { name, setup: () => parts }, config: undefined });

/** What identifies a credential: a private key by its bytes, however its PEM is wrapped. */
function credentialId(key: string): string {
  if (!key.includes("PRIVATE KEY")) return key;
  try {
    return createPrivateKey(key).export({ type: "pkcs8", format: "der" }).toString("base64");
  } catch {
    return key;
  }
}

/** Every key a caller of the bot presents, and every key it signs with. */
function credentials(s: Secrets): Set<string> {
  const lists = [s.peerKeys, s.clusterKeys, s.executorKeys, s.connectorKeys, s.tasksApiKeys].flatMap((m) => Object.values(m ?? {}).flat());
  const all = [
    s.o2AgentKey,
    s.admissionKey,
    ...Object.values(s.jobKeys ?? {}),
    ...lists,
    ...Object.values(s.runners ?? {}).flatMap((r) => r.keys),
    ...[s.peerSigning, s.requesterSigning].flatMap((k) => [k?.key, k?.nextKey]),
  ];
  return new Set(all.filter((k): k is string => !!k).map(credentialId));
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
  bot: BotInfo;
  secrets: Secrets;
  db?: Transactor;
  /** With `db`. */
  inbox?: Pick<Inbox, "add">;
  redis?: Redis;
  files?: ArtifactStore;
  env?: NodeJS.ProcessEnv;
  stopTimeoutMs?: number;
}

/** The app's extensions, from setup to stop. */
export class Extensions {
  /** All extensions' routes, once set up; the prefixes are the extensions' own. */
  readonly routes: Record<string, Route> = {};
  /** Likewise, on the relay port. */
  readonly relayRoutes: Record<string, Route> = {};
  /** The ways to reach other teams' agents, and those of the agents that are routes. */
  readonly consults: PeerConsult[] = [];
  readonly peerRoutes: PeerRoute[] = [];
  readonly wakes: { name: string; onWake: NonNullable<ExtensionParts["onWake"]> }[] = [];
  private keys: Set<string>;
  /** Keys an extension has asked about, and which. */
  private claimed = new Map<string, string>();
  private live: { name: string; log: Logger; parts: ExtensionParts; metricsFailed?: boolean }[] = [];
  /** The setup or start under way: `stop` waits for it before it stops that extension. */
  private busy: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(
    private checked: readonly CheckedExtension[],
    private o: ExtensionsOptions,
  ) {
    this.keys = credentials(o.secrets);
  }

  /** In order. One that throws fails the start (not once `stop` was called); `stop` then stops those before it. */
  async setup(): Promise<void> {
    for (const { extension, config } of this.checked) {
      if (this.stopped) return;
      const { name } = extension;
      const log = this.o.log.child({ extension: name });
      await this.step(name, "setup", async () => {
        const { bot, redis, files } = this.o;
        const parts = await extension.setup({
          config,
          log,
          env: this.env(name),
          bot,
          keyInUse: (key) => this.keyInUse(name, key),
          ...(redis && { redis }),
          ...(files && { files }),
          ...this.database(name),
        });
        // Before the routes are checked: what it opened is to be closed even if they are refused.
        this.live.push({ name, log, parts });
        for (const [prefix, route] of Object.entries(parts.routes ?? {})) this.routes[this.checkedPrefix(name, prefix)] = async (req, res) => route(req, res);
        for (const [prefix, route] of Object.entries(parts.relayRoutes ?? {})) this.relayRoutes[this.checkedRelayPrefix(prefix)] = async (req, res) => route(req, res);
        if (parts.peers) {
          this.consults.push(parts.peers.consult);
          this.peerRoutes.push(...(parts.peers.routes ?? []));
        }
        if (parts.onWake) {
          if (!this.o.db) throw new Error("onWake needs database: wakes are kept in PostgreSQL");
          this.wakes.push({ name, onWake: (wake) => parts.onWake!(wake) });
        }
      });
    }
  }

  /** In order, after every setup and before the bot listens. */
  async start(): Promise<void> {
    for (const { name, log, parts } of this.live) {
      if (this.stopped) return;
      await this.step(name, "start", async () => parts.start?.());
    }
    const names = this.live.map((e) => e.name).filter((n) => !BUILT_IN_NAMES.has(n));
    if (names.length && !this.stopped) this.o.log.info({ extensions: names }, "extensions started");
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

  private checkedRelayPrefix(prefix: string): string {
    const word = RELAY_PREFIX.exec(prefix)?.[1];
    if (!word) throw new Error(`relay route ${JSON.stringify(prefix)} is refused: it must look like /word/v1/`);
    if (RELAY_RESERVED.has(word)) throw new Error(`relay route ${JSON.stringify(prefix)} is refused: /${word}/ is the bot's`);
    if (Object.hasOwn(this.relayRoutes, prefix)) throw new Error(`relay route ${JSON.stringify(prefix)} is there already`);
    return prefix;
  }

  /** Remembers who asked: a key that two extensions use names no caller either. */
  private keyInUse(name: string, key: string): boolean {
    const id = credentialId(key);
    if (this.keys.has(id)) return true;
    const owner = this.claimed.get(id) ?? name;
    this.claimed.set(id, owner);
    return owner !== name;
  }

  /** Only what extensions are meant to use: not the pool, whose options hold the URL with its password. */
  private database(name: string) {
    const { db, inbox } = this.o;
    if (!db) return {};
    const transactor: Transactor = { transaction: (fn) => db.transaction(fn) };
    return { db: transactor, audit: createAuditFeed(transactor), ...(inbox && { sessions: createWaker({ extension: name, inbox }) }) };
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
