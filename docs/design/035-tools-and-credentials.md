# Moose — Design 035: Tools and their credentials

Status: **proposed**, nothing here is built unless it says so · Date: 2026-12-31 · Builds on: [034](034-platform-boundaries.md) (Runtime and workspace, agent definitions), 017 (requester tokens), 019 §4 and 021 (coding jobs), 029 (tenant column), [write controls](../write-controls.md) · Amends: 019 §4, write controls (§7)

Until now the rule was simple: no credential enters a workspace. That holds while every tool is an MCP server that Moose calls. It ends when a team brings its own skills, MCP servers and command-line tools. Those run in the workspace, because they are not Moose's code, and they are useless without a credential.

So the rule becomes: **a workspace may use a credential, but should not be able to read it. Where it must read one, it gets a short-lived one with few rights. No credential is ever in a model's context, a log or a persistent volume.**

## 1. Decisions

| # | Decision |
|---|---|
| C1 | A tool, the credential for it and the permission to use it are three records: **definition**, **connection**, **grant** (§2). |
| C2 | Definitions exist for the whole platform and for one tenant. A tenant cannot take over or change a platform name. |
| C3 | A connection belongs to the platform, a tenant, a team or a person. What started a run decides which of them it may use (§3). |
| C4 | Tools the platform runs as remote MCP servers are called by the Runtime. Everything a tenant brings runs in, or is called from, a workspace (§4). |
| C5 | A credential reaches a tool in one of three ways, the first that works: added by an egress proxy, short-lived, or long-lived in a container of its own (§5). |
| C6 | The third way is part of the design, although nobody has needed it yet. An admin approves each use, and it is refused in workspaces that run repository code. |
| C7 | **Decided 2026-12-31: a tenant's command-line tools run in the workspace, writes included, without Moose's approval step.** The workspace is the sandbox. §6 says what that does not cover. **Not for production:** a write connection to it is refused in every stage, until the action executor can serve it. Every other one lists the commands that an agent may start (§6). |
| C8 | **Decided 2026-12-31: a tenant's programs run in the agent workspace, whatever its back end.** The first is the process sandbox built today (bubblewrap, in Moose's Pod), under four conditions; stronger ones such as gVisor or a VM lift them (§4). |
| C9 | A `writes` stop cuts credentials off where they are handed out: at the proxy and at the issuer (§7). |
| C10 | Credentials for production that the platform holds stay with the action executor (019, [actions](../actions.md)). No connection offers them. |

## 2. Definition, connection, grant

```yaml
tools:                                    # definitions
  code-host:
    scope: platform
    type: cli                             # mcp-http | mcp-stdio | cli
    commands: [codehost]
    hosts: [code.example.com]
    needs:
      - { slot: CODE_TOKEN, from: [team, person], hosts: [code.example.com], header: Authorization, via: proxy }
connections:                              # who it acts as
  team-a-code-host:
    tool: code-host
    owner: { team: team-a }              # platform | tenant | team | person
    access: read                          # read | write; write also needs `commands` (§6)
    secrets: { CODE_TOKEN: { ref: team-a/code-token } }
agents:                                   # grants (034 §3)
  release-notes:
    tools: [{ connection: team-a-code-host }]
```

| | Says | Kept by |
|---|---|---|
| **Definition** | how it starts, where it runs, which hosts it reaches, which credentials it needs and how they reach it | the platform or a tenant |
| **Connection** | whose credential fills each slot, as a reference and never the value; whether it can write | the tenant's admin, someone the admin names for the team, or the person |
| **Grant** | which agent may use which connection | the agent definition |

