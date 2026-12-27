import type { Logger } from "pino";
import type { CatalogStore } from "../catalog/store.js";
import type { Config } from "../config/index.js";
import type { Transactor } from "../store/index.js";
import type { WriteControls } from "../store/write-controls.js";
import type { WriteControlService } from "../write-controls/service.js";
import { ActionService, type Cards } from "./service.js";

export { ActionService } from "./service.js";

/** The parts of Slack's Web API the cards need. */
export interface ActionSlack {
  chat: {
    postMessage(a: { channel: string; thread_ts?: string; text: string; blocks?: never }): Promise<{ ts?: string }>;
    update(a: { channel: string; ts: string; text: string; blocks: never }): Promise<unknown>;
    postEphemeral(a: { channel: string; user: string; thread_ts?: string; text: string }): Promise<unknown>;
  };
  usergroups: { users: { list(a: { usergroup: string }): Promise<{ users?: string[] }> } };
}

const cardsOf = (slack: () => ActionSlack, poster: () => ActionSlack): Cards => ({
  async post(channel, threadTs, card) {
    const r = await poster().chat.postMessage({ channel, ...(threadTs && { thread_ts: threadTs }), text: card.text, blocks: card.blocks as never });
    return r.ts!;
  },
  async update(channel, ts, card) {
    await slack().chat.update({ channel, ts, text: card.text, blocks: card.blocks as never });
  },
  async notice(channel, threadTs, user, text) {
    await slack().chat.postEphemeral({ channel, user, ...(threadTs && { thread_ts: threadTs }), text });
  },
});

/** Undefined unless `actions.clusters` names a cluster; config validation then requires the database and the catalog. */
export function createActions(o: {
  cfg: Config;
  db: Transactor | undefined;
  writeControls: { controls: WriteControls; service: WriteControlService } | undefined;
  catalog: CatalogStore | undefined;
  /** Read on each call: the Slack app is created after this. */
  slack: () => ActionSlack;
  /** Posts the cards: give up well within a minute, no retry, or a second card can follow (claimCard). */
  poster?: () => ActionSlack;
  log: Logger;
}): ActionService | undefined {
  if (!Object.keys(o.cfg.actions.clusters).length) return undefined;
  if (!o.db || !o.writeControls || !o.catalog) {
    o.log.error({ database: !!o.db, writeControls: !!o.writeControls, catalog: !!o.catalog }, "actions.clusters is set, but production actions are off: a dependency did not start");
    return undefined;
  }
  return new ActionService({
    cfg: o.cfg.actions,
    db: o.db,
    controls: o.writeControls.controls,
    exemptions: o.writeControls.service,
    catalog: o.catalog,
    cards: cardsOf(o.slack, o.poster ?? o.slack),
    groupMembers: async (usergroup) => (await o.slack().usergroups.users.list({ usergroup })).users ?? [],
    auditors: o.cfg.writeControls.sre,
    log: o.log,
  });
}
