# Moose — Design 036: The read-only investigation workspace

Status: **proposed**, being built (§11) · Date: 2026-12-31 · Builds on: 006 (alert triage), 019 (runners), 020 (cluster reader: the query queue), [034](034-platform-boundaries.md) (Runtime and workspace) · Amends: 006 §5, 019 §2, 033 §2 and step 4, 034 §4 (§12 below)

A triage sees that a service logged an error, but not what the error means: which condition writes it, whether the service tries again, what the last release changed, which other service sends the request. That is in the code, often in several repositories. Today the triage hands such a question to a person.

With this design a triage gets a **workspace**: checkouts of the repositories concerned, at the versions that were running when the alert fired, and tools to search and read them. It stands inside the private network, beside the code. The thinking stays in Moose.

## 1. Decisions

| # | Decision |
|---|---|
| W1 | The model's loop stays in Moose and sends out one tool call at a time. There is no agent in the workspace. |
| W2 | The workspace is read-only. It holds code and runs none of it. |
| W3 | An **executor** beside it dials out to Moose's relay port and takes the calls. Moose opens no connection into the private network. |
| W4 | Four processes, each with one secret at most: the one that fetches code has the Git token, the executor has the relay key, the workspace and the indexer have nothing. |
| W5 | Code, not the model, finds out which versions were running, and pins each to a commit. A version that cannot be resolved gives no result, never the newest code instead. |
| W6 | A workspace is a cache. It is made at the first call, deleted afterwards, and rebuilt from the next call when it is lost. |
| W7 | Moose declares the tools, by name and parameters. The workspace implements them. There is no free command line in the first version (§6). |
| W8 | Only what a result needs leaves the private network: lines, names and titles, and only after the executor has filtered them. |
| W9 | Code explains; it does not prove that something happened. An answer or a proposed action that rests on code alone is not enough. |
| W10 | Repositories of configuration belong to it from the start, read as they were when the alert fired. What was merged shortly before is given to the run by code (§5). |
| W11 | The graph of calls is part of the first version, for every release, each part of it kept once, the way Git keeps files (§7). `code_read` names the callers by itself, because a tool for them alone was hardly used (§11). It can be switched off. |
| W12 | Only a triage's full run and its follow-ups get a workspace, and in production only after a blind comparison shows that it helps (§11). |
| W13 | **An exception to the architecture principles** (`AGENTS.md`, principle 2; decided 2027-01-01): triage, incident records and handovers get the changes that §12 lists before 034 moves them. Without it this would wait for phase 4 of 034, which waits for step 4 of 033. All else is platform code outside the scenarios: the calls, the tools, the versions, the filter and the guard. The changes move with their scenario, in phases 4 and 5 of 034. |

## 2. Shape

```mermaid
flowchart TB
  subgraph M["Moose"]
    L["triage run: the model's loop"] <--> Q["relay port: /runners/v1/calls/"]
  end
  subgraph P["Private network: no inbound from outside"]
    E["executor: relay key, filter"]
    W["workspace: checkouts, rg, git, graph of calls; no credential"]
    R[("mirrors of the repositories")]
    I["indexer: one release in, one graph out; no credential"]
    S["sync: read-only Git token"]
    G["Git host"]
    E -- "Unix socket" --> W
    E -- "Unix socket: sync this one now" --> S
    W -- "read-only" --> R
    W --> I
    S --> R
    S --> G
  end
  E -- "HTTPS, long poll" --> Q
```

| Process | Has | Can write | Talks to |
|---|---|---|---|
| **sync** | a read-only Git token | the mirrors, and a record of when each default branch moved (§5) | the Git host; on a Unix socket it takes one request, to sync a repository of its list now, and answers with the time of the last sync |
| **executor** | the relay key | nothing | Moose's relay; the workspace and the sync, each over a Unix socket |
| **workspace** | no credential | its own scratch directory; the graph's store (§7) | nobody; it answers on the socket |
| **indexer** | no credential | one output directory | nobody; it sees one release at a time, its checkout and those of its own libraries, not the mirrors, the store or a socket |

They are four containers of one Pod, or four users on one long-lived host. The split is the coding host's: there, too, the runner holds the secrets, and another process works behind a socket (`runner/main.ts`, 021). The review runner's image already has git and the runner's program.

The mirrors and the graph's store are on a volume and survive a restart; the scratch directories do not. There is one replica, since the mirrors have one writer. Without it a triage goes on, only without code (§10).

## 3. The life of a workspace

| When | What happens |
|---|---|
| A triage makes its first code call | the workspace makes a directory for that triage and checks out the repositories the call names, each at its commit, from the mirrors |
| Further calls | use the same checkouts; a repository not there yet is added |
| 30 minutes without a call, or 3 hours after the first | the directory is deleted |
| A follow-up later | makes a new one from what the call says |
| The Pod restarts | all these directories are gone; the next call rebuilds its own. Mirrors and graphs are still there |

