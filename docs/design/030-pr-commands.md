# Moose — Design 030: ask, improve and describe on merge and pull requests

Status: **`ask` and `improve` built** (stages 1 and 2, Moose side); `describe` proposed · Date: 2026-12-29 · Builds on: 019 §2 and §4 (job queue, review jobs), [code
review](../code-review.md) · Amends: none

The review engine can answer questions about a change and describe it; Moose only offers its review. This adds
`@bot ask <question>`, `@bot improve` and `@bot describe` on merge and pull requests, built in that order, one change
each. `ask` is designed in full; the other two as far as its interfaces must fit them.

## 1. Decisions

| # | Decision |
|---|---|
| P1 | On demand only: a comment that mentions the bot. Never on a new commit. |
| P2 | Off by default: `review.commands: []`, each of `ask`, `improve`, `describe` named to turn it on. Needs `review.mode` `manual` or `auto`, which startup checks, and works on `review.projects`. A name is accepted once its command is built. |
| P3 | Same shape as review: a resident runner claims a job and starts the engine as one subprocess. Runner and engine hold read-only tokens; Moose posts. |
| P4 | `ask` and `describe` are a new job kind, `command`, served by its own runner processes, so a 30-minute review never blocks a question. `improve` is a review run and uses the review runner. |
| P5 | The question, and the lines asked about, reach the engine in a file, never in its arguments or environment. |
| P6 | `ask` and `describe` are given none of review's internal context (CI logs, incidents, tickets): the commenter steers the model and could have it quoted. |
| P7 | `describe` posts a comment. It never edits the title or description. |
| P8 | Each `ask` stands alone: no thread history, no memory of earlier answers. |

## 2. Who may ask, and limits

The same people as `@bot review`: `gitlab.minAccessLevel` on GitLab, `github.minPermission` on GitHub. Others get no
reply, as today. A pull request from a fork may be asked about. Bots' comments start nothing on GitHub; GitLab skips
only Moose's own account, as for review, and the limits below bound another bot.

