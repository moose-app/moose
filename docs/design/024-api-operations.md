# Moose — Design 024: API operations

Status: **phase 1 built** (§9), the rest proposed · Date: 2026-12-27 · Builds on: 023 (human approvals, an extension of the built [actions](../actions.md)), 017 (requester identity) · Amends: none

Teams ask in Slack for things a service's API can do: look something up, grant access, create a key. With this design Moose can use the API of any service that publishes an **OpenAPI 3 document** and takes JSON. It reads at once. For a change, it works out the exact calls, asks an approver, and has them run.

The model may use **any** operation in the document. There is no code per operation and no list of supported ones. What is fixed is the gate every change passes through.

## 1. What lives where

This repository is public and knows no particular service, channel or person.

| Part | Where | Holds |
|---|---|---|
| The gate: finding operations, checks, cards, approval, executor | this repository | nothing about a deployment |
| Which APIs, channels and approvers | the deployment's configuration | addresses, channel and user ids, the names of the variables with credentials |
| What is refused for an API | a **rules file** per API, deployed with the configuration | operation names, protected accounts |
| How to handle requests: what to ask, which group fits, naming, tone, when to write a ticket | a **skill pack**, in a private repository if it names internal things | the team's knowledge |

The gate does not depend on the skill pack. A wrong or missing instruction can make a proposal worse, but cannot let a change run without approval.

The examples below use an invented library service.

## 2. Decisions

| # | Decision |
|---|---|
| A1 | The OpenAPI document is the catalog. The model searches it; code checks every call against it. |
| A2 | Reads run at once, with a read-only credential. |
| A3 | Everything not known to be a read is a change, and needs an approval (023) for the exact calls. |
| A4 | Changes run only in an executor (023 §6), which holds the write credential. They are one action type, `api_change`. |
| A5 | The rules file says what is refused even with an approval. |
| A6 | MCP servers keep their list of allowed tools. An agent route with `actions` may use only servers configured `readOnly: true`, by which the deployment states that every tool in `allowTools` and `innerAllow` only reads. Startup refuses others. |

## 3. Configuration

```yaml
apis:
  library-test:
    environment: test                    # shown on the card
    production: false                    # default true
    baseUrl: https://library.test.example.com
    spec: https://library.test.example.com/openapi.json
    headersFromEnv: { Authorization: LIBRARY_TEST_READ_AUTH }    # read-only
    readHint: /x-library/readOnly        # optional: where the document marks an operation as a read
    rules: /etc/moose/api-rules/library.yaml
    executor: { keyFromEnv: LIBRARY_TEST_EXECUTOR_KEY }          # as for a cluster's; absent: proposals only

routes:
  library-help:
    description: Questions and requests about the library service
    packs: [library-help]
    mcp: [library]
    apis: [library-test]                 # new: the only APIs its runs may use
    actions:                             # new: what its runs may propose, and who approves it (023 §4)
      api_change:
        approvers: [U0123456789, U0987654321]
        ttlMinutes: 1440
        remindAfterMinutes: 240
    allowedChannels: [C0123456789]
    listen: { quietFor: approvers }      # new, see below
    quoteToolText: false                 # new, see below
```

Until phase 2 is built, startup refuses the keys that only mean something with it: `executor`, `ttlMinutes`, `remindAfterMinutes` and `selfApproval`.

**Approvers belong to the route, not to the API.** Two routes in different channels may use one API with different approvers, and each approves only what its own route proposed (023 §4). Adding a route with `apis` and `actions` therefore gives its approvers a say over that API; the API's rules file limits all of them alike.

**The bot's account for an API is fixed.** The deployment creates it once, and every read of every request uses it. The same holds for the executor's account. A request never creates an account for Moose itself; it may ask for one that the requester needs.

**A wrong `environment`** would put "test" on a card for production. The card therefore also shows the host of `baseUrl`, so a person can see which system it is, in phase 1 too. The executor has its own `environment` and `production` and refuses to run an action whose values differ. That is after the approval, so a wrong label can still mislead the approver; it cannot make the change run.

