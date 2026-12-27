# neotags — Design 023: Human approvals

Status: **proposed**, nothing built · Date: 2026-12-26 · Builds on: 014 §10 (the approval step), 017 §4 (identity checks), 019 (PostgreSQL; PR open), 020 (dial-out keys; not on main yet) · First user: 024 (API operations)

Moose is about to change things: accounts, workloads, records in other systems. Each of those needs a person to say yes first. This design is the **one** place where Moose waits for a person. A feature describes what it wants to ask or do; the module handles the asking, who may answer, and making sure a change runs once. No feature builds its own approval.

The module knows no team, channel or person. Who may approve is configuration, and how to handle a request is a skill pack.

## 1. Decisions

| # | Decision |
|---|---|
| H1 | One module for every route, entry and feature. A new kind of approval is a registration, not a new flow. |
| H2 | Two layers. An **approval** gets a verified answer from a person. An **action** is a change that runs once after its approval. Features that only need an answer use the first layer alone. |
| H3 | A model may propose. It can never approve, choose the approvers, write the card's facts or run the change. |
| H4 | What is approved is frozen, including every fact the card shows. If one of them is no longer true when the change is about to run, it does not run. |
| H5 | State is in PostgreSQL (019 §1). Without a database, features that need approval stay off. |
| H6 | Changes to systems outside Moose run in an **executor** that holds the write credential. The bot's process never has it, except for the writes it can already do today (§3). |
| H7 | If a check cannot be made (database, stop switch, approver list), nothing runs. |

## 2. Layer 1: approvals

An approval is a question that only certain people may answer. The default options are Approve and Reject; a kind may have others.

```ts
interface ApprovalKind<P> {
  name: string;                              // "action", "handover", "choose-cluster"
  payload: z.ZodType<P>;
  options?(p: P): ApprovalOption[];          // default: approve, reject; an option may require a reason
  approvers(p: P): ApproverRule;             // §4
  card(p: P): Card;                          // facts, written by code from the payload (§5)
  reactions?(p: P): boolean;                 // 👍 and ✅ count as Approve; default false
  expiresInSec?: number;                     // default 4 h
  remindAfterSec?: number;                   // one reminder; default none
  settled(a: SettledApproval<P>): Promise<void>;   // may be called again after a crash, so it must be idempotent
}

approvals.open(kind, payload, { requester, session, place }): Promise<ApprovalId>
approvals.decide(id, option, { by, via, reason? }): Promise<DecideResult>
approvals.withdraw(id, { by, reason }): Promise<void>
```

- Kinds are registered by name at startup. A record stores the name, never a function, so any Pod can finish it after a restart.
- An agent run does not wait. It ends after proposing; `settled` continues the work, if needed with a new run in the same session.
- `decide` is the only way to answer, for every surface. Slack is the first; a web console calls the same function.

```mermaid
stateDiagram-v2
  [*] --> open
  open --> answered: an allowed person picks an option
  open --> expired: time is up
  open --> withdrawn: requester cancels, or a newer proposal replaces it
```

The change from `open` is one conditional update that also checks the expiry time, so of two clicks, two Pods or two surfaces exactly one wins. The others are told who answered.

## 3. Layer 2: actions

```ts
interface ActionKind<P> {
  name: string;                              // "api.change", "k8s.restart"
  payload: z.ZodType<P>;                     // the change, and the state it was judged against
  target(p: P): { environment: string; name: string; service?: string };   // for the card, freezes and audit
  approvers(p: P): ApproverRule;
  card(p: P): Card;
  reactions?: boolean;                       // these three as in an ApprovalKind
  expiresInSec?: number;
  remindAfterSec?: number;
  deletes(p: P): boolean;                    // true: no reactions, and a confirmation dialog
  secret?(p: P): { label: string; to: SlackUserId } | undefined;   // §7
  locks(p: P): string[];                     // one running or unknown action per lock
  recheck(p: P): Promise<Recheck>;           // just before it runs: is every fact on the card still true?
  startWithinSec?: number;                   // default 15 min after the approval
  run: { in: "bot"; do(p: P): Promise<Outcome> } | { in: "executor"; executor(p: P): string };
  settled(a: SettledAction<P>): Promise<void>;
}
// Outcome: succeeded, failed or unknown, with a result per step
```

`actions.propose` stores the payload and opens an approval of kind `action`, which takes its settings from the action's kind. After Approve:

```mermaid
stateDiagram-v2
  [*] --> proposed
  proposed --> approved
  proposed --> closed: rejected, expired or withdrawn
  approved --> running: claimed once
  approved --> void: stopped, cancelled, a fact changed, or not started in time
  running --> succeeded
  running --> failed
  running --> unknown: no result in time
  unknown --> succeeded: late result, or an approver confirms it ran
  unknown --> failed: late result, or an approver confirms it did not
```