Every call names the triage, the repositories and their commits, so nothing has to be remembered on the other side. A checkout from a local mirror is quick: in a first try it took under a second for services of up to a few thousand files. At most 8 workspaces exist at once; for a ninth, the one unused for longest goes.

This is not yet the workspace of a whole session, which sleeps while it is idle and keeps its files for days. That needs the session log (033) and a back end that manages Pods. Moose's side stays the same then: the calls carry the workspace's id, and only what answers them changes.

## 4. Calls over the relay port

The job queue of 019 hands out whole jobs, with leases of minutes, from PostgreSQL. A tool call is a question that lives for seconds. For those, Moose has the query queue of the cluster readers and connectors: `createQueryQueue` (`src/entries/query-queue.ts`), the store in Redis (`src/query-store.ts`), and the loop that dials out (`src/dial-out.ts`). The executor becomes its third user.

| Request | Answer |
|---|---|
| `POST /runners/v1/calls/poll {slots, protocol, tools}` | a long poll: `{queries: [{id, query, timeoutMs}]}`, at most 4; 409 when the executor speaks another version of the protocol or lacks a tool |
| `POST /runners/v1/calls/results/{id}` | the result, once; 404 when nobody waits for it |

- **Under the runners' path,** so where job runners are used already, the edge in front of the relay needs no new route, only the executor's address where it filters by sender. The chart renders this path today only for those, and has to do so for `investigate` too, with the relay's port. The longest prefix takes a request (`src/entries/http.ts`), so this route wins over `/runners/v1/`.
- **A key of its own,** different from every other key that Moose accepts.
- **Both ends have to match.** With each poll the executor says its protocol's version and the tools it has. If it speaks another version or lacks a tool that Moose offers, it gets no calls, counts as offline, and the answer says what is missing. More tools than Moose's are no fault, so the executor is upgraded first.
- **A call has 20 s,** the checkout included. If that is not enough for the first call on a large repository, the result is "being prepared, ask again".
- **No PostgreSQL.** Like the cluster readers, it needs Redis with more than one replica, and nothing else.

A query is `{workspace, tool, args, allowed: [{name, versions: [], at?}]}`. `allowed` is every repository that this run may read (§9), with the versions or commits that ran: several in a rollout, none if the metrics named none. For configuration it has the alert's time as `at` instead, for a shared library `at: go.mod` (§5). The names in `args` have to be among them, and with several versions or none a call has to name one. Both sides check a query with the same strict schema, as in 020 §3.

Besides the tools of §6 there is one call that only code makes: `changes`, with a window and directories, for the list of recent merges (§5). The model is not offered it.

## 5. Which versions

```yaml
investigate:
  keyFromEnv: MOOSE_INVESTIGATE_KEY
  graph: true                         # callers in code_read and code_diff, and code_callers (§7)
  versions: { metric: kube_pod_container_info, cluster: cluster, image: image }   # the image with its tag
  repos:
    payment-api:                      # a name; the project behind it is in the executor's own file
      description: The payment API and its workers
      link: https://gitlab.example.com/payments/payment-api
      channels: [C0000000A]           # alert channels whose triages may read it; required
      images: [registry.example.com/payments/payment-api, registry.example.com/payments/payment-worker]
      # tag: "release-{version}"      # default: the version as it is, or with or without a leading "v"
    cluster-config:
      description: Helm values, collectors and alert rules of all clusters
      link: https://gitlab.example.com/infra/cluster-config
      channels: [C0000000A]
      at: alert                       # no image: the default branch as it was when the alert fired
      paths: { payments-prod: [clusters/payments-prod, monitoring] }
```

The metrics already name the versions. kube-state-metrics has the image of every running container, with its tag, so it says what was running at that moment, also in the middle of a rollout. What a service calls itself in its logs is less reliable: one logged `dev` for weeks while its image had a proper tag.

1. **Which versions ran.** When a full run starts, code asks the metrics once, with a fixed query on `versions`: every image of `repos` in the alert's cluster, from 24 hours before the alert to the end of its window, with its versions and their times. For an alert without a cluster label it covers all clusters and lists the versions by cluster. The query is code's own, because one written by the model can return any text as a version.
2. **Image to repository.** The image name without its tag must equal an entry of `images`. Two repositories with the same image stop the start. The names differ from the project's name often enough that nothing is guessed.
3. **Version to commit.** The workspace compares with the mirror's list of tags: a digest after `@` is cut off, then the tag of exactly that name, then the same with or without a leading `v`; 7 to 40 hex digits are a commit. A version is never given to Git as an expression, which could search commit messages. The mirrors hold branches and tags only, so a commit that exists only in a merge request is not there. The result names the full commit, and Moose uses that from then on: a tag that is moved does not mix two versions.

