# neotags — Design 021: Coding harness interface and the Pi adapter

Status: **built as a library; nothing calls it yet** · Date: 2026-12-26 · Amends: none

A coding task runs a coding agent (a **harness**) on a checkout and returns a patch. neotags is not tied to one: an
adapter builds the harness's launch command and config, and reads its output as unified events. Everything else is
the same for every harness. The default, and only, adapter is [Pi](https://github.com/earendil-works/pi). The
deployer installs it; the repository does not ship it.

```
caller ── HarnessJob ──> runHarness ── launch ──> harness (in the checkout) ── model requests ──> local proxy
                            │ <── stdout, one event per line ──┘
                            └── limits, spans, patch (git), checks ──> HarnessResult
```

Not here: the caller (job queue, checkout, model proxy, its short-lived tokens), the host the runner works on and its
isolation (§6), and a second adapter.

## 1. Code

`runner/` sits beside `src/` because it spawns processes, which nothing under `src/` may do (`test/sandbox.test.ts`).
The bot cannot import it: `tsconfig.build.json` compiles `src/` alone and fails on a file outside it. `npm run build`
builds both (`dist/` the bot, `dist-runner/` the runner and what it imports); the bot's image runs `build:bot` only.

| File | Holds |
|---|---|
| `runner/types.ts` | `HarnessAdapter`, `HarnessJob`, `HarnessResult`, `HarnessEvent` |
| `runner/pi.ts` | the Pi adapter |
| `runner/run.ts` | `runHarness`: validation, limits, records, checks |
| `runner/process.ts` | one child process: time limit, cancel, bounded output, no process left behind |
| `runner/patch.ts` | the patch |
| `runner/trace.ts`, `scrub.ts` | spans from the events; secret removal |
| `src/config/harness.ts` | the `coding` config section |

## 2. Adapter and events

An adapter does two things: `launch` returns argv, extra environment, files for the harness's private home and the
names in the checkout to hide; `parse` turns one line of stdout into at most one event:

| Event | Says |
|---|---|
| `progress` | started; `turn`: a model request begins (the turn limit counts these) |
| `tool_call` | a call starts (name, input) or ends (output, error) |
| `usage` | tokens of one reply, or of a summary the harness asked for |
| `end` | the harness says it is done, with its closing words or why it failed; the last one counts |
| `error` | something went wrong that did not end the run |

Events are the harness's claim. They drive limits, records and spans, never the result: the patch comes from git and
the check results from the runner.

## 3. A run

`runHarness` never rejects; a failure is a result with a `status` (`finished`, `failed`, `timed_out`, `cancelled`,
`over_limit`) and a `reason`.

1. Refuse the job unless every limit is set, the model endpoint is on this host, the token is plain, `env` holds no
   secret-looking name, the harness, skills and `PATH` are outside the checkout, and the checkout is clean at
   `baseCommit`.
2. Check the harness's version against the adapter's range.
3. Write the adapter's files (mode 600) into a new home outside the checkout, and remove the hidden names.
4. Start the harness in the checkout with `PATH`, `HOME`, `TMPDIR`, `LANG`, `job.env` and the adapter's variables:
   nothing of the runner's own environment.
5. Restore the hidden names and take the patch, also after a failure. Changes under hidden names are dropped and
   listed in `droppedPaths`.
6. After a finished harness only, run the checks, with a fresh home. `checksPassed` is the runner's verdict; `claim`
   is what the harness said.

**Patch.** git reads the checkout's files and objects but never its `.git/config`, hooks, index or excludes, all of
which the agent can write: each comparison starts from a new repository of the runner's own. A nested repository, a
patch over `maxPatchBytes` or one holding a secret fails the run.

**Records.** Events are scrubbed of the run token, the runner's secret-looking variables and known secret formats
before they are stored or traced. A run is one `invoke_agent coding` span over a `chat` span per reply or summary and
an `execute_tool` span per call; content is on them only with `captureContent`.

## 4. Limits and processes

| Limit | Default | On reaching it |
|---|---|---|
| `wallClockSec` | 1800 | the run ends (`timed_out`) |
| `maxTurns`, `maxTokens`, `maxCostUsd` | 100, 10M, none | the run ends (`over_limit`); cost needs the model's price |
| `commandTimeoutSec` | 300 | one tool call ends; the run goes on |
| `maxPatchBytes` | 5 MB | the run fails, without a patch |
| `killGraceSec` | 5 | SIGTERM, then SIGKILL |

```yaml
coding:
  harness: pi
  pi: { command: pi }          # a name in the job's PATH, or an absolute path
  limits: { wallClockSec: 1800, commandTimeoutSec: 300 }
```

Check commands carry their own timeout. Cancel (`AbortSignal`) stops the harness or the running check.

A tool call has two guards. The harness is told to end a shell command at the limit (§5). If the call has not ended
`killGraceSec` later, the runner kills the processes that started with it, and if it still does not end (it hangs
inside the harness), the whole run. The second guard matches processes by age, so an unrelated process of the run
started at the same moment can die with them.

When the harness or a check ends, every process it started is killed. On Linux they are found by an inherited
environment variable, so a new session or a lost parent does not hide them. Elsewhere (macOS, for development) a
process that left both the process group and the tree is missed. Run coding tasks on Linux.

## 5. The Pi adapter

Supported: **1.11.0** only (needs Node >= 22.19 in the job's `PATH`; the default `PATH` is
`/usr/local/bin:/usr/bin:/bin`).

```
pi --mode json --no-session --no-approve --no-extensions --no-skills --no-prompt-templates --no-themes
   --no-context-files --no-mcp --tools read,bash,edit,write --extension <home>/.pi/agent/command-timeout.mjs
   [--skill <dir>]... "Task:\n\n<prompt>"
```

| Under `<home>/.pi/agent` | Holds |
|---|---|
| `models.json` | one provider, `openai-completions`, with the proxy's URL, the run token and the one model |
| `settings.json` | that model as default, `defaultProjectTrust: never`, no install telemetry |
| `command-timeout.mjs` | the only extension loaded: caps every `bash` call at `commandTimeoutSec` |

`PI_CODING_AGENT_DIR` points there and `PI_OFFLINE=1` stops startup network use.

What the real binary showed, and the adapter rests on:

- Trusted, Pi runs a repository's `.pi/extensions` and the extensions, shell prefix and MCP servers its `.pi` names,
  and takes `.pi/skills`, `.agents/skills` and `.pi/APPEND_SYSTEM.md` into the prompt. Untrusted, it still reads
  `AGENTS.md`; `--no-context-files` stops that. With the flags above none of the planted files had any effect. The
  runner also hides `.pi` and `.agents`, so this does not rest on flags alone. The price: the agent cannot read or
  change those two directories.
- `AGENTS.md` stays a file the agent can read. A caller who wants its rules followed says so in the prompt.
- `bash` has no default timeout and accepts any the model asks for, hence the extension.
- A failed model request exits 0: failure is read from `agent_end`. Pi retries transient errors itself.
- A compaction summary reports its tokens in `compaction_end`, not in a `message_end`.
- The command environment is Pi's own plus `PI_*`, with `<home>/.pi/agent/bin` first in `PATH`.

`test/harness-pi-real.test.ts` checks this against the binary named by `PI_BIN`, with a fake model on localhost. CI
does not install Pi, so it is skipped there: run it before raising the supported version.

## 6. What this does not protect

The runner limits what it hands to the harness, not what the harness can reach. The deployment has to:

- **Run the harness as another user than the runner**, in a disposable directory. As one user, commands can read the
  runner's files and environment.
- **Restrict the network.** The harness is given only the proxy, but nothing here stops a command from connecting
  elsewhere.
- **Expire the token.** The agent can read it from `models.json`; the proxy must accept it for this run only.

A patch can change what the checks run (a test, a Makefile), and checks see files that `.gitignore` keeps out of the
patch. A person reviews the diff; a passing check is not approval.

## 7. Tests

`test/harness-contract.ts` is what every adapter passes against `test/fixtures/fake-harness.mjs`, which speaks the
harness's output format: normal end, time limit, cancel, turn, token and cost limits, unreadable output, crashes, a
hanging command, leftover processes, repository code, the token. It tests adapter and runner together and says
nothing about the real binary (§5 does). The test for processes that left their session runs on Linux only.
