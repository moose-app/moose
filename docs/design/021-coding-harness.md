# neotags — Design 021: Coding harness interface and the Pi adapter

Status: **called by the coding host's runner; `code` jobs come from [code changes](../code-changes.md)** · Date: 2026-12-26 · Amends: none

A coding task runs a coding agent (a **harness**) on a checkout and returns a patch. neotags is not tied to one: an
adapter builds the harness's launch command and config, and reads its output as unified events. Everything else is
the same for every harness. The default, and only, adapter is [Pi](https://github.com/earendil-works/pi). The
deployer installs it; the repository does not ship it.

```
caller ── HarnessJob ──> runHarness ── launch ──> harness (in the checkout) ── model requests ──> local proxy
                            │ <── stdout, one event per line ──┘
                            └── limits, spans, patch (git), checks ──> HarnessResult
```

The caller is the coding host's runner (§6). Not here: provisioning that host, what enqueues jobs and publishes their
patches, and a second adapter.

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
| `runner/main.ts` | the coding host's programs: `run`, `agent-exec`, `egress-proxy` |
| `runner/coding-host.ts` | a `code` job: mirror, checkout, `runHarness`, report, cleanup |
| `runner/isolation.ts` | the harness and the checks as a second user, over a socket |
| `runner/proxies.ts` | egress allowlist, model proxy, the loopback bridge |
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
3. Refuse a base with a checked-out submodule under a name the adapter hides: removing and restoring it would lose its files.
   Write the adapter's files (mode 600) into a new home outside the checkout, and remove the hidden names.
4. Start the harness in the checkout with `PATH`, `HOME`, `TMPDIR`, `LANG`, `job.env` and the adapter's variables:
   nothing of the runner's own environment.
5. Restore the hidden names and take the patch, also after a failure. Changes under hidden names are dropped and
   listed in `droppedPaths`.
6. After a finished harness only, run the checks on a clean checkout (below), with a fresh home. `checksPassed` is the
   runner's verdict; `claim` is what the harness said.

**Patch.** The agent can write everything in the checkout, including `.git`, so the comparison trusts none of it:

- Before the harness starts, the base commit's files are packed into the runner's memory. After it, the checkout's
  `.git` is not read: a forged commit-graph or pack index there cannot change what the patch is compared with. Each
  comparison starts from a new repository under a random name, built from that pack.
- Ignore and attribute rules are the base commit's. A `.gitignore` the run wrote, even one that ignores itself, drops
  nothing, and new `.gitattributes` convert nothing; both are part of the patch. Content alone decides what the diff
  shows as text: no attribute, the base's included, can turn a change into an opaque blob. A rules file replaced with
  a directory fails the run. So caches that only ignore themselves
  (some tools write such a `.gitignore`) are in the patch too unless the base ignores them.
- The run fails when the patch could not hold what it did: a changed submodule, a nested repository, a file name that
  is not UTF-8, a patch over `maxPatchBytes`, or a secret in the patch or in a changed file.

**Checks** run in a new repository holding the base commit (without history) with the patch applied, not in the
harness's checkout. The harness's home, with the token and what the agent left there, is removed first. What passes is
what the patch gives: ignored files, installed dependencies and submodule contents are not there, so a check installs
or fetches what it needs.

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

When the harness or a check ends, the runner kills the processes of its process group and tree and, on Linux, those
that inherited the run's environment variable, which covers a new session or a lost parent. It is **not** all of them:
a process that also dropped the variable (`env -i setsid ...`) survives, unnoticed, as the runner's user. It can spend
resources, and change the checks' checkout while they run. Elsewhere (macOS, for development) a new session and a lost
parent are enough. Only a container or cgroup per run, destroyed afterwards, ends everything.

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

`runHarness` limits what it hands to the harness, not what the harness can reach. By itself it does not change users:
the harness and the checks run as the caller's own user. `RunOptions.executor` changes that, and the coding host uses
it (design 019 §4; [deploy/coding-runner](../../deploy/coding-runner/README.md)):

- **A second user without privilege in the runner.** Each command (version probe, harness, each check) is a connection
  to a socket only the runner may open; the service manager answers it with a process of `moose-agent`. Before it
  reports the end, that process kills every other process of its user (`kill -1`, so also one that left its session
  and dropped the run's variable, §4) and opens what the command made to the shared group. The checkout, the harness's
  home and the checks' checkout are shared through that group; the mirrors and the keys are not.
- **No network.** Each command has a network namespace with only loopback. Two ports there lead, over unix sockets, to
  the allowlisting egress proxy and to the model proxy. The model proxy holds the gateway key, accepts the job's token
  for the job's model until the harness exits, forwards only what the harness sends (no server-side tool, no URL to
  fetch), and bounds the number of requests.
- **Nothing kept.** The unit gives each command new temporary and shared memory and a read-only system; the runner
  deletes the job's directory.

Still the deployer's: the host, its firewall, no cloud role or instance metadata, and rebuilding it on a schedule. Two
users on one kernel are weaker than a sandbox per job (design 019, accepted risk). A caller without this has to give
each run its own container. The token is readable by the agent in `models.json`, so a model proxy must accept it for
this run only.

The secret scan finds the token as bytes, not encoded. A patch can change what the checks run (a test, a Makefile). A
person reviews the diff; a passing check is not approval.

## 7. Tests

`test/harness-contract.ts` is what every adapter passes against `test/fixtures/fake-harness.mjs`, which speaks the
harness's output format: normal end, time limit, cancel, turn, token and cost limits, unreadable output, crashes, a
hanging command, leftover processes, repository code, the token. It tests adapter and runner together and says
nothing about the real binary (§5 does). The test for processes that left their session runs on Linux only.
`test/coding-host.test.ts` runs the same contract over the agent socket, within one user: it does not show the
separation, which needs a Linux host with the units.
