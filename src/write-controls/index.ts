import type { Logger } from "pino";
import { RESTART } from "../action-executor/protocol.js";
import type { CatalogStore } from "../catalog/store.js";
import type { Config } from "../config/index.js";
import type { Transactor } from "../store/index.js";
import { createApi } from "./api.js";
import { createCommands } from "./commands.js";
import { createGate, createJobGate, WRITE_ONLY } from "./gate.js";
import { PgWriteControls } from "./postgres.js";
import { WriteControlService, type Known } from "./service.js";

const KEY_MIN_CHARS = 32;

/** Each API key and its SRE. A missing, short or shared key stops startup. */
function apiKeys(cfg: Config, env: NodeJS.ProcessEnv): { user: string; key: string }[] {
  const s = cfg.secrets;
  const taken = new Set([
    s.o2AgentKey,
    s.admissionKey,
    ...Object.values(s.jobKeys ?? {}),
    ...Object.values(s.clusterKeys ?? {}).flat(),
    ...Object.values(s.executorKeys ?? {}).flat(),
    ...Object.values(s.connectorKeys ?? {}).flat(),
    ...Object.values(s.investigateKeys ?? {}).flat(),
    ...Object.values(s.runners ?? {}).flatMap((r) => r.keys),
    ...Object.values(s.tasksApiKeys ?? {}).flat(),
  ]);
  return Object.entries(cfg.writeControls.apiKeys).map(([user, { keyFromEnv }]) => {
    const key = env[keyFromEnv];
    if (!key || key.length < KEY_MIN_CHARS) throw new Error(`writeControls.apiKeys.${user}: ${keyFromEnv} must hold at least ${KEY_MIN_CHARS} characters`);
    if (taken.has(key)) throw new Error(`writeControls.apiKeys.${user}: the key in ${keyFromEnv} is also another caller's; give each its own`);
    taken.add(key);
    return { user, key };
  });
}

/** What a stop's scope can name: the configured clusters, the action types and the catalog's services. */
function known(cfg: Config, catalog: Pick<CatalogStore, "names"> | undefined): Known {
  // Only an action names a cluster, and only these take actions.
  const clusters = Object.keys(cfg.actions.clusters);
  return {
    ...(clusters.length && { cluster: clusters }),
    ...(catalog && { service: catalog.names() }),
    actionType: [RESTART, ...WRITE_ONLY],
  };
}

/** Stops and freezes (docs/write-controls.md); undefined without a database, where nothing is gated. */
export function createWriteControls(o: {
  cfg: Config;
  db: Transactor | undefined;
  post: (channel: string, text: string) => Promise<unknown>;
  log: Logger;
  catalog?: Pick<CatalogStore, "names">;
  env?: NodeJS.ProcessEnv;
  withdrawn?: Parameters<typeof createGate>[3];
}) {
  const { cfg, db, log } = o;
  if (!db) return undefined;
  const controls = new PgWriteControls(cfg.writeControls.freezes);
  const service = new WriteControlService({ cfg: cfg.writeControls, db, controls, post: o.post, log, known: () => known(cfg, o.catalog) });
  const keys = apiKeys(cfg, o.env ?? process.env);
  if (!cfg.writeControls.sre.length) log.warn("writeControls.sre is empty: writes are checked, but nobody can stop them");
  return {
    controls,
    service,
    gate: createGate(db, controls, log, o.withdrawn),
    mayClaim: createJobGate(controls, cfg.writeControls.freezes),
    command: createCommands(service, log),
    ...(keys.length && { api: createApi({ keys, service, log }) }),
  };
}
