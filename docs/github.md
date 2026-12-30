# GitHub pull request comments and review

Off without `config.github`. Related: [code review](code-review.md), [GitLab](gitlab.md).

With `config.github`, Moose answers pull request comments that mention it, in the conversation and on diff lines, and
with `review` reviews pull requests. It needs `database`. It also answers `ask` and `improve` there
([code review](code-review.md#asking-about-a-change)). **Not built yet on GitHub:** `fix` (changing code); a member gets
a reply saying so.

## Why a GitHub App

Moose acts as a GitHub App, not with a person's or a machine user's token:

- It holds no long-lived token. The App's key mints one-hour tokens, each narrowed by Moose to one of the
  configured repositories and to `contents: read`, `metadata: read`, `pull_requests: write`, whatever the App was granted. So
  the token that comments cannot push or merge.
- It is its own account (`<slug>[bot]`): no seat, no tie to someone who may leave.
- One webhook, set on the App, covers every installed repository.

A fine-grained token would be simpler to create, but lives up to a year, belongs to a person, and needs a webhook per
repository.

## Set up

1. **Create the App** (organization or user settings, Developer settings, GitHub Apps). Its name's slug is what people
   mention: `Acme Moose` is `@acme-moose`.
   - Webhook URL `https://<host>/github/webhook`, a secret of at least 32 characters, SSL verification on.
   - Repository permissions: **Contents: Read-only**, **Pull requests: Read and write**, **Metadata: Read-only**.
     Grant nothing else.
   - Subscribe to events: **Issue comment** and **Pull request review comment**.
   - Installable on this account only.
2. Generate a private key. Install the App on the repositories, and note the App ID and the installation ID (the
   number at the end of the installation's settings URL).
3. Configure:

```yaml
config:
  database: { urlFromEnv: DATABASE_URL }
  github:
    appId: 123456
    installationId: 7890123
    repos: [owner/repo] # all of one owner
    # minPermission: write, port: 3004, reconcileSec: 300
    # GitHub Enterprise Server: apiUrl: https://host/api/v3, webUrl: https://host (both or neither, or it does not start)
databaseMigration: { enabled: true, existingSecret: moose-db-migration } # create its Secret first: database.md
networkPolicy:
  github: [...] # who may reach the webhook port, e.g. the edge
githubIngress: { enabled: true, host: hooks.example.com } # if GitHub cannot reach the -github Service
```

4. Add to [the Secret](deployment.md#the-secret): `DATABASE_URL`, `GITHUB_WEBHOOK_SECRET` and `GITHUB_APP_PRIVATE_KEY` (the PEM file: `--from-file=GITHUB_APP_PRIVATE_KEY=app.pem`).
5. For review, set up [code review](code-review.md) and its [runner](../deploy/review-runner/README.md).

## Network

| From | To | For |
|---|---|---|
| GitHub | `/github/webhook` (port 3004), public HTTPS unless GitHub Enterprise Server is inside | comments |
| Moose | `api.github.com:443` | reading comments and pull requests, posting |
| Review runner | `api.github.com:443`, `github.com:443` | the engine's reads and clone |
| Review runner | Moose's relay port, the model gateway | jobs, the model |

Without an inbound route, comments are still found by reconciliation, up to `reconcileSec` later, and `auto` review
needs no webhook at all.

## Who is answered

- Only listed repositories, and only comments by people with `minPermission` (`write`, the default, or `admin`) on
  the repository. Others get silence and a log line. Bots start nothing.
- The webhook's `X-Hub-Signature-256` is checked before its body is read. The body only says which comment to read:
  author and text come from GitHub's API.
- A comment is handled once; editing it does not run it again. Quoted text and code do not count as a mention.
- Every `reconcileSec`, Moose reads recent comments for those whose webhook never arrived (up to 24 hours back; a diff comment in a review left pending over 7 days is found by its webhook alone):
  GitHub does not send a failed delivery again.

## What Moose posts

Comments only: it never approves, requests changes, merges or pushes. In its text, a leading `/` is escaped, and a
zero-width space keeps `@name`, `@org/team`, `#12`, issue links and HTML entities from notifying anyone or leaving
a "mentioned" event.

`/metrics` has `moose_github_events_total{via}`, `moose_github_denied_total`, `moose_github_dead_total` and
`moose_github_reconcile_failures_total`. Retries and dead letters work as for [GitLab](gitlab.md).