**Several versions,** as in a rollout: the result lists them with their times, and the model picks one with `version`. It may also name another version there, for comparison, or `default` for the newest commit of the default branch. Results of a version that was not seen running say so, and so does the reply.

**Configuration has no running version.** Helm values, collector configuration, alert rules and manifests are in repositories without an image. They are pinned by time: the commit that the default branch pointed to when the alert fired. Git does not know that. A commit's date says when it was made, not when it was merged, and whoever makes it can set it. So the sync records each move of a default branch, with the time the Git host gives for the merge or push; pinning and the list below use this record. If the host gives none, the move lies between two syncs, and the label says so. For a time before the record starts, the commit's date has to do, and the label says "by commit date". `repos` marks them with `at: alert` in place of `images`. That commit counts as the running version in this section and in §8, and its label says "as of" with the time.

**A shared library** has no image either, and `repos` marks it with `at: go.mod`. The workspace reads its version from the `go.mod` of the services in `allowed`, each at the version that ran; if they name several, the model picks one, as in a rollout. A Go version made from a commit without a tag (`v0.0.0-<time>-<12 hex digits>`) ends in that commit's id. A `replace` line that applies to the version counts before the `require` line. If it leads to a directory of the same repository, the library is read there, at the service's commit, and the result names the service's repository. If it leads to another repository, that one has to be in `allowed` too, and the result names it; otherwise there is no version, and so no code.

**Known up to when.** A merge five minutes before the alert is the one that matters, and it may not be mirrored yet. If the last sync of such a repository is older than the alert, the executor has the sync fetch it first. If that fails or takes longer than 8 s, results and the list below say up to which time the configuration is known.

**What changed just before.** Many alerts follow a change, and logs and metrics show its effect but not the change itself. So code, not the model, looks it up when a full run starts: the merges of the 24 hours before the alert, in the parts of the configuration repositories that belong to the alert's cluster or site (`paths`, a map from the label's value to directories), and the services whose version changed in that time, with the commit that each version stands for. The run gets the commits, their times and which of these directories they touch, at most 20, and only from repositories that it may read (§9). Titles, file names and the names of versions are text that somebody wrote, so they come with the tools. The entry has the trust `code`, so it carries no verdict alone; but since it holds nothing that somebody wrote, it does not take away the tools of §9. **Merged is not rolled out:** the entry says so, and the run has to find the restart or the new version in the logs before it names a change as the cause.

**No match means no code.** The result says what failed: no such tag, with the newest five; or not mirrored yet, with the time of the last sync.

## 6. The tools

| Tool | Parameters | Returns | Runs |
|---|---|---|---|
| `code_search` | `pattern`, `repos?` (names, each with a version if needed), `under?`, `glob?` | up to 20 places in one or several repositories: repository, path, lines around | `rg` |
| `code_read` | `repo`, `version?`, `path`, `line?`, `lines?` (80, at most 200) | the lines, numbered; for source, also the functions in them and who calls these (§7) | `git cat-file`, the graph |
| `code_list` | `repo`, `version?`, `path?` | names in a directory | `git ls-tree` |
| `code_history` | `repo`, `version?`, `since?`, `path?`, `lines?`, `limit?` | commits up to this version, or those that changed these lines: id, date, title, files | `git log`, `git log -L` |
| `code_callers` | `repo`, `version?`, `symbol`, `depth?` (1, at most 3) | who calls this function, with file and line (§7) | the graph |
| `code_diff` | `repo`, `from`, `version?`, `path?` | what changed from version `from` to the other: commit titles and file names; with `path`, that file's changed lines, the functions they are in, and who calls these | `git log`, `git diff --name-status`; with `path`, the executor compares the two filtered files (§9), the graph |

- **`version`** may be left out when one version ran. When several did, the call is answered with their list.
- **`code_search` is what a workspace is for.** It takes a regular expression, in ripgrep's default engine, which runs in linear time. Without `repos` it searches all repositories the triage may read and whose version is known or pinned by time, and names those it left out. So "who else sends this header" is one call.
- **No shell.** The workspace builds the arguments itself and starts the program directly. The model gives values, never options.
- **Nothing outside the commit.** A `path` or `under` is used only if `git ls-tree` finds it at that commit, with no link on the way: ripgrep does follow a link that it is given as a start, and a link in a repository could lead to another triage's checkout. Files are read as `<commit>:<path>` from Git's objects, not from the disk. Paths are literal (`GIT_LITERAL_PATHSPECS`), and Git runs without hooks, filters and any configuration but its own defaults.
- **What the graph adds:** `code_search` finds words, the graph follows calls. A search is still the way to a log line, a setting or a route.
- **Limits:** 15 calls in a full run and 5 in a follow-up; files over 1 MB and binary files are refused; a result is cut in whole lines to `agent.toolOutputChars`, and says so.