- **A skill says what it needs** ("a code host"), never whose credential. It brings none.
- **Names.** Platform names are reserved. A tenant's tool is always `<tenant>/<name>`, also in what the model sees, so it cannot pass for the platform's. Models take only letters, digits, `_` and `-`, 64 at most, so there the slash is `__`: `<tenant>__<name>__<tool>`. Neither a tenant's id nor a tool's name may contain `__`, and no platform name may be a tenant's id. A command whose name does not fit stops the start; an MCP server's tool that does not fit is skipped and shown as such in the console and the log. A tenant may switch a platform tool off or narrow it for itself, never widen it: no other host, command or address.
- **An undeclared `access` of a connection counts as `write`.** It is a claim by whoever makes the connection. Where the provider can tell a token's rights, code checks them when it is made; elsewhere the claim is shown as unchecked.
- **Tenant and team.** A tenant is the organization that uses Moose, and the hard boundary: nothing is shared across it. A company that runs Moose for itself is one tenant. A team is a part of a tenant, kept apart by permission: its connections go only to agents whose definition names that team (`team: team-a`). Teams that may not trust each other at all need two tenants.
- **Several tenants.** 029 has only added the column; no second tenant may exist yet. Until then `tenant` is the one there is, and the records come from the configuration file. Self-service, for which connections would be rows, is not part of this design. Neither are managing several tenants and making workspaces on demand: this repository has the interface and the configuration that they would use, and they come in from outside it.

**Today** `mcp.servers` is definition, connection and grant in one, with `auth: service` or `requester`. A skill pack's `sandbox` names hosts, commands and credentials, and the values are files of the executor. Both keep working. They are read as platform definitions with one platform connection, **whose `access` is `unstated`, not `write`**: stops, freezes and lost Pods treat it as today, and the start logs a line that names it. Otherwise `stop writes` would take triage's data away. Whoever runs Moose states `read` or `write` when they move an entry to `connections`.

## 3. Whose credential

| Owner | For | Runs that may use it |
|---|---|---|
| **Platform** | data that everyone who may ask can see, such as one shared read-only metrics server | all, within one tenant's data |
| **Tenant** | systems that the whole organization uses | the tenant's, also those nobody started: alerts, routines, events |
| **Team** | a team's own systems | those of agents that name the team, also those nobody started |
| **Person** | what depends on who asks | only runs that this person started, in this request |

- **A platform tool is useful without anybody's credential** where the platform owns the data and all may read it. It is not when the data belongs to tenants: a shared account would show one tenant's data to another. Such a definition does not list `platform` under `from`, and each tenant, team or person connects.
- **No falling back.** If a person's connection is missing, the tool is not offered, and the run says how to connect. It does not use the team's or tenant's instead, which may see more.
- **A person's connection is not passed on.** Someone else's question in the same thread is a run of theirs. A run that nobody started has no person. A delayed or resumed run (033, 034 §4) keeps its person only while the connection still exists.
- **What it read has that person's audience.** The rules for `auth: requester` hold: a private reply, nothing for other agents, no detailed log (031, 033 §2).

`auth: requester` (017) stays the better way where a server supports it: Moose signs a token that names the asker, valid for at most 60 seconds, and there is no secret of the person's to keep.

## 4. Where a tool runs

| Tool | Where | Why |
|---|---|---|
| Platform's remote MCP server | Runtime (built) | the platform runs both ends; the tool guard sees every call |
| Tenant's remote MCP server | called from a workspace | its address is a tenant's: the Runtime would be made to call anything it can reach |
| Local MCP server (`mcp-stdio`), platform's or tenant's | workspace | it is a program |
| Command-line tool, script of a skill | workspace | as above |

**Which back end for a tenant's programs.** These are its command-line tools, its local MCP servers, the scripts of its packs, and the client that calls its remote MCP servers. All run in the agent workspace (034 §2); its back end decides what may be trusted to it.

| Stage | Back end | For |
|---|---|---|
| 1 | the process sandbox: bubblewrap in the executor's container, new for each call | one tenant's reviewed commands |
| 2 | one outside Moose's Pod (a Pod with gVisor, a microVM or a VM), with an egress proxy of its own, shared with no other tenant | several tenants, programs nobody reviewed, MCP servers |

