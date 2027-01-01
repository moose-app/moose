# Moose — Design 023: Human approvals

Status: **proposed**; phase 1 built in part (§10), with restarting a Deployment as the only shipped type ([actions.md](../actions.md)) · Date: 2026-12-27 · Builds on: 014 §10 (the approval step), 017 §4 (identity checks), 019 §1 (PostgreSQL, inbox), 022 (service catalog) · First new user: 024 (API operations) · Amended by: [033](033-session-log.md) (proposed: §3, "After it ends"), [034](034-platform-boundaries.md) (proposed: §3 and §4, an action without a person, and one that waits for its result)

Moose can already propose restarting a Deployment, get it approved on a Slack card, have an executor run it once and record every step. More features need a person's yes: changes through a service's API, publishing a record, choosing between two clusters. This design makes the built module the **one** place where Moose waits for a person. A feature registers an action type; no feature builds its own approval.

The module knows no team, channel or person. **Each route names its own approvers** in the configuration; there is no list for all of Moose. How to handle a request is a skill pack.

## 1. What is built, and what changes

| Part | Today | Change |
|---|---|---|
| Record, states, audit log (`src/actions/`) | PostgreSQL, one row per action, parameters fixed by a trigger, append-only audit in the step's own transaction | A type's own parameters instead of one Deployment's columns (§3) |
| What can be proposed | `restart_deployment` only | Any registered type |
| Approvers | A service's owners and on-call, from the catalog | Each route can name its own; for a question, the requester or one person (§4) |
| Answering | Approve and Reject buttons | Also 👍 or ✅, options other than yes and no, and Cancel (§5) |
| Running | An executor per Kubernetes cluster | Also an executor per API, the bot itself, or nothing when only the answer matters (§6) |
| Result | Outcome and a line of text | Also a result per step, and a key for one person (§7) |
| Stop switch, freezes, exemption, expiry, `unknown` until a person resolves it | Built | The same for every type an executor runs (§8) |

## 2. Decisions

| # | Decision |
|---|---|
| H1 | One module, `src/actions/`, for every route, entry and feature. A new kind of approval is a registered type, not a new flow, table or card handler. |
| H2 | A model may propose. It can never approve, choose the approvers, write the card's facts or run the change. |
| H3 | What is approved is frozen, including every fact the card shows. If one of them is no longer true when the change is about to run, it does not run. |
| H4 | Changes to systems outside Moose run in an **executor** that holds the write credential. The bot runs only writes it already has credentials for, such as a Jira issue. |
| H5 | If a check cannot be made (database, stop switch, approver list), nothing runs. |
| H6 | Every route decides who approves what it proposes. No list applies to all routes, and nothing falls back to one. |
| H7 | Restarting a Deployment becomes the first type. Its hash, its messages to the executor and its rules stay as they are, so an executor of an older version keeps working. |

## 3. Action types

```ts
interface ActionType<P> {
  name: string;                          // "restart_deployment", "api_change"
  params: z.ZodType<P>;                  // the change and every fact the card shows; frozen
  change(p: P): Json;                    // the change and who gets a key, without those facts: the same one is the same proposal
  targets(p: P): string[];               // locks: one running or unknown action per target
  scope(p: P): { environment: string; production: boolean; cluster?: string; service?: string };
  approvers:                             // §4
    | { from: "route" }                                               // each route must name its own
    | { from: "catalog"; service(p: P): string }                      // the default; a route may name its own, which in production only narrows it
    | { from: "fixed"; user(p: P): SlackUserId };                     // the requester or one person; no route changes it
  card(p: P): { title: string; facts: Fact[]; warnings: Warning[] };   // §5
  run:
    | { by: "executor"; executor(p: P): string }                      // §6
    | { by: "bot"; do(p: P, o: { deadline: Date }): Promise<Result> }
    | { by: "nobody"; options(p: P): Option[] };                      // only the answer matters
  deletes?(p: P): boolean;               // needs the button and a confirmation
  reactions?(p: P): boolean;             // 👍 and ✅ count as Approve; default false
  secret?(p: P): { label: string; to: SlackUserId } | undefined;      // §7
  ttlMinutes?: number;                   // default actions.ttlMinutes; a route may set its own
  startWithinMinutes?: number;           // default: until it expires
  remindAfterMinutes?: number;           // one reminder in the thread; default none; a route may set its own
  perRequester?: { open: number; replaceInThread: boolean };
  settled?(a: Settled<P>): Promise<void>;
}
```

