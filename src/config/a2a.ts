import { z } from "zod";

// Other teams' agents that Moose calls directly over A2A (docs/design/031). Strict keys: a typo must fail at startup.

const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** Questions and answers cross in the clear over http: only to this host or a Service of the cluster. */
function mayUseHttp(host: string): boolean {
  return host === "127.0.0.1" || host === "[::1]" || (!host.includes(".") && !host.startsWith("[")) || /\.svc(\.cluster\.local)?$/.test(host);
}

const urlSchema = z.url({ protocol: /^https?$/, abort: true }).superRefine((v, ctx) => {
  const u = new URL(v);
  if (u.protocol === "http:" && !mayUseHttp(u.hostname)) ctx.addIssue({ code: "custom", message: "must be https, unless it is in the cluster or on this host" });
  if (u.username || u.password) ctx.addIssue({ code: "custom", message: "must not hold credentials: use tokenFromEnv" });
});

const agentSchema = z.strictObject({
  displayName: z.string().min(1).max(60),
  description: z.string().min(1).max(600), // reviewed text; never the agent card's
  notFor: z.string().max(300).default(""),
  // The JSON-RPC endpoint of A2A 1.0.
  url: urlSchema,
  tokenFromEnv: z.string().regex(ENV_NAME).optional(),
  // The runs that may ask it; routine runs never do.
  entries: z
    .array(z.enum(["triage", "slack", "o2"]))
    .min(1)
    .default(["triage", "slack", "o2"]),
  mode: z
    .array(z.enum(["delegate", "consult"]))
    .min(1)
    .default(["consult"]), // consult: ask_agent in runs; delegate: a router route
  // Slack and triage places; both empty: everywhere.
  allowedChannels: z.array(z.string().min(1)).default([]),
  allowedDmUsers: z.array(z.string().min(1)).default([]),
  timeoutSec: z.number().int().min(15).max(3600).default(1200),
  // An answer that comes after the run is posted in the thread; needs database.
  lateAnswers: z.boolean().default(false),
});

export type A2aAgentConfig = z.infer<typeof agentSchema>;

export const a2aSchema = z.strictObject({ agents: z.record(z.string().regex(NAME), agentSchema).default({}) }).prefault({});

/** `taken`: the names of routes and of agents reached another way. */
export function a2aIssues(cfg: { a2a: z.infer<typeof a2aSchema>; database?: unknown }, taken: ReadonlySet<string>): { path: string[]; message: string }[] {
  const issues: { path: string[]; message: string }[] = [];
  for (const [name, a] of Object.entries(cfg.a2a.agents)) {
    if (taken.has(name)) issues.push({ path: ["a2a", "agents", name], message: `"${name}" is also a route's or another agent's name` });
    if (a.lateAnswers && !cfg.database) issues.push({ path: ["a2a", "agents", name, "lateAnswers"], message: "needs database: what is waited for is kept in PostgreSQL" });
  }
  return issues;
}

export function a2aTokens(env: NodeJS.ProcessEnv, cfg: z.infer<typeof a2aSchema>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, a] of Object.entries(cfg.agents)) {
    if (!a.tokenFromEnv) continue;
    const token = env[a.tokenFromEnv];
    if (!token) throw new Error(`a2a.agents.${name}.tokenFromEnv: missing or empty env var ${a.tokenFromEnv}`);
    out[name] = token;
  }
  return out;
}