Stage 1 shares the node's kernel and the Pod's network with Moose. A program that breaks out of bubblewrap can read every credential the executor holds, though not Moose's own, which are in another container. So it holds only while all four are true:

1. **One tenant.** A second one needs stage 2 first. Its teams may share stage 1, and accept what that means: a program of one team that breaks out reads the credentials of all of them. A team that does not accept it waits for stage 2.
2. **Reviewed programs.** Whoever runs Moose reviews each program and pins its version; a tenant cannot upload one.
3. **Only credentials with few rights,** and none that writes to production, which holds in every stage (C7).
4. **One command per call.** Nothing stays up between calls, so no MCP server.

Moose refuses to start when the configuration breaks 1 or 4. **In every stage** a write connection must state `production: false`; one that states `true` or nothing is refused. That is a claim, like `access`, and the operator's review covers it together with 2. Changing the back end changes no agent definition and no skill.

The model's loop stays where 034 §2 has it. When it is in the Runtime, one tool call goes out to the workspace and one result comes back. The command sandbox does that for commands today. For an MCP server, which has to stay up between calls, the interface does not exist yet. The guard (allowlists, argument checks, output limits, redaction) stays in the Runtime and applies to both.

A tool's description and results come from whoever runs it. They are untrusted text, as an MCP server's are today.

## 5. How a credential gets there

| | The tool sees | For | State |
|---|---|---|---|
| **1. Egress proxy** | a placeholder; the proxy puts the value into one header, for the listed hosts | HTTP APIs, remote MCP, git over HTTPS | built for plain HTTP only |
| **2. Short-lived** | a real token or certificate, for one call or run | tools that sign requests or use client certificates: cloud and cluster command-line tools | not built |
| **3. Long-lived, apart** | the agent calls the tool and never sees the value; the tool runs in a container of its own | old tools that take nothing but a static key | not built |

**The proxy.** The executor starts one per call. For `http://` it replaces a random placeholder with the value, only in the declared header and host. `https://` is tunnelled without looking inside, so **nothing is added there today**, and most services are HTTPS. It has to end TLS itself:

- only for hosts that a credential names; all others are tunnelled as now;
- with a certificate authority made for that workspace, whose key stays outside it;
- certificates towards the real host are checked as before, and a redirect to another host gets nothing;
- a response that repeats the value has it removed.

A tool that ignores `HTTPS_PROXY`, brings its own list of authorities or pins a certificate does not work this way. It takes the second.

**Short-lived.** The Runtime, or a broker beside the proxy, exchanges the connection's secret for a token when a call starts: with the rights the connection names, for as long as the call may take, an hour at most. It is given to that tool's process, as a file in memory or a variable, never to the model. **In a workspace with repository code, count it as readable by that code:** the tool, the harness and the tests run as one user there. So it is given there only with rights that this code may have, or the tool gets a user or container of its own. A provider that cannot issue one cannot be used this way. A static key with a planned rotation is not short-lived.

One case exists: a coding job's model token. The agent can read it, and the model proxy accepts it for that run only (021).

**Long-lived, apart.** The tool runs in a second container, with its own user and file system, and only its call interface is shared. That keeps the value from the agent, not from the tool: whoever writes the tool has the secret. So an admin approves the image by digest, and a new digest asks again. In the command sandbox, which has no second container, it is refused.

**Repository code.** In a coding workspace the code under test can use whatever the workspace can: it need not read a token to send a request through the proxy. Such a workspace gets only the connections its agent definition grants for that template, by the first two ways, and none of a person's. It never gets the publishing credential: Moose still checks the patch and publishes it (019 §4).

## 6. What running tenants' tools means

A tenant's tool may write to the tenant's systems, and Moose asks nobody (C7). It follows:

- **The sandbox limits what a tool can do to Moose** and to other sessions: files, processes, network addresses. **It does not limit what the credential can do outside.** A deletion through an allowed host looks like any other request.
- **So the credential's own rights are the limit.** Moose cannot tell a harmless command from a harmful one by its name. Text in a ticket or log may talk the model into a command that the skill never meant.
- **A write connection lists what an agent may start** (decided 2026-12-31), still without an approval: `commands`, each a beginning of the argument list, such as `[codehost, release, create]`, or a wrapper script that checks its own arguments. Code compares whole arguments before the start, runs no shell, and refuses everything else; a connection without the list stops the start. For an MCP server the list names its tools. A risky step is a wrapper script, so that the model does not put it together from single commands. **The list is no boundary:** what an allowed command does with its further arguments is up to the program, and the credential's rights still are the limit.
- **The person who makes a connection decides that,** and is told so: `access: write` shows a warning that agents will use it without asking, and names the agents that have it.
- **Moose's own writes stay proposals** (034 §5): tickets, comments, merge requests and restarts. A tenant can reach the same systems with its own credential, under its own name. That is not a way round an approval, because the platform's credential is not in it, but it has no approval, limit per day or key either.
- **A tenant that wants a question first** has its agent propose an action, or gives it a read-only connection.

**After a lost Pod** a tool whose outcome is unknown is not called again, unless its definition says `repeatable: true` (033 §5). A tool with a write connection cannot say so.

**One line per call,** in PostgreSQL and in the log: run, agent, tool, connection, owner, who started the run, command name, hosts reached, which slots were filled and how, exit code, duration. Not arguments or output, which may hold secrets. The executor and `SkillExecutor` log most of this today, without a connection or a person, and only as log lines. If the line cannot be written, a call with a write connection does not start.

## 7. Stops and freezes

[Write controls](../write-controls.md) says today that what skill pack commands can do is not gated. With write connections that has to change, or "stop all writes" would not be true.

| | `writes` stop, or a change freeze that covers it | `actions` stop |
|---|---|---|
| Connection with `access: write` | no new call; the proxy adds nothing more, also for a call under way; nothing is issued; tools under way are ended | no effect |
| Connection with `access: read`, or `unstated` | no effect | no effect |

- The action type is `tool`, and a scope may name the tool or the connection.
- **A freeze holds these** (decided 2026-12-31), although it does not hold Moose's tickets and pages: a tenant's tool may change production, and `production: false` is only a claim.
- The proxy asks before each request that gets a credential, with a cache of at most 5 seconds. If it cannot ask, it adds nothing for a write connection.
- **A plain `stop` sets `actions`,** which is about production, and no connection may write there (C7). Its reply says that tenants' tools go on and that `stop writes` ends them.
- **What a stop cannot do.** A request already sent is not taken back. **A token already issued works until it runs out,** or until the provider revokes it, which Moose asks for where it can. Whoever copied it out of the workspace can use it for that long. That is why the first way comes first. The reply to `stop` lists connections with such tokens and when the last one ends.
- A tool that is ended may leave half a change. The stop's reply names it, as it does a running action.

## 8. Keeping and removing

- **Values** are where the deployment keeps its secrets. Moose stores references. The Runtime reads a value only to hand it to the proxy or to exchange it.
- **Nothing on a volume.** The home directory of a tool is in memory and is gone after the run, so a tool that saves its login does not leave it for the next. Files left in the workspace are searched for known values before it goes to sleep; a hit deletes the volume.
- **Redaction** knows the values handed out in a run and removes them from output, errors, files (034 §6), spans and the log, besides the known formats. Encoded values are not found.
- **Audience.** A workspace keeps the narrowest audience of what it has read. After use of a person's connection it is not used for anyone else.
- **Revoking** a connection works at once for new calls. The proxy forgets it, tokens are revoked where the provider can, and its workspaces are deleted. Deleting a person's identity link does the same for theirs.
- **Rotating** needs no change of a definition: the reference stays.

## 9. Failures

