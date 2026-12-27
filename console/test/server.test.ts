import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../server/app.js";
import { loadConfig } from "../server/config.js";

const KEY = "k".repeat(40);
const TASK = "00000000-0000-4000-8000-000000000001";
const web = mkdtempSync(join(tmpdir(), "console-web-"));
for (const [name, body] of [["index.html", "<title>index</title>"], ["app.js", "js"], ["app.css", "css"]]) writeFileSync(join(web, name!), body!);

const servers: Server[] = [];
async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const signing = await generateKeyPair("RS256");
const other = await generateKeyPair("RS256");
/** What the next ID token says; `nonce` is filled from the request. */
let claims: Record<string, unknown> = {};
let signer = signing.privateKey;
let idp = "";
let nonce = "";
let apiStatus = 200;
const apiCalls: { method: string; url: string; headers: IncomingMessage["headers"]; body: string }[] = [];
let app = "";

const body = async (req: IncomingMessage) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
};
const reply = (res: ServerResponse, status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

const env = (over: Record<string, string> = {}) => ({
  CONSOLE_PUBLIC_URL: "http://127.0.0.1:9",
  MOOSE_API_URL: "http://127.0.0.1:9",
  MOOSE_API_KEY: KEY,
  CONSOLE_OIDC_ISSUER: idp,
  CONSOLE_OIDC_CLIENT_ID: "console",
  CONSOLE_OIDC_CLIENT_SECRET: "secret",
  CONSOLE_SESSION_SECRET: "s".repeat(40),
  CONSOLE_ALLOWED_EMAIL_DOMAINS: "example.com",
  ...over,
});

async function console_(over: Record<string, string> = {}): Promise<string> {
  const port = await new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => r(port));
    });
  });
  const cfg = loadConfig(env({ CONSOLE_PUBLIC_URL: `http://127.0.0.1:${port}`, MOOSE_API_URL: api, ...over }));
  const server = createApp(cfg, web, { info: () => {}, warn: () => {} });
  servers.push(server);
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  return `http://127.0.0.1:${port}`;
}

let api = "";
beforeAll(async () => {
  idp = await listen(createServer(async (req, res) => {
    const path = new URL(req.url!, idp).pathname;
    if (path === "/.well-known/openid-configuration") return reply(res, 200, { issuer: idp, authorization_endpoint: `${idp}/authorize`, token_endpoint: `${idp}/token`, jwks_uri: `${idp}/jwks` });
    if (path === "/jwks") return reply(res, 200, { keys: [{ ...(await exportJWK(signing.publicKey)), kid: "1", alg: "RS256" }] });
    const token = await new SignJWT({ email: "ann@example.com", email_verified: true, nonce, ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "1" }).setIssuer((claims.iss as string) ?? idp).setAudience((claims.aud as string) ?? "console").setExpirationTime("5m").sign(signer);
    reply(res, 200, { id_token: token });
  }));
  api = await listen(createServer(async (req, res) => {
    apiCalls.push({ method: req.method!, url: req.url!, headers: req.headers, body: await body(req) });
    reply(res, apiStatus, apiStatus === 200 ? { tasks: [] } : { detail: { code: "x", message: "x" } });
  }));
  app = await console_();
});
beforeEach(() => {
  claims = {};
  signer = signing.privateKey;
  apiStatus = 200;
  apiCalls.length = 0;
});
afterAll(() => {
  for (const s of servers) (s.closeAllConnections(), s.close());
  rmSync(web, { recursive: true, force: true });
});

const get = (url: string, cookie = "", init: RequestInit = {}) => fetch(url, { redirect: "manual", ...init, headers: { cookie, ...(init.headers as Record<string, string>) } });
const cookieOf = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(";")[0] ?? "";

async function signIn(base = app, next = "/") {
  const started = await get(`${base}/auth/login?next=${encodeURIComponent(next)}`);
  const to = new URL(started.headers.get("location")!);
  nonce = to.searchParams.get("nonce")!;
  const done = await get(`${base}/auth/callback?code=c&state=${to.searchParams.get("state")}`, cookieOf(started, "moose_console_login"));
  return { res: done, session: cookieOf(done, "moose_console_session") };
}

