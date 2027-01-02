import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, listen as start } from "../server/app.js";
import { loadConfig } from "../server/config.js";

const KEY = "k".repeat(40);
const TASK = "00000000-0000-4000-8000-000000000001";
const web = mkdtempSync(join(tmpdir(), "console-web-"));
for (const [name, body] of [
  ["index.html", "<title>index</title>"],
  ["app.js", "js"],
  ["app.css", "css"],
])
  writeFileSync(join(web, name!), body!);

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

const free = () =>
  new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => r(port));
    });
  });

async function console_(over: Record<string, string> = {}): Promise<string> {
  const port = await free();
  const cfg = loadConfig(env({ CONSOLE_PUBLIC_URL: `http://127.0.0.1:${port}`, MOOSE_API_URL: api, ...over }));
  const server = createApp(cfg, web, { info: () => {}, warn: () => {} });
  servers.push(server);
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  return `http://127.0.0.1:${port}`;
}

let api = "";
beforeAll(async () => {
  idp = await listen(
    createServer(async (req, res) => {
      const path = new URL(req.url!, idp).pathname;
      if (path === "/.well-known/openid-configuration") return reply(res, 200, { issuer: idp, authorization_endpoint: `${idp}/authorize`, token_endpoint: `${idp}/token`, jwks_uri: `${idp}/jwks` });
      if (path === "/jwks") return reply(res, 200, { keys: [{ ...(await exportJWK(signing.publicKey)), kid: "1", alg: "RS256" }] });
      const token = await new SignJWT({ email: "ann@example.com", email_verified: true, nonce, ...claims })
        .setProtectedHeader({ alg: "RS256", kid: "1" })
        .setIssuer((claims.iss as string) ?? idp)
        .setAudience((claims.aud as string) ?? "console")
        .setExpirationTime("5m")
        .sign(signer);
      reply(res, 200, { id_token: token });
    }),
  );
  api = await listen(
    createServer(async (req, res) => {
      apiCalls.push({ method: req.method!, url: req.url!, headers: req.headers, body: await body(req) });
      reply(res, apiStatus, apiStatus === 200 ? { tasks: [] } : { detail: { code: "x", message: "x" } });
    }),
  );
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
/** The cookie whose name starts with `prefix` and that the answer sets, not clears. */
const cookieOf = (res: Response, prefix: string) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .find((c) => c.startsWith(prefix) && !c.endsWith("=")) ?? "";

async function signIn(base = app, next = "/") {
  const started = await get(`${base}/auth/login?next=${encodeURIComponent(next)}`);
  const to = new URL(started.headers.get("location")!);
  nonce = to.searchParams.get("nonce")!;
  const done = await get(`${base}/auth/callback?code=c&state=${to.searchParams.get("state")}`, cookieOf(started, "moose_console_login_"));
  return { res: done, session: cookieOf(done, "moose_console_session") };
}

describe("sign-in", () => {
  it("shows nothing without a session", async () => {
    for (const path of ["/", "/runners", `/tasks/${TASK}`, `/flows/${TASK}`, "/flows?about=OPS-1"]) {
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
    for (const next of ["//evil.example", "/\\evil.example", "https://evil.example", "/\t/evil.example", "/.//evil.example", "/\n\\evil.example"])
      expect((await signIn(app, next)).res.headers.get("location")).toBe("/");
  });

  it("takes no login cookie for a session, and no session cookie that was altered", async () => {
    const started = await get(`${app}/auth/login`);
    const login = cookieOf(started, "moose_console_login_").split("=")[1]!;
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

  it("signs in two sign-ins started side by side, in either order", async () => {
    const start = async () => {
      const res = await get(`${app}/auth/login`);
      const to = new URL(res.headers.get("location")!);
      return { cookie: cookieOf(res, "moose_console_login_"), state: to.searchParams.get("state")!, nonce: to.searchParams.get("nonce")! };
    };
    const [first, second] = [await start(), await start()];
    const jar = `${first.cookie}; ${second.cookie}`;
    for (const one of [first, second]) {
      nonce = one.nonce;
      expect((await get(`${app}/auth/callback?code=c&state=${one.state}`, jar)).status).toBe(302);
    }
  });

  it("keeps only the latest few unfinished sign-ins", async () => {
    let jar: string[] = [];
    for (let i = 0; i < 9; i++) {
      const res = await get(`${app}/auth/login`, jar.join("; "));
      for (const set of res.headers.getSetCookie()) {
        const pair = set.split(";")[0]!;
        jar = jar.filter((c) => c.split("=")[0] !== pair.split("=")[0]);
        if (!pair.endsWith("=")) jar.push(pair);
      }
    }
    expect(jar).toHaveLength(5);
  });

  it("names the SSO's refusal, logs its description and offers a way back", async () => {
    const logged: object[] = [];
    const port = await free();
    const base = `http://127.0.0.1:${port}`;
    const server = createApp(loadConfig(env({ CONSOLE_PUBLIC_URL: base })), web, { info: () => {}, warn: (o) => logged.push(o) });
    servers.push(server);
    await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
    const started = await get(`${base}/auth/login`);
    const state = new URL(started.headers.get("location")!).searchParams.get("state");
    const res = await get(`${base}/auth/callback?error=access_denied&error_description=not+assigned&state=${state}`, cookieOf(started, "moose_console_login_"));
    const shown = await res.text();
    expect([res.status, shown]).toEqual([403, expect.stringContaining("the SSO answered access_denied")]);
    expect(shown).toContain('<a href="/">');
    expect(JSON.stringify(logged)).toContain("access_denied: not assigned");
    const markup = await get(`${base}/auth/callback?error=%3Cscript%3E&state=${state}`, cookieOf(started, "moose_console_login_"));
    expect(await markup.text()).not.toContain("<script>");
  });

  it("ends a session when its hours are over", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const base = await console_({ CONSOLE_SESSION_HOURS: "1" });
      const { session } = await signIn(base);
      vi.advanceTimersByTime(3599_000);
      expect((await get(`${base}/api/me`, session)).status).toBe(200);
      vi.advanceTimersByTime(2000);
      expect((await get(`${base}/api/me`, session)).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("signs in an address with an apostrophe, and records its note under a name the API takes", async () => {
    claims = { email: "o'brien@example.com" };
    const base = await console_({ CONSOLE_NOTES: "true" });
    const { session } = await signIn(base);
    expect(((await (await get(`${base}/api/me`, session)).json()) as { email: string }).email).toBe("o'brien@example.com");
    await get(`${base}/api/v1/tasks/${TASK}/notes`, session, { method: "POST", body: '{"note":"hi"}', headers: { origin: base } });
    expect(apiCalls.at(-1)!.headers["x-moose-actor"]).toBe("o:27brien@example.com");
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

  it("forwards the read of a flow and serves its page", async () => {
    const { session } = await signIn(app, `/flows/${TASK}`);
    const query = `/api/v1/flows?about=${encodeURIComponent("https://example.com/a/-/merge_requests/1?x=1&y=2")}`;
    expect((await get(app + query, session)).status).toBe(200);
    expect(apiCalls[0]).toMatchObject({ method: "GET", url: query });
    for (const path of ["/flows", "/flows?about=OPS-1", `/flows/${TASK}`]) expect([path, (await get(app + path, session)).status]).toEqual([path, 200]);
    for (const path of [`/api/v1/flows/${TASK}`, "/flows/x", `/flows/${TASK}/x`]) expect([path, (await get(app + path, session)).status]).toEqual([path, 404]);
  });

  it("says that an older Moose serves no flows", async () => {
    const { session } = await signIn();
    apiStatus = 404;
    const res = await get(`${app}/api/v1/flows?about=OPS-1`, session);
    expect([res.status, await res.json()]).toEqual([502, { detail: { code: "not_supported", message: expect.stringContaining("older than this console") } }]);
    expect((await get(`${app}/api/v1/tasks/${TASK}`, session)).status).toBe(404);
  });

  it("reaches no write and no other path", async () => {
    const base = await console_({ CONSOLE_NOTES: "true" });
    const { session } = await signIn(base);
    const origin = base;
    for (const [method, path] of [
      ["POST", `/api/v1/tasks/${TASK}/cancel`],
      ["POST", `/api/v1/tasks/${TASK}/retry`],
      ["GET", "/api/v1/stream"],
      ["GET", "/api/v1/write-controls"],
      ["DELETE", `/api/v1/tasks/${TASK}`],
      ["GET", "/api/v1/tasks/%2e%2e/write-controls"],
      ["GET", "/internal/v1/runs"],
    ]) {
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

describe("port-forward mode", () => {
  const local = (over: Record<string, string> = {}) => loadConfig({ CONSOLE_AUTH: "port-forward", MOOSE_API_URL: api, MOOSE_API_KEY: KEY, ...over });
  async function started(over: Record<string, string> = {}) {
    const cfg = local({ CONSOLE_PORT: String(await free()), ...over });
    const server = createApp(cfg, web, { info: () => {}, warn: () => {} });
    servers.push(server);
    await new Promise<void>((r) => start(server, cfg, r));
    return { server, port: cfg.port, base: `http://127.0.0.1:${cfg.port}` };
  }
  /** fetch cannot set Host. */
  const asHost = (port: number, host: string, path: string) =>
    new Promise<number>((resolve, reject) => {
      request({ host: "127.0.0.1", port, path, headers: { host } }, (res) => (res.resume(), resolve(res.statusCode!)))
        .on("error", reject)
        .end();
    });

  it("listens on loopback only", async () => {
    const { server } = await started();
    expect((server.address() as AddressInfo).address).toBe("127.0.0.1");
  });

  it("reads with no sign-in, keeps the key and takes no write", async () => {
    const { base } = await started();
    expect((await get(`${base}/`)).status).toBe(200);
    expect(await (await get(`${base}/api/me`)).json()).toEqual({ email: "", notes: false, traceUrl: null });
    const res = await get(`${base}/api/v1/tasks`);
    expect(res.status).toBe(200);
    expect(JSON.stringify([...res.headers]) + (await res.text())).not.toContain(KEY);
    apiCalls.length = 0;
    expect((await get(`${base}/api/v1/tasks/${TASK}/notes`, "", { method: "POST", body: '{"note":"hi"}', headers: { origin: base } })).status).toBe(404);
    for (const path of ["/auth/login", "/auth/callback"]) expect((await get(base + path)).status, path).toBe(404);
    expect(apiCalls).toEqual([]);
  });

  it("answers only to a local Host", async () => {
    const { port } = await started();
    for (const host of ["localhost", "localhost:9000", "127.0.0.1:8080", "LocalHost:8080"]) expect(await asHost(port, host, "/api/v1/tasks"), host).toBe(200);
    apiCalls.length = 0;
    for (const host of ["evil.example", "localhost.evil.example", "127.0.0.1.evil.example:8080", "evil.example:80@localhost", "[::1]:8080", "10.0.0.1:8080"]) {
      for (const path of ["/", "/api/v1/tasks", "/healthz"]) expect(await asHost(port, host, path), `${host} ${path}`).toBe(403);
    }
    expect(apiCalls).toEqual([]);
  });

  it("is never entered for missing SSO settings", () => {
    expect(() => loadConfig({ MOOSE_API_URL: api, MOOSE_API_KEY: KEY, CONSOLE_PUBLIC_URL: "http://localhost:8080" })).toThrow("CONSOLE_OIDC_ISSUER");
  });

  it.each([
    ["an SSO issuer", { CONSOLE_OIDC_ISSUER: "https://idp.example.com" }, "CONSOLE_OIDC_ISSUER"],
    ["a client secret", { CONSOLE_OIDC_CLIENT_SECRET: "x" }, "CONSOLE_OIDC_CLIENT_SECRET"],
    ["an allow list", { CONSOLE_ALLOWED_GROUPS: "sre" }, "CONSOLE_ALLOWED_GROUPS"],
    ["notes", { CONSOLE_NOTES: "true" }, "CONSOLE_NOTES"],
    ["a public URL elsewhere", { CONSOLE_PUBLIC_URL: "https://console.example.com" }, "localhost"],
    ["a misspelled mode", { CONSOLE_AUTH: "none" }, "oidc or port-forward"],
  ])("stops startup with %s", (_what, over, message) => {
    expect(() => local(over)).toThrow(message);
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