- **Runs once.** Claiming is one conditional update. A claimed action is never handed out again, and nothing is retried automatically.
- **Checks at the claim:** the stop switch and freezes, the lock, `recheck`, and `startWithinSec`, so an executor that was down does not run yesterday's approval.
- **Cancel.** The requester or an approver can cancel until the claim.
- **Locks.** A second action on the same target waits, and its thread says why. `unknown` keeps the lock.
- **`in: "bot"`** is only for writes the bot already has credentials for (a Jira issue, a wiki page). Everything else uses an executor.

## 4. Who may answer

```yaml
approvals:
  groups:
    platform-admins: [U0123456789, U0987654321]   # Slack user ids
actions:
  enabled: false                                  # default; false refuses every action
```

| Rule | Means |
|---|---|
| `group: <name>` | People listed in the configuration |
| `requester: true` | The person who asked (confirming their own draft) |
| `user: <id>` | One person, set by code (the new owner in a handover) |
| `service: <name>` | The service's owners and on-call in the catalog (022) who are listed by user id |
| `except: requester` | A second person is needed |

- The rule is evaluated when someone answers, so removing a person takes effect on open cards.
- The answer's author is the user in Slack's authenticated event. A name in a message proves nothing.
- The **requester** is the author of the message that started the run, as in 017. They must pass the identity checks of 017 §4 to propose an action or receive a key, so guests and outside users cannot. Startup therefore requires `mcp.requester.emailDomains` when a route has `actions`.
- By default a person who may approve may also approve their own request; the audit log marks it. Kinds that need a second person use `except: requester`.
- If the rule matches nobody, the proposal is refused. So is a `service` rule when the catalog answers `not_found` or `conflict`.
- One answer settles an approval. No planned feature needs two approvers.

## 5. The card

- **Facts come from code**, built from the frozen payload: environment, target, the exact change, who asked, who may answer, when it expires. The model's explanation is a separate field labeled as Moose's note.
- **What is not shown cannot be approved.** Fact sections are always expanded. Long text such as a diff or a record is attached as a file by code, with its size and SHA-256 on the card. A change that fits neither way is refused.
- Values are shown as preformatted text, with invisible and control characters escaped, so text from a request cannot imitate the card's own lines.
- Code sets the warnings: deletes data, grants access, creates a key, production.
- After the answer the card loses its buttons and shows who answered, when and how, then the result.
- Cards are visible to everyone in the thread. A route with `ephemeral: true` (017 §5) cannot propose actions; startup refuses it.

**Slack answers.** Buttons always work. An option that needs a reason opens a dialog. Where the kind allows it, 👍 or ✅ on the card also means Approve, in any skin tone. A reaction counts only on the card itself, from an allowed person, while the approval is open. Removing it later changes nothing. Changes that delete data need the button and its confirmation dialog.

Reactions need the `reactions:read` scope and the `reaction_added` event, so the app must be reinstalled. An event can be lost, so a sweep also reads the reactions of open cards every 5 minutes. It is best effort, and it ignores a reaction that was already refused.

A card that was posted but whose message id was not saved is found again by its message metadata, not posted twice.

## 6. Executors

An executor is a small process next to the system it changes, from the bot's image with its own command, like the cluster reader (020). It opens no port. It dials out to the relay port:

| Operation | Does |
|---|---|
| `POST /actions/v1/claim` | Long poll. Returns one approved action for this executor, with its payload and deadline |
| `POST /actions/v1/results/{id}` | The outcome. Repeated until Moose acknowledges it; a repeat changes nothing |

- One key per executor. The key decides the executor, so staging's cannot see production's actions. Both sides are configured with the environment and whether it is production, which is the default. The executor refuses an action whose values differ from its own.
- **It sends no request after its deadline**, checked before every step on its own clock, counted from when it sent the claim. Moose waits longer than that, by more than one request timeout, before it says `unknown`. An executor that wakes up late therefore cannot run a change that someone has already repeated.
- It has no model and no shell. It runs the action kinds built into it.
- It applies **its own rules**, which are deployed with it from Git. Moose cannot change them, and an approval cannot override them.
- Executors and readers never share a credential.

**Accepted risk.** An executor trusts Moose that a person approved. Someone who controls the bot's process or its database could forge that. The executor's own rules and the permissions of its account limit the damage.

## 7. Secrets

A payload may not contain a secret. A kind refuses secret fields by name, and any value redaction would change. A path is judged one segment at a time, and a valid resource name is kept, as in 020 §3, because redaction takes long paths for keys. Redaction works by pattern, so a short key in free text can pass.

A result may carry one, such as a new key:

1. The payload says who receives it, and the card shows that.
2. After the other checks of the claim pass, and before the action counts as running, Moose tells the recipient by DM that a key is coming. This happens once. If it fails, the action is void.
3. The executor sends the key in a separate field. It repeats the result until Moose acknowledges it, and keeps the key only in memory, for at most 10 minutes.
4. Moose sends the DM, saves its message id, and only then acknowledges. One Pod at a time delivers a key, and a repeated result waits for it. After a crash Moose looks for the message by its metadata before sending again.
5. Delivery is recorded apart from the outcome. A key from a finished step is delivered even if a later step fails. If it is not delivered within 10 minutes, for whatever reason, the thread says the key was created but not delivered and must be replaced.
6. Moose deletes the DM after 24 hours, and the DM says so.

The key is never written to the database, a log, a trace or a channel. It must not reach a model either, and a reply under the DM would do that, because Moose reads the thread it is answering. So the key message is marked with metadata, and **every reader of Slack messages drops marked ones** before a model, a ticket or the knowledge base sees them.

## 8. Stopping, and the audit log

- `WriteControls` holds the stop switch and the freezes. They get their own design; this module only asks it.
- **A stop** refuses proposing, approving and claiming **actions**, and voids approved ones. Other approvals still work, such as the one that lifts the stop.
- **A freeze** refuses only the claim, so an action can be proposed, approved and then exempted by an approval that names it. While only a freeze holds it back, `startWithinSec` counts from the exemption, and the action is void when its own approval would have expired.
- Production actions in an executor are refused while no stop switch exists. Staging needs only `actions.enabled`. Writes in the bot are allowed, as creating a ticket is today, and follow the switch once it exists.
- `approval_events` is append-only: the bot's database account may insert and read, not update or delete. Each state change and its event are one transaction, so an unrecorded action cannot run.
- An event holds who, when, through which surface, self-approved or not, the payload's SHA-256, the evidence and the outcome. It can be searched by person, environment, target and service.

## 9. Does it fit what is planned?

Each planned feature that waits for a person, checked against the two layers:

| Feature | Layer | Who answers | Uses |
|---|---|---|---|
| Changes through a service's API (024) | action, executor | `group` | secrets, reactions |
| Restart a Deployment | action, executor | `service` | locks |
| Maintenance tasks with parameters | action, executor | `service` or `group` | |
| "Which cluster do you mean?" | approval | `requester` | options from code |
| Task handover | approval | `user` | Accept / Decline, reminder |
| Publish an incident record; save to the knowledge base | action, bot | `requester` | the text as a file |
| Publish a coding job's diff to a public repository (019 §4) | action, bot | `group` | the diff as a file |
| Release a job's text that drew on a narrower source (019 §2) | approval | `requester` | the text as a file |
| Lift a production stop | approval | `group`, `except: requester` | a required reason |
| Exempt an action from a freeze | approval | `group`, `except: requester` | names the action |
| Approve in a web console | both | same rules | `decide`; needs a verified link from the web account to a Slack id |

One limit comes from the catalog. It may list on-call only as a schedule link or a Slack group; those people cannot approve until their user ids can be looked up.

Three things stay outside. A merge request is approved in GitLab or GitHub. Rating buttons and Undo ask nobody for permission. Free-text questions are ordinary conversation.

`ticket-create` has its own draft, Create and Cancel (`src/skills/ticket-create/drafts.ts`). It works without a database, so it stays until the database is required, then moves here. Until then no new feature copies that pattern.

## 10. Phases

| Phase | Contents | Needs |
|---|---|---|
| 1 | `src/approvals/`, `src/actions/`: both layers, Slack cards, audit log, actions in the bot | the database layer of 019 |
| 2 | Executor protocol and process, secrets | 1, the relay port |
| 3 | Production actions | 2, the stop switch's design and code |
| 4 | Web console as a second surface; `ticket-create` moves | 1, linked identities |

Phase 1 changes the Slack entry: card clicks get their own handler, since today's goes through the router and drops an action id that is not a route's; a card in a DM is exempt from `slack.allowedChannels`; and posting a card returns its `ts`, which `Notifier.reply` does not. Key DMs use a Slack client without background retries, so one cannot arrive after Moose has reported a failure.

**Tests that must pass before phase 2 ends:**

- These run nothing, or run it once: a replayed click, an expired card, a person not on the list, a double click, Slack and web at once, two Pods with one approval, a fact on the card that changed, a failed audit write.
- A killed executor ends in `unknown` and nothing runs again. One paused past its deadline sends no request.
- A crash before or after the key DM delivers the key once.
- A key is absent from the database, logs, spans and model input, also after the recipient replies under the DM.

## 11. Open

- How long approval records are kept: for the team that owns audit.
- Slack user groups as an approver rule need `usergroups:read`. Left out until a group's membership is what a deployment wants.