describe("sign-in", () => {
  it("shows nothing without a session", async () => {
    for (const path of ["/", "/runners", `/tasks/${TASK}`]) {
      const res = await get(app + path);
      expect([res.status, res.headers.get("location")]).toEqual([302, `/auth/login?next=${encodeURIComponent(path)}`]);
    }
    for (const path of ["/api/me", "/api/v1/tasks", "/api/v1/runners", "/app.js"]) expect((await get(app + path)).status, path).toBe(401);
    expect((await get(`${app}/api/v1/tasks`, "moose_console_session=eyJlbWFpbCI6ImFAZXhhbXBsZS5jb20ifQ.AAAA")).status).toBe(401);
    expect(apiCalls).toEqual([]);
  });

  it("asks with PKCE and signs in to where the user was going", async () => {
    const started = await get(`${app}/auth/login?next=/runners`);
    const to = new URL(started.headers.get("location")!);
    expect(to.searchParams.get("code_challenge_method")).toBe("S256");
    expect(started.headers.get("set-cookie")).toContain("HttpOnly");
    const { res, session } = await signIn(app, "/runners");
    expect([res.status, res.headers.get("location")]).toEqual([302, "/runners"]);
    expect((await get(`${app}/runners`, session)).status).toBe(200);
    for (const next of ["//evil.example", "/\\evil.example", "https://evil.example", "/\t/evil.example", "/.//evil.example", "/\n\\evil.example"]) expect((await signIn(app, next)).res.headers.get("location")).toBe("/");
  });

  it("takes no login cookie for a session, and no session cookie that was altered", async () => {
    const started = await get(`${app}/auth/login`);
    const login = cookieOf(started, "moose_console_login").split("=")[1]!;
    expect((await get(`${app}/api/me`, `moose_console_session=${login}`)).status).toBe(401);
    const { session } = await signIn();
    const [head, sig] = session.split(".");
    expect((await get(`${app}/api/me`, `${head!.slice(0, -2)}AA.${sig}`)).status).toBe(401);
  });

  it.each([
    ["another domain", { email: "eve@elsewhere.test" }, 403],
    ["an unverified email", { email_verified: false }, 403],
    ["no email_verified claim", { email_verified: undefined }, 403],
    ["another request's nonce", { nonce: "other" }, 403],
    ["another audience", { aud: "someone-else" }, 502],
    ["another issuer", { iss: "https://idp.example.com" }, 502],
  ])("refuses %s", async (_what, given, status) => {
    claims = given;
    const { res, session } = await signIn();
    expect([res.status, session]).toEqual([status, ""]);
  });

  it("refuses a token signed with another key, and a callback it did not start", async () => {
    signer = other.privateKey;
    expect((await signIn()).res.status).toBe(502);
    expect((await get(`${app}/auth/callback?code=c&state=s`)).status).toBe(403);
  });

  it("requires a listed group when groups are configured", async () => {
    const base = await console_({ CONSOLE_ALLOWED_GROUPS: "sre" });
    expect((await signIn(base)).res.status).toBe(403);
    claims = { groups: ["dev"] };
    expect((await signIn(base)).res.status).toBe(403);
    claims = { groups: ["dev", "sre"] };
    expect((await signIn(base)).res.status).toBe(302);
  });
});