**When to use them** is the skill pack's text, not code: an error or event name whose meaning decides the cause; an alert that began soon after a new version; a limit or a retry that nobody has written down; a request whose sender is unknown. It also says that the code tells who could have called, not who did, and that a newer release may already have the fix (§11). Not for alerts on hardware, or on a metric that no listed repository emits.

**Free commands** (`rg … | jq …`, a script of a skill) are the next step for this workspace, not the first. They need a sandbox for each workspace, without network and with only its own repositories in view, and the filter of §9 cannot look into what a command prints. Whether these tools are enough is what the comparison shows.

## 7. The graph of calls, for every release

Text search finds a name. Which functions call it, and what a release changed for them, needs a graph. An indexer builds one from a checkout (codebase-memory-mcp, or another that names caller, callee, file and line), but it keeps one graph for each project, of one branch: the newest code, not what is running. A copy for each release would work and grows quickly.

**Stored the way Git stores files.**

| Git | Here |
|---|---|
| a blob, named by its hash | a **fragment**: the symbols that one file defines and the edges that start in it, each with the function it leads to. Its key is the repository, the path, the indexer's version and the hash of the fragment itself, not of the file: when a called function moves, the file that calls it is the same, its fragment is not |
| a tree | a **version**: the commit, and the list of its fragments |

- **A release costs only what changed.** In a first try, 24 releases of four services took a twentieth of the space of separate indexes, and most releases added fewer than 60 fragments out of up to 3,400. Every release came back with the symbols and edges that had been put in.
- **No chain of deltas.** A version is read directly, whatever its age, and branches need nothing special. Deltas on the bytes of the index do much worse, since its row numbers shift.
- **Nothing that is computed over the whole graph** goes into a fragment (importance, similarity, files that change together), or every fragment would be new each time. Vectors for semantic search are left out too.
- **Two versions are compared by their lists:** only fragments that are in one of them are read. That gives the calls a release added or removed.

**Building it.** For every new release tag, and for a running version that is not there yet, the workspace puts its checkout in front of the indexer, with those of the libraries that its `go.mod` names, one release at a time and apart from the triages' calls. That took up to 12 seconds for each release in the same try, on a laptop. The versions are keyed by commit and by the indexer's version. A new indexer rebuilds the releases that are running, and older ones when somebody asks.

- **The indexer is a program that parses untrusted files,** so it has a container of its own (§2), at a fixed version in the image, with limits on time and memory. The workspace takes only what fits a strict schema: paths that are in this commit or in that of one of the libraries, names and line numbers within bounds. An end in a library names the library and its commit. An end in the release's own repository names neither, since the version has both; otherwise every fragment would be new in every release.
- **A release on which it fails** is marked and not tried again until the indexer's version changes. Its lines come without callers.
- **The store has a size limit.** Beyond it, the releases that ran longest ago go first; one that is running stays.

**Only calls resolved by type.** The indexer says how it found each call. Of those it resolved by type, all that were checked by hand were right; of those it matched by name alone, about half were wrong (`defer cancel()` became a call of some method named `cancel`). The second kind is left out of the answers. A call through an interface or a queue can still be missing, so an empty answer says "none found", not "no caller". The model has to read the line before it relies on it.

**How a run gets it.** Below the lines that `code_read` returns stand up to four functions that they belong to, each with its callers: file, line and function, up to three levels up, at most 40 lines in all. `code_callers` answers the same for a name. If there is no graph for a release yet, the lines come without it and the result says so.

- **Nothing from a repository that the triage may not read.** The links below cross repositories. A caller in one that this run may not read (§9) is left out, with everything above it, and every answer says that callers may be missing. A file that is refused by name is not in the graph.
- **Possible is not actual.** The heading says "could be called by". Which caller it was is for the logs to say (W9).

**Which functions a release changed comes from the files, not from the graph.** A fragment has symbols, lines and calls, not what a function does: a changed limit or condition leaves it as it was, and a function that only moved looks changed. So for `code_diff` the workspace returns both files and, from the graph, the line ranges of their functions with who calls these. The executor filters the files, compares them and keeps the functions in which a line changed.

**Calls made by name have to be added.** An indexer follows calls in one repository's source. It has no edge where the program looks a function up by a name, and services are full of that. For the function that a real alert was about, it answered "no caller" where there were five. So when a release is taken over, code adds:

| Link | How it is found | In a first try, on Go services |
|---|---|---|
| a workflow to its activities, an API to its workflow (Temporal) | the registration pairs a name with a function; whoever uses the name calls the function | 427 of 466 registrations led to exactly one function; for three functions checked, the callers were those in the text |
| a service to a shared library in another repository | index the service together with its own libraries, at the versions its `go.mod` names | every file that calls the function that was checked, 39 of 39 |
| a service to another service's HTTP route | the path in the client equals the path that the other service registers | 45 of 47 paths; the indexer alone found none |

