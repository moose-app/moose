# Review runner

Claims Moose's `review` jobs and runs the headless review engine once per job ([code review](../../docs/code-review.md)).
One job at a time; scale with replicas. The image runs as user 65532.

With `kind: command` in its configuration it claims `command` jobs instead
([`ask`](../../docs/code-review.md#asking-about-a-change)): run it as a second Deployment of the same image, with its own
key (`jobQueue.runners`, kind `command`), its own cost limit, a model key of its own if wanted, and the same egress
rules. The question reaches the engine in a file in the job's temporary directory. A run gets 10 minutes
(`engine.timeoutSec` may only lower it). The engine must support `--command ask`.

An engine that explores for questions does so with the image's settings, so give a command runner what a review runner
has: memory for the codegraph indexer, the `/tmp` volume for the clone, `read_repository` (GitHub: **Contents**) on its
token and, for a gateway model LiteLLM does not know, `AGENTIC_REVIEW__TOOL_CALLING=on`. Exploring takes at most half
of the run. `AGENTIC_REVIEW__ENABLED=false` turns it off.

CI builds it from a commit of the engine's repository, as `ghcr.io/<owner>/<repo>-review-runner:<moose>-<engine>`:

```sh
gh workflow run build-image.yml --ref <branch> -f branch=<branch> -f engine_ref=<full engine commit SHA>
```

Environment:

| Variable | |
|---|---|
| `MOOSE_RUNNER_KEY` | this runner's key (`jobQueue.runners`, of its `kind`). Not passed to the engine |
| `GITLAB__PERSONAL_ACCESS_TOKEN` | read-only: `read_api` and `read_repository`, the reviewed projects only (for a `group/*` in `projects`, that group) |
| `GITHUB__USER_TOKEN` | for GitHub: a fine-grained token with **Contents** and **Pull requests** read-only, the reviewed repositories only |
| `OPENAI__KEY`, `OPENAI__API_BASE`, `CONFIG__MODEL`, ... | the engine's model, a key with a budget |
| `HEADLESS_REVIEW__MAX_COST_USD` | the engine's cost limit per run |

Every other variable reaches the engine as it is, except those starting with `MOOSE_`, and the other host's
(`GITLAB__*` for a GitHub job, `GITHUB__*` for a GitLab one). A review runner claims any review job of its `hosts`
(`jobQueue.runners.<name>.hosts`, default both), so it must have the settings of each of them. GitHub needs an engine whose headless mode supports it.

The Pod gets no service account token, cloud role or other credential; egress is denied except DNS, Moose's relay, the
GitLab host (GitHub: its API and web hosts) and the model gateway. Give it a size-limited volume at `/tmp`, and read access to the config file for the
image's user.
