# Slack requests

What Moose does with a mention or DM, and how to configure it. Setup: [getting-started.md](getting-started.md).

## Attachments and questions

In a thread, `@moose record the knowledge` summarizes it into an Onyx entry with an Undo button. It works in public channels; private channels are off unless `slack.allowPrivateChannels: true`, which also needs the `groups:read` + `groups:history` Slack scopes and makes those entries visible to the whole KB. DMs are never recorded.

- **Collect files.** `@moose save these files` (in a thread, or in a message that carries an upload) reads the PDF, DOCX, XLSX/XLSM, PPTX, CSV/text/log/JSON/YAML and HTML files shared there, redacts secrets, and indexes each as its own Onyx entry (tables become `Column: value` records and each file gets a short LLM-written summary with key facts, `attachments.summarize`) (`moose-file-<slack file id>`, so repeating it updates rather than duplicates). `record the knowledge` also indexes the thread's files and links them from the thread entry. One Undo removes everything it saved. Needs the `files:read` Slack scope; `attachments.*` in the config sets limits.
- **Ask.** `@moose what does the Q3 report say about churn?` — or the same question in a DM with the bot — searches Onyx (`onyx.searchPath`, key needs `READ_SEARCH`), answers from the retrieved sections only, and cites them. The same entries are searchable in the Onyx UI.
- Switch a skill off with `skills.disabled: [kb-ask]` (or env `MOOSE_DISABLED_SKILLS=kb-ask`). It is then not offered by the router, not in the help text, and its buttons stop working. Without `kb-ask`, a question gets the help text.
- Not supported yet: images and scanned PDFs (no OCR), legacy `.doc`/`.xls`/`.ppt`, password-protected files.

## Routing

Every Slack mention and DM, except `stop` / `resume` ([write controls](write-controls.md)), goes to the router, which picks one route from a single registry:

- **Built-in routes:** the code skills `kb-collect`, `kb-files`, `kb-ask`, `ticket-create` and `service-owner`; `triage` (in a thread of a `triage.channels` channel) `triage-followup` (in a thread this bot has triaged) and, with `triage.grouping`, `triage-group` (`split` and `merge <thread link>`; it takes no triggers); `code-change` (`fix …`, with `codeChanges`; SREs only, see [code changes](code-changes.md)). Commands you type, which the model never chooses, are routes too: `admission`, `identity`, `tasks`, `handover`, `write this up`, `session`, `flow` ([where a flow stands](database.md#where-a-flow-stands)) and the production `action` commands (`restart …`).
- **Agent routes** are added with configuration only: a Slack request answered by an agent run with the route's skill packs. A route gets only the MCP servers it lists, as the service account; none by default; a server with `auth: requester` is called with a per-request signed JWT naming the Slack asker instead (see [MCP tools](agent-runs.md#mcp-tools-agent-runs)). Use `allowedChannels` and `allowedDmUsers` when the route's servers hold data not everyone may see, since a service-account run queries as the service account, not as the asker. They follow who reads the answer: in a channel, anyone in a listed channel may start the route, since its answer is posted in that channel's thread anyway; in a DM, only the listed users. With neither set the route is open wherever the bot answers; with either set it exists only where they open it (a route with only `allowedChannels` isn't available in DMs, one with only `allowedDmUsers` in no channel). Elsewhere it doesn't exist for the asker: no trigger matches it, the router's LLM isn't offered it, and the help doesn't list it. `slack.allowedChannels` / `allowedUsers` still apply first, so a route can only narrow them. List private channels only: anyone can join a public one and ask. An answer can also be recorded to the KB by anyone in the thread.
  With `ephemeral: true`, every reply of the route (answers, refusals, errors) is posted only to the asker with `postEphemeral` in a channel; a DM replies normally. A route that lists a server with `auth: requester` must set it unless the route is DM-only (`allowedDmUsers` set and no `allowedChannels`), so a person's answer is not read by the channel (docs/design/017-mcp-requester-auth.md). Its answers have links neutralized to `[link removed]` unless the link's host is in the route's `linkHosts` (default `[]`), including Slack `<url|text>` links and scheme-less links Slack would autolink (`www.` hosts, `host.tld` with a common TLD, and `host.tld` with a path/port unless it ends in a file extension; file names, versions and email addresses are left alone).

  ```yaml
  routes:
    ops-check:
      description: Check a service's health in OpenObserve   # what the router chooses by
      packs: [ops-check]          # must be in skillPacks.packs
      chain: premium              # optional: its runs' model chain (llm.chains); default agent
      mcp: [o2-prod]              # must be in mcp.servers; default none
      triggers: ['health of .+']  # optional
      allowedChannels: [C0123456789]   # optional: anyone in these (private) channels
      allowedDmUsers: [U0123456789]    # optional: these users, in a DM
      ephemeral: false            # optional: reply only to the asker in a channel thread (required with a requester server unless DM-only)
      linkHosts: []               # optional: hosts whose links stay in answers of a route listing a requester server; others removed
      waits: false                # optional: its runs may stop and go on later by themselves (docs/database.md "Runs that wait")
    kb-collect:
      triggers: ['file (?:this|it)']   # a built-in route takes only more triggers
  ```

How a route is chosen, in order: an empty mention gets the help text; a route's fixed triggers (regexes over the whole request, case-insensitive; built in, for example, `record this`, `create a ticket`, `who owns <service>` from `DEFAULT_TRIGGERS` in `src/router/routes.ts`; `triage again` and `restart …` are patterns of their own in `src/triage/service.ts` and `src/actions/route.ts`) claim it without the LLM; otherwise one tool-less LLM call picks from the routes available there, seeing the request, a redacted excerpt of its thread (as untrusted data), its files, whether the thread is an alert and whether this bot triaged it. A question nothing else claims goes to `triage-followup` in a triaged thread and to `kb-ask` elsewhere. An unclear request gets one question back, never a guessed route.

With `sessionLog.runs: resume`, free text written in a thread while an agent route's run works there is not routed: it is given to that run, whose one answer covers it ([messages added to a run](database.md#messages-added-to-a-run)). Commands and fixed triggers keep their turn.

## Jira tickets (`ticket-create`)

With `jira.baseUrl` set (the skill is not registered without it, so its triggers claim nothing), `@bot create a ticket` (or `建单`) in a thread drafts a Jira ticket from it: one tool-less LLM call reads the redacted thread and writes the summary, a description in the team's template (task, story or bug), a project, an issue type and one category label. Configuration decides what the model may pick: a project outside `jira.projects`, a label outside `jira.labels` or a type other than `jira.issueTypes` never reaches the draft. Code searches the project for open tickets that look the same and lists them. The bot posts the draft with **Create** and **Cancel** buttons, and nothing is in Jira until someone clicks Create; the click is the approval, so no model decides to write. By default only the person who asked can click (`jira.createdBy: channel` lets anyone in the channel). A draft is single-use (a double click, or two Pods, create one ticket), expires after a day, is kept in Redis when configured (else in the Pod; needs Redis 6.2 or later for `GETDEL`), and stays after a Jira error so Create can be tried again. Asking again makes a new draft.

Credentials: `JIRA_API_TOKEN` (plus `JIRA_EMAIL` with `jira.flavor: cloud`; Data Center uses a personal access token alone) in the Secret `moose-secrets`, never in the config file. Use a service account that can only browse and create in the listed projects; tickets are then created as that account, so the description names the Slack requester. A thread from a private channel is drafted only with `slack.allowPrivateChannels` (the draft says so), and never from a DM. Allow the Jira host in `networkPolicy.egress`. The label table (`jira.labels`: label to when to use it) is yours to fill in; empty adds no label.

## Service catalog (`service-owner`)

With `catalog.path` set to a YAML file or a directory of them (format: `config/catalog.example.yaml`), `@bot who owns payment-api` (or `payment-api 归谁`) answers with the service's team, on-call, channels, repositories and clusters. Code writes the answer from the catalog; something it doesn't list goes to the catalog's `default` owner and is logged and counted as a gap. The bot doesn't start with an invalid catalog (with `admission.enabled` it starts without it, sets `moose_catalog_load_failed` to 1 and needs a restart once the files are fixed); a changed file is picked up while it runs (`catalog.reloadSec`), and a bad change is refused while the last good version stays in use. Keep the real catalog in a private repository and check it in CI with `node dist/index.js catalog-check <file or directory>` (exit 0 or 1; it needs no configuration or secrets). Selection rules and conflicts: docs/design/022-service-catalog.md.
