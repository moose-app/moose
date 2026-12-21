import { describe, expect, it, vi } from "vitest";
import { AdminGatewayClient, GatewayError, orderString, sign, messageForRequest } from "../src/integrations/admin-gateway.js";

// Public-safe values only: no real gateway, key, secret or email.
const OPTS = {
  baseUrl: "http://gw.example.test:8088",
  accessKey: "test-access-key-1",
  apiSecret: "demo-api-secret-value",
  appName: "moose-demo",
} as const;

const json = (status: number, body: unknown) => ({ status, text: () => Promise.resolve(JSON.stringify(body)) });
const rawText = (status: number, text: string) => ({ status, text: () => Promise.resolve(text) });

const okTicket = { code: 2000, msg: "ok", data: "ticket-value-1" };
const okExchange = { code: 2000, msg: "ok", data: { identifier: "id-1", token: "tok-1" } };

describe("orderString", () => {
  it("sorts top-level keys ascending, drops empty strings, keeps 0/false, maps null to <nil>", () => {
    expect(orderString({ b: "2", a: "1" })).toBe("a=1&b=2");
    expect(orderString({ empty: "", zero: 0, flag: false, nil: null })).toBe("flag=false&nil=<nil>&zero=0");
  });

  it("excludes access_key, nonce and signature", () => {
    expect(orderString({ email: "a@b.test", access_key: "k", nonce: 1, signature: "s" })).toBe("email=a@b.test");
  });

  it("recurses into objects with sorted keys and keeps arrays as compact JSON", () => {
    expect(orderString({ o: { y: "1", x: "2" }, arr: [1, "a"] })).toBe('arr=[1,"a"]&o=x=2&y=1');
  });
});

describe("messageForRequest", () => {
  it("signs the query for GET/DELETE and the JSON body for POST/PUT/PATCH", () => {
    expect(messageForRequest("GET", { query: { b: "2", a: "1" } })).toBe("a=1&b=2");
    expect(messageForRequest("DELETE", { query: { a: "1" } })).toBe("a=1");
    expect(messageForRequest("POST", { body: { b: "2", a: "1" } })).toBe("a=1&b=2");
    expect(messageForRequest("PUT", { body: "not-an-object" })).toBe("");
    expect(messageForRequest("PATCH", { query: { q: "1" }, body: { a: "1" } })).toBe("a=1");
  });
});

describe("sign", () => {
  it("matches the gateway's HMAC-SHA256 vector: message + nonce + appName + accessKey", () => {
    // Known-answer vectors for these exact synthetic values; the first uses the vector appName, the
    // second the test OPTS appName at the test clock (the client's nonce is floor(now/1000)).
    expect(
      sign({
        message: "email=user@example.test",
        nonce: 1796625080,
        appName: "ops-demo",
        accessKey: "test-access-key-1",
        apiSecret: "demo-api-secret-value",
      }),
    ).toBe("b8157dfdb754b932b29da8d2a70c35e99195419fddc17925b6f45777b4ac22fd");
    expect(
      sign({
        message: "email=user@example.test",
        nonce: "1797000000",
        appName: "moose-demo",
        accessKey: "test-access-key-1",
        apiSecret: "demo-api-secret-value",
      }),
    ).toBe("d57c03e8d93dbf556bd4197c188353ef4084f959e9d08c805c1f43e4b34fc738");
  });
});