- Types are registered by name at startup. The record stores the name, so any Pod can finish an action after a restart. An action whose type is not registered cannot be approved or claimed.
- The module is on when a cluster or an API with an executor is configured, or a type run by the bot or nobody is registered. It needs the database, and the catalog only for types whose approvers come from it.
- **`by: "nobody"`** is a question that only certain people may answer: which cluster, or whether a text may be shared. The answer ends it as `succeeded` with its `choice`, in one transaction.
- **`by: "bot"`** has the queue `bot`, which a worker in every Pod claims from, so it also runs once. `do` checks the facts again before it writes and ends before its deadline, the lease. A Pod that dies while running it leaves `unknown`.
- **Several targets.** Claims of a queue take turns, as they do today for a cluster, and a claim is skipped while another running or unknown action shares a target. Targets start with the queue's name.
- **Replacing.** With `replaceInThread`, a new proposal voids the same requester's open one of the same route and type in that thread. It takes a lock per requester and thread, then the old row's, and voids only what is pending or approved, never what is running. The limit on open ones is per route and type too.

**After it ends.** An agent run does not wait; it ends after proposing. *([033](033-session-log.md) §6, proposed: a run may wait for the answer without a Pod and go on with it. What follows stays for a feature that starts a new run.)* The end of an action and an inbox event are one transaction, and the worker then calls `settled`, which may start a new run. The event has a session of its own, `action:<id>`, as alert events do, so nothing waiting in the thread's session holds it back. Its key is the action's id and state, so `unknown` and the later resolution are two events. `settled` may be called twice. What it posts goes through the reply outbox, which posts once.

**The record.**

| Column | Note |
|---|---|
| `route`, `queue`, `targets`, `params`, `change_hash`, `production` | Frozen by the trigger, like today's. Code sets `route`, never a model |
| `choice`, `via` (button, reaction, console), `step_results` | Written as the action moves |
| `team` | Slack's workspace, for replies and the session |
| `reminded_at`, `reproposed_from` | So a reminder and a second attempt (024 §7) happen once |
| `secret_claimed_at`, `secret_channel`, `secret_ts`, `secret_state` | Where the key's DM is (§7), never the key |
| `action_reactions` (a table) | Reactions already refused (§5) |

- `namespace` and `name` become nullable here and in the audit log, and the check on `type` goes. New columns are nullable or have a default for one release, because Pods of the old version write rows during a rollout.
- `cluster` and `service` may be empty. They are still what stops, freezes and the log filter by. Only a restart may name a cluster until another type has an executor: the table refuses it, so a Pod of the version before, which claims by cluster alone, never takes another type.
- **Restarts from before, and from an old Pod.** The migration fills the new columns of existing rows, and an insert trigger fills them for a restart that an old Pod writes. The unique index on cluster, namespace and name stays, and claims of a cluster keep the lock key they use now, so old and new Pods still take turns.
- **A restart keeps its hash formula.** For new types the hash covers the type, route, queue, scope and parameters, and for a fixed approver that person: the same question for another one is another action.
- **The same change from two routes** makes two actions, since different people answer them. A restart is the exception and stays one action in a thread, as today, with the route and approvers of the first proposal.
- **`route` always has a value.** Restarts from before and from an old Pod get `triage` if they carry evidence, which only triage's do, and `action` otherwise. A feature without a route stores `feature:<name>`, which cannot be a route's name.
- A restart is `production` when its cluster's `environment` is `production`, as on today's card.

## 4. Who may answer

Each route says which types it may propose, and who approves each of them:

```yaml
routes:
  library-help:
    actions:                                        # new: what this route may propose
      api_change:
        approvers: [U0123456789, S0123456789]       # Slack users, or a user group
        selfApproval: false                         # default true
        ttlMinutes: 1440
        remindAfterMinutes: 240
  billing-help:
    actions:
      api_change: { approvers: [U0222222222] }      # the same type, other people
  triage:                                           # every triage, alerts included
    actions:
      restart_deployment: { approvers: [S0333333333] }   # in production, only those of the owners and on-call listed here
  action:                                           # a typed `restart`
    actions:
      restart_deployment: { approvers: [S0333333333] }
```

