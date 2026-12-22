# neotags — Design 017: MCP servers that authenticate the requester

Status: **built** · Date: 2026-12-21 · Amends: none · Related: 015 (peer agents, whose relay also signs requester JWTs with its own key)

A route can give an agent run the tools of an MCP server that must know **who** is asking. With `auth: requester` the
bot does not call the server as one shared service account. For every tool call it signs a short-lived JWT that names
the Slack user behind the request (`sub`, `email`), and the server decides what that person may do. This design
covers the config, the token, the identity checks, and the privacy rules on the reply.

```yaml
mcp:
  servers:
    - name: tools
      url: https://tools.example.com/mcp
      auth: requester
      audience: tools            # optional, default the server name
      allowTools: [SearchSQL]
      argAllow: { manage_rules: { operation: [list, get] } }
      argPatternAllow: { gateway_get: { path: ["/api/v1/items/"] } }
  requester:
    issuer: moose-requester      # optional, default bot.name; must differ from the peer relay's issuer
    tokenTtlSec: 30              # 5..60, default 30
    emailDomains: [example.com]  # required (non-empty) when any server has auth: requester

routes:
  ask-tools:
    description: Search production data           # what the router chooses by
    packs: [ops-check]
    mcp: [tools]                                  # only this route's servers are listed to it
    ephemeral: true                               # required for a channel route with a requester server
    linkHosts: []                                 # optional; hosts whose links may stay in answers of this route
    allowedChannels: [C0123456789]
```

