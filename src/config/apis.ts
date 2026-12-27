import { z } from "zod";

// APIs an agent route may read and propose changes to (docs/design/024-api-operations.md). What may be read or proposed
// is decided by each API's OpenAPI document and its rules file, never by this configuration alone.

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "the name of an env var");
/** A Slack user, or a user group (its members need the usergroups:read scope). */
const slackPeople = z.string().regex(/^[UWS][A-Z0-9]{2,}$/, "a Slack user id (U...) or user group id (S...)");

/** A URL's own user and password would be a credential in the configuration, and in every error about it. */
const httpUrl = z.url({ protocol: /^https?$/ }).refine((u) => !/^https?:\/\/[^/?#]*@/i.test(u), "a URL without a user or password: use headersFromEnv");

export const apisSchema = z
  .record(
    z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes"),
    z.strictObject({
      // Shown on a proposal, with the host of baseUrl.
      environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "a name such as production or staging"),
      production: z.boolean().default(true),
      baseUrl: httpUrl,
      // The OpenAPI 3 document, JSON or YAML. Gets headersFromEnv only on baseUrl's own origin.
      spec: httpUrl,
      // Request headers whose values come from env vars: a read-only credential. Never the value itself.
      headersFromEnv: z.record(z.string().regex(/^[A-Za-z0-9-]+$/, "a header name"), envName).default({}),
      // JSON pointer into an operation of the document; `true` there marks it as a read, besides every GET.
      readHint: z.string().regex(/^\/./, "a JSON pointer such as /x-example/readOnly").optional(),
      // The rules file; its lock file is beside it, `<rules>.lock.json`. Without either the API is off.
      rules: z.string().min(1),
    }),
  )
  .default({});

/** What a route of `routes` may add for APIs; see `apiIssues` for how they depend on each other. */
export const apiRouteKeys = {
  // The only APIs its runs may use.
  apis: z.array(z.string().min(1)).default([]),
  // What its runs may propose, and who approves it. There is no list for all routes.
  actions: z.strictObject({ api_change: z.strictObject({ approvers: z.array(slackPeople).min(1) }).optional() }).default({}),
  // Serve its allowedChannels without being mentioned. quietFor: people who also handle requests there, `approvers` for
  // the route's own; once one of them replies in a thread, the bot posts nothing more there until it is mentioned.
  listen: z.strictObject({ quietFor: z.union([z.literal("approvers"), z.array(slackPeople)]) }).optional(),
  // false: text copied from tool results is removed from what the model writes, for channels with a wider audience
  // than the data. Has to be chosen for a route with `apis`.
  quoteToolText: z.boolean().optional(),
};

type RouteApiConfig = z.infer<z.ZodObject<typeof apiRouteKeys>>;

export interface ApiIssuesConfig {
  apis: z.infer<typeof apisSchema>;
  slack: { allowedChannels: string[] };
  routes: Record<string, RouteApiConfig & { mcp: string[]; allowedChannels: string[]; ephemeral: boolean }>;
  mcp: { servers: { name: string; readOnly: boolean }[]; requester: { emailDomains: string[] } };
}

/** The people a listening route stays quiet for. */
export const quietFor = (r: Pick<RouteApiConfig, "listen" | "actions">): string[] =>
  r.listen === undefined ? [] : r.listen.quietFor === "approvers" ? (r.actions.api_change?.approvers ?? []) : r.listen.quietFor;

/** Whether a route sets any of the keys above: a built-in route may not. */
export const usesApiKeys = (r: RouteApiConfig): boolean =>
  r.apis.length > 0 || r.actions.api_change !== undefined || r.listen !== undefined || r.quoteToolText !== undefined;

/** Cross-checks of the agent routes; `builtin` names the routes they do not apply to. */
export function apiIssues(cfg: ApiIssuesConfig, builtin: readonly string[]): { path: (string | number)[]; message: string }[] {
  const out: { path: (string | number)[]; message: string }[] = [];
  const routes = Object.entries(cfg.routes).filter(([name]) => !builtin.includes(name));
  const readOnly = new Set(cfg.mcp.servers.filter((s) => s.readOnly).map((s) => s.name));
  const listening = new Map<string, string>();
  const proposing = new Map<string, string>();
  for (const [name, r] of routes) {
    const issue = (path: (string | number)[], message: string) => out.push({ path: ["routes", name, ...path], message });
    r.apis.forEach((a, i) => {
      if (!Object.hasOwn(cfg.apis, a)) issue(["apis", i], `API "${a}" is not in apis`);
    });
    if (r.apis.length && r.quoteToolText === undefined) {
      issue(["quoteToolText"], "a route with apis has to choose: false when its channels have a wider audience than the data, else true");
    }
    if (r.actions.api_change) {
      const at = ["actions", "api_change"];
      if (!r.apis.length) issue(at, "needs apis: the ones it may propose changes to");
      // The approvers have to see the proposal, and only they decide who that is: not the wording of a request.
      if (!r.allowedChannels.length) issue(at, "needs allowedChannels: the approvers have to see the proposal");
      if (r.ephemeral) issue(at, "a route with ephemeral: true cannot propose changes: only the asker would see them");
      if (!cfg.mcp.requester.emailDomains.length) issue(at, "needs mcp.requester.emailDomains: only people of these domains may propose changes");
      r.mcp.forEach((m, i) => {
        if (!readOnly.has(m)) issue(["mcp", i], `MCP server "${m}" needs readOnly: true on a route with actions: its tools would write without an approval`);
      });
      // Where two routes are open the router's model picks one, and with it the approvers.
      for (const api of new Set(r.apis)) {
        for (const channel of new Set(r.allowedChannels)) {
          const key = `${api} ${channel}`;
          const other = proposing.get(key);
          if (other !== undefined) issue(["allowedChannels"], `route "${other}" may propose changes to "${api}" in channel ${channel} too: each channel needs one route, whose approvers decide`);
          else proposing.set(key, name);
        }
      }
    }
    if (r.listen) {
      if (!r.allowedChannels.length) issue(["listen"], "needs allowedChannels: the channels to listen in");
      if (r.listen.quietFor === "approvers" && !r.actions.api_change) issue(["listen", "quietFor"], "approvers: the route has none (actions.api_change.approvers); list the people");
      for (const channel of new Set(r.allowedChannels)) {
        const other = listening.get(channel);
        if (other !== undefined) issue(["listen"], `route "${other}" listens in channel ${channel} too: a channel has one listening route`);
        else listening.set(channel, name);
        if (cfg.slack.allowedChannels.length && !cfg.slack.allowedChannels.includes(channel)) issue(["listen"], `channel ${channel} is not in slack.allowedChannels: nothing there would be answered`);
      }
    }
  }
  return out;
}
