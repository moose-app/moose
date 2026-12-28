// The console's settings, all from the environment. A wrong or missing one stops startup.

export interface Config {
  port: number;
  /** The origin users open; cookies and the OIDC redirect are built from it. */
  publicUrl: URL;
  apiUrl: URL;
  apiKey: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  /** Who may sign in: every list that is set must match; at least one must be set. */
  allowedDomains: string[];
  allowedGroups: string[];
  groupsClaim: string;
  scopes: string;
  sessionSeconds: number;
  notes: boolean;
  /** A link to a conversation's trace; `{conversation}` is replaced. */
  traceUrl: string | undefined;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
export const isLoopback = (url: URL) => LOOPBACK.has(url.hostname);

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const need = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`missing required env var ${name}`);
    return value;
  };
  const list = (name: string) => (env[name] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const url = (name: string) => {
    const value = need(name);
    const parsed = URL.parse(value);
    if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) throw new Error(`${name} must be an http(s) URL`);
    return parsed;
  };
  // Tokens and cookies cross these two: plain HTTP only on this machine.
  const secure = (name: string) => {
    const parsed = url(name);
    if (parsed.protocol !== "https:" && !isLoopback(parsed)) throw new Error(`${name} must be https`);
    return parsed;
  };
  const number = (name: string, fallback: number, min: number, max: number) => {
    const n = Number(env[name] || fallback);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    return n;
  };

  const publicUrl = secure("CONSOLE_PUBLIC_URL");
  if (publicUrl.pathname !== "/") throw new Error("CONSOLE_PUBLIC_URL must be an origin, without a path");
  secure("CONSOLE_OIDC_ISSUER");
  const sessionSecret = need("CONSOLE_SESSION_SECRET");
  if (sessionSecret.length < 32) throw new Error("CONSOLE_SESSION_SECRET must be at least 32 characters");
  const allowedDomains = list("CONSOLE_ALLOWED_EMAIL_DOMAINS").map((d) => d.toLowerCase());
  const allowedGroups = list("CONSOLE_ALLOWED_GROUPS");
  if (!allowedDomains.length && !allowedGroups.length) throw new Error("set CONSOLE_ALLOWED_EMAIL_DOMAINS or CONSOLE_ALLOWED_GROUPS: not every account of the SSO may read tasks");

  return {
    port: number("CONSOLE_PORT", 8080, 1, 65535),
    publicUrl,
    apiUrl: url("MOOSE_API_URL"),
    apiKey: need("MOOSE_API_KEY"),
    // As written: the ID token's `iss` must equal it exactly.
    issuer: need("CONSOLE_OIDC_ISSUER"),
    clientId: need("CONSOLE_OIDC_CLIENT_ID"),
    clientSecret: need("CONSOLE_OIDC_CLIENT_SECRET"),
    sessionSecret,
    allowedDomains,
    allowedGroups,
    groupsClaim: env.CONSOLE_GROUPS_CLAIM?.trim() || "groups",
    scopes: env.CONSOLE_OIDC_SCOPES?.trim() || "openid email",
    sessionSeconds: number("CONSOLE_SESSION_HOURS", 8, 1, 24) * 3600,
    notes: env.CONSOLE_NOTES === "true",
    traceUrl: env.CONSOLE_TRACE_URL?.trim() || undefined,
  };
}