The signing key is `MCP_REQUESTER_SIGNING_KEY` (PKCS#8 PEM Ed25519, make one with `openssl genpkey -algorithm
ed25519`); `MCP_REQUESTER_NEXT_SIGNING_KEY` is optional for rotation. Both are required only when a server has `auth:
requester`, and must be distinct from the peer relay's key.

## 1. Why

A shared service account makes every run see every row the account can see. Some servers can do better: they know
the directory entry for each person and can trim answers, or allow writes, per requester. To use that, the server
needs a trustworthy name for the person behind each request, and the bot must not turn into a confused deputy that
lets one person through another's permissions or publishes an answer built from them.

The token is signed by the bot and verified by the server. The bot stays the only authority on which Slack user asked;
the server stays the only authority on what that user may do. Neither trusts model text for either.

## 2. Trust model

- **The requester is the Slack event's user.** Identity comes from `task.actor.id`, the authenticated Slack user id
  on the event, and from `users.info` for that id. The model never sees or sets the identity; a prompt like "run this
  as U1" changes nothing.
- **The bot is the identity provider, not an authorizer.** It signs a name; the MCP server applies its own policy.
  `audience` lets the server name itself in the token; `allowTools`, `argAllow` and `argPatternAllow` still bound
  what the model can send.
- **Short-lived and per-request.** Every HTTP request the run's client makes to a requester server carries a new JWT
  (including the tool listing, the POST, the GET stream and a DELETE), with its own `jti` and `iat`. Nothing is cached
  across requests or runs. The default lifetime is 30 s and the signer refuses more than 60 s.
- **The server's own key check is the boundary.** A requester server knows the bot's public key from its JWKS
  (`mcp.requester` publishes the current and next key, so rotation does not break runs) and must verify the
  signature, `iss`, `aud`, `exp`/`nbf` and `sub`/`email` claims itself. The bot's checks below only refuse obvious
  non-humans early; a server that must be strict repeats them.

## 3. JWT claims

EdDSA over Ed25519, header `{ alg: "EdDSA", typ: "JWT", kid }`, claims:

| Claim | Value |
|---|---|
| `iss` | `mcp.requester.issuer`, else `bot.name`. Distinct from the peer relay's issuer when that relay is on. |
| `aud` | the server's `audience`, else the server's `name` in `mcp.servers` |
| `sub` | `slack:<userId>` (Slack user id, not a display name) |
| `email` | the email in the asker's Slack profile, trimmed and lowercased |
| `iat` | signing time, seconds |
| `nbf` | `iat - 5` (clock skew allowance) |
| `exp` | `iat + tokenTtlSec`, capped at 60 s |
| `jti` | a random UUID per request |
| `run` | the run id, when the run has one; for the server's audit log, never an authorization input |

The JWKS is `{ keys: [current, next?] }`, one key when there is no next key or it is the same key. The signer's key
must parse as Ed25519 and differ from the peer relay's signing key: the requester token and a peer relay token are
different kinds of bearer and must never share an issuer or key.

## 4. Identity checks

Before a route that lists any requester server submits a run, the bot resolves the requester through
`SlackReader.userIdentity` (`users.info`) and checks the result. A failure is a refusal: no run is submitted, the
asker gets a generic refusal as an ephemeral message in a channel (or as a DM reply), and the log records the reason
without the email. Nothing is retried and no fallback identity exists.

| Check | Refuse reason |
|---|---|
| no Slack reader or no `userIdentity` method | `lookup_unavailable` |
| `users.info` failed | `lookup_failed` |
| bot account | `bot` |
| deactivated account | `deleted` |
| guest (`is_restricted` or `is_ultra_restricted`) | `guest` |
| stranger (`is_stranger`) | `stranger` |
| Slack app user (`is_app_user`) | `app_user` |
| team or enterprise differs from the bot's (`auth.test`) | `workspace` |
| no email on the profile | `email_missing` |
| `is_email_confirmed === false` | `email_unconfirmed` |
| email has no local part or domain | `email_invalid` |
| domain not in `mcp.requester.emailDomains` | `email_domain` |

Details:

- A profile with no `is_email_confirmed` field is accepted (Slack does not always send it); only an explicit `false`
  refuses. `emailDomains` is matched on the domain part; entries are trimmed, lowercased and may carry a leading
  `@`. It must list at least one domain when any server has `auth: requester`; startup refuses an empty list.
- Workspace: the bot's `team_id` and `enterprise_id` come from `auth.test`, fetched once and cached (a failed
  lookup refuses with `lookup_failed`). When both sides name an enterprise, the enterprises must match (an
  enterprise install spans teams); otherwise, when both name a team, the teams must match. A missing id on either
  side is not a mismatch, so a Slack response that omits them is accepted.
- The log line is `requester identity refused` with `{ taskId, route, actor, reason }`. The email is never logged,
  at any level. The user-facing text is one fixed sentence that names neither the reason nor the email.
- Identity is resolved only when a route lists a requester server; routes with only service servers never call it.
- Identity is used only for Slack requests. O2 panel runs, routines and triage members cannot have an agent route
  with a requester server: startup refuses those configurations (`auth "requester" needs an agent route that lists`).
- A requester server is never on the shared client (`startMcp` does not connect it) and cannot set `headersFromEnv`.
  Each run gets its own client for it; if the identity is missing or the listing with it yields no tools, the server
  is named as unavailable in the system prompt instead of falling back to a shared client.

## 5. Ephemeral replies

An answer built from a requester server should not be visible to everyone in the channel, even though the run was
started there. A route with `ephemeral: true` sends every Slack reply of the route through `postEphemeral` in the
asker's thread; a DM replies normally, since it is already private. A route with a requester server must set
`ephemeral: true` unless it is DM-only (`allowedDmUsers` set and `allowedChannels` empty); startup refuses otherwise.
Built-in routes never accept `ephemeral`.

Every reply counts: the answer, the no-runs notice, the refusal, rate-limit and restarting notices, and the generic
error message from an unexpected failure. The route never falls back to a public reply: if an ephemeral route's
notifier lacks an ephemeral method, it logs an error and posts nothing. The route's whole body is guarded so a
failure does not leak a stack or a cause into the thread.

**Link neutralization.** An answer of a route that lists a requester server has every link URL replaced by
`[link removed]` unless its host is in the route's `linkHosts` (default `[]`; an entry may be a host, `host:port`
or a full URL, compared case-insensitively by host, port ignored). This covers http(s) URLs, Slack `<url|text>`
and `<url>` links, and scheme-less links Slack would autolink: `www.`-prefixed hosts (with or without a path),
`host.tld` names ending in a common TLD (e.g. `com`, `net`, `org`, `io`, `dev`, `cn`), and `host.tld` names followed
by a path, query, fragment or port whose last label is not a common file extension (`yaml`, `json`, `ts`, `md`,
`sh`, …). Bare `host.tld` text with no path or port and an uncommon TLD, file names and code extensions
(`config.yaml`, `agent.ts`, `deploy/helm/values.yaml`), version numbers (`v1.2.3`), abbreviations (`e.g.`),
function-like text (`foo.bar()`) and email addresses are left alone. Other Slack markup (mentions, channels) is left
alone. Applied to the raw
answer before Slack mrkdwn conversion, so the model cannot spend the asker's data in a clickable URL or hide it
behind link text. Route option `linkHosts` is accepted only on agent routes, like `ephemeral`.

## 6. Guard patterns

Requester servers change the default posture in a few places. Keep these rules in code, not prompts:

- **Per-person writes are the server's call.** `allowTools` still names every tool the model may call. Use
  `argAllow` and `argPatternAllow` to bound parameters defensively; never rely on the model to respect them.
- **`tools_call` (O2)** still requires `innerAllow`; it applies to inner tools of a requester server as well.
- **No requester server from entries without a person.** O2 panel, routines and triage members refuse it at startup;
  only a Slack agent route can list one.
- **One route, one set of servers.** A route lists only its own `mcp` names; requester tools exist only for runs
  whose route listed the server. A run cannot borrow another route's requester identity or server.
- **The sandbox must not reach a requester server.** The executor sidecar shares the pod's network, so a skill
  pack with `sandbox.net` covering the host of a requester server could call it without a valid JWT. Startup refuses
  such a pack (`requesterSandboxConflicts`): the host of a requester server, its Kubernetes service aliases
  (`name`, `name.ns`, `name.ns.svc`, `name.ns.svc.cluster.local`, derived from the URL host) must not appear in
  any pack's `sandbox.net`, with or without a port, IPv6 brackets, or a trailing dot. A short `name.ns` or
  `name.ns.svc` host expands to all four forms. A two-label public host (`example.com`) also yields its first label
  and the `.svc`/`.svc.cluster.local` forms, so it may refuse more packs than strictly needed; that over-match is
  fail-closed. This is a guard against obvious overlap, not a network boundary; the requester JWT is the real control.
- **Least lifetime.** Keep `tokenTtlSec` small (default 30 s). Never put the token in a log, an answer or a file.

## 7. Failure behavior

| Situation | Behavior |
|---|---|
| caller's identity fails a check (table §4) | no run; generic ephemeral refusal; `reason` logged |
| identity reader missing or `users.info` throws | no run; same refusal; `lookup_unavailable` / `lookup_failed` |
| requester server unreachable or list fails | server named unavailable in the prompt; run continues with other tools |
| server rejects the token (401) | tool result names the credential problem; no retry with a fresh token, model sees it as refused |
| server refuses the person (403) | tool result names the access refusal; the model sees it as an answer |
| route has `ephemeral: true` and notifier lacks `ephemeral` | error logged; nothing posted publicly |
| route with requester server lacks `ephemeral: true` (not DM-only) | startup refuses the config |
| requester server and `mcp.requester.emailDomains` empty | startup refuses the config |
| requester signing key missing, not Ed25519, or equal to the relay key | startup refuses |
| sandbox pack reaches a requester server's host or Kubernetes service alias | startup refuses |
| O2 entry, routine or triage lists a requester server | startup refuses |
| requester route answer has a link outside `linkHosts` | replaced with `[link removed]` |

## 8. Server verification checklist

A server that accepts requester tokens should check, on every request:

1. `Authorization: Bearer <jwt>`; parse the header strictly as `{ alg: "EdDSA", typ: "JWT", kid }`.
2. Find `kid` in the bot's JWKS (current and next key); verify the Ed25519 signature before trusting any claim.
3. Check `iss` equals the configured issuer, `aud` contains your server's name (or `audience`), and `nbf <= now <= exp`
   (the token is valid for at most 60 s).
4. Require `sub` to start with `slack:` and map the user id in your own directory; require the `email` domain to be
   allowed by your policy, and reject bot, deleted, guest or unconfirmed accounts if you care beyond the bot's checks.
5. Use `sub` and `email` for authorization; treat `run` as audit metadata only.
6. Reject replays by `jti` within `exp` if you accept side-effecting tools; the bot never reuses a `jti`.
7. Return a clear 401 for a bad or expired token and 403 for a valid identity without access, with a short message
   the model can relay (the bot turns these into tool results, not crashes).
8. Never log the bearer token; log the `sub` and `jti` only if needed.