A link that does not lead to exactly one function is left out and counted, and the answer says that some may be missing. Links by a queue's topic can be made the same way and have not been tried. A link between services joins the two versions that ran at that time, so it is made when somebody asks and not stored in a release.

## 8. Evidence and the reply

A result is an entry of the ledger with the server `code` and a new trust, `code`. It names every repository that is in the result: a search can span several, and callers can be in another than the file.

- **It cannot carry a verdict or an action.** `onlyAgentEvidence` (`src/triage/ledger.ts`) today lowers the confidence of an answer that rests on other agents' claims alone, and `propose_restart` (`src/actions/tool.ts`) refuses such a proposal. A drafted incident record takes every other entry that has a link as observed (`src/incident-record/commands.ts`). All three then treat `code` like `agent`: the code says what would happen, the logs say what did. A follow-up has no confidence to lower; its text names the version instead.
- **Links and labels are built by code:** `<link>/-/blob/<commit>/<path>#L<from>-<to>`, each segment of the path encoded, and `<file>:<line> @ <version>`. For these entries code's label replaces the model's, which could leave out that the version was not the running one. Readers open the link with their own rights.
- **The reply is not meant to show code.** The output's field descriptions and the follow-up's notes ask for a path and a line. Code removes code blocks, and lines that repeat a result word for word, once, when the run ends: before the output is shown, remembered, recorded, logged or handed on, since handovers, incident records and digests read it from there. The reason of a proposal is cleaned when it is made. That holds for every run that has read code (§9). A model can still describe code in its own words, so this is a rule for tidy replies, not a barrier: `channels` is the barrier.
- **Gaps are said by code,** like "Missing cluster data" (020 §5): a run that asked for code and got none, or read another version than the running one, has a line for it, whatever the model wrote.

## 9. Security

**What leaves the private network** is the lines of a result, names of files, functions and tags, and titles of commits. They go to Moose, Redis in transit, the model gateway, the triage's state and run record, the session log when it is on (033) and, with `telemetry.captureContent`, its traces. Lines of code are kept there as long as log lines are, with the same rules; keeping only path and commit would not help, since later prompts repeat what was read. Whoever owns a repository has to agree to that first. Configuration names hosts, networks and accounts, so it is often more sensitive than a service's source.

**The filter is in the executor,** outside the workspace, so that a fault in a program that reads repositories does not switch it off. Every text it sends passes it, titles, names and errors included; raw output of `rg` or `git` is never passed on.

- For every line of a file, it has the whole file and filters that first, then takes the line. A cut first could leave half a key that no pattern matches.
- It uses `redact` and the publisher's check for secrets (`src/guardrails/patch.ts`), which knows more forms of source code. **Both need a small change:** `redact` replaces a private key of many lines with one word, so the lines it removes have to be filled up, or all later numbers are wrong; and the publisher's check only says that a text holds a secret, so it has to say in which lines, and all of those are withheld. Moose redacts again.
- **A search tells nothing about filtered lines.** A place whose line the filter changed is left out, without a word. The limit of 20 places, the note that there are more, and "nothing found" are all worked out by the executor after that. Otherwise a pattern could guess a secret letter by letter from whether it matches, or from whether it takes one of the 20 places. The workspace has limits of its own on the files and bytes it reads and on time, but none on hits or on the size of its output: a cap that counts lines which are filtered later would tell the same. It passes hits on as they come, and the executor stops it after enough places that remain. For the same reason `code_history` takes lines and not a text.
- A difference is worked out by the executor from the two filtered files.
- Of a commit it passes on the id, the date and the title, never the message or its authors.
- Files that hold secrets are refused by name, ignoring case, and left out of searches and lists: `.env*`, `*.pem`, `*.key`, `id_rsa*`, `*.p12`, `*.pfx`, `*.jks`, `*.tfvars`, `*.tfstate*`, `*kubeconfig*`, `.kube/config`, `.npmrc`, `.netrc`, `.pypirc`, `credentials*`, `*secret*.y*ml`. Its file can add to the list.

**Which repositories exist** is decided inside: the sync's list says what is mirrored, the executor's file maps names to projects. Moose cannot name any other.

**Network.** Out: the Git host for the sync, Moose's relay for the executor, DNS. In: nothing. The containers of a Pod share its network, so the workspace and the indexer could reach the same two hosts, but have no credential for either and run no foreign code. Free commands would end that, hence their sandbox.

