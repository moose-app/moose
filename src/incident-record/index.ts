import type { Config } from "../config/index.js";
import type { OnyxClient } from "../integrations/onyx.js";
import { createConfluence } from "../outbox/confluence.js";
import type { Transactor } from "../store/index.js";
import type { WriteGate } from "../write-controls/gate.js";
import { IncidentRecordCommands, type IncidentRecordOptions } from "./commands.js";

/** Undefined unless `incidentRecord.enabled`; config validation then requires the database and the targets. */
export function createIncidentRecords(o: {
  cfg: Config;
  db: Transactor | undefined;
  llm: IncidentRecordOptions["llm"] | undefined;
  /** Read after the write gate has wrapped it. */
  onyx: () => OnyxClient | undefined;
  gate: WriteGate | undefined;
  memory: IncidentRecordOptions["memory"];
  log: IncidentRecordOptions["log"];
}): IncidentRecordCommands | undefined {
  const { enabled, confluence: target } = o.cfg.incidentRecord;
  if (!enabled || !o.db || !o.llm || !target) return undefined;
  const api = o.cfg.outbox.confluence && o.cfg.secrets.confluence && createConfluence({ baseUrl: o.cfg.outbox.confluence.baseUrl, ...o.cfg.secrets.confluence }, o.gate);
  if (!api) o.log.warn("CONFLUENCE_EMAIL or CONFLUENCE_WRITE_TOKEN is not set: incident records can be drafted, not published");
  const onyx = o.onyx();
  return new IncidentRecordCommands({
    db: o.db,
    llm: o.llm,
    ...(onyx && { onyx }),
    ...(api && { confluence: api }),
    target,
    memory: o.memory,
    emailDomains: o.cfg.identity.emailDomains,
    log: o.log,
  });
}