**`listen`** lets a route serve a channel without being mentioned:

- It covers people's new top-level posts, with or without files, and replies by a thread's first author while Moose is handling it. Everyone else mentions Moose.
- Code sends these posts straight to the route. The router's LLM does not see them, so ordinary talk cannot start another skill.
- Bots, edits and channel notices are ignored, and so is a message that mentions Moose, because Slack also delivers it as a mention.
- `quietFor` names the people who also handle requests there: `approvers` for the route's own, or a list. Their posts are ignored unless they mention Moose. Once one of them replies in a thread, Moose posts nothing more there until it is mentioned, reminders included, except the results of an approved change.
- It requires `allowedChannels`, and a channel has at most one listening route.
- Nobody asked Moose, so it posts nothing when a run fails or is over a limit, and nothing when the model answers only `NO_REPLY` because a message needs no answer.

**`quoteToolText`** must be set on a route with `apis`. `false` is for channels with a wider audience than the data: in every text the model writes there, including a card's note, any stretch of 40 or more characters copied from an API or MCP result is replaced with "[text removed]". Links, a single name such as a Pod's, skill pack text and what is written in the thread already stay. Shorter pieces and paraphrases can still pass, so the skill pack must also say what may be posted. Text that code takes from the API is limited too:

- The current state on a card has only the fields the rules file names in `show`. For any other field the request sets, the card says that its present value is not shown here.
- A delete whose operation has no `show` is refused, because the approver could not see what is lost.
- An error gives its status, not the API's message. The model still gets the message.
- A proposal with a value that copies such text is refused. The card has to show every value as it is.

**Requester.** The author of the message that started the run (023 §4). If an approver starts it in someone else's thread, the card says "Requested by A for B", and a key goes to B, the thread's first author, who must pass the same identity checks. If B does not, a change that returns a key is refused. Nobody else's request can send a key to another person.

A change is not proposed in a DM, where the approvers could not see it.

## 4. Reading

| Tool | Does |
|---|---|
| `api_search {api, query}` | Finds operations in the document, with their parameters |
| `api_read {api, operation, path, query, header}` | Runs a read |

An operation is a **read** if its method is GET or `readHint` marks it. A wrongly marked one can still do no more than the read-only credential may. These tools have their own guard in code, for every call:

- The API is one of the route's `apis`.
- `scope`, the path check and the header rule of §5 apply.
- **Credentials.** A read whose response schema has a field named like one (`token`, `secret`, `password`, `passcode`, a key) is refused, and so is one whose response the document does not describe. `allow_reads` can permit either. Reads that give no such hint are named in `refuse_reads`.
- **Results.** Code removes the value of every credential-named field by its name, whatever its form, then applies redaction, then cuts the result to the output limit.
- **Bulk data.** Operations that return large or sensitive data without a limit belong in `refuse_reads`. Such data is better read through an MCP tool whose limits the guard knows.

The document is fetched from each API and refreshed hourly. An operation without a unique `operationId` is named by its method and path, such as `GET /v1/books/{id}`.

## 5. Proposing a change

```ts
propose_api_change({
  api: "library-test",
  steps: [                                  // at most 5, run in order
    { operation, path: {...}, query: {...}, header: {...}, body: {...} },
  ],
  deliver?: { step: 1, fields: ["/key"] },  // JSON pointers into the response; the recipient is set by code (§3)
  note: string,                             // shown as Moose's note
})
```

Code checks the proposal and returns every problem to the model, which may correct it:

1. The API is one of the route's `apis`, and the operation exists and is a change.
2. Parameters and body match the schema. **A parameter the document does not describe is refused**, because nobody could judge it on the card. Headers are shown on the card like other parameters. One that `headersFromEnv` fills, on either side, is refused from the model.
3. **The URL is the operation's own.** Each path value is one encoded segment. A value that is empty, contains `/`, `\` or `%`, or is exactly `.` or `..`, is refused. The finished path must resolve to this operation, with fixed paths matched before templates as OpenAPI says. Without this, a member named `../branches/north` would turn "remove a member" into "delete a branch".
4. Every `scope` value in the path, query, headers or body is allowed, and all of them are the same. Otherwise the card could name one tenant and the call change another.
5. No rule refuses it (§6), and it contains no secret (023 §7).
6. It fits on one card.