**Code is untrusted text.** Whoever gets a change merged can write a comment that addresses the model. It is fenced, also when a follow-up gets it from the triage's memory: `memoryOutput` (`src/triage/followup.ts`) fences only other agents' answers today and passes on every other output as it is, so entries of trust `code` need a fence of their own there. An entry's arguments and the triage's answer can repeat words from a repository too. They get no fence of their own: the page context they stand in is marked as data as a whole, and the mark below takes the tools that carry text out from every run that gets them. Some of a triage's tools do more than read, so:

- a restart is only proposed, needs a person, and is refused on such evidence (§8);
- a run that has read code is refused every tool that can carry text out: `ask_agent`, extensions' tools for other agents, and `run_skill_command`. The guard sees only one call today (`src/agent/`) and has to learn this from the run.

**A run has read code** when it has called one of these tools, even if the call failed, or was given what such a tool returned, or a `detail` or an answer of a run that has read code. That is a mark kept with the run's result, and the rules here and below go by it. So it also holds for a follow-up, and for an incident's new conclusion, which starts from the last one. The list of recent changes (§5) alone is no mark: it has commit ids, times, and directories that the configuration names, and nothing that somebody wrote in a repository. Otherwise nearly every triage would lose the tools above, and its handover the `detail`.

A run that goes on after a lost Pod (033 §5) still has the mark. One that it began with is in `runs.given`; one from a call is kept with that call, like the evidence (`RunInput.keep`), and so is the commit that a version stood for. The versions are asked for again, for the same time. Today the caller gets `runs.given` back only after the run has started; the guard needs it before. With step 4 of 033, everything that reads a triage later (follow-ups, handovers, incident records, and a thread that joins late, for which `run.completed` is sent again) reads its `triage` entries in the session log, so these have to hold the mark, and the repositories of each `code` entry. The state in Redis and `run.json` have to hold them too, for as long as they are read.

The mark is for triage's own runs. A posted reply is public to its thread: another agent that is asked there reads it as a person would, and is not marked.

**Who learns it.** Anyone who can read an alert channel learns something about the code.

- A repository is offered only if all channels in which the triage has a thread, those of grouped firings included, are among its `channels` when the full run starts. If a thread in another channel joins later, it gets the finished reply, and later updates, without the links and labels of the code entries.
- What a follow-up gets depends on its own channel. It may read what the full run has read, as far as the repositories list that channel. It gets the triage's `detail`, which holds the reasoning in full, only where all repositories that the triage read are listed. A handover is drafted from the triage's memory and goes to any colleague, so it always leaves out the code entries, and `detail` when the triage read code.
- **An entry is shown only where all its repositories are listed.** Every call carries what its run may read (`allowed`, §4), and the executor drops a line from outside that set, whatever the workspace returned.
- **The session log** (033) keeps a run's whole output in the readable part of its `result`, and hands it to runs in linked threads and to the task's page. For a run that has read code that part has the state and what the reply shows, without `detail`. The links and labels of code entries are left out for every run. A follow-up's answer based on code is recalled, and shown on the task's page, only where all its repositories are listed.
- **`run.completed`** (034 §4) carries the output to every agent that subscribes. For a run that has read code it says so, and leaves out `detail` and all other free text, also where a `where` names such a field; enums, numbers and booleans stay. The links and labels of code entries are in it for no run. Today triage's event has the whole output (`src/triage/agent-events.ts`); what it is made from (`Conclusion`, `src/triage/observer.ts`) has to say that the run has read code. Since a field that is left out matches nothing, such a conclusion would count as one that disagrees and end a delivery that waits (034 §4). So startup refuses a `where` on a free-text field of triage's output when `investigate` is configured. The other observer, for rule tickets, gets the cleaned output in full, as now: it runs inside Moose, keeps neither `detail` nor evidence, and goes with 034. A run that starts from `run.completed` has not read code, so it may use `run_skill_command`, which a ticket for a faulty rule needs; nothing of that triage is recalled for it from the session log.
- **People do not get to browse.** A follow-up gets no repository that the triage has not read. An incident's new conclusion gets the same ones as the triage it replaces, less those that do not list the channel of a thread that has joined since. If that leaves out one that the triage read, the previous conclusion is given to it without `detail`. A triage that a person asks for gets a workspace if it is about an alert's post, and none if it is about any other text.

## 10. Failures

| What fails | Then |
|---|---|
| Executor offline, or too many calls waiting | the result says that no code could be read, the reply has the line of §8, the triage goes on |
| Over 20 s | that call has no result; the model may ask something narrower |
| No graph for this release, or it cannot be built | reading and searching work as before; the result says that the callers are missing |
| Workspace crashes or fills its disk | the executor answers "unavailable"; the container restarts without its scratch directories and the next call rebuilds |
| Sync fails | code of versions already mirrored is read as before; a new version is "not mirrored yet". A Pod whose last full sync is over 30 minutes old is not ready, and an alert says so |
| No repository for the image, no tag for the version | as in §5; the reply names the image or version, so that somebody can add it |
| The metrics do not name the image, or cannot be asked | in a full run, the model may name `repo` and `version`; the result is marked "not seen running" |