| Who | When |
|---|---|
| The route's `approvers` | The route that proposed the action names them for that type |
| Both | A type whose default is the catalog, such as a restart, in production: a person must be in the route's list **and** an owner or on-call. A route's list narrows them and never replaces or adds to them. Outside production it stands alone |
| The type's default | It names none. For a restart: the service's owners and on-call in the catalog, as today |
| The requester, or one person chosen by code | A question or confirmation that is only theirs to answer. A route cannot change this |

- **No fallback.** If a route may propose a type that has no default, such as `api_change`, and names no approvers, startup fails. It also fails if a route sets `approvers` or `selfApproval` for a type whose approver is fixed.
- **A model must not choose the approvers by choosing the route.** For a mention without a trigger, the router's model picks the route. So an agent route with `actions` must set `allowedChannels`, and two that may propose the same type (for `api_change`, on the same API) have no channel in common. Startup refuses anything else. The channel then decides who approves.
- The built-in routes `triage` and `action` may propose a restart without an entry, as today, and are the only built-in ones that take `actions`. An agent route may propose only what its `actions` lists.
- A feature that proposes without a route, such as publishing a coding job's diff, names its approvers in its own section of the configuration in the same form.
- The people are read from the configuration when someone answers, for the route on record. So removing a person takes effect on open cards, and if the route is gone or may no longer propose that type, nobody can approve. A user group that cannot be read gives nobody the right. If nobody is named, there is no proposal.
- The same people reject, cancel and resolve an `unknown` result. A person approves only what their own route proposed. Where they cannot (the route or the type is gone, a list is empty, a user group cannot be read, or no one is in both lists), `writeControls.sre` may resolve an `unknown` result, so its lock does not stay forever. That is read from the lists, whoever asks.
- An approver may approve their own request, unless the route sets `selfApproval: false`. The audit log marks it.
- An old Pod knows only the catalog's rule and refuses a configuration with `actions` on a route. Upgrade first, then name approvers.
- Narrowing holds per route. A restart can also be typed (route `action`), so narrow both routes for a list that holds for every restart. Neither way reaches past the owners and on-call.
- **The requester or an approver may reject a pending action and cancel an approved one**, until it is claimed.
- The answer's author is the user of Slack's authenticated event. A name in a message proves nothing. `slack.allowedUsers` and `slack.allowedChannels` apply, but a card in a DM is exempt from the channel list, as a message there is.
- The **requester** is the author of the message that started the run. They, and whoever is to **receive a key**, must pass the identity checks of 017 §4, so guests, outside users and bots cannot. The recipient is checked at the proposal and again at the approval. Startup requires `mcp.requester.emailDomains` for an agent route with `actions`. A typed `restart` and triage's proposals keep their own rules.

## 5. The card

What stays: code writes every word, the header names the environment, the reason and other people's text are quoted on one line, and the card is rewritten from the record as it moves.

What is new:

- **The card mentions the route's approvers**, so they are notified once, when it is posted. A reminder mentions them again. When the catalog names them, the card says so in words, as today.
- **Facts come from the frozen parameters**, through the type's `card`. The model's explanation is a separate field labeled as Moose's note.
- **What is not shown cannot be approved.** A change that does not fit is refused, and fact sections are always expanded, so nothing is behind "See more". For a type whose subject is a text, such as a diff, code attaches it as a file and puts its size and SHA-256 on the card.
- **Values cannot disguise themselves.** Invisible, control and text-direction characters are shown escaped.
- **Warnings** set by code: deletes data, grants access, returns a key, production.
- **A type with `deletes`** has a confirmation dialog on Approve and takes no reactions.
- **An approved action keeps a Cancel button** until it is claimed.
- **Options.** A type `by: "nobody"` may list up to five, made by code. A model's text never becomes a button. A button carries a hash of its option's value, not its place in the list.
- A card is visible to everyone in its thread, so a route with `ephemeral: true` cannot propose actions. Startup refuses it.

*(Built: the event alone. The sweep does not read reactions, so a lost event counts for nothing and the person uses the button. A refused reaction is found in the audit log, so there is no `action_reactions` table. A restart takes no reactions.)*

**Reactions.** Moose listens for them only when a registered type takes them, so others need neither the scope nor the event. Where the type allows it, 👍 or ✅ on the card means Approve, in any skin tone, with the same checks as a click. It counts only on the card itself, while the action is pending. Removing it changes nothing. **A reaction that was refused is recorded once and never counts later**, for example after its author became an approver; that person uses the button.

