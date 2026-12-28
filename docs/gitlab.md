# GitLab merge request comments

Off without `config.gitlab`. Related: [code review](code-review.md), [code changes](code-changes.md), [GitHub](github.md).

## GitLab

With `config.gitlab`, Moose answers merge request comments that mention it (`@moose review`, `@moose fix …`, or a question). It needs `database`. `review` needs `review.mode` set to `manual` or `auto` (default `off`), `review.projects` and a `review` runner ([code-review.md](code-review.md)). `fix` needs `codeChanges`, `writeControls.sre` and `notifyChannel`, `GITLAB_PUBLISH_TOKEN` and a `code` runner, and it works only on merge requests Moose opened, for authors whose GitLab user id is in `codeChanges.gitlabUsers` ([code-changes.md](code-changes.md)). **Questions about code are not built yet:** a member gets a reply saying so, as for `review` while `review.mode` is `off`.

```yaml
config:
  gitlab: { baseUrl: "https://gitlab.example.com", projects: [group/project] }   # minAccessLevel: developer, port: 3003, reconcileSec: 300
```

1. Make a user for the bot (its username is what people mention), add it to each project as Reporter or higher, and give it a token with the `api` scope: `GITLAB_TOKEN`.
2. In each project add a webhook to `https://<host>/gitlab/webhook` with **Comments** events and, as its secret token, `GITLAB_WEBHOOK_SECRET` (at least 32 characters).
3. In the chart set `networkPolicy.gitlab`, and `gitlabIngress` if GitLab cannot reach the `-gitlab` Service.

Only listed projects are answered, and only for active members with `minAccessLevel`; others get silence and a log line. The webhook says only which comment to read: its author and text come from GitLab's API. Every `reconcileSec`, Moose also reads recently updated merge requests for comments whose webhook never arrived (up to 24 hours back after an outage). A comment is handled once; editing it does not run it again. `/metrics` has `moose_gitlab_events_total{via}` (`reconcile` counts missed webhooks), `moose_gitlab_denied_total`, `moose_gitlab_dead_total` and `moose_gitlab_reconcile_failures_total`; the time from arrival to handling is `moose_inbox_wait_seconds`. `/metrics` is on the agent port only, which exists with `o2Gateway`, `jobsApi` or an agent route and an LLM, or with the task or write-control API; without it these counts are only in the log. A comment whose handling fails (GitLab down or rate limiting) is retried for about two hours, then given up without a reply (at once if GitLab answers 400, 403 or 422); later comments on that merge request wait behind it.
