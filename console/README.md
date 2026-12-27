# Web console

A read-only view of the task API ([docs/api/tasks.openapi.yaml](../docs/api/tasks.openapi.yaml)): tasks and their
records, routines and pending checks, runners and queues. React pages and one small Node server, deployed apart from the
bot (chart [deploy/helm/console](../deploy/helm/console)). It talks only to the task API.

- **Sign-in** is the company's SSO over OpenID Connect (authorization code with PKCE; redirect URI
  `<public URL>/auth/callback`). The ID token needs `email` and `email_verified: true`, and the account must pass
  `CONSOLE_ALLOWED_EMAIL_DOMAINS` and `CONSOLE_ALLOWED_GROUPS` (each one that is set; set at least one). The session is
  a signed cookie that lasts `CONSOLE_SESSION_HOURS`: a removed account keeps its access (reading, and adding notes
  when they are on) until then.
- **The task API key stays in the server.** The browser reaches only the reads listed in `server/app.ts`.
- **Writes:** none, except a note with `CONSOLE_NOTES=true`, recorded as `<caller>:<signed-in email>` (characters the API refuses become `:` and their hex code).
- **My tasks** lists tasks whose owner is your email. `tasks add` records it when Slack gives one; tasks made before,
  or by an account without one, are owned as `slack:<user id>` and do not show there.
- Pages read again every 4 seconds. Times show in the viewer's time zone.

## Settings

| Variable | |
|---|---|
| `CONSOLE_PUBLIC_URL` | the origin users open; https (plain http only on localhost) |
| `MOOSE_API_URL` | the bot's in-cluster port, e.g. `http://neotags:3001` |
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