| What fails | Then |
|---|---|
| Proxy | the tool has no network. No way round it |
| Issuer or provider | the call fails and says which connection; no other is tried |
| A missing or revoked connection | the tool is not offered; the answer says who can connect it |
| The control store cannot be read | write connections get nothing; read ones work |
| A credential the provider refuses | reported to its owner once a day, not to the thread, which may have other readers |
| A tool's container does not start | the call fails; the run goes on without the tool |

`moose_tool_calls_total{tool, access, outcome}`, `moose_credentials_issued_total{way, outcome}` and `moose_credentials_refused_total{reason}` count them; no label names a person.

## 10. Phases

| Phase | Adds | Tests | Done when |
|---|---|---|---|
| 1 | the three records in configuration, read from `mcp.servers` and packs too; the audit line | today's configuration behaves as before; a tenant's tool with a platform name is refused; a team's connection in an agent of another team stops the start; a run nobody started gets no person's connection; no fall back; an entry of `mcp.servers` from before works during a `writes` stop; a tenant's tool has a name that the model accepts | an agent gets a tool through a grant |
| 2 | the proxy ends TLS; stops at the proxy; tenants' commands in the process sandbox (§4, stage 1) | the value is in no file, variable, output or log; another host, a redirect, another header and a repeated value get nothing; a stop during a long call; the control store away; a second tenant or an MCP server in stage 1 stops the start, and in any stage a write connection that does not state `production: false` or lists no `commands`; a command that is not listed, one that only begins with the same letters, and one with `;` or `$(` in an argument start nothing else | a command-line tool with a write connection works, and a stop ends it within 5 seconds |
| 3 | short-lived credentials | expiry during a call; revoked at a stop; the lost Pod does not repeat a write; nothing left on a volume | one tool that signs its requests |
| 4 | a back end outside Moose's Pod (§4, stage 2); MCP servers in it, tenants' remote ones included | a tenant's tool reaches neither Moose's Pod nor another tenant's files; a server that names internal addresses; one that never answers; a description with instructions | an agent uses one tenant's command-line tool and one tenant's server, both outside Moose's Pod |
| 5 | long-lived, apart | the agent's process cannot read the other container's files, memory or environment; a new digest asks again; refused in a coding workspace | **waits for a first real need** |
| 6 | persons' connections | someone else asks in the same thread; the link is deleted | a tool answers two people in one thread, each with their own data |

**Phases 2 and 4 are the large ones.** The executor uses Python's standard library only, which cannot issue certificates: phase 2 needs a dependency there, or another proxy. The proxy also has no way yet to ask for stops, since the executor holds no connection to the control store. Phase 4 needs an interface for servers that stay up.

Tickets for alert rules (034 §9) need none of this: their tool is the platform's, called by the Runtime.

## 11. Alternatives and open questions

**Not chosen**

- **No credentials in workspaces at all.** Safer, and tenants could bring nothing but text.
- **Approval for each write of a tenant's tool.** Moose would have to recognise a write in any program's arguments, and it cannot. The list of commands (§6) narrows what an agent starts; it does not tell a write from a read.
- **All tools in the workspace,** the platform's MCP servers too. It would put the platform's credentials nearer to code nobody reviewed, for no gain.
- **Secrets as environment variables of the workspace.** Every process there could read them, repository code included.

**Open**

1. **Where are tenants' secrets kept** once they are not in the configuration, and who may read them there?
2. **Personal connections:** is OAuth with a refresh token kept by Moose acceptable, or only 017's signed tokens?
3. **Which back end comes first in stage 2:** gVisor, a microVM, a VM, or a product such as OpenShell, which has not been tried? And does it live for a call, a run or a session?
4. **Which tool would need the third way?** Without one, phase 5 is not started.

**To correct when it is built:** write controls ("Not gated"), 019 §4 (what a coding host may hold), `executor/README.md` (TLS), [agent runs](../agent-runs.md) (`mcp.servers`, packs' credentials), 033 §5 (tools that may be repeated), AGENTS.md (layout, vocabulary).
