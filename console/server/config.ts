// The console's settings, all from the environment. A wrong or missing one stops startup.

export interface Config {
  port: number;
  /** No sign-in: whoever reaches the port reads, so it listens on loopback only, for `kubectl port-forward`. */
  portForward: boolean;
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

/** The names a forwarded port is opened under. */
export const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

const SIGN_IN_ONLY = [
  "CONSOLE_OIDC_ISSUER",
  "CONSOLE_OIDC_CLIENT_ID",
  "CONSOLE_OIDC_CLIENT_SECRET",
  "CONSOLE_OIDC_SCOPES",
  "CONSOLE_GROUPS_CLAIM",
  "CONSOLE_ALLOWED_EMAIL_DOMAINS",
  "CONSOLE_ALLOWED_GROUPS",
  "CONSOLE_SESSION_SECRET",
];

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const need = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`missing required env var ${name}`);
    return value;
  };
  const list = (name: string) =>
    (env[name] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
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

  // Only this exact word turns sign-in off: missing OIDC settings never do.
  const mode = env.CONSOLE_AUTH?.trim() || "oidc";
  if (mode !== "oidc" && mode !== "port-forward") throw new Error("CONSOLE_AUTH must be oidc or port-forward");
  const port = number("CONSOLE_PORT", 8080, 1, 65535);
  const origin = (value: URL) => {
    if (value.pathname !== "/") throw new Error("CONSOLE_PUBLIC_URL must be an origin, without a path");
    return value;
  };
  const common = () => ({
    port,
    apiUrl: url("MOOSE_API_URL"),
    apiKey: need("MOOSE_API_KEY"),
    traceUrl: env.CONSOLE_TRACE_URL?.trim() || undefined,
  });

  if (mode === "port-forward") {
    const set = SIGN_IN_ONLY.filter((name) => env[name]?.trim());
    if (set.length) throw new Error(`CONSOLE_AUTH=port-forward has no sign-in: unset ${set.join(", ")}`);
    if (env.CONSOLE_NOTES === "true") throw new Error("CONSOLE_AUTH=port-forward allows no writes: unset CONSOLE_NOTES");
    const publicUrl = origin(env.CONSOLE_PUBLIC_URL?.trim() ? url("CONSOLE_PUBLIC_URL") : new URL(`http://localhost:${port}`));
    if (!LOCAL_HOSTS.has(publicUrl.hostname)) throw new Error("CONSOLE_AUTH=port-forward needs a localhost CONSOLE_PUBLIC_URL, or none");
    return {
      ...common(),
      portForward: true,
      publicUrl,
      notes: false,
      issuer: "",
      clientId: "",
      clientSecret: "",
      sessionSecret: "",
      allowedDomains: [],
      allowedGroups: [],
      groupsClaim: "",
      scopes: "",
      sessionSeconds: 0,
    };
  }

  const publicUrl = origin(secure("CONSOLE_PUBLIC_URL"));
  secure("CONSOLE_OIDC_ISSUER");
  const sessionSecret = need("CONSOLE_SESSION_SECRET");
  if (sessionSecret.length < 32) throw new Error("CONSOLE_SESSION_SECRET must be at least 32 characters");
  const allowedDomains = list("CONSOLE_ALLOWED_EMAIL_DOMAINS").map((d) => d.toLowerCase());
  const allowedGroups = list("CONSOLE_ALLOWED_GROUPS");
  if (!allowedDomains.length && !allowedGroups.length) throw new Error("set CONSOLE_ALLOWED_EMAIL_DOMAINS or CONSOLE_ALLOWED_GROUPS: not every account of the SSO may read tasks");

  return {
    ...common(),
    portForward: false,
    publicUrl,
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
  };
}
