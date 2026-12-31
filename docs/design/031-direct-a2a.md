# Moose — Design 031: Other teams' agents over A2A

Status: **built** · Date: 2026-12-30 · Builds on: 026 (extensions), 019 (inbox, reply outbox) · Amends: none

A team that has its own AI agent knows things Moose's data does not show: why its service does something, what a policy file holds, what a release changed. When that agent serves [A2A 1.0](https://a2a-protocol.org/latest/specification/) at an address Moose can reach, an agent run may ask it. Nothing runs on the team's side but the agent.

An agent that Moose cannot reach needs something that carries the call; that is an extension's business (§5).

## 1. Decisions

| # | Decision |
|---|---|
| A1 | Moose makes every call. The agent gets no address, key or port of Moose's, so this needs no route on the relay port. |
| A2 | Agents are listed in configuration, each with a text a person reviewed. Agent cards are not read: their text would reach the model's prompt unreviewed, and their addresses are not ones anybody approved. |
| A3 | An answer is a claim by an agent. It is redacted, cannot mention anyone in Slack, is fenced as untrusted text, and carries the agent's name. In triage it is evidence with trust `agent`, which cannot carry a verdict or an action alone. |
| A4 | Only questions. A run cannot hand an investigation over, and nothing an agent says grants a permission. |
| A5 | The agent is not told who asks. It must not answer differently for different people, so configure where it may be asked (`allowedChannels`, `allowedDmUsers`, `entries`) by who may read its answers. The allowlists are of Slack places: the O2 panel follows `entries` alone. |

## 2. Asking

`a2a.agents.<name>` in the configuration ([example](../../config/moose.example.yaml)) gives runs the tool `ask_agent {agent, question}`:

- **Where:** triage's full run, Slack agent routes and the O2 panel, as `entries` and the allowlists say. Never a route that reads data as the asker (`auth: requester`), whose data must not leave, nor a later run in a thread that holds such an answer (a DM: it is marked, `src/replies/relayed.ts`; answers posted before that mark existed are not, so go on in a new DM thread after the upgrade). Never a routine.
- **How much:** 4 questions a run, none twice, one at a time. A question may take `timeoutSec`, and at most what is left of the run less 10 seconds; under 15 seconds it is not sent.
- **`mode: [delegate]`** also makes the agent a route of the router: a run whose only tool is `ask_agent` for it.
- Later questions of one run go on in the conversation (`contextId`) the agent opened, and what it asked for goes to the task that asked (`taskId`). The next run in the thread starts a new conversation; the tool tells the model to put what the agent needs from the thread into the question. Keeping one conversation per thread waits for the work object ([014](014-connected-moose.md) §4).

## 3. The calls

JSON-RPC over HTTPS: `SendMessage` with `returnImmediately`, then `GetTask` after 1, 2, 3 and then every 5 seconds, and `CancelTask` when the run ends or runs out of time. Plain HTTP is accepted only inside the cluster and on the same host. Each request has 15 seconds and 1 MB, and a redirect is an error, since it would take the token and the question elsewhere. A failed `GetTask` is tried again until the deadline, unless it would fail the same way each time (no such task, refused, a reply that cannot be read); a failed `SendMessage` is not, because the agent may have got it.

Text and data parts are the answer, at most 16 KB. Files are not fetched, and the answer says so. `INPUT_REQUIRED` gives the model the agent's question, which it passes on to the user. `AUTH_REQUIRED` counts as a failure.

## 4. Answers that come after the run

An agent that reads code can take longer than a run lasts. With `lateAnswers: true` and a database, a question from a Slack thread that is still open at the run's end is not canceled. The run says what it has and that more follows, and:

1. The task is kept in `a2a_tasks`: agent, task id, thread, the message that asked and the route that took it (ids only), language and deadline (`timeoutSec` from the question). Not the question.
2. Every Pod looks for due tasks, each taken by one Pod at a time, and asks the agent every 15 seconds, for the first time after two minutes, so that the run's own reply comes first.
3. The end is recorded and the thread woken in one transaction, so an answer is neither lost nor used twice when a Pod stops in between.
4. **Moose goes on with the investigation.** The same route runs again for the same user, on the request as Slack has it now, with the thread so far and the agent's answer as untrusted text. It checks the answer with its own tools and posts what it makes of both. Such a run may ask agents again, but gets no further late answer: two agents must not keep each other busy when nobody asks.
5. **When Moose cannot go on,** the agent's own words are posted: the route or the request is gone, the allowlists have changed and no longer let the asker or the place in, the asker's hourly limit is used up, or the run fails. The post names the agent and says that its answer is not verified. It is marked (`src/replies/relayed.ts`), so that whoever reads the thread later, the router or a run, takes it for the agent's words and not for Moose's.
6. A question of the agent's, a failure and a timeout are posted too: the first is for a person to answer, and in the others somebody was told to expect an answer. For the same reason tasks under way are followed to their end when `lateAnswers` is turned off or the agent is removed.

A message that is handled again after its Pod died asks again, so Moose can go on with it twice.

Before a rollback to a version without this, let queued `agent.answer` events of the inbox finish or clear them ([database.md](../database.md)): the older version does not take them, and they hold back later messages of their thread.

A private reply (`ephemeral`), the O2 panel and triage have no late answers: there is no thread that only the readers of the first answer can read, or the triage has given its verdict. There the task is canceled and reported as a timeout.

## 5. What it is built on

Direct A2A is part of the bot, but it is plugged in through what an extension has (026 §3): `peers`, the way to offer agents to runs and to the router; `ctx.sessions.wake` and `onWake` for §4; `metrics`, `start` and `stop`. An extension that reaches agents another way uses the same three, and routes on the relay port if agents dial in.

`moose_a2a_tasks_total{agent, outcome}` counts the questions; one `invoke_agent <agent>` client span per call, under a `peer_submit <agent>` span, and the run spans carry `moose.peer.offered` and `moose.peer.calls`.

## 6. Not built

Agent cards, streaming, push notifications, files, and handing a whole investigation over.
