# Web console

A read-only view of the task API ([docs/api/tasks.openapi.yaml](../docs/api/tasks.openapi.yaml)): tasks and their
records, where flows stand, routines and pending checks, runners and queues. React pages and one small Node server, deployed apart from the
bot (chart [deploy/helm/console](../deploy/helm/console)). It talks only to the task API.

- **Sign-in** (unless [turned off](#without-sign-in-port-forward-only)) is the company's SSO over OpenID Connect (authorization code with PKCE; redirect URI
  `<public URL>/auth/callback`). The ID token needs `email` and `email_verified: true`, and the account must pass
  `CONSOLE_ALLOWED_EMAIL_DOMAINS` and `CONSOLE_ALLOWED_GROUPS` (each one that is set; set at least one). The session is
  a signed cookie that lasts `CONSOLE_SESSION_HOURS`: a removed account keeps its access (reading, and adding notes
  when they are on) until then.
- **The task API key stays in the server.** The browser reaches only the reads listed in `server/app.ts`.
- **Writes:** none, except a note with `CONSOLE_NOTES=true`, recorded as `<caller>:<signed-in email>` (characters the API refuses become `:` and their hex code).
- **My tasks** lists tasks whose owner is your email. `tasks add` records it when Slack gives one; tasks made before,
  or by an account without one, are owned as `slack:<user id>` and do not show there.
- **Flows** says what one event has set off and where that is stuck, for a flow id, a ticket key, or the link of a merge
  request or a Slack thread, in the words of `@moose flow`. `/flows/<id>` can be shared. The bot decides what is shown,
  the same for everyone who is signed in: what anyone in the company may read. Of the rest it tells "a private step" with its
  status, and a flow that is private throughout is answered like one that is unknown
  ([design 034 §4](../docs/design/034-platform-boundaries.md)). A bot from before this read makes the page say so.
- Pages read again every 4 seconds. Times show in the viewer's time zone.

## Without sign-in (port-forward only)

For a deployment with no SSO client. **Whoever can reach the port reads every task**, so the only way in is
`kubectl port-forward`. The cluster's RBAC decides who can read: whoever holds `pods/portforward`, `pods/exec` or
`pods/ephemeralcontainers` (update or patch) in the namespace.

```yaml
auth: port-forward
apiUrl: http://moose:3001
existingSecret: console-secrets   # MOOSE_API_KEY only
image: { repository: ghcr.io/OWNER/moose-console, tag: TAG }
```

```sh
kubectl -n NAMESPACE port-forward deploy/RELEASE-console 8080:8080   # deploy/RELEASE if the release's name contains "console"
open http://localhost:8080
```

- Never pass `--address` to `port-forward`: it would offer the console to your network. Other users and programs on your
  machine can read it while the forward runs.
- The server listens on 127.0.0.1 and answers only a `localhost` or `127.0.0.1` Host (DNS rebinding). The chart renders
  no Service or Ingress and a NetworkPolicy that admits nothing; probes run inside the container.
- Do not add a proxy sidecar to this Pod: it may offer the loopback port to the network. The chart opts the Pod out of
  Istio's and Linkerd's injection; check any other injector yourself.
- No writes: notes are off. No email, so no "My tasks".
- It is on only with `CONSOLE_AUTH=port-forward`. The console refuses to start if that comes with any SSO setting,
  `CONSOLE_NOTES=true` or a public URL that is not localhost.

## Settings

| Variable | |
|---|---|
| `CONSOLE_AUTH` | `oidc` (default) or `port-forward` (no sign-in, above) |
| `CONSOLE_PUBLIC_URL` | the origin users open; https (plain http only on localhost) |
| `MOOSE_API_URL` | the bot's in-cluster port, e.g. `http://moose:3001` |
| `MOOSE_API_KEY` | secret: this caller's key in the bot's `config.tasksApi.callers` |
| `CONSOLE_OIDC_ISSUER`, `CONSOLE_OIDC_CLIENT_ID`, `CONSOLE_OIDC_CLIENT_SECRET` | the SSO client (the last is secret) |
| `CONSOLE_SESSION_SECRET` | secret, 32 characters or more; the same on every replica |
| `CONSOLE_ALLOWED_EMAIL_DOMAINS`, `CONSOLE_ALLOWED_GROUPS` | comma-separated; at least one |
| `CONSOLE_GROUPS_CLAIM` | the ID token's claim holding groups; default `groups` |
| `CONSOLE_OIDC_SCOPES` | default `openid email`; add what the SSO needs to send groups |
| `CONSOLE_SESSION_HOURS` | 1 to 24; default 8 |
| `CONSOLE_NOTES` | `true` allows adding notes |
| `CONSOLE_TRACE_URL` | optional link on a task's Slack thread; `{conversation}` becomes `<channel>:<thread ts>` |
| `CONSOLE_PORT` | default 8080; `/healthz` needs no session |

The bot needs `config.tasksApi.callers.console` and, with its NetworkPolicy on, the console's Pods in
`networkPolicy.tasksApi`.

## Develop

```sh
npm ci
npm run typecheck && npm test && npm run build
npm start          # with the variables above
```