describe("forwarding", () => {
  it("adds the key on the server side and passes nothing of the browser's headers", async () => {
    const { session } = await signIn();
    const res = await get(`${app}/api/v1/tasks?state=failed&team=a`, session, { headers: { authorization: "Bearer mine", "x-moose-actor": "eve" } });
    expect(res.status).toBe(200);
    expect(JSON.stringify([...res.headers]) + (await res.text())).not.toContain(KEY);
    expect(apiCalls[0]).toMatchObject({ method: "GET", url: "/api/v1/tasks?state=failed&team=a" });
    expect(apiCalls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(apiCalls[0]!.headers.cookie).toBeUndefined();
    expect(apiCalls[0]!.headers["x-moose-actor"]).toBeUndefined();
  });

  it("reaches no write and no other path", async () => {
    const base = await console_({ CONSOLE_NOTES: "true" });
    const { session } = await signIn(base);
    const origin = base;
    for (const [method, path] of [["POST", `/api/v1/tasks/${TASK}/cancel`], ["POST", `/api/v1/tasks/${TASK}/retry`], ["GET", "/api/v1/stream"], ["GET", "/api/v1/write-controls"], ["DELETE", `/api/v1/tasks/${TASK}`], ["GET", "/api/v1/tasks/%2e%2e/write-controls"], ["GET", "/internal/v1/runs"]]) {
      const res = await get(base + path, session, { method, headers: { origin } });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(apiCalls).toEqual([]);
  });

  it("writes a note only when notes are on, from this origin, under the signed-in email", async () => {
    const note = (base: string, session: string, origin?: string, payload = '{"note":"hi","nextStep":"x"}') =>
      get(`${base}/api/v1/tasks/${TASK}/notes`, session, { method: "POST", body: payload, headers: origin ? { origin } : {} });
    expect((await note(app, (await signIn()).session, app)).status).toBe(404);
    const base = await console_({ CONSOLE_NOTES: "true" });
    const { session } = await signIn(base);
    expect((await note(base, session)).status).toBe(403);
    expect((await note(base, session, "https://evil.example")).status).toBe(403);
    expect((await note(base, session, base, '{"nextStep":"x"}')).status).toBe(400);
    expect(apiCalls).toEqual([]);
    expect((await note(base, session, base)).status).toBe(200);
    expect(apiCalls[0]).toMatchObject({ method: "POST", body: '{"note":"hi"}' });
    expect(apiCalls[0]!.headers["x-moose-actor"]).toBe("ann@example.com");
  });

  it("says the API is unavailable when it fails, refuses the key or cannot be reached", async () => {
    const { session } = await signIn();
    for (const status of [503, 401]) {
      apiStatus = status;
      const res = await get(`${app}/api/v1/tasks`, session);
      expect([res.status, ((await res.json()) as { detail: { code: string } }).detail.code]).toEqual([502, "api_unavailable"]);
    }
    apiStatus = 409;
    expect((await get(`${app}/api/v1/tasks`, session)).status).toBe(409);
    const down = await console_({ MOOSE_API_URL: "http://127.0.0.1:1" });
    expect((await get(`${down}/api/v1/tasks`, (await signIn(down)).session)).status).toBe(502);
  });

  it("signs out", async () => {
    expect((await get(`${app}/auth/logout`, "", { method: "POST", headers: { origin: "https://evil.example" } })).status).toBe(403);
    const res = await get(`${app}/auth/logout`, "", { method: "POST", headers: { origin: app } });
    expect([res.status, res.headers.get("set-cookie")]).toEqual([303, expect.stringContaining("Max-Age=0")]);
  });
});

describe("settings", () => {
  it.each([
    ["no key", { MOOSE_API_KEY: "" }, "MOOSE_API_KEY"],
    ["nobody named who may sign in", { CONSOLE_ALLOWED_EMAIL_DOMAINS: "" }, "CONSOLE_ALLOWED"],
    ["a short session secret", { CONSOLE_SESSION_SECRET: "short" }, "32"],
    ["a public URL over plain HTTP", { CONSOLE_PUBLIC_URL: "http://console.example.com" }, "https"],
    ["an issuer over plain HTTP", { CONSOLE_OIDC_ISSUER: "http://idp.example.com" }, "https"],
  ])("stops startup with %s", (_what, over, message) => {
    expect(() => loadConfig(env({ CONSOLE_PUBLIC_URL: "https://console.example.com", CONSOLE_OIDC_ISSUER: "https://idp.example.com", ...over }))).toThrow(message);
  });
});
