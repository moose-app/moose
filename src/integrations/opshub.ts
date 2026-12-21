// OpsHub read client (docs/design/016): the phase-1 GET allowlist. Code builds every path and query from the
// op table below; the plan model only picks `op` and typed params, so nothing off the list (or a write) is
// reachable. GETs only, with the user's own gateway session token.
import { z } from "zod";
import { GatewayError, type GatewayResponse, type GatewayStep } from "./admin-gateway.js";

/** Path ids: 1-64 characters of letters, digits, `_` or `-` (UUIDs and ticket numbers fit). */
export const PATH_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The gateway answers HTTP 200 with a numeric business code in the body for some denials. */
export class GatewayDenied extends Error {
  /** Which denial the code maps to; drives the reply the user sees. */
  readonly kind: "read" | "auth" | "route" | "signature";
  readonly code: number;

  constructor(kind: "read" | "auth" | "route" | "signature", code: number, message: string) {
    super(message);
    this.name = "GatewayDenied";
    this.kind = kind;
    this.code = code;
  }
}

/** OpsHub answered with an HTTP error (RFC 7807 string codes included). */
export class OpsHubError extends Error {
  readonly status: number;
  readonly code: number | string | undefined;

  constructor(status: number, code: number | string | undefined, message: string) {
    super(message);
    this.name = "OpsHubError";
    this.status = status;
    this.code = code;
  }
}

/** The gateway or OpsHub never answered (network, timeout, oversized body). */
export class GatewayUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayUnavailable";
  }
}

/** The plan named a value the op cannot use (bad id shape, unknown op, ...). */
export class OpsHubReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpsHubReadError";
  }
}

const idSchema = z.string().regex(PATH_ID, "id must be 1-64 chars of [A-Za-z0-9_-]");
const pageSchema = z.number().int().min(1).max(1000);
const limitSchema = z.number().int().min(1).max(25);
const sinceSchema = z.number().int().min(1).max(365 * 24);
const keywordSchema = z.string().min(1).max(128);
const sortSchema = z.enum(["created_at", "updated_at", "priority", "reported_at"]);
const orderSchema = z.enum(["asc", "desc"]);
const zoneCodeSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** Comma-separated list, blanks dropped; `inner` validates each part. */
const csv = (name: string, inner: z.ZodType) =>
  z.string().transform((s, ctx) => {
    const out: unknown[] = [];
    for (const part of s.split(",").map((p) => p.trim())) {
      if (!part) continue;
      const r = inner.safeParse(part);
      if (!r.success) {
        ctx.addIssue({ code: "custom", message: `invalid value in ${name} list` });
        return z.NEVER;
      }
      out.push(r.data);
    }
    return out.join(",");
  });

const dateFromHours = (sinceHours: number): string => new Date(Date.now() - sinceHours * 3600_000).toISOString();

/** One op's query schema: what the plan may pass, everything else dropped. */
export type OpQuery = Record<string, unknown>;