Reactions need the `reactions:read` scope and the `reaction_added` event, so the app must be reinstalled. An event can be lost, so the sweep also reads the reactions of pending cards every 5 minutes. Buttons always work.

## 6. Executors

The built executor is the pattern: a small process beside the system it changes, from the bot's image with its own command. It opens no port, has no model and no shell, dials out to `/executors/v1/` with its own key, takes one action at a time and refuses by its own configuration, which Moose cannot change. 024 adds `api-executor`, one per API, on the same loop and routes.

- **The key names the queue**: `cluster:<name>` or `api:<name>`, so a cluster and an API of the same name do not meet. A cluster's executor keeps the name its results are recorded under.
- **Messages are per type.** A restart's stay as they are. An `api_change` carries `params`, `environment` and `production` instead of a cluster, namespace and name, and `api-executor` refuses one whose hash or either value differs from its own. The bot reads new result fields before any executor sends them.
- **Facts are checked again by the executor**, just before the first write. It reads what the card showed and compares only that. If something changed, the outcome is `failed` with the code `changed`, and nothing was changed. No call to another system is made inside the claim's transaction. A restart does this for the Deployment's Pod template ([actions.md](../actions.md)); its executor records it after the proposal, and Moose voids the action on a `failed` result that says it changed.
- **It starts no step that could not finish inside its lease**, on its own clock counted from when it sent the claim. An executor that wakes up late therefore changes nothing that a person has already sorted out. This is new, and a restart gets it too.
- A result may say what happened to each step. While it is stopping, an executor finishes the request it has sent, starts no other step, and keeps reporting for its grace period.
- Executors and readers never share a credential.

**Accepted risk.** An executor trusts Moose that a person approved. Someone who controls the bot's process or its database could forge that. The executor's own rules and the permissions of its account limit the damage.

## 7. Secrets

Parameters may not contain a secret. A type refuses secret fields by name, and any value redaction would change. A path is judged one segment at a time, and a valid resource name is kept, because redaction takes long paths for keys. Redaction works by pattern, so a short key in free text can pass.

A result may carry one, such as a new key:

1. The parameters say who receives it, and the card shows that.
2. Before the card is posted, and again when it is approved, Moose tells that person by DM that a key will come here. If the DM fails, there is no proposal, or no approval.
3. The executor sends the key in a separate field of the result, keeps it only in memory, and repeats the result until Moose answers or the lease ends.
4. One Pod at a time takes a result with a key, by the same kind of marker that posts a card; another answers 503. The marker already names the DM's channel. The Pod sends the DM with a client that never retries by itself, saves its timestamp whatever state the action is in by then, records the outcome and only then answers. After a crash the repeated result finds the DM by its message metadata and does not send it again. The reply outbox is not used, because it stores what it sends.
5. A key from a finished step is delivered even if a later step failed. If a result is too long, its details are cut, never the key.
6. The sweep deletes the DM after 24 hours and tries again until Slack confirms. The DM says so. If it cannot be deleted, the recipient is told.

**When the key does not arrive.** The card says that a key may exist that nobody received, and that a person must replace it, whenever the step that makes the key was sent and not refused with a 4xx, and Moose has no delivered DM on record. That covers a failed DM, a result without the key, and no result at all.

**The key is never written** to the database, a log, a trace or a channel. Two things in the built code change for that: both sides log only a result's id and outcome, and the result route takes the key out before anything else reads the body.

**It must not reach a model**, and Moose reads the thread it answers in. The record keeps the DM's channel and timestamp, also after the DM is deleted. The Slack entry checks every DM reply against it **before storing or routing the message**. In that thread Moose answers with a fixed text that asks to continue in the original thread, and it does the same if it cannot check. While a marker has no timestamp, every threaded reply in that DM counts as one it cannot check, and the sweep looks for the message by its metadata. Every reader of Slack messages also drops marked messages and their threads. This covers a recipient who quotes the key in a reply. It does not cover one who pastes it somewhere else; there only redaction applies.

## 8. Stops, freezes and the audit log

