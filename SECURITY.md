# Security policy

## Reporting a vulnerability

Report it privately through GitHub: [**Report a vulnerability**](https://github.com/moose-app/moose/security/advisories/new) (the repository's Security tab). Do not open a public issue or pull request, and do not include real credentials or other people's data.

Say which commit or image tag you tested, how it is configured, and what an attacker can do, with steps to reproduce it.

## Scope

In scope: the code, container images and Helm charts in this repository (`src/`, `runner/`, `executor/`, `console/`, `deploy/`) and its workflows. For example:

- getting past a request's authentication or signature check
- a write, approval or command that the configuration or the code should have refused, including through instructions hidden in untrusted text (messages, files, alerts, pages, code under review)
- reaching data that the requester or the channel should not see
- escaping a sandbox or workspace, or reading a credential that should stay out of a model's context, a log or a volume

Out of scope: the services Moose connects to (Slack, GitLab, GitHub, your LLM endpoint, knowledge base and MCP servers), flaws in dependencies that Moose does not expose (report those upstream), a model giving a wrong answer with no effect beyond the answer, and problems that need control of the configuration, the database or the cluster Moose runs in.

Test only against an installation you run.

## Supported versions

Fixes land on `main`. Older tags and images get no backports: upgrade to a build of `main` that has the fix.
