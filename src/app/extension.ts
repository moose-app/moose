import type { Logger } from "pino";
import type { z } from "zod";
import type { Transactor } from "../db/tx.js";
import type { Route } from "../entries/http.js";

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
}

export interface ExtensionParts {
  /**
   * On the API port, by path prefix: whole paths below the extension's own, `/ext/<name>/hook`. Each handler
   * authenticates its callers. While the bot stops, new requests get 503.
   */
  readonly routes?: Record<string, Route>;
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