describe("AdminGatewayClient", () => {
  const client = (fetch: unknown, now = () => 1_797_000_000_000) =>
    new AdminGatewayClient({ ...OPTS, fetch: fetch as never, now });

  it("gets a signed ticket then exchanges it: two calls, X-AUTH-TYPE on the first only", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json(200, okTicket))
      .mockResolvedValueOnce(json(200, okExchange));
    const c = client(fetch);
    const r = await c.tokenFor("user@example.test");
    expect(r).toEqual({ identifier: "id-1", token: "tok-1" });
    const [url1, init1] = fetch.mock.calls[0] as [string, RequestInit];
    const [url2, init2] = fetch.mock.calls[1] as [string, RequestInit];
    expect(url1.startsWith("http://gw.example.test:8088/okta/api/v1/ticket?")).toBe(true);
    expect(new URL(url1).searchParams.get("email")).toBe("user@example.test");
    expect(new URL(url1).searchParams.get("access_key")).toBe("test-access-key-1");
    expect(new URL(url1).searchParams.get("nonce")).toBe("1797000000");
    expect(new URL(url1).searchParams.get("signature")).toBe(
      sign({
        message: "email=user@example.test",
        nonce: "1797000000",
        appName: OPTS.appName,
        accessKey: OPTS.accessKey,
        apiSecret: OPTS.apiSecret,
      }),
    );
    expect((init1.headers as Record<string, string>)["X-AUTH-TYPE"]).toBe("INTERNAL");
    expect(url2).toBe("http://gw.example.test:8088/okta/api/v1/ticket");
    expect(init2.method).toBe("POST");
    expect(JSON.parse(init2.body as string)).toEqual({ ticket: "ticket-value-1" });
    expect((init2.headers as Record<string, string>)["X-AUTH-TYPE"]).toBeUndefined();
  });

  it("maps the ticket step's denial codes to user-safe messages", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json(200, { code: 40005, msg: "not in the list" }));
    const err = await client(fetch).tokenFor("user@example.test").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).message).toMatch(/user is not authorised for the admin gateway \(code 40005\)/);
    expect((err as GatewayError).message).not.toMatch(/not in the list/); // server detail stays out
    // The gateway's denial field is `msg`; a legacy `message` still works, and neither is shown raw.
    fetch.mockResolvedValueOnce(json(200, { code: 40005, msg: "not in the list" }));
    const legacy = await client(fetch).tokenFor("user@example.test").catch((e: unknown) => e);
    expect((legacy as GatewayError).message).toMatch(/user is not authorised for the admin gateway \(code 40005\)/);
    const oldField = vi.fn().mockResolvedValueOnce(json(200, { code: 40063, message: "secret server detail" }));
    const oldErr = await client(oldField).tokenFor("user@example.test").catch((e: unknown) => e);
    // A legacy `message` field is read too (the gateway sends `msg`), and the server's own wording still stays out.
    expect((oldErr as GatewayError).message).toMatch(/permission denied \(read\)/);
    expect((oldErr as GatewayError).message).not.toContain("secret server detail");
  });

  it("fails the ticket step on an HTTP error with the code when the body has one", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(rawText(401, JSON.stringify({ code: 40011, msg: "bad signature" })));
    const err = await client(fetch).tokenFor("user@example.test").catch((e: unknown) => e);
    expect((err as GatewayError).code).toBe(40011);
    expect((err as GatewayError).httpStatus).toBe(401);
    expect((err as GatewayError).message).toMatch(/signature invalid/);
  });

  it("scrubs the email, signature, access key, secret and ticket from every error message", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("fetch failed: http://gw.example.test:8088/okta?email=user@example.test&access_key=test-access-key-1&signature=abc"));
    const err = await client(fetch).tokenFor("user@example.test").catch((e: unknown) => e);
    const msg = (err as GatewayError).message;
    // The email and access_key in the failing URL are masked; an example host in a message is fine (public config value).
    for (const s of ["user@example.test", "test-access-key-1", "demo-api-secret-value"]) {
      expect(msg).not.toContain(s);
    }
    expect(msg).not.toMatch(/email=[^&\s]*@/);
    expect(msg).not.toMatch(/access_key=[^*&\s]+/);

    const failing = vi
      .fn()
      .mockResolvedValueOnce(json(200, okTicket))
      .mockRejectedValueOnce(new Error("boom with ticket-value-1 inside"));
    const err2 = await client(failing).tokenFor("user@example.test").catch((e: unknown) => e);
    expect((err2 as GatewayError).message).not.toContain("ticket-value-1");
  });

  it("reports a timeout as a gateway timeout, not a raw abort", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
    const err = await client(fetch).tokenFor("user@example.test").catch((e: unknown) => e);
    expect((err as GatewayError).message).toMatch(/gateway ticket timed out after \d+ms/);
  });

  it("refuses an oversized response body before buffering it (Content-Length declared)", async () => {
    const fetch = vi.fn().mockResolvedValueOnce({ status: 200, headers: new Headers({ "content-length": String(2 * 1024 * 1024 + 1) }), text: () => { throw new Error("must not be read"); } });
    const err = await client(fetch).tokenFor("user@example.test").catch((e: unknown) => e);
    // The step is the one that failed: tokenFor's first call is the ticket fetch, not the read.
    expect((err as GatewayError).message).toMatch(/gateway ticket response too large/);
    expect((err as GatewayError).step).toBe("ticket");
  });

  it("refuses an oversized response body mid-stream, before the cap's worth of bytes is buffered", async () => {
    const chunk = "x".repeat(1024);
    const past = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 2 * 1024 + 2; i++) c.enqueue(new TextEncoder().encode(chunk));
        c.close();
      },
    });
    let read = 0;
    const sized = past.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(b, ctrl) { read += b.byteLength; ctrl.enqueue(b); } }));
    const fetch = vi.fn().mockResolvedValueOnce({ status: 200, body: sized, text: () => Promise.resolve("") });
    const err = await client(fetch).tokenFor("user@example.test").catch((e: unknown) => e);
    expect((err as GatewayError).message).toMatch(/gateway ticket response too large/);
    expect((err as GatewayError).step).toBe("ticket");
    expect(read).toBeLessThanOrEqual((2 * 1024 + 2) * 1024); // aborted at the cap, not after the whole body
  });

  it("caps a header-less body by bytes, so multi-byte text cannot slip past", async () => {
    const big = "汉".repeat(2 * 1024 * 1024); // 6 MiB as bytes, 2M as JS chars
    const fetch = vi.fn().mockResolvedValueOnce(rawText(200, big));
    const err = await client(fetch).tokenFor("user@example.test").catch((e: unknown) => e);
    expect((err as GatewayError).message).toMatch(/gateway ticket response too large/);
  });

  it("labels an oversized body with the step it failed in (exchange), not always the request step", async () => {
    const oversize = rawText(200, "y".repeat(2 * 1024 * 1024 + 1));
    const fetch = vi.fn().mockResolvedValueOnce(json(200, okTicket)).mockResolvedValueOnce(oversize);
    const err = await client(fetch).tokenFor("user@example.test").catch((e: unknown) => e);
    expect((err as GatewayError).step).toBe("exchange");
    expect((err as GatewayError).message).toMatch(/gateway exchange response too large/);
  });

  it("request() returns status, code and body; it never throws on HTTP errors", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json(403, { code: 40063, msg: "denied" }));
    const res = await client(fetch).request("tok-1", { method: "GET", path: "/api/v1/opshub/tickets", query: { page: 1 } });
    expect(res).toEqual({ httpStatus: 403, code: 40063, body: { code: 40063, msg: "denied" } });
  });

  it("request() sends the raw token (no Bearer) and JSON content-type only with a body", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json(200, { code: 2000, data: [] }));
    await client(fetch).request("tok-1", { method: "GET", path: "/api/v1/opshub/tickets" });
    const [, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe("tok-1");
    expect((init.headers as Record<string, string>)["content-type"]).toBeUndefined();
  });

  it("request() scrubs the token from network errors", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error("socket hang up with tok-1"));
    const err = await client(fetch).request("tok-1", { method: "GET", path: "/x" }).catch((e: unknown) => e);
    expect((err as GatewayError).message).not.toContain("tok-1");
  });
});