`moose_code_calls_total{tool, outcome}` counts calls, with the outcomes `ok`, `none`, `no_version`, `refused` and `unavailable`; `moose_workspace_up` says whether the executor polls. No label names a repository.

## 11. Order of work

| Phase | Adds | Done when |
|---|---|---|
| 0 | nothing: read the analyses of two sets of 50 different alerts; replay eight alerts with and without code | done, see below |
| 1a | sync, workspace and executor inside; the calls route; the version step; the tools of §6 without the graph; one repository of configuration and one team's services | the tests below pass but those of links and graph, those of the list of recent changes, and those of a follow-up that calls a tool; a real alert on a test instance is answered with a line at the running version, and one with the executor off is answered without code and says so |
| 1b | what was merged just before (§5); the graph with its links by name; follow-ups | the remaining tests pass |
| 2 | the comparison; then production, in that team's alert channel | see below; two weeks without an answer that takes another version for the running one or blames a change that was not rolled out |
| 3 | more repositories and channels | each new repository has its owner's agreement |
| 4 | free commands, in a sandbox for each workspace | runs failed for lack of them |

**What phase 0 found**

- **Alerts on infrastructure:** in 10 of 50 the missing fact was in configuration, in 3 in a service's source; none needed the graph.
- **Alerts on one team's services,** analysed by a bot that has the source: 19 used configuration only, 19 the services' source, 8 had to follow calls, and in 13 the version or a commit mattered.
- **The replay:** eight alerts of those services, production's model and prompts, tools as in §6 with an executor outside the cluster, two judges who did not know which answer was which. Without code 16 answers, with code 62: 30 without the graph, 16 with it as a tool, 16 with the callers shown by `code_read`.

| | Without code | With code |
|---|---|---|
| overall, 0 to 10, mean over the alerts | 5.0 | 7.2 |
| right cause with its mechanism | 6 of 16 | 45 of 62 |
| advice that both judges called harmful | 1 of 16 | 4 of 62 |

**The graph changed nothing that could be measured:** 7.2 without it, 7.2 as a tool, 7.2 shown by `code_read`. As a tool it was used once in 16 runs. These eight alerts hardly needed a chain of calls; those that did were too old, their logs were gone. It is in the first version because it did no harm and costs little to run; the comparison has to say more.

Seven of the eight alerts gained from code, one did not. The interval for the gain is wide (0.8 to 3.8), and the same setting differs by a point from run to run. The time of a run did not change visibly; a call took 0.1 s in the middle and 5 s at worst. Of the harmful answers with code, two named a wrong caller: the code said who could have called, and the model took it for who did. That is W9, and the notes have to say it in these words. Two told a caller to change a request that the next release already accepts. For another alert no answer noticed that a newer release had the fix. So the notes also ask to look at the newer releases.

**Tests of phase 1**

- **Calls:** `/runners/v1/calls/` and `/runners/v1/jobs/` side by side; a wrong key; an executor with another protocol, and one that lacks a tool; two replicas of Moose; a value that looks like an option (`--pre=…`), a pathspec (`:(icase)…`) or a revision expression (`v1^{/…}`); an unlisted repository; a link that leads out of a repository, as `under`, as part of a path and met on the way.
- **Life:** two triages at once do not see each other's directories; an idle one is deleted; a call after a restart gives the same result; a run whose Pod is lost after a code call goes on with its mark and the same versions.
- **Versions:** a missing tag, a moved tag, a digest, with and without `v`, a commit that only a merge request has, a library at a version made from a commit, and `replace` lines that lead to a directory, to a repository that is not allowed, and for another version only, two versions in a rollout, metrics that cannot be asked, a tag newer than the last sync.
- **Changes:** a merge just before the alert and one just after it; the same with a fast-forward and with a commit whose date is wrong; a merge that is not mirrored yet, with the Git host up and down; a merge in another cluster's directory; one that was reverted.
- **Links by name:** an activity registered in a map and one registered by option; a name used by two functions; a library at the version of `go.mod`; a route with a parameter.
- **Graph:** a release read back equals what the indexer wrote, apart from what is computed over the whole graph; a second release of the same code adds nothing; a file that is only renamed; a called function that moves while its caller's file stays the same; a changed value inside a function, with the same number of lines, is listed as a change; two branches; a moved tag; a new version of the indexer; a call matched by name alone does not appear; a caller in a repository that is not offered does not appear, nor anything above it; a release without a graph; one that crashes the indexer; an edge into a library; output that does not fit the schema; the graph switched off.
- **Filter:** a file with a secret's name in every tool; a line in the middle of a private key; the second line of an assignment; line numbers after a redacted key; a pattern that matches a secret gives neither a place nor a count, also when it shares a search with a word that has more than 20 places, or with one that has thousands; a token in a commit's title, a file's name and a tag's name.
- **Evidence:** code alone gives low confidence and no restart proposal; the tools of §9 are refused after a code call; a run with a thread in an unlisted channel does not get the repository; a follow-up in such a thread sees neither code entries nor `detail`, and in any thread has none of those tools; a handover of such a triage has no `detail`; an entry with two repositories in a thread whose channel lists one, and a follow-up there that asks for the other; an incident's new conclusion that calls no tool still has the mark; a run that only got the list of recent changes has none, and neither its part in the session log nor its `run.completed` has a link or label of that list; a follow-up gets a `code` entry from memory inside its fence; an agent that follows triage gets no free text of a run that has read code, and a `where` on such a field stops the start; the mark is there for a follow-up that reads the triage from the session log, from Redis and from `run.json`; a line of code in `cause` reaches neither a handover nor an incident record; a linked thread in an unlisted channel, with the session log on; a thread there that joins after the reply, also with an agent that follows triage; an incident record whose cause rests on code alone; a ticket's run after a triage that read code can still run its script.

