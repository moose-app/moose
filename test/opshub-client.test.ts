import { describe, expect, it, vi } from "vitest";
import { GatewayDenied, GatewayUnavailable, OpsHubError, OpsHubReadError, OpsHubReader, OP_NAMES } from "../src/integrations/opshub.js";
import type { GatewayResponse } from "../src/integrations/admin-gateway.js";

/** A request fn that records calls and serves canned bodies per test. */
const serve = (bodies: unknown[] | ((method: string, path: string, query?: Record<string, unknown>) => unknown)) => {
  const calls: { method: string; path: string; query?: Record<string, unknown> }[] = [];
  const fn = vi.fn(async (token: string, opts: { method: string; path: string; query?: Record<string, unknown> }): Promise<GatewayResponse> => {
    calls.push({ method: opts.method, path: opts.path, query: opts.query });
    const body = typeof bodies === "function" ? bodies(opts.method, opts.path, opts.query) : bodies.shift();
    if (body instanceof Error) throw body;
    return { httpStatus: 200, ...(body as object) } as GatewayResponse;
  });
  return { fn, calls };
};

/** One page envelope: `{data: [...], total, page, limit}`, as OpsHub's paginated ops answer. */
const page = (rows: unknown[], total = rows.length) => ({ body: { data: rows, total, page: 1, limit: rows.length || 1 } });
/** One bare record: what every `*.get` and the stats ops answer. */
const obj = (o: object) => ({ body: o });

