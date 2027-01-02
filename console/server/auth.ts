import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { isLoopback, type Config } from "./config.js";

// Company SSO: OpenID Connect's authorization code flow with PKCE. The session is a signed cookie, so that any replica
// reads it; it lasts until it expires, so a removed account keeps reading for at most CONSOLE_SESSION_HOURS.

const LOGIN_SECONDS = 600;
const MAX_LOGINS = 5;
const OIDC_MS = 5000;

export interface User {
  email: string;
}

const random = () => randomBytes(32).toString("base64url");
const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;

export class Refused extends Error {
  /** `detail` is for the log only. */
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

export function createAuth(cfg: Config) {
  const https = cfg.publicUrl.protocol === "https:";
  // `__Host-` needs Secure, which only HTTPS gives.
  const name = (kind: string) => `${https ? "__Host-" : ""}moose_console_${kind}`;
  /** Each sign-in started has its own cookie, so that two tabs do not spoil each other's. */
  const loginName = (state: string) => `login_${state.slice(0, 16).replace(/[^A-Za-z0-9_-]/g, "")}`;
  const cookies = (req: IncomingMessage) => (req.headers.cookie ?? "").split(";").map((c) => c.trim());
  const redirectUri = new URL("/auth/callback", cfg.publicUrl).href;

  const mac = (text: string) => createHmac("sha256", cfg.sessionSecret).update(text).digest();
  /** The kind is signed too: a login cookie is no session. */
  function seal(kind: string, value: object, seconds: number): string {
    const body = Buffer.from(JSON.stringify({ ...value, exp: Math.floor(Date.now() / 1000) + seconds })).toString("base64url");
    return `${body}.${mac(`${kind}.${body}`).toString("base64url")}`;
  }
  function open(kind: "session" | "login", req: IncomingMessage, at: string = kind): Record<string, unknown> | undefined {
    const prefix = `${name(at)}=`;
    const cookie = cookies(req).find((c) => c.startsWith(prefix));
    const [body, signature] = cookie?.slice(prefix.length).split(".") ?? [];
    if (!body || !signature) return undefined;
    const given = Buffer.from(signature, "base64url");
    const want = mac(`${kind}.${body}`);
    if (given.length !== want.length || !timingSafeEqual(given, want)) return undefined;
    const value = JSON.parse(Buffer.from(body, "base64url").toString()) as Record<string, unknown>;
    return Number(value.exp) * 1000 > Date.now() ? value : undefined;
  }
  const cookie = (kind: string, value: string, seconds: number) => `${name(kind)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${https ? "; Secure" : ""}`;

  interface Provider {
    authorization: URL;
    token: URL;
    keys: ReturnType<typeof createRemoteJWKSet>;
  }
  let provider: Promise<Provider> | undefined;
  /** Read on the first sign-in, and again after a failure. */
  function discover(): Promise<Provider> {
    provider ??= (async () => {
      const res = await fetch(`${cfg.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(OIDC_MS) });
      if (!res.ok) throw new Error(`OIDC discovery: ${res.status}`);
      const doc = (await res.json()) as Record<string, unknown>;
      if (doc.issuer !== cfg.issuer) throw new Error("OIDC discovery names another issuer");
      const endpoint = (key: string) => {
        const url = new URL(String(doc[key]));
        if (url.protocol !== "https:" && !isLoopback(url)) throw new Error(`OIDC ${key} must be https`);
        return url;
      };
      return { authorization: endpoint("authorization_endpoint"), token: endpoint("token_endpoint"), keys: createRemoteJWKSet(endpoint("jwks_uri"), { timeoutDuration: OIDC_MS }) };
    })().catch((err: unknown) => {
      provider = undefined;
      throw err;
    });
    return provider;
  }

  function user(claims: JWTPayload): User {
    const email = claims.email;
    if (!str(email) || !/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9.-]+$/.test(email) || email.length > 100) throw new Refused("the account has no usable email");
    if (claims.email_verified !== true) throw new Refused("the account's email is not verified");
    const lower = email.toLowerCase();
    if (cfg.allowedDomains.length && !cfg.allowedDomains.includes(lower.slice(lower.lastIndexOf("@") + 1))) throw new Refused("this email domain is not allowed");
    if (cfg.allowedGroups.length) {
      const claim = claims[cfg.groupsClaim];
      const groups = Array.isArray(claim) ? claim : [claim];
      if (!cfg.allowedGroups.some((g) => groups.includes(g))) throw new Refused("the account is in no allowed group");
    }
    return { email: lower };
  }

  return {
    session(req: IncomingMessage): User | undefined {
      const value = open("session", req);
      return str(value?.email) ? { email: value.email } : undefined;
    },

    /** Sends the browser to the SSO, to come back to `next`. */
    async login(req: IncomingMessage, res: ServerResponse, next: string): Promise<void> {
      const { authorization } = await discover();
      const state = random();
      const nonce = random();
      const verifier = random();
      // A path of this site only, resolved as the browser would: it drops tabs and newlines and reads `\` as `/`.
      const asked = next.length <= 500 ? URL.parse(next, cfg.publicUrl) : null;
      const path = asked?.origin === cfg.publicUrl.origin && !asked.pathname.startsWith("//") ? asked.pathname + asked.search : "/";
      const url = new URL(authorization);
      for (const [k, v] of Object.entries({
        response_type: "code",
        client_id: cfg.clientId,
        redirect_uri: redirectUri,
        scope: cfg.scopes,
        state,
        nonce,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      }))
        url.searchParams.set(k, v);
      // Only the latest few are kept: the browser's header must stay small.
      const prefix = name("login_");
      const old = cookies(req)
        .filter((c) => c.startsWith(prefix))
        .map((c) => c.slice(prefix.length - "login_".length, c.indexOf("=")))
        .slice(0, -(MAX_LOGINS - 1));
      const set = cookie(loginName(state), seal("login", { state, nonce, verifier, next: path }, LOGIN_SECONDS), LOGIN_SECONDS);
      res.writeHead(302, { location: url.href, "set-cookie": [set, ...old.map((kind) => cookie(kind.replace(/^.*?(?=login_)/, ""), "", 0))] }).end();
    },

    /** The SSO's answer: signs the user in, or throws Refused. */
    async callback(req: IncomingMessage, res: ServerResponse, query: URLSearchParams): Promise<User> {
      const state = query.get("state") ?? "";
      const pending = open("login", req, loginName(state));
      const stale = () => new Refused("this sign-in is stale or was not started here; try again");
      if (!pending || state !== pending.state) throw stale();
      const error = query.get("error");
      if (error) {
        const shown = /^[A-Za-z0-9_.-]{1,64}$/.test(error) ? error : "an error";
        throw new Refused(`the SSO answered ${shown}`, `${error}: ${query.get("error_description") ?? ""}`.slice(0, 300));
      }
      const code = query.get("code");
      if (!code) throw stale();
      const { token, keys } = await discover();
      const basic = Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`).toString("base64");
      const answer = await fetch(token, {
        method: "POST",
        headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: String(pending.verifier) }),
        redirect: "error",
        signal: AbortSignal.timeout(OIDC_MS),
      });
      if (!answer.ok) throw new Error(`OIDC token endpoint: ${answer.status}`);
      const { id_token } = (await answer.json()) as { id_token?: unknown };
      if (!str(id_token)) throw new Error("OIDC token endpoint gave no id_token");
      const { payload } = await jwtVerify(id_token, keys, { issuer: cfg.issuer, audience: cfg.clientId, requiredClaims: ["exp"] });
      if (payload.nonce !== pending.nonce) throw new Refused("the sign-in answer is for another request");
      const who = user(payload);
      res
        .writeHead(302, {
          location: String(pending.next),
          "set-cookie": [cookie("session", seal("session", who, cfg.sessionSeconds), cfg.sessionSeconds), cookie(loginName(state), "", 0)],
        })
        .end();
      return who;
    },

    logoutCookie: () => cookie("session", "", 0),
  };
}