**The comparison.** Fix the alerts before anything is tuned: at least 30, from several teams, with the known cause, about half of them such that code should not matter. Include alerts whose cause lies across several functions or services. Run each three times without the workspace, with it, and with it but without the graph, and judge blind. It passes when

- the right cause is found more often on the alerts where code should matter,
- the others are no worse than two runs of the same arm differ from each other,
- no answer presents a version that was not running as the running one, and
- the median full run takes at most 60 s longer.

The graph stays if the answers with it are no worse than those without it.

How often the model used the tools is recorded but proves nothing.

## 12. What changes elsewhere

- **006 §5:** the ledger gets entries of trust `code` and links to a Git host. `evidenceUrl` gives none today without an O2 org.
- **019 §2:** under `/runners/v1/` there are calls beside jobs, from another queue.
- **033 §2:** what a run that has read code leaves in the session log, and for every run no links or labels of code entries (§9).
- **033, step 4:** the mark and the repositories of `code` entries in a `triage` entry (§9).
- **034 §4:** what `run.completed` says and leaves out, and what a `where` may name (§9).
- **The scenarios in `src/`,** under the exception of W13, and no more than this:
  - `src/triage`: asks for the versions and the recent changes when a full run starts, and offers the tools; the trust `code` in the ledger and in the reply (§8); the mark, the fence and the cleaning of the output; what a thread, a follow-up, an incident's new conclusion and `run.completed` get (§9).
  - `src/incident-record`: `code` does not count as observed (§8).
  - `src/handover`: leaves out the code entries, and `detail` when the triage read code (§9).
- **The chart** opens the relay and `/runners/v1/calls/` when `investigate` is configured, also without job runners.
- **034** (proposed) has the kind of work `investigate`, "reading code across repositories", as not built. This design fills it in for triage alone (W12); an agent definition with `workspace: investigate` is still refused. It keeps 034's lines: what reads a repository's files is outside the Runtime, a workspace is a cache, and no agent definition names the back end, which here is a Pod of its own.
- **035** (proposed) lets a workspace use a credential. This one has none, and needs none.

## 13. Alternatives

| | Why not first |
|---|---|
| **The Git host's API through the private network connector** (027) | No mirror and little to build. But its search is literal, takes one repository at a time and answers "nothing found" for an unknown version or a word such as `path:`. History by line, a code graph and commands have no place there |
| **An agent in the workspace** that gets a question and returns a conclusion | Suits questions over many files, and only the conclusion leaves. But that is one more claim that a triage cannot check against the logs, it takes minutes, and it needs a harness and a model inside. The same executor could take such jobs later, from the queue of 019 |
| **A host in the cloud, beside Moose** | It would have to connect into the private network for the code, or keep a copy of all repositories outside |
| **The graph server as it is,** called by the executor | At once there, but it has one branch of each repository, often far ahead of what is running. An answer from it would name code that is not deployed |
| **A workspace for each session, on agent-sandbox** | The goal for work that lasts days. It waits for the session log and for nodes with gVisor. One Pod with read-only tools does not need either |

## 14. Open

1. **Links by a queue's topic** (§7) have not been tried.
2. **Where the map of images belongs.** Here it is in `investigate.repos`. The service catalog (022) has each service's repositories already; `images` could go there, once a deployment has a catalog that covers its services.
3. **A finished reply in a channel that is not listed.** It holds no code and no links to it, but its text says what the code does. Post it as it is (proposed in §9), or also without the lines that rest on code? The same text goes into the routines' digest of triages and into incident records, as it does today.
4. **Slack questions and the O2 panel.** Left out: there the asker's own rights on the repository matter, and Moose does not know them.
