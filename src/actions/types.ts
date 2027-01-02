import { createHash } from "node:crypto";
import { z } from "zod";
import { DEPLOYMENT, NAMESPACE, RESTART } from "../action-executor/protocol.js";
import type { Json, Tx } from "../store/index.js";

// What can be proposed and approved (docs/design/023-human-approvals.md §3). A feature registers a type; the module
// records, asks, locks and audits it. A type never decides who may answer beyond `approvers`.

export interface Option {
  /** Recorded as the answer's `choice`. */
  value: string;
  /** The button's text, written by code. */
  label: string;
}

/** `failed`: nothing changed, or `detail` says what did. Not knowing is `unknown`, never `failed`. */
export interface Result {
  outcome: "succeeded" | "failed" | "unknown";
  detail?: string;
}

/** What a `queue` run left: `waiting` for the ticket worker to end it, else already over. */
export interface Queued {
  state: "waiting" | "succeeded" | "failed";
  ticketId?: string;
  detail?: string;
}

/** What was read before the transaction has changed: run again. */
export class Retry extends Error {}

/** How a route or agent has a type handled. `shadow`: recorded, nothing done. `auto`: done without a person. */
export type Mode = "shadow" | "ask" | "auto";

/** What the card shows. The module escapes every value; `title` and labels are code's own words. */
export interface ActionCard {
  title: string;
  /** Shown beside the title. */
  subject?: string;
  facts: [label: string, value: string][];
  /** The notification's text, without markup; default the title and subject. */
  summary?: string;
}

export interface ActionType<P = any> {
  /** Stored with the action and in the audit log. */
  name: string;
  /** The change and every fact the card shows; frozen at the proposal. No secrets. */
  params: z.ZodType<P>;
  /** Locks: one running or unknown action per target. */
  targets(p: P): string[];
  scope(p: P): { environment: string; production: boolean; service?: string };
  approvers:
    /** Each route names its own. */
    | { from: "route" }
    /** The service's owners and on-call. A route may name others; in production it only narrows them. */
    | { from: "catalog"; service(p: P): string }
    /** One person chosen by code, e.g. the requester. No route changes it. */
    | { from: "fixed"; user(p: P, requester: string): string };
  card(p: P): ActionCard;
  run:
      /** The cluster's action executor; only restarts have one. */
      | { by: "executor" }
      /** Moose itself, once. `do` checks the facts again before it writes, and ends before `deadline`. */
      | { by: "bot"; do(p: P, o: { actionId: string; deadline: Date }): Promise<Result> }
      /**
       * Moose itself, handing the write to a worker. `prepare` only reads; what it returns runs in the transaction that
       * records the step, so a lost Pod leaves both or neither. It takes no lock on an action's row.
       */
      | { by: "queue"; prepare(p: P, actionId: string): Promise<(tx: Tx) => Promise<Queued>> }
      /** Only the answer matters. Up to five options. */
      | { by: "nobody"; options(p: P): Option[] };
  /** A thumbs-up or check-mark on the card counts as Approve. */
  reactions?: boolean;
  /** May be `shadow` or `auto`, and is `shadow` without a mode. Only for a `queue` run. Never for production. */
  unattended?: boolean;
  /**
   * The parameters that make a proposal one: while an action of the route has them and has neither failed nor been
   * voided, a further proposal returns it.
   */
  once?(p: P): Record<string, string>;
  /**
   * Why the write may not happen any more, as when its conclusion was contradicted. Asked in the transaction that records
   * the proposal, in the one that approves it and in the one that queues it.
   */
  accept?(tx: Tx, p: P): Promise<string | undefined>;
}

export interface RestartParams {
  cluster: string;
  namespace: string;
  name: string;
  service: string;
  environment: string;
}

export const restartType: ActionType<RestartParams> = {
  name: RESTART,
  params: z.object({ cluster: z.string(), namespace: z.string().regex(NAMESPACE), name: z.string().regex(DEPLOYMENT), service: z.string(), environment: z.string() }),
  targets: (p) => [`cluster:${p.cluster}/${p.namespace}/${p.name}`],
  scope: (p) => ({ environment: p.environment, production: p.environment === "production" }),
  approvers: { from: "catalog", service: (p) => p.service },
  card: (p) => ({
    title: "Restart Deployment",
    subject: p.name,
    facts: [
      ["Cluster", p.cluster],
      ["Environment", p.environment],
      ["Namespace", p.namespace],
      ["Service", p.service],
    ],
    summary: `Restart Deployment ${p.namespace}/${p.name}`,
  }),
  run: { by: "executor" },
};

/** Keys sorted: jsonb does not keep their order. */
const stable = (v: Json): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  return `{${Object.keys(v)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, Json>)[k]!)}`)
    .join(",")}}`;
};

/**
 * What an answer is of, for every type but a restart, which keeps the executor's formula. `only`: a fixed type's
 * approver, so that the same question for another person is another action.
 */
export const typedHash = (a: { type: string; route: string; environment: string; production: boolean; service: string; params: Json }, only?: string): string =>
  createHash("sha256")
    .update(stable(["typed", a.type, a.route, a.environment, a.production, a.service, a.params, ...(only ? [only] : [])]))
    .digest("hex")
    .slice(0, 32);
