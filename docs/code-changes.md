# Code changes on request

With `codeChanges`, an SRE asks for a small code or configuration change, a coding job makes it
([design 019 §4](design/019-state-store-and-coding-runners.md#4-coding-jobs)), and Moose opens a **draft** merge
request. Moose never merges or approves. Off without the block.

## Asking

| From | How | Who may |
|---|---|---|
| Slack | `@bot fix <what>` (also `修一下…`, `帮忙修改…`, `修改一下…`). Name the repository when several are configured | users in `writeControls.sre`; not a message an app posted. Others' `fix …` is routed as without `codeChanges` |
| A merge request Moose opened | a comment `@bot fix <what>` | project members (`gitlab.minAccessLevel`) whose GitLab user id is in `codeChanges.gitlabUsers` |

- One thread has one merge request per repository: a second request gets its link. Once it is merged or closed, a
  new request opens another.
- A comment revises the branch and the same merge request, and is refused when anyone else has committed to the branch.
- A failed pipeline on Moose's commit starts a fix with the failed jobs' logs, at most twice; then Moose asks for a
  person, on the merge request and in the Slack thread. An automatic fix that publishes nothing says the same.
- A `writes` stop or change freeze ([write controls](write-controls.md)) is asked before the job is queued and again
  before the commit and before the merge request.
- Cancelling the task stops publishing and automatic fixes. A code change cannot be retried from the task center: ask
  again.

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

- `repos` keys are the names in the coding runner's own `repos`; `project` is one path, on `gitlab.projects` or under a `group/*` there, written as GitLab writes it.
- It needs `database`, `gitlab`, a `jobQueue` runner of kind `code` that serves `gitlab` (`hosts`, default both) and
  `writeControls.sre`.
- `GITLAB_PUBLISH_TOKEN` (`api` scope) is a **second** bot account, a **Developer** of each project, neither more nor
  less: Moose refuses to publish otherwise, and refuses the same token or the same account as `GITLAB_TOKEN`.
- With a GitLab that only a [private network connector](gitlab.md#code-changes-through-a-connector) reaches, both tokens
  are the connector's, and it checks each write again.

## What is published

Moose pushes through GitLab's API to a branch `<bot name>/<id>` and refuses a patch that:

- changes CI configuration (`.gitlab-ci*.yml`, `*.gitlab-ci.yml`, `.gitlab/`, `.github/`, `ci/`, `.ci/`,
  `Jenkinsfile`, the project's CI file and every file of the repository it includes), `CODEOWNERS`, `.gitmodules` or
  `denyPaths`. **Every publish is refused** while the CI configuration has an include Moose cannot resolve to one file:
  a glob, a variable, or this project named by a `remote` URL or a `component`, and while `ci_config_path` points at
  another project or a URL;
- adds what looks like a secret ([below](#what-counts-as-a-secret)); the answer names the file and the pattern;
- holds a binary file, a link, a submodule, a mode change, a new executable or a file name that needs quoting;
- is over `maxFiles` or `maxPatchBytes`;
- is for a merge request that is merged or closed;
- targets a public project (no step yet for a person to approve the diff first).

### What counts as a secret

The added lines go through the redaction patterns Moose uses on everything it stores or posts: token shapes, private
keys, `Bearer …` and `Basic …`, URL passwords, secret-named assignments, `--password`-like flags, `-p…` after a MySQL tool, `-a` after `redis-cli`, `curl -u user:…`, `Cookie` / `Set-Cookie`
values, values after a Chinese label (`密码：…`), `<password>…</password>`-like elements (also with a namespace or attributes) and attributes, and long random
strings. A quoted value of 6 or more
characters shortly after a secret-like word counts too. A file's name is checked for token shapes only.

Not secrets: a variable, placeholder or environment lookup with no fallback after it, `secretName`-like references, `…File` /
`…Path` paths, numeric limits such as `max_tokens`, and lockfile and `go.sum` hashes.

The check fails closed: it prefers refusing a harmless change to pushing a secret. **Known false refusals**, to be made
by hand:

- a type annotation, property read or call for a secret-named field: `token: string;`, `this.token = o.token;`,
  `const token = header(req, "x")`;
- a URL under a secret-named key (`tokenUrl: https://…`), or a variable password in a URL (`app:${DB_PASSWORD}@db`);
- a long mixed-case path in the file's content;
- a quoted word after such a name: `credentials: "include"`;
- the same under camelCase keys (`authToken: string;`), and keys like `existingSecret: my-app-secret`;
- a call or function after `:=` or `=>` (`token := r.Header.Get(…)`), and, outside code files, anything of 6 or more
  characters compared with a secret-named word;
- `-u name:value` of a later command on the same line as `curl`
  (`curl … && docker run -u root:wheel`, `curl … | date -u +%H:%M:%S`), unless both halves are numbers;
- a placeholder such as `<YOUR_PASSWORD>` or `%(password)s` between a Chinese label and Chinese punctuation.

**Known misses**:

- a password or `Authorization: Basic` value right after a literal `\n` in escaped text;
- in a Go-style `[a b]` cookie list, the values after a `]` inside a cookie.

It matches patterns and is not a secret scanner: review the diff before merging.

The description names the requester and lists the runner's checks, or says that none ran. The coding agent's summary is
in a code block, so that nothing in it is a live link or image; a line of it that starts with `/` and a letter gets an
invisible character before the slash.

## Set in GitLab

Moose cannot enforce these; set them before turning it on:

- **The requester's approval is not enough.** The bot is the merge request's author, so GitLab would count the
  requester's approval. Require two approvals, or a code owner other than the requester.
- **Protect the target branch** against pushes and merges by Developers.
- **No cloud credentials on `<bot name>/*` pipelines.** The pipeline runs the change's code. Mark CI variables
  *protected* and do not protect `<bot name>/*`; exclude those refs in every OIDC trust policy (`id_tokens`); use no
  runner with a cloud role for them.