A step cannot use a result of an earlier step. A change that needs one is proposed after the first has run. From phase 2, a new proposal replaces the same requester's open one in that thread (023 §3), and a requester has at most 3 open. The same steps, `deliver` and recipient asked again are the same proposal, whatever the current state shown.

**The frozen parameters** (023 §3) hold the API and its environment, the steps and everything the card shows: each step's method, path and summary, the current state, and the warnings.

**The card** (023 §5) shows, per step, the document's own summary of the operation, method, path, headers and body. Code adds:

- **The current state**, read with the read-only credential when the API has a read of that one object on the same path and §4 allows it. It is cleaned as in §4 before it is stored or shown. It has the fields the request can set, which of them the body leaves out, and the fields named in `show`. For a delete it is the whole object without its `volatile` fields. With `quoteToolText: false` it is only what §3 allows. If there is no such read, the card says the current state is not available.
- **Warnings:** deletes data, grants access, returns a key, production. A DELETE deletes data. A response schema with a credential-named field returns a key. The rules file adds the rest.
- A notice when the document does not describe the body, which then cannot be checked, or the response, in which a key would be lost.

```text
TEST · library-test · library.test.example.com      Requested by @requester
1. Create a reader card        POST /v1/branches/east/cards
     holder: sam@example.com
2. Update a shelf              PATCH /v1/branches/east/shelves/archive
     add_readers: sam@example.com
     The shelf gives: read, borrow
Returns a key · Grants access
Key from step 1: sent by DM to @requester
Moose's note: read and borrow only, as asked.
[Approve] [Reject]     or react with 👍 or ✅     Expires in 24 h
```

## 6. The rules file

It is deployed from Git with both the executor and the bot. For changes the executor's decision is final, and the bot refuses early. For reads the bot applies it. **Without a rules file an API is off.**

```yaml
scope: { branch: [east, west] }        # optional: a parameter every operation must have, and its allowed values
refuse:                                # changes
  - { tags: [Catalog], reason: edited elsewhere }
  - { tags: [Branches], except: [RenameBranch], reason: too wide }
  - { operations: [UpdateShelf], fields: [permissions], reason: set by a person }
  - { operations: [LendShelf], unless: { shelf: [archive] }, reason: only the archive is lent }
  - { paths: ["*/batch"], reason: too wide for one approval }
refuse_reads:
  - { operations: [GetResetLink], reason: returns a credential }
allow_reads: [ListCards]               # has a field named like a credential; its value is removed
protected: ["library-bot*", "acc_01EXAMPLE"]     # names and ids
flag:                                  # as: deletes, grants_access or returns_key
  - { tags: [Shelves], as: grants_access }
  - { operations: [ShortenHistory], as: deletes }      # not a DELETE, but it deletes
show:
  - { operations: [UpdateShelf], fields: [permissions] }
volatile: [updated_at, last_seen]      # left out of a delete's current state
```

- **Refuse by tag, with named exceptions.** A list of paths is easy to leave incomplete. A tag also covers operations added later.
- `fields` refuses a step that sets one of them, also to an empty list, which may clear it. `allow_empty: true` lets an empty list pass, for an API that wants fields such as `add` and `remove` in every request. `unless` refuses a step unless every parameter it names has one of the listed values, so one operation can be allowed for a single object. A parameter that is missing does not match.
- New operations need no change here: they are allowed with an approval, or refused with their tag.
- **A rename in the API must not lift a refusal.** CI writes what the file does to each operation it refuses or flags, reads and single `fields` included, into a lock file beside it. If something in it is missing from the document or no longer covered, or a name in the rules no longer exists, the executor runs no change and the bot runs no read on that API until someone reviews the file.
- An unknown key or an unknown value of `as` turns the API off, like every other mistake in the file. `deletes` blocks reactions and asks for confirmation (023 §5).
- If a field named in `show` cannot be read, the change is refused.
- `protected` lists at least the accounts the bot and the executor use for this API, by name and by id, to stop a change that would widen or remove them. It is matched against every value in a step, also inside a list with commas, and, for a delete, against the current state.
- A refused change is not a dead end: the model gets the reason and can explain it.

