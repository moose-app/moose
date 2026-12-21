# neotags — Design 016: OpsHub lookups as the asking user (`opshub-ask`)

Status: **phase 1 built** (read-only lookups) · Date: 2026-12-21 · Amends: 014 (the Principal rule, §2)

`opshub-ask` answers a Slack user's read-only questions about OpsHub — tickets, incidents, alerts and asset lookups — by calling the admin gateway **as that user**, not as a service account. The bot signs a gateway ticket for the asker's email, exchanges it for the asker's own gateway session token, and makes only GET requests with it. The answer therefore contains what the asker may see, and the audit trail on the gateway names them.

This amends one rule of design 014: a Principal is "never a data-access credential" — data is read "with the agent's read-only identity or the credential O2 issues for the user". OpsHub has no agent identity to lend, and its read permissions are per user, so phase 1 reads with the user's own gateway session instead. The Principal still plays its 014 role (identity, audit, rate limit); what changes is that for this one skill the session token *is* also the read credential, which is why the skill is shaped to keep it contained:

- The token lives in a local for the length of one request. It is never cached, never logged, never traced and never shown to the model.
- The model never sees OpsHub data at all: one tool-less LLM call (`llm.outputTokens.lookup`, purpose `lookup`) turns the redacted question into a JSON plan `{op, params}` picked from a fixed operation table. Code checks the plan against that table, builds the path and query itself, and renders the reply from field allowlists. The model cannot reach an endpoint off the table, cannot write (GET only) and cannot see a response.
- Only "mine"-style questions (assignee `me`) call `/auth/me` to resolve the asker's OpsHub id, and OpsHub's spec has that call create the user on first sight — so the first "my tickets" from someone who has never opened OpsHub creates their (read-only) OpsHub account. Every other question is answered without it.
- Identity comes from Slack's `users.info` (`users:read.email` scope), never from the message text: the email in a signed ticket is the asker's verified email, lowercased, and must be in `opshub.emailDomains` when that is set.
- The reply is **ephemeral**: only the asker sees it, even in a shared channel. Contact details (emails, phone numbers) in ticket or incident text are masked before rendering.
- The gateway client (`src/integrations/admin-gateway.ts`) never logs the ticket, token, signature or email; its errors are scrubbed before they can reach the reply. `GatewayDenied` answers stay user-safe (what is wrong in plain words, never the server's wording).

## Failures

| Failure | Ephemeral reply |
|---|---|
| the asker's account is not enabled on the gateway | account not enabled for the admin gateway |
| the asker's role lacks the read | no read access in your role |
| a lookup is not available yet | short line; logged |
| the bot's own gateway credentials were refused | owner-side error; logged, never the asker's |
| timeout / network error | OpsHub didn't answer in time |

Startup fails when `opshub.baseUrl` is set but `OPSHUB_GATEWAY_ACCESS_KEY` or `OPSHUB_GATEWAY_API_SECRET` is missing, so a bad rollout stops before the first mention, not at it. A plain-`http:` `baseUrl` is refused unless `opshub.allowInsecure` is set (and then warned at startup), because the exchanged token is the asker's full session. `opshub.label` names the environment in the ephemeral footer ("<label> data is read-only · only you can see this"), so the environment name stays out of this public repo.

## Phase 2 (sketch)

`opshub-ticket` in `src/skills/opshub-ticket/`, shaped like ticket-create: a draft store, Create/Cancel buttons, a fresh token exchanged for the clicker (the requester-only check), one `POST /api/v1/opshub/tickets` that is never retried; a 4xx puts the draft back, a timeout answers "may exist — search before retrying". `opshub-ask` stays read-only.