Only the word `ask` (`improve`, `describe`) right after the mention is a command; other comments are answered as today,
now naming the commands that are on. The question is the whole comment. It is refused, with the reason, when nothing
follows the mention and `ask`, or when it is over 4,000 characters (or, redacted, over the engine's 16 KB input); it is
never cut. A merged or closed merge request is refused too, as for `review`.

| Limit | Value | When reached |
|---|---|---|
| active `ask` per merge request | 1 | reply: one is being answered, ask again after it |
| commands per user | 10 an hour | reply saying so |
| queued commands, all projects | 20 | reply saying so |
| engine run | 10 minutes | reply: it did not finish |
| time waiting for a runner | 15 minutes | the job is cancelled; reply: no runner took it (also a job whose runner was lost and that none took up; after a start or an outage such a job first gets the queue's 2 minute grace) |
| cost | the command runner's `HEADLESS_REVIEW__MAX_COST_USD` and model key budget | reply: it did not finish (`over_budget`) |

Counts come from `workspace_jobs`, taken under an advisory lock together with the enqueue, so they hold across replicas.
The numbers are constants until someone needs others. Under a `writes` stop or a change freeze a command is refused at
once, instead of queueing until the hold ends, `improve` too. The limits of the table are for `ask` and `describe`;
`improve` is limited as `@bot review` is: one run at a time per merge request.

## 3. ask

1. The entry reads the comment from the code host, as for `review`. If a job with this comment's idempotency key exists
   (step 2), a retried event skips the limits; else it checks them.
2. It enqueues a `command` job on the session `{merge request key}:ask`, idempotency key
   `ask:{host}:{project}!{iid}:note:{note id}`, and replies in the thread that the answer will follow. A retried
   event finds the same job and the same reply key, so nothing is run or posted twice.
3. A runner claims it and runs the engine. The result wakes the session (`job_done`).
4. Moose posts the answer in the thread of the question, or for a GitHub conversation comment as a new comment.

### The job

```ts
/** The `spec` of a `command` job. */
z.strictObject({
  provider: z.literal("github").optional(),
  project, iid, headSha,                          // as in a review job
  command: z.literal("ask"),                      // later also "describe"
  question: z.string().max(8_000),                // redacted; ask only: the schema is a union by `command`
  lines: z.strictObject({ path, start, end, side: z.enum(["LEFT", "RIGHT"]) }).optional(),
  lang: z.enum(["en", "zh"]),                     // the answer's
  reply: z.strictObject({ discussionId, user }),  // where to answer and whom to count; the runner ignores it
})
```

`lines` is set when the comment is in a thread on a diff line of the current head (GitLab: the thread's `position` and
`line_range`; GitHub: the review comment's `path`, `line`, `start_line`, `side`, `start_side`, which Moose does not read
today). A range that starts on the other side of the diff is cut to its last line. On lines of an earlier commit, the
reply says to ask on the current diff or in an ordinary comment.

### Posting

- The comment names the commit (`abc12345`). New commits do not withhold an answer: it is about that commit. On GitHub
  the engine reads the current head only, so a push before the run ends it with `commit_mismatch`; the reply says to
  ask again.
- Same gates as a review result: writes not stopped or frozen, the project still configured, `ask` still on, and
  Moose's account unable to merge. Each refusal is told.
- The answer is the model's text: redacted; raw HTML, HTML comments and images broken as in review's `safe()`; quick
  actions, `@mentions` and references to issues and merge requests neutralised on both hosts. Code fences stay, but every
  run of three or more backticks or tildes ends its line: a fence line loses its info string and a run elsewhere is
  broken up, so no parser finds an applicable `suggestion` block. The reply sender does this again, last, over what its
  own redaction rewrote. Code in an answer may therefore carry `\/` or zero-width spaces, as review's text does. The
  question is not repeated in it.
- At most 20,000 characters; a longer answer ends with a line saying it was cut. An open code fence is closed before
  anything is appended.
- Files the engine could not read in full are listed under the answer (at most 10 names and the count), each name made
  safe as the answer is.
- A failed, lost or unreadable run is told to the asker with its error type, also from the dead-letter path.

### Engine: what headless must add

Repository `moose-app/agentic-code-review`. Today `python -m pr_agent.headless` only reviews.

```
--command review|ask          default review, so existing callers are unchanged
--input-file <path>           ask: required. JSON {question, lines?: {path, start, end, side}},
                              UTF-8, at most 16 KB, else invalid_config
```

- The request is built as a list, the question as one `encode_user_text_arg` element. It is then neither split, nor
  validated as an argument, nor applied as a setting, whatever it holds (`--openai.api_base=…` stays text).
- With `lines` it runs `ask_line`, with the file, lines and side set from them; else `ask`.
- For both, whatever settings say: publish nothing; no image taken from the question (`/ask` passes an image URL in it
  on to the model, whose provider would fetch it); no conversation history; no ticket context.
- `ask_line` writes a JSON result as `ask` does (today it only logs the answer when unpublished). Lines not in the diff
  give `status: skipped`, `skip_reason: lines_not_in_diff`.
- `ask` reports the files that did not fit in `coverage.files_not_reviewed`, and clipped ones in
  `coverage.files_partially_reviewed` (today it drops the list).
- The output keeps schema major 1 and adds `command` and `answer` (string or null). `review` is null. Exit codes,
  error types, commit pinning, the refusal of every write request to the code host and the limits are unchanged.

`ask` sees the diff, title, description, branch and the repository instruction files it already reads (`AGENTS.md`);
`ask_line` sees the lines' hunk and not the description.

Where the engine's `agentic_review` is on with `producer: explore` (its `headless` image), both also explore the
repository at the head, as review does, but for what the question (and its lines) needs: a shallow clone, read-only
tools inside it, notes that cite `path:line`, then one answer call that is told it has read nothing else. The gate is
review's, on the merge request's author and fork: a fork's change, or an author outside
`allowed_author_associations`, is not explored. Who may ask is Moose's check (§2); the engine cannot see the asker.

Exploring gets at most half the run: 5 of the 10 minutes, with review's limits on turns, tokens and concurrency. When
it is off, skipped, fails or runs out of time, the question is answered from the diff as above. Off, the engine reports
no `exploration`, and the comment says nothing of it. Otherwise it reports `exploration.outcome`, `ok` when its notes
reached the answer; for any other, the comment says it was answered from the change alone. Under `HEADLESS_REVIEW__MAX_COST_USD`, exploring stops calling tools before half of it.

### Runner and configuration

```yaml
# Moose
review:
  mode: manual
  projects: [group/app]
  commands: [ask]
jobQueue:
  runners:
    review01: { keyFromEnv: MOOSE_REVIEW01_KEY, kinds: [review] }
    command01: { keyFromEnv: MOOSE_COMMAND01_KEY, kinds: [command] }
```

The review runner gains `kind: review | command` (default `review`) in its configuration. A `command` runner is a second
Deployment of the same image, with its own key, cost limit and, if wanted, model key, and the same egress rules. It
writes the input file to the job's temporary directory and sets the answer's language. Startup refuses `ask` or
`describe` without a `command` runner for each project's host.

### Records, metrics, upgrade

- The task API, its OpenAPI schema and the console list the `command` queue beside `code` and `review`.
- One migration widens the `kind` check of `workspace_jobs` to `command`. No table: the job holds what posting needs.
- The spec and result hold the question and the answer. Ended `command` jobs are deleted after 180 days, as findings
  are, and the copy of the answer in `reply_outbox` is blanked with them.
- `moose_commands_total{command, outcome="posted|refused|failed|not_posted"}`. Cost and duration are logged per run of
  a `command` job.
- Upgrade: release the engine; upgrade Moose with `commands` unset; deploy the command runner; then set `commands`, in
  a second rollout, so that no Pod of the old version handles a command's `job_done`. Review jobs and their specs do
  not change. A new runner against an old Moose only has its claims refused.
- Downgrade: unset `commands` and let queued and running `command` jobs end first.

### What injected text can do

The question, the change and the files explored are untrusted. Without exploration, `ask` is one model call without tools. With it, a
model with read-only tools is steered by them: it can read any file of the repository at the head that the tools allow,
not `.git`, not secret-looking names (`.env*`, `*.pem`, `*.key`, ...), nothing through a symlink or outside the
checkout, and no environment variable. The answering call still has no tools. Neither can make it read another
repository, set an option, or act. At worst:

- a wrong, misleading or offensive answer under the bot's name, including one that claims the change is safe or
  approved (Moose never approves or merges);
- an answer quoting anything in its prompt or in the repository at the head, which whoever may ask can already read
  (`developer`, `reporter` or `write` at least), but which the comment shows to whoever reads the merge request: more
  people where the repository's code is more restricted than its comments;
- a link that leaks text of the change, or of a file explored, to whoever serves it, if a person clicks it;
- text that another automation acts on. Do not let comment-driven automation obey Moose's account;
- model cost, within the limits of §2: exploring adds up to 8 turns and 120,000 tokens a question by default.

A redaction miss would repeat a secret from the diff, or from a file explored, in a comment.

## 4. improve

The engine no longer has an `/improve` tool: it is an alias of `/review`, whose findings can carry a fix
(`existing_code`, `improved_code`). So `improve` is a `review` job: same spec (context included), runner, engine flags
and time limit, and Moose posts only the findings whose fix makes a valid one-click suggestion, under review's
`minConfidence` and cap of 10. It needs no change in the engine or the runner. These are fixes for problems the review
finds, not style or refactoring ideas.

- **Telling it apart.** The job's idempotency key, `improve:{host}:{project}!{iid}:note:{note id}:{lang}:{discussion}`,
  marks the run and holds where to answer. The spec stays a review's, so runners need no update, and there is no
  migration.
- **One run at a time.** Its session is the review's (`{merge request key}:review`), so the two never run or post at
  once. `improve` asked while a review or another `improve` runs is refused, with the reason. A review that starts
  while `improve` runs, asked or automatic, cancels it and tells who asked: the review comments on everything `improve`
  would, and `@bot review` behaves as without it. Who asked for `improve` then waits for the review like who asked for
  it, and hears how it ends: done, failed, cancelled or not posted. A run already finished is still posted, before the review.
- **No repeats.** Its comments are recorded in `review_findings`, so neither run comments on the other's again, and a
  later review marks them fixed like its own. `improve` changes no earlier record, resolves no comment, and leaves
  review's `merge_reviews` row, summary comment and status line alone.
- **The reply**, in the asker's thread, is Moose's own text: how many were posted, already commented on, left out as similar to
  an earlier comment, without a usable fix, refused by the host before, and over the cap, and whether the run was incomplete. A failed or discarded run is told too.
- **A push** during the run posts nothing and says so. In `manual` the job is not cancelled: its reply comes when it
  ends.
- **Upgrade.** An older Pod would take a finished `improve` job for a replaced review and post nothing, telling nobody;
  it cannot take it for a review, having no row for it. Set `commands` only once every Pod is new. To downgrade, unset
  `improve` and let its runs end first.

## 5. describe

A `command` job (no `question`, no `lines`) with `--command describe`. The engine adds
`description: {type, description, files: [{path, title, summary, label}]}` to its output, from what its describe tool
already produces, and reports unread files as for `ask`. No diagram and no labels.

Moose renders its own comment from these fields, each made safe as above, and keeps one per merge request, edited by
the next `describe`. It states the commit. A partial description says so.

## 6. Alternative: Moose's own agent for ask

| | Engine (chosen) | Moose's agent |
|---|---|---|
| Reads | the change and, explored, the repository, pinned to a commit | needs new repository read tools |
| Reach of injected text | read-only tools in a throwaway checkout, read-only token | runs in the process holding the write token, with tools reaching the knowledge base and other internal sources |
| Audience | nothing internal in the prompt | must keep narrower sources out of merge request comments (019 §4) |
| Weakness | no follow-ups | could follow up |

The engine is chosen for its isolation and because diff packing, line questions and commit pinning exist. Answers from
the diff alone were too shallow, so the engine's `ask` has review's read-only explorer (§3).

## 7. Stages and acceptance

### 1. ask (`moose-app/agentic-code-review`, then `moose`)

Engine:

- `--command ask` writes `ok` with an answer and writes nothing to the code host; without `--command` the review output
  is as before.
- A file path starting with `-` is read as a path.
- A question of `--openai.api_base=x`, quotes, newlines, a leading `/`, or an image URL reaches the prompt as written,
  changes no setting and starts no fetch.
- Line questions answer about the given lines; lines outside the diff are `skipped`; files that did not fit are listed.
- A missing, oversized or non-UTF-8 input file is `invalid_config`.

Moose:

- With `commands` unset, replies are as today and no job is created.
- A permitted user's `ask` gets one answer in the thread on GitLab and GitHub, with webhook and reconciliation both
  delivering it, and with the event retried. A user without permission gets none.
- A range across both sides of the diff asks about its last line.
- With no command runner, the asker is told after 15 minutes and the limits are free again.
- A retry between enqueue and completion posts no refusal.
- Each limit of §2, each gate of §3, a failed, lost and dead run: the asker is told why.
- An answer with `<!--`, `<img`, `![`, `/merge`, `@all`, `group/project#1`, an unclosed fence, a `suggestion` fence or a
  secret is posted harmless. Redaction and fence handling are linear on long hostile input.
- A review runner never gets a `command` job, and a command runner none of the other kinds. Ended jobs are purged.
- The task center shows the `command` queue. The command runner is in the runner's README and `docs/code-review.md`;
  `docs/github.md` and `docs/gitlab.md` no longer say questions are not built.

### 2. improve (`moose`)

- Only findings with a valid suggestion are posted, at most 10; the reply counts the rest.
- Review's records, summary comment and status line are as before the run.
- After `improve`, a review does not comment on the same opinion again, and the reverse; both at once post no duplicate.
- A push during the run posts nothing and says so.

### 3. describe (`moose-app/agentic-code-review`, then `moose`)

- The engine returns the structured description without editing the merge request or commenting.
- A second `describe` edits the first comment; title and description of the merge request are unchanged.
- Hostile file names and texts are posted harmless; an unfinished or partial run is told.