export const OPS = {
  "tickets.search": z.object({
    status: csv("status", z.enum(["unassigned", "assigned", "processing", "onHold", "review", "closed", "closedDirect", "cancelled"])).optional(),
    priority: csv("priority", z.enum(["P0", "P1", "P2", "P3", "P4"])).optional(),
    category_id: idSchema.optional(),
    keyword: keywordSchema.optional(),
    assignee_id: z.enum(["me"]).optional(),
    team_id: idSchema.optional(),
    incident_id: idSchema.optional(),
    has_incident: z.boolean().optional(),
    sla_status: csv("sla_status", z.enum(["normal", "at_risk", "breached"])).optional(),
    sort: sortSchema.optional(),
    sinceHours: sinceSchema.optional(),
    ticket_kind: z.enum(["customer", "internal"]).optional(),
    favorited: z.literal(true).optional(),
    page: pageSchema.optional(),
    limit: limitSchema.optional(),
  }),
  "tickets.get": z.object({ ticket_id: idSchema }),
  "tickets.stats": z.object({
    status: csv("status", z.enum(["unassigned", "assigned", "processing", "onHold", "review", "closed", "closedDirect", "cancelled"])).optional(),
    priority: csv("priority", z.enum(["P0", "P1", "P2", "P3", "P4"])).optional(),
    team_id: idSchema.optional(),
    sla_status: csv("sla_status", z.enum(["normal", "at_risk", "breached"])).optional(),
    sinceHours: sinceSchema.optional(),
    ticket_kind: z.enum(["customer", "internal"]).optional(),
  }),
  "incidents.search": z.object({
    status: csv("status", z.enum(["triggered", "acknowledged", "suspended", "investigating", "mitigated", "resolved", "resolved_forced"])).optional(),
    priority: csv("priority", z.enum(["P0", "P1", "P2", "P3", "P4"])).optional(),
    team_id: idSchema.optional(),
    category_id: idSchema.optional(),
    keyword: keywordSchema.optional(),
    source: idSchema.optional(),
    service_name: keywordSchema.optional(),
    assignee_id: z.enum(["me", "__unassigned__"]).optional(),
    region: idSchema.optional(),
    zone: idSchema.optional(),
    ticket_id: idSchema.optional(),
    unresolved: z.boolean().optional(),
    is_storm: z.boolean().optional(),
    sinceHours: sinceSchema.optional(),
    order: orderSchema.optional(),
    favorited: z.literal(true).optional(),
    page: pageSchema.optional(),
    limit: limitSchema.optional(),
  }),
  "incidents.get": z.object({ incident_id: idSchema }),
  "incidents.summary": z.object({
    status: csv("status", z.enum(["triggered", "acknowledged", "suspended", "investigating", "mitigated", "resolved", "resolved_forced"])).optional(),
    priority: csv("priority", z.enum(["P0", "P1", "P2", "P3", "P4"])).optional(),
    team_id: idSchema.optional(),
    keyword: keywordSchema.optional(),
    region: idSchema.optional(),
    zone: idSchema.optional(),
    unresolved: z.boolean().optional(),
    sinceHours: sinceSchema.optional(),
  }),
  "alerts.search": z.object({
    team_id: idSchema.optional(),
    source: idSchema.optional(),
    status: csv("status", z.enum(["firing", "resolved"])).optional(),
    incident_id: idSchema.optional(),
    sinceHours: sinceSchema.optional(),
    keyword: keywordSchema.optional(),
    page: pageSchema.optional(),
    limit: limitSchema.optional(),
  }),
  "alerts.get": z.object({ alert_id: idSchema }),
  "alerts.stats": z.object({ sinceHours: sinceSchema.optional() }),
  "devices.bySn": z.object({ sn: z.string().min(1).max(200) }),
  "devices.get": z.object({ device_id: idSchema }),
  "resources.search": z.object({
    keyword: keywordSchema.optional(),
    region: idSchema.optional(),
    zone: idSchema.optional(),
    sn: z.string().min(1).max(200).optional(),
    name: keywordSchema.optional(),
    page: pageSchema.optional(),
    limit: limitSchema.optional(),
  }),
  "racks.search": z.object({ zone_code: zoneCodeSchema, keyword: keywordSchema.optional(), location_id: idSchema.optional(), page: pageSchema.optional(), limit: limitSchema.optional() }),
  "racks.get": z.object({ rack_id: idSchema, zone_code: zoneCodeSchema, name: keywordSchema.optional() }),
} as const;

export type OpName = keyof typeof OPS;
export const OP_NAMES = Object.keys(OPS) as OpName[];

/**
 * Envelope shapes: `page` ops answer `{data: [...], total, page, limit}` and the rows are the payload;
 * `raw` ops answer the payload itself (a bare object: every get, the stats/summary objects, the single
 * device `/devices?sn=` returns).
 */
type Envelope = "page" | "raw";

interface OpSpec {
  path: (q: Record<string, unknown>) => string;
  query: (q: Record<string, unknown>) => Record<string, unknown>;
  envelope: Envelope;
}

const since = (q: Record<string, unknown>, key: string): Record<string, unknown> => {
  if (typeof q.sinceHours === "number") {
    const { sinceHours: _drop, ...rest } = q;
    return { ...rest, [key]: dateFromHours(q.sinceHours) };
  }
  return q;
};

