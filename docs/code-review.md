# Code review of merge and pull requests

With `review`, Moose reviews the merge requests (GitLab) and pull requests ([GitHub](github.md)) of the operating team's repositories: a `review` job runs the headless
review engine ([design 019 §4](design/019-state-store-and-coding-runners.md#4-coding-jobs), "Review jobs") in the
[review runner](../deploy/review-runner/README.md), and Moose decides what of its result is posted. Moose never
approves or merges. Off without the block.

## Stages

| `review.mode` | What runs | What is posted |
|---|---|---|
| `off` (default) | nothing | nothing |
| `shadow` | every new or updated merge request that is not a draft | nothing: findings are recorded and counted |
| `manual` | `@bot review` on a merge request, by a project member (`gitlab.minAccessLevel`) | the result |
| `auto` | `manual`, and every new or updated merge request that is not a draft | the result |

Open merge requests are looked at every `pollSec` (those touched within the last hour), so `auto` needs no merge
request webhook; a longer outage is made up for with `@bot review`. Move from one stage to the next once its results are
good enough. **Before `manual`, turn off any other review bot on these projects**, or authors get two sets of comments.

## What is posted

- At most 10 inline comments a review, on lines of the diff, each at or above `minConfidence` (0 to 10, the engine's
  own). Lower ones are dropped.
- One summary comment per merge request, edited by each review: what was found, the rest of the findings, the services
  touched (service catalog), past incidents and tickets. With nothing to raise, only the summary.
- In `manual` and `auto`, that comment says from the start that the commit is being reviewed: on the first review it
  holds only this line, later the line goes above the earlier result. The result replaces both. A run that posts no
  review changes the line to say why; a newer run puts its own there. No line is started in `shadow` or `off`, or
  while writes are stopped or frozen.
- A line already posted is still edited when its run ends without a review, also under a stop or a freeze, and after
  the mode has changed to `shadow`: like the answer to whoever asked, it says why nothing is posted.
- During an upgrade from a version without these lines, an old Pod that posts one replaces the earlier result with it,
  until this run's result or the reason it has none arrives. Such a line may stay under a newer run's line until the next
  result. A run queued before the upgrade is dated from when it was queued, so its result is skipped if the comment got
  an earlier run's result after that.
- The line can stay while a job waits for a runner (none online, or writes stopped or frozen after it was queued). It
  also stays if the host refuses the later edit, if a GitHub repository is taken out of `github.repos` or a code host
  out of the configuration (nothing is posted there), or if `review.mode` is turned `off` with runs in flight. A project
  taken only out of `review.projects` still gets the line saying the configuration changed.
- A one-click suggestion only when the code the engine quoted is exactly the lines it would replace, and the
  replacement holds no code fence and no line starting with `/` and a letter (a quick action, to GitLab).
- A later review does not comment again under the same header on mostly the same lines. Nearly the same lines under
  another header, or like lines more than 10 lines from the earlier ones, get no comment either, and are listed in the
  summary. A comment GitLab refused is listed too. Commented code that moved as it is keeps its comment.
- The engine's text is posted with a zero-width space inside whatever could open an HTML tag or an image, in code spans
  too: copy code from the file, not from a comment.
- Where most of the commented lines are gone and the finding is not raised again, Moose resolves its discussion; raised
  again later, it is commented anew. A discussion a person resolved stays as it is. **Turn off GitLab's
  automatic resolving of outdated diff threads** on these projects: it counts as the pusher's own resolving, which
  silences the finding. A file that is missing (renamed, or
  deleted) resolves nothing.
- No review, when the head has moved since the review started (the job is cancelled), when writes are
  [stopped or frozen](write-controls.md), or when Moose's account could merge the merge request.
- Whoever asked is told when nothing is posted, and why. A failed run blocks nothing; of an automatic one, the summary
  comment's line says why, and where it has none, only the log does.
- Not built yet: the check for internal names that design 019 §4 asks for. Comments are redacted for secrets only.

To rate a comment, reply in its thread with a mention and `useful` or `false-positive` (`有用`, `误报`).
`review_findings` holds each finding with its state and rating; `GET /metrics` counts them
(`moose_review_findings_total`, `moose_review_verdicts_total`, `moose_review_runs_dropped_total`). In the table,
the false-positive rate is `verdict = 'false_positive'` over the rated ones, and `state` `fixed` (by Moose) or
`resolved` (by a person) counts the findings acted on. Rows are deleted after 180 days. Shadow findings have `state = 'shadow'`: read them there to judge the stage.

## Asking about a change

With `review.commands: [ask]`, a comment that mentions the bot with `ask <question>` right after is answered in its
thread (on a GitHub conversation comment, as a new comment) ([design 030](design/030-pr-commands.md)). Who may ask is
who may ask for a review. In a thread on a diff line of the current head, the question is about those lines; a range
across both sides of the diff is cut to its last line.

- Each question stands alone: no thread history, and none of the CI logs, incidents or tickets a review is given. The
  engine sees the diff, title, description, branch and `AGENTS.md` (on lines: no description).
- With the engine's exploration on (`AGENTIC_REVIEW__ENABLED` and `AGENTIC_REVIEW__PRODUCER=explore`, set in its
  `headless` image), it also reads what the question needs from the repository at the commit. A fork's change, or an
  author the engine does not trust (`AGENTIC_REVIEW__ALLOWED_AUTHOR_ASSOCIATIONS`), is not explored; the answer then
  says it is from the change alone, as after a failed or slow exploration. The answer may quote any file of the
  repository: use `ask` only where whoever reads a merge request may read the code, or set
  `AGENTIC_REVIEW__ENABLED=false` on the command runner.
- One question at a time per merge request, 10 an hour per user, 20 waiting over all projects. A question over 4,000
  characters is refused, as is one on a merged or closed merge request, or under a write stop or freeze.
- A run gets 10 minutes. A question no runner takes within 15 minutes is cancelled. Whoever asked is told, as of a run
  that fails.
- The answer names the commit it is about, and is posted though new commits have arrived. It is redacted; HTML, images,
  quick actions, mentions and references are neutralised, and no code block keeps a language, so none is an applicable
  `suggestion`. At most 20,000 characters, then up to 10 names of files that did not fit.
- It is a model's text over a change anyone may have written: it may be wrong, or claim the change is safe. Do not let
  comment-driven automation obey Moose's account.
- Questions and answers are deleted with their jobs after 180 days, as is Moose's stored copy of the posted answer; the
  comment stays on the merge or pull request. `GET /metrics` counts
  `moose_commands_total{command,outcome}`; cost and duration are in the log.

`ask` runs on runners of its own, so that a long review holds no question up: a second Deployment of the
[review runner](../deploy/review-runner/README.md) image with `kind: command` in its configuration, its own key and
cost limit, and the same egress rules. The engine must support `--command ask`.

```yaml
config:
  review:
    mode: manual # or auto
    projects: [group/app]
    commands: [ask]
  jobQueue:
    runners:
      review01: { keyFromEnv: MOOSE_REVIEW01_KEY, kinds: [review] }
      command01: { keyFromEnv: MOOSE_COMMAND01_KEY, kinds: [command] }
```

To turn it on: release the engine, upgrade Moose with `commands` unset, deploy the command runner, then set `commands`
in a second rollout. An engine whose `headless` image explores does so for `ask` as soon as the command runner runs
it: where a merge request's readers may not read its code, set `AGENTIC_REVIEW__ENABLED=false` there first. To downgrade, unset `commands` and let queued and running `command` jobs end first.

## Asking for suggestions

With `review.commands: [improve]`, a comment that mentions the bot with `improve` right after runs the review engine on
the current head and posts only the findings whose fix applies in one click, each as a comment on its line
([design 030](design/030-pr-commands.md#4-improve)). Who may ask is who may ask for a review. These are fixes for
problems a review finds, not style or refactoring ideas. It needs no command runner or engine update: the review runner
takes it.

- The same `minConfidence`, checks of a suggestion and cap of 10 as a review. The reply says how many were posted, were
  already commented on, were left out as similar to an earlier comment, had no one-click fix, were refused by the host before, or
  were over the cap.
- A review and `improve` comment on the same thing once. `improve` leaves the summary comment, the status line and
  earlier comments as they are.
- One run per merge request: `improve` is refused while a review or another `improve` runs, and under a write stop or
  freeze. A review that starts meanwhile takes the run's place: whoever asked is told, and again when the review ends.
- New commits, or a merged or closed merge request, leave it unposted, and the reply says so.
- `GET /metrics` counts `moose_commands_total{command="improve",outcome}`.

Set `commands` only once every Pod runs a version that knows `improve`, and unset it before a downgrade, letting its
runs end first.

## What the engine is told

The diff, and: the logs of the head pipeline's `planJobs` that have ended (redacted; an automatic review waits up to
15 minutes for those still to end, and 2 for a pipeline not made yet, so a project without CI is reviewed 2 minutes
after a push), the services of the changed paths
from the [service catalog](design/022-service-catalog.md), and, when turned on, published incident records naming them
(`context.incidents`) and open Jira tickets (`context.jiraProjects`). A comment may quote any of it, so turn these on
only where whoever reads the repository may read them. Under a `group/*` entry that includes members of projects created
later: review comments quote incident titles and Jira ticket summaries with links. A public project gets none of the
internal sources.

## Configure

```yaml
config:
  review:
    mode: shadow
    projects: [group/app] # each one of or within gitlab.projects; "group/*" too (gitlab.md, "Projects and groups")
    # minConfidence: 7, pollSec: 60, planJobs: ["*plan*"]
    # context: { incidents: true, jiraProjects: [OPS] }
  jobQueue:
    runners:
      review01: { keyFromEnv: MOOSE_REVIEW01_KEY, kinds: [review] }
      # hosts: [github] or [gitlab] limits a runner to one code host's jobs; default both, and required with gitlab.via
```

- `commands` needs `mode` `manual` or `auto`; `ask` also needs a runner of kind `command` for each project's host.
  Startup says so.
- It needs `database`, `gitlab` or `github`, and a `jobQueue` runner of kind `review`. `projects` names GitLab projects
  and GitHub `owner/repo`s alike; a path on both is refused.
- `GITLAB_TOKEN` is Moose's comment account. It must **not** be able to merge: protect the target branches so that only
  people's roles merge. To resolve its own discussions it needs the Developer role.
- The runner has its own read-only GitLab token and model key, and for GitHub a read-only token too.
- A runner claims only jobs of its `hosts`. Startup refuses a project whose host no `review` runner serves. It does not check jobs already queued: before you narrow `hosts` or remove a host, let its queue drain, or cancel those tasks.

## On GitHub

The same stages and rules, with these differences:

- A pull request from a fork is reviewed only when someone with permission asks: `auto` and `shadow` skip it.
- CI logs are not read yet (`planJobs` has no effect), so an automatic review does not wait for CI.
- GitHub lists a pull request's files at its current head only: a push during a review fails that run.
- A fixed finding is not resolved (that would need `contents: write`): Moose edits its comment to start with
  **Fixed**. A thread a person resolved still counts as open in the summary.
- A one-click suggestion replaces the lines the comment spans.
- "Moose's account could merge" is checked on its token, which Moose asks GitHub to narrow to `contents: read`.
