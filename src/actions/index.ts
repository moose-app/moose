import type { Logger } from "pino";
import type { CatalogStore } from "../catalog/store.js";
import type { Config } from "../config/index.js";
import type { SessionLog } from "../sessions/log.js";
import type { Transactor } from "../store/index.js";
import type { WriteControls } from "../store/write-controls.js";
import type { WriteControlService } from "../write-controls/service.js";
import type { ClusterReader } from "../cluster-reader/tool.js";
import type { McpHub } from "../mcp/index.js";
import { FollowUps } from "./follow-up.js";
import { ActionService, RESTART_ROUTES, type ActionServiceOptions, type Cards } from "./service.js";
import { restartType, type ActionType } from "./types.js";
import { checkAlert, checkCluster } from "./verify.js";

export { ActionService } from "./service.js";
export type { ActionCard, ActionType, Mode, Option, Queued, Result } from "./types.js";

export interface Actions {
  service: ActionService;
  /** Present with actions.verify.enabled. */
  followUps?: FollowUps;
}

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

/** Stops startup when `routes.<name>.actions` and the registered types disagree: nothing falls back to another list. */
export function checkRoutes(routes: NonNullable<ActionServiceOptions["routes"]>, types: readonly ActionType[]): void {
  for (const [route, r] of Object.entries(routes)) {
    for (const [name, entry] of Object.entries(r.actions ?? {})) {
      if (!entry) continue;
      const at = `routes.${route}.actions.${name}`;
      const type = types.find((t) => t.name === name);
      if (!type) throw new Error(`${at}: no such action type`);
      if (name === restartType.name && !RESTART_ROUTES.includes(route)) throw new Error(`${at}: only the routes ${RESTART_ROUTES.join(" and ")} propose a restart`);
      if (entry.mode && entry.mode !== "ask" && !type.unattended) throw new Error(`${at}: mode ${entry.mode} is not for this type, which needs a person`);
      if (type.approvers.from === "route" && !entry.approvers && (entry.mode ?? (type.unattended ? "shadow" : "ask")) === "ask")
        throw new Error(`${at}: needs approvers, since this type has none of its own`);
      if (type.approvers.from === "fixed" && entry.approvers) throw new Error(`${at}: this type's approver is fixed and takes no approvers`);
    }
  }
}

/**
 * Undefined unless `actions.clusters` names a cluster, or a type the bot or nobody runs is registered. Config validation
 * requires the database, and with clusters the catalog.
 */
export function createActions(o: {
  cfg: Config;
  /** Types a feature registers, beside the restart. */
  types?: readonly ActionType[];
  /** Agents with actions, by name: each proposes as a route of its name. */
  agents?: NonNullable<ActionServiceOptions["routes"]>;
  db: Transactor | undefined;
  writeControls: { controls: WriteControls; service: WriteControlService } | undefined;
  catalog: CatalogStore | undefined;
  /** Read on each call: the Slack app is created after this. */
  slack: () => ActionSlack;
  /** Posts the cards: give up well within a minute, no retry, or a second card can follow (claimCard). */
  poster?: () => ActionSlack;
  /** Reads user groups for a claim: give up within 3 s, no retry, or abandoned reads pile up. */
  groups?: () => ActionSlack;
  /** With sessionLog.enabled: the steps of an action are written to its thread's session. */
  sessionLog?: SessionLog | undefined;
  log: Logger;
  /** What the checks after a restart read; both are read on each call, started after this. */
  verify: { reader: () => Pick<ClusterReader, "read"> | undefined; hub: () => McpHub | undefined };
}): Actions | undefined {
  const types = o.types ?? [];
  const all = [restartType, ...types];
  if (new Set(all.map((t) => t.name)).size !== all.length) throw new Error("two action types have one name");
  if (types.some((t) => t.run.by === "executor")) throw new Error("only restarts have an executor");
  const routes = { ...o.cfg.routes, ...o.agents };
  checkRoutes(routes, all);
  if (types.length) o.writeControls?.service.register(types.map((t) => ({ name: t.name, bot: t.run.by === "bot" || t.run.by === "queue" })));
  const restarts = Object.keys(o.cfg.actions.clusters).length > 0;
  if (!restarts && !types.length) return undefined;
  const needsCatalog = restarts || types.some((t) => t.approvers.from === "catalog");
  if (!o.db || !o.writeControls || (needsCatalog && !o.catalog)) {
    o.log.error({ database: !!o.db, writeControls: !!o.writeControls, catalog: !!o.catalog }, "actions are configured but off: a dependency did not start");
    return undefined;
  }
  const cards = cardsOf(o.slack, o.poster ?? o.slack);
  const service = new ActionService({
    cfg: o.cfg.actions,
    db: o.db,
    controls: o.writeControls.controls,
    exemptions: o.writeControls.service,
    // Only asked for a type whose approvers are the catalog's.
    catalog: o.catalog!,
    types,
    routes,
    cards,
    groupMembers: async (usergroup) => (await o.slack().usergroups.users.list({ usergroup })).users ?? [],
    groupMembersNow: async (usergroup) => (await (o.groups ?? o.slack)().usergroups.users.list({ usergroup })).users ?? [],
    auditors: o.cfg.writeControls.sre,
    sessionLog: o.sessionLog,
    log: o.log,
  });
  const { verify } = o.cfg.actions;
  if (!verify.enabled) return { service };
  const followUps = new FollowUps({
    db: o.db,
    service,
    cards,
    cluster: (a) => checkCluster(o.verify.reader(), a),
    alert: async (alert, restartedAt, a) => {
      const hub = o.verify.hub();
      const platform = o.cfg.triage.platforms.find((p) => p.baseUrl === alert.baseUrl);
      const server = platform && Object.hasOwn(platform.orgs, alert.org) ? platform.orgs[alert.org] : undefined;
      if (!hub || !server) return { status: "unknown", detail: "no MCP server for the alert's O2 org (triage.platforms)" };
      return checkAlert({ hub, server, captureContent: o.cfg.telemetry.captureContent, log: o.log }, alert, restartedAt, a);
    },
    settleMinutes: verify.settleMinutes,
    recheckMinutes: verify.recheckMinutes,
    sessionLog: o.sessionLog,
    log: o.log,
  });
  return { service, followUps };
}
