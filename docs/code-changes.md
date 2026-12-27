# Code changes on request

With `codeChanges`, an SRE asks for a small code or configuration change, a coding job makes it
([design 019 §4](design/019-state-store-and-coding-runners.md#4-coding-jobs)), and Moose opens a **draft** merge
request. Moose never merges or approves. Off without the block.

## Asking

| From | How | Who may |
|---|---|---|
| Slack | `@bot fix <what>` (also `修一下…`). Name the repository when several are configured | users in `writeControls.sre`; not a message an app posted |
| A merge request Moose opened | a comment `@bot fix <what>` | project members (`gitlab.minAccessLevel`) whose GitLab user id is in `codeChanges.gitlabUsers` |

- One thread has one merge request per repository: a second request gets its link. Once it is merged or closed, a
  new request opens another.
- A comment revises the branch and the same merge request, and is refused when anyone else has committed to the branch.
- A failed pipeline on Moose's commit starts a fix with the failed jobs' logs, at most twice; then Moose asks for a
  person, on the merge request and in the Slack thread.
- A `writes` stop or change freeze ([write controls](write-controls.md)) starts nothing and publishes nothing.

The merge request reaches everyone who reads the repository, so only the thread of a **public** channel is given to the
job (design 019 §2). From a private channel or a DM, the job gets the request's own message only.

## Configure

```yaml
config:
  codeChanges:
    repos:
      app: { project: group/project }   # targetBranch: the default branch; denyPaths: ["terraform/**"]
    gitlabUsers: [1234]
    # maxFiles: 20, maxPatchBytes: 200000, ciCheckSec: 60
```

- `repos` keys are the names in the coding runner's own `repos`; `project` is one of `gitlab.projects`.
- It needs `database`, `gitlab`, a `jobQueue` runner of kind `code` and `writeControls.sre`.
- `GITLAB_PUBLISH_TOKEN` (`api` scope) is a **second** bot account, a **Developer** of each project, neither more nor
  less: Moose refuses to publish otherwise, and refuses the same token as `GITLAB_TOKEN`.

## What is published

Moose pushes through GitLab's API to a branch `<bot name>/<id>` and refuses a patch that:

- changes CI configuration (`.gitlab-ci*.yml`, `*.gitlab-ci.yml`, `.gitlab/`, `.github/`, `ci/`, `.ci/`,
  `Jenkinsfile`, the project's CI file and every local file it includes), `CODEOWNERS`, `.gitmodules` or `denyPaths`;
- adds what looks like a secret;
- holds a binary file, a link, a submodule, a mode change, a new executable or a file name that needs quoting;
- is over `maxFiles` or `maxPatchBytes`;
- targets a public project (no step yet for a person to approve the diff first).

The description names the requester and lists the runner's checks, or says that none ran.

## Set in GitLab

Moose cannot enforce these; set them before turning it on:

- **The requester's approval is not enough.** The bot is the merge request's author, so GitLab would count the
  requester's approval. Require two approvals, or a code owner other than the requester.
- **Protect the target branch** against pushes and merges by Developers.
- **No cloud credentials on `<bot name>/*` pipelines.** The pipeline runs the change's code. Mark CI variables
  *protected* and do not protect `<bot name>/*`; exclude those refs in every OIDC trust policy (`id_tokens`); use no
  runner with a cloud role for them.