export const OPS_HUB_PREFIX = "/api/v1/opshub";

/**
 * The op table (design §5): path, query transform and reply envelope for each op. Paths hold only validated
 * ids, URL-encoded; queries hold only allowlisted keys. OpsHub rejects `customer_id` etc. even on GETs, so
 * the plan never sees them and code cannot send them.
 */
const OP_TABLE: Record<OpName, OpSpec> = {
  "tickets.search": {
    path: () => `${OPS_HUB_PREFIX}/tickets`,
    query: (q) => ({ ...since(q, "created_at_from"), page: q.page ?? 1 }),
    envelope: "page",
  },
  "tickets.get": {
    path: (q) => `${OPS_HUB_PREFIX}/tickets/${encodeURIComponent(q.ticket_id as string)}`,
    query: () => ({}),
    envelope: "raw",
  },
  "tickets.stats": {
    path: () => `${OPS_HUB_PREFIX}/tickets/stats`,
    query: (q) => since(q, "created_at_from"),
    envelope: "raw",
  },
  "incidents.search": {
    path: () => `${OPS_HUB_PREFIX}/incidents`,
    query: (q) => ({ ...since(q, "triggered_from"), page: (q.page as number | undefined) ?? 1 }),
    envelope: "page",
  },
  "incidents.get": {
    path: (q) => `${OPS_HUB_PREFIX}/incidents/${encodeURIComponent(q.incident_id as string)}`,
    query: () => ({}),
    envelope: "raw",
  },
  "incidents.summary": {
    path: () => `${OPS_HUB_PREFIX}/incidents/summary`,
    query: (q) => since(q, "triggered_from"),
    envelope: "raw",
  },
  "alerts.search": {
    path: () => `${OPS_HUB_PREFIX}/alerts`,
    query: (q) => ({ ...since(q, "fired_after"), page: (q.page as number | undefined) ?? 1 }),
    envelope: "page",
  },
  "alerts.get": {
    path: (q) => `${OPS_HUB_PREFIX}/alerts/${encodeURIComponent(q.alert_id as string)}`,
    query: () => ({}),
    envelope: "raw",
  },
  "alerts.stats": {
    path: () => `${OPS_HUB_PREFIX}/alerts/stats`,
    query: (q) => since(q, "fired_after"),
    envelope: "raw",
  },
  "devices.bySn": {
    path: () => `${OPS_HUB_PREFIX}/devices`,
    query: (q) => ({ sn: q.sn }),
    envelope: "raw",
  },
  "devices.get": {
    path: (q) => `${OPS_HUB_PREFIX}/devices/${encodeURIComponent(q.device_id as string)}`,
    query: () => ({}),
    envelope: "raw",
  },
  "resources.search": {
    path: () => `${OPS_HUB_PREFIX}/resources`,
    // The resource list pages with page_size, not limit.
    query: (q) => {
      const { limit, ...rest } = q;
      return { type: "physical_device", ...rest, page: (rest.page as number | undefined) ?? 1, page_size: limit };
    },
    envelope: "page",
  },
  "racks.search": {
    path: () => `${OPS_HUB_PREFIX}/racks`,
    query: (q) => ({ zone_code: q.zone_code, keyword: q.keyword, location_id: q.location_id, page: q.page, limit: q.limit }),
    envelope: "page",
  },
  "racks.get": {
    path: (q) => `${OPS_HUB_PREFIX}/racks/${encodeURIComponent(q.rack_id as string)}`,
    query: (q) => ({ zone_code: q.zone_code, name: q.name }),
    envelope: "raw",
  },
};

/** Denial codes the gateway sends as HTTP 200 bodies (design §2 failure replies); the login path classifies by them too. */
export const DENIAL_KINDS: Record<number, GatewayDenied["kind"]> = {
  40005: "auth",
  40063: "read",
  40077: "route",
  40011: "signature",
};