## 7. Running it

One executor per API, beside it: the `api-executor` command, with the loop and protocol of the built one. It checks that the action is for its own API, repeats checks 1 to 5 of §5 against that API's document, except for the route's list, and works out the warnings again. It refuses the action if the method, path, environment or warnings differ from the approved ones. Then it reads the current state again and compares what the card showed. An approved change must be claimed within 15 minutes (`startWithinMinutes`).

| Situation | Result |
|---|---|
| A fact on the card has changed | Nothing runs, and the action is `failed` with the code `changed`. Only that code makes Moose propose again, once, for the same route, requester and recipient. If it happens again, Moose asks the approvers |
| A step answers 2xx | Next step |
| A step answers 3xx or 4xx | Stops. No redirect is followed. The thread gets the API's error message, redacted and within §3's limits, and which steps ran. Going on needs a new approval |
| A step answers 5xx, or not at all | `unknown`, because the change may have happened. Not repeated; an approver checks and types `action resolve` |
| The lease ends or the executor stops between two steps | Stops. `failed`, with the steps that ran. Going on needs a new approval |

- **The response of a change never reaches the model.** It gets the status, and the API's message only for an error. For a step that returns a key, it gets the status alone. The fields named in `deliver` go to the recipient's DM (023 §7). A key nobody asked to deliver is dropped, and the card says so beforehand.
- After success a new run, started by the action's inbox event (023 §3), reads the result back with the read-only credential and reports in the thread.
- Locks: one per API and path, for every step of the change (`targets`, 023 §3).

**The write credential.** To run any operation, the executor's account needs broad permission. The approval and the rules file are then the main protection, more than the API's own permissions. It is not a root account, nothing else uses it, and its key exists only in the executor.

## 8. What can go wrong

| Risk | Answer |
|---|---|
| A message talks the model into a harmful change | It can only propose. The card's facts are code's, and an approver decides |
| An approver approves without reading | Warnings from code, a button and a dialog for deletes, at most 5 steps, a limit on open cards |
| Access is granted to the wrong person | The card shows the account and, when the rules file names it in `show`, what the group or shelf gives; the requester comes from Slack |
| A key leaks | Responses are withheld, one recipient, DM only, hidden from every model, deleted after 24 h |
| The model picks the wrong operation | Schema checks, the current state on the card, a read-back after; phase 1 measures it |
| Internal details reach this repository | §1: configuration, rules files and skill packs are deployed from elsewhere |

## 9. Phases

| Phase | Moose can | Needs | Done when |
|---|---|---|---|
| 1 | Read; post proposals that people run by hand. Such a proposal is an ordinary reply in the thread, with the card's text and a mention of the route's approvers, but no buttons. It is not an action, has no record and cannot be answered | `apis`, `listen`, the checks, the rules file. No database | Approvers would have run 5 proposals in a row unchanged |
| 2 | Run approved changes outside production | 023 phase 2, the database | One access change and one key completed end to end, and 023's tests pass |
| 3 | Run approved changes on production | 2; the stop switch and approvers are configured there | |

Tests for phase 2, besides 023's: a path value that leads to another operation, two scope values that differ, an undescribed parameter, an operation its `unless` does not allow, an API the route does not list, and a renamed or retagged operation all change nothing. A 502 ends in `unknown`. On a `quoteToolText: false` route, no text of the API reaches the thread through a card or an error.

## 10. Open

- The bot needs a network path to each API, for reads, the current state on a card and the read-back. Only the change itself and the check before it run in the executor.
- Reading as the requester instead of a shared credential would let a DM include what a channel may not. The API would have to accept the bot's requester token (017).
- Changes to things kept in Git: a merge request through the coding jobs of 019.
