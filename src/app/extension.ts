import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { z } from "zod";
import type { ArtifactStore } from "../artifacts/types.js";
import type { Transactor } from "../db/tx.js";
import type { Route } from "../entries/http.js";
import type { Arrival, PeerSource, PeerThread } from "../peers/contract.js";
import type { Json, Tx } from "../store/index.js";

// What an extension is and gets (docs/design/026-extensions.md).

/** A feature added to the bot without editing it. Runs in the bot's process, as trusted as the bot's own code. */
export interface Extension<C = unknown> {
  /** `^[a-z][a-z0-9-]{0,31}$`, unique: names the config section, routes and environment variables. */
  readonly name: string;
  /** Checks `extensions.<name>` of the config file; without the section it gets undefined. No schema: no section allowed. */
  readonly configSchema?: z.ZodType<C>;
  /**
   * Builds the extension; opens nothing it cannot close in `stop`. Throwing fails the start of the bot, and `stop` is
   * then not called for this extension: close what is open before throwing.
   */
  setup(ctx: ExtensionContext<C>): ExtensionParts | Promise<ExtensionParts>;
}

/** What an extension is meant to use. It keeps the bot's other secrets out of its way; it is not a sandbox. */
export interface ExtensionContext<C = unknown> {
  readonly config: C;
  readonly log: Logger;
  /** `env("API_TOKEN")` of extension `my-ext` reads EXT_MY_EXT_API_TOKEN; undefined when unset or empty. */
  env(suffix: string): string | undefined;
  /** Absent without `database`. Throws DatabaseUnavailable while the database cannot serve, which may be at startup. */
  readonly db?: Transactor;
  /** Absent without `database`. */
  readonly audit?: AuditFeed;
  readonly bot: BotInfo;
  /** The bot's Redis client, whose keys all start with `<bot>:`; absent without `redis`. Commands fail at once while it is down. */
  readonly redis?: Redis;
  /** Absent without `artifacts.s3`. */
  readonly files?: ArtifactStore;
  /** Whether `key` is already a credential of the bot's own: a caller's key or a signing key. One key names one caller. */
  keyInUse(key: string): boolean;
  /** Absent without `database`. */
  readonly sessions?: SessionWaker;
}

export interface BotInfo {
  readonly name: string;
  /** This Pod, for locks and leases. */
  readonly pod: string;
  /** How long a request on the relay port may be held (`peerRelay.pullWaitSec`). */
  readonly pullWaitSec: number;
  /** `telemetry.captureContent`: whether spans may carry questions and answers. */
  readonly captureContent: boolean;
  /** `iss` of the tokens that name an asking user to MCP servers, when any server gets them: no other token may use it. */
  readonly requesterIssuer?: string;
}

/** Wakes a conversation when what it waited for has ended. */
export interface SessionWaker {
  /**
   * Stores the wake in `tx`: it happens if and only if what else `tx` writes does. The extension's `onWake` then gets
   * it, on any Pod. A `key` used before changes nothing.
   */
  wake(tx: Tx, e: { key: string; thread: PeerThread; data: Json }): Promise<{ duplicate: boolean }>;
}

export interface Wake {
  readonly key: string;
  readonly thread: PeerThread;
  readonly data: Json;
  /** Aborted when this Pod stops or loses the wake to another, which runs it again. */
  readonly signal: AbortSignal;
}

/** Another agent's answer: Moose runs again with it and posts what it makes of both, or `post` when it cannot. */
export type AgentAnswer = Omit<Arrival, "thread">;

export interface ExtensionParts {
  /**
   * On the API port, by path prefix: whole paths below the extension's own, `/ext/<name>/hook`. Each handler
   * authenticates its callers. While the bot stops, new requests get 503.
   */
  readonly routes?: Record<string, Route>;
  /**
   * On the relay port (`peerRelay.port`), which components outside the cluster dial out to and which opens for these: by
   * prefix `/<word>/v<n>/`, none of the bot's own. Each handler authenticates its callers and bounds what it reads.
   * While the bot stops they are still served, until the port closes: `stop` is where an extension ends taking new work.
   */
  readonly relayRoutes?: Record<string, Route>;
  /** Other teams' agents that this extension reaches: tools for runs, and routes (docs/design/031). */
  readonly peers?: PeerSource;
  /**
   * Takes a wake (`ctx.sessions`), those of one thread one after another. A text it returns is posted in the thread,
   * once; with an agent's answer Moose goes on with the request in the thread; undefined does nothing. Throwing has it
   * tried again, and in the end given up and logged.
   */
  onWake?(wake: Wake): Promise<string | AgentAnswer | undefined>;
  /** Prometheus lines for GET /metrics, which needs no key: no secrets or personal data. */
  readonly metrics?: () => string[];
  /**
   * Called after every `setup`, one extension after another, before the bot listens or takes work: it cannot wait for a
   * request to a route, and should return soon; long work goes on in the background. Throwing fails the start.
   */
  start?(): void | Promise<void>;
  /**
   * Called when the bot stops, in reverse order, with the database still open. Each has 5 s to end, and all of them
   * 10 s together: with more than one, the share may be shorter. Also without `start` having been called, when the
   * bot's start failed before it.
   */
  stop?(): void | Promise<void>;
}

/** The append-only audit log, for copying it elsewhere. */
export interface AuditFeed {
  /**
   * Entries after `afterSeq` ("0" for all), oldest first. Never skips one: an entry still being written holds back
   * later ones, so fewer than `limit`, or none, does not mean that there are no more: ask again later.
   */
  read(o: { afterSeq: string; limit: number }): Promise<AuditFeedEntry[]>;
}

export interface AuditFeedEntry {
  /** A bigint as a decimal string. */
  readonly seq: string;
  /** ISO 8601, UTC. */
  readonly at: string;
  readonly actionId: string;
  readonly event: string;
  readonly actor: string;
  readonly requester: string;
  readonly approver: string | null;
  readonly selfApproved: boolean | null;
  readonly type: string;
  readonly cluster: string;
  readonly service: string | null;
  readonly namespace: string;
  readonly name: string;
  readonly paramsHash: string;
  readonly evidence: unknown;
  readonly detail: string | null;
}