/** Turn one gateway reply into data or a typed error; body codes ride above HTTP when the gateway says 200. */
function unwrap(res: GatewayResponse, what: string): unknown {
  const { httpStatus, code, body } = res;
  if (typeof code === "number" && DENIAL_KINDS[code]) {
    throw new GatewayDenied(DENIAL_KINDS[code]!, code, `${what} denied: gateway code ${code}`);
  }
  if (httpStatus >= 200 && httpStatus < 300) {
    if (typeof code === "number" && code !== 2000) {
      throw new OpsHubError(httpStatus, code, `${what} failed: code ${code}`);
    }
    return body;
  }
  const problem = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  const title = typeof problem?.title === "string" ? problem.title : typeof problem?.detail === "string" ? problem.detail : undefined;
  throw new OpsHubError(httpStatus, code, `${what} failed: HTTP ${httpStatus}${title ? ` (${title})` : ""}`);
}

/** Pull the payload out of an envelope: `page` replies carry the rows in `data`; `raw` replies are the payload. */
function unenvelope(body: unknown, envelope: Envelope, what: string): unknown {
  if (envelope === "raw") return body;
  const rec = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  if (rec && Array.isArray(rec.data)) return rec.data;
  throw new OpsHubError(200, undefined, `${what}: unexpected reply shape`);
}

export interface OpsHubReaderOptions {
  maxResults: number;
}

export class OpsHubReader {
  private readonly request: (token: string, opts: { method: string; path: string; query?: Record<string, unknown> }) => Promise<GatewayResponse>;
  private readonly maxResults: number;

  /**
   * `request` is the gateway client's `request` (or a fake in tests); the caller owns the login and passes
   * the asking user's token in per call. Nothing here logs or stores the token.
   */
  constructor(
    request: (token: string, opts: { method: string; path: string; query?: Record<string, unknown> }) => Promise<GatewayResponse>,
    opts: OpsHubReaderOptions,
  ) {
    this.request = request;
    this.maxResults = opts.maxResults;
  }

  /** Run one allowlisted op with the asking user's `token`. Params the op does not know are dropped; unknown ops are an error. */
  async read(op: string, params: unknown, token: string): Promise<unknown> {
    const spec = OP_TABLE[op as OpName];
    if (!spec) throw new OpsHubReadError(`unknown op: ${op}`);
    const parsed = OPS[op as OpName].safeParse(params);
    if (!parsed.success) {
      throw new OpsHubReadError(`${op}: invalid params: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    }
    const q = { ...(parsed.data as Record<string, unknown>) };
    // "me" is a marker for the asker, resolved per request with their own token; "__unassigned__" passes through.
    if (q.assignee_id === "me") q.assignee_id = await this.meId(token);
    // Every list op pages at most maxResults rows, planned or not: the reply has to fit one Slack block.
    if (spec.envelope === "page") q.limit = Math.min(typeof q.limit === "number" ? q.limit : this.maxResults, this.maxResults);
    const query = spec.query(q);
    const res = await this.fetchAs(token, op, spec.path(q), query);
    return unenvelope(unwrap(res, op), spec.envelope, op);
  }

  /** The asker's OpsHub user id (`/auth/me`), for the "me" assignee marker. Uncached and per token: answers are never shared. */
  private async meId(token: string): Promise<string> {
    const res = await this.fetchAs(token, "me", `${OPS_HUB_PREFIX}/auth/me`, {});
    const me = unenvelope(unwrap(res, "me"), "raw", "me");
    const id = me && typeof me === "object" && !Array.isArray(me) ? (me as Record<string, unknown>).id : undefined;
    if (typeof id !== "string" || !id) throw new OpsHubError(200, undefined, "me: unexpected reply shape");
    return id;
  }

  /** A GatewayError from the request step is an availability problem for the user, not a denial. */
  private async fetchAs(token: string, what: string, path: string, query: Record<string, unknown>): Promise<GatewayResponse> {
    try {
      return await this.request(token, { method: "GET", path, query });
    } catch (err) {
      if (err instanceof GatewayError && err.step === ("request" satisfies GatewayStep)) {
        throw new GatewayUnavailable(err.message);
      }
      throw err;
    }
  }
}