For actions an executor runs, [write-controls.md](../write-controls.md) stays as it is: the stop switch is asked at proposal, approval and claim, a stop voids what was approved before it, and a freeze holds the claim until it ends or someone on call exempts the action. Each type is its own action type for scopes, so `stop action=api_change` stops only those. A target may leave out its cluster; a stop scoped to a cluster then covers it too, which is the existing rule.

- **Actions run by the bot** are writes (`kind: "write"`): a `writes` stop halts them, and a freeze does not. A production one writes to production, so an `actions` stop, the default, halts it too; `stop actions` warns that it does not halt the others. A shutdown waits 20 s for the one running.
- **Questions** write nothing and ask nothing.
- **A freeze does not use up `startWithinMinutes`.** It counts from the approval, the end of the freeze or the exemption, whichever is last. The action's own expiry still applies.

`action log` also filters by target. Entries gain `via` and `choice`.

## 9. Does it fit what is planned?

| Feature | Run by | Who answers | Uses |
|---|---|---|---|
| Restart a Deployment (built) | executor | the service's owners and on-call, or the route's approvers | |
| Changes through a service's API (024) | executor | the route's approvers | steps, secrets, reactions |
| Maintenance tasks with parameters | executor | the route's approvers, or the service's | |
| "Which cluster do you mean?" | nobody | the requester | options |
| Release a job's text that drew on a narrower source (019 §2) | nobody | the requester | the text as a file |
| Publish an incident record; save to the knowledge base | bot | the requester | the text as a file |
| Publish a coding job's diff to a public repository (019 §4) | bot | the approvers in its configuration | the diff as a file |
| `ticket-create`'s Create and Cancel | bot | the requester | moves here once a deployment without a database need not create tickets |
| Approve in the web console | | the same rules | the same decision call; needs a verified link from the web account to a Slack user |

**What stays outside.** Resuming after a stop, exempting from a freeze and handing over a task are commands a person types. They are built, code reads them, and no model can send them, so they stay. A merge request is approved in GitLab or GitHub. Rating buttons and Undo ask nobody for permission. Free-text questions are ordinary conversation.

## 10. Phases

| Phase | Contents | Needs |
|---|---|---|
| 1 | Types, the migration, restart as the first type; approvers per route, reactions, options, Cancel; actions run by the bot or by nobody; `settled` | nothing: the base is built |
| 2 | The shared executor loop, results per step, keys by DM; `api-executor` with 024 | 1 |
| 3 | The console as a second surface; `ticket-create` moves | 1, linked identities |

**Phase 1 as built.** Types (`src/actions/types.ts`), the migration, restart as the first type, approvers per route, reactions, options, Cancel, and actions run by the bot or by nobody. A feature registers a type with `createActions({ types })` and proposes with `proposeAction`; no route's model has a tool for a type other than the restart yet, so the identity checks of §4 for an agent route's requester come with the first such tool. Not built: `settled`, `change` (the same parameters are the same proposal), replacing and limits per requester, `ttlMinutes`, `startWithinMinutes` and reminders per type or route, `selfApproval`, `deletes` with its confirmation (such a type must not set `reactions`), warnings beyond production, `secret`, features that propose without a route, and `via` and `choice` as audit columns (both are in an entry's detail).

**Tests for phase 1.** What the tests say about a restart today still holds, also with an executor and a Pod of the version before. Besides those:

- A second type, made up for the test, goes from proposal to result with no change in `src/actions/` outside its registration.
- These run nothing, or run it once: a reaction from someone not on the list, also after they join it; a reaction and a click at once; a reaction on a type that deletes; an approver removed after the card was posted; two Pods with one action run by the bot; a replacement and a claim at once.
- Two routes propose the same type with different approvers: neither's approvers can approve, cancel or resolve the other's action. Startup stops on a route without approvers for a type that needs them, and on two agent routes that share a channel and a type (for `api_change`, also an API).
- Two actions that share one of several targets do not run together.
- An action held by a freeze runs when the freeze ends.

**Tests for phase 2:**

- An executor cannot claim another queue's action, also when a cluster and an API share a name.
- A fact on the card that changed after the approval: nothing is written.
- An executor paused past its lease sends no request.
- A crash before or after the key DM delivers the key once. A step that may have made a key without delivering it says so on the card.
- A key is absent from the database, logs, spans and model input, also after the recipient quotes it in the DM's thread, after the DM is deleted, and when Slack refuses to read the thread.

## 11. Open

- How long action records are kept: for the team that owns audit.