describe("OpsHubReader.read", () => {
  const reader = (bodies: Parameters<typeof serve>[0], maxResults = 10) => new OpsHubReader(serve(bodies).fn, { maxResults });

  it("hits the allowlisted paths only, with translated query params", async () => {
    const { fn, calls } = serve([page([])]);
    const r = new OpsHubReader(fn, { maxResults: 10 });
    await r.read("tickets.search", { keyword: "WO-123", status: "processing", sinceHours: 24 }, "tok");
    const c = calls[0]!;
    expect(c.method).toBe("GET");
    expect(c.path).toBe("/api/v1/opshub/tickets");
    expect(c.query).toMatchObject({ keyword: "WO-123", status: "processing", page: 1 });
    expect(typeof (c.query ?? {}).created_at_from).toBe("string");
    expect("sinceHours" in (c.query ?? {})).toBe(false);
  });

  it("drops params the gateway op does not take (customer_email etc. never reach the wire)", async () => {
    const { fn, calls } = serve([page([])]);
    const r = new OpsHubReader(fn, { maxResults: 10 });
    await r.read(
      "tickets.search",
      { keyword: "k", customer_email: "c@x.test", customer_phone: "13", customer_name: "n", customer_uid: "u", created_by: "me", owner: "o" },
      "tok",
    );
    const q = calls[0]!.query ?? {};
    for (const k of ["customer_email", "customer_phone", "customer_name", "customer_uid", "created_by", "owner"]) {
      expect(q).not.toHaveProperty(k);
    }
  });

  it("always pages at most maxResults, and rejects unknown ops and bad path ids", async () => {
    const { fn, calls } = serve([page([]), page([]), page([]), page([]), page([]), page([])]);
    const r = new OpsHubReader(fn, { maxResults: 5 });
    // No planned limit: the cap is sent anyway, so OpsHub's bigger default (25) never applies.
    await r.read("tickets.search", { keyword: "x" }, "tok");
    expect(calls[0]!.query).toMatchObject({ limit: 5 });
    await r.read("tickets.search", { keyword: "x", limit: 20 }, "tok");
    expect(calls[1]!.query).toMatchObject({ limit: 5 });
    await r.read("resources.search", { keyword: "x" }, "tok");
    expect(calls[2]!.query).toMatchObject({ page_size: 5, type: "physical_device" });
    expect(calls[2]!.query).not.toHaveProperty("limit");
    await r.read("racks.search", { zone_code: "Z1" }, "tok");
    expect(calls[3]!.path).toBe("/api/v1/opshub/racks");
    expect(calls[3]!.query).toMatchObject({ limit: 5, zone_code: "Z1" });
    await expect(r.read("nope.search" as never, {}, "tok")).rejects.toThrow(/unknown op/);
    for (const bad of ["../x", "a/b", "a?b", "a%2Fb", ""]) {
      await expect(r.read("tickets.get", { ticket_id: bad }, "tok")).rejects.toThrow(OpsHubReadError);
    }
  });

  it("GETs only: every op issues GET, never POST/PUT/DELETE", async () => {
    // Serve each op a body of its own envelope shape so only request building runs.
    const { fn, calls } = serve((method, path) =>
      path.endsWith("/tickets") || path.endsWith("/incidents") || path.endsWith("/alerts") || path.endsWith("/resources") || path.endsWith("/racks")
        ? { httpStatus: 200, body: { data: [], total: 0, page: 1, limit: 1 } }
        : { httpStatus: 200, body: {} },
    );
    const r = new OpsHubReader(fn, { maxResults: 10 });
    // One superset params object: the schema drops what the op does not know.
    const params = { ticket_id: "WO-1", incident_id: "INC-1", alert_id: "A-1", device_id: "D-1", rack_id: "R-1", keyword: "x", sn: "SN1", zone_code: "Z1", sinceHours: 24 };
    for (const op of OP_NAMES) await r.read(op, params, "tok");
    expect(calls.map((c) => c.method).every((m) => m === "GET")).toBe(true);
    expect(calls.length).toBe(OP_NAMES.length);
  });

  it("unwraps page and raw envelopes the way OpsHub answers them", async () => {
    const r = reader([page([{ id: "1" }]), obj({ id: "WO-9", title: "t" }), obj({ id: "D-1", serial: "S1" })]);
    expect(await r.read("tickets.search", { keyword: "x" }, "tok")).toEqual([{ id: "1" }]);
    expect(await r.read("tickets.get", { ticket_id: "WO-9" }, "tok")).toEqual({ id: "WO-9", title: "t" });
    expect(await r.read("devices.bySn", { sn: "S1" }, "tok")).toEqual({ id: "D-1", serial: "S1" });
  });

  it("resolves the \"me\" assignee marker per token via /auth/me, with no cross-user bleed", async () => {
    // One shared reader, two askers: /auth/me runs per read, with each token, and never memoises.
    const meBodies: { body: { id: string } }[] = [{ body: { id: "user-a" } }, { body: { id: "user-b" } }];
    const serve2 = serve((_m, path) => (path.endsWith("/auth/me") ? meBodies.shift()! : page([])));
    const r = new OpsHubReader(serve2.fn, { maxResults: 10 });
    await r.read("tickets.search", { assignee_id: "me" }, "tokA");
    await r.read("tickets.search", { assignee_id: "me" }, "tokB");
    const meCalls = serve2.calls.filter((c) => c.path.endsWith("/auth/me"));
    expect(meCalls.map((c) => c.path)).toEqual(["/api/v1/opshub/auth/me", "/api/v1/opshub/auth/me"]);
    const ticketCalls = serve2.calls.filter((c) => c.path.endsWith("/tickets"));
    expect(ticketCalls[0]!.query).toMatchObject({ assignee_id: "user-a" });
    expect(ticketCalls[1]!.query).toMatchObject({ assignee_id: "user-b" });
    // "__unassigned__" is OpsHub's own marker: it passes through untouched, no /auth/me call.
    const before = serve2.calls.length;
    await r.read("incidents.search", { assignee_id: "__unassigned__" }, "tokA");
    expect(serve2.calls.length).toBe(before + 1);
    expect(serve2.calls.at(-1)!.query).toMatchObject({ assignee_id: "__unassigned__" });
  });

  it("turns gateway request failures into typed errors, including codes on HTTP 200", async () => {
    const { fn } = serve([{ httpStatus: 403, code: 40063 }, { httpStatus: 200, code: 40005 }, { httpStatus: 502 }, new GatewayUnavailable("x")]);
    const r = new OpsHubReader(fn, { maxResults: 10 });
    await expect(r.read("tickets.search", { keyword: "x" }, "tok")).rejects.toBeInstanceOf(GatewayDenied);
    await expect(r.read("tickets.search", { keyword: "x" }, "tok")).rejects.toMatchObject({ kind: "auth" });
    await expect(r.read("tickets.search", { keyword: "x" }, "tok")).rejects.toBeInstanceOf(OpsHubError);
    await expect(r.read("tickets.search", { keyword: "x" }, "tok")).rejects.toBeInstanceOf(GatewayUnavailable);
  });

  it("rejects page bodies whose data is not an array, and a /auth/me reply without an id", async () => {
    const r = reader([
      { httpStatus: 200, body: { data: { list: [] }, total: 0 } },
      { httpStatus: 200, body: "not-an-envelope" },
      { httpStatus: 200, body: { email: "x@example.test" } },
    ]);
    await expect(r.read("tickets.search", { keyword: "x" }, "tok")).rejects.toThrow(OpsHubError);
    await expect(r.read("incidents.search", { keyword: "x" }, "tok")).rejects.toThrow(OpsHubError);
    await expect(r.read("tickets.search", { assignee_id: "me" }, "tok")).rejects.toThrow(OpsHubError);
  });
});
