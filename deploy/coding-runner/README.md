# Coding host

Example units and configuration for a long-lived host that runs `code` jobs ([design 019](../../docs/design/019-state-store-and-coding-runners.md) §4,
[design 021](../../docs/design/021-coding-harness.md) §6). Provisioning and installing the host belongs to the deployer.

```
moose-runner.service ──claim/report──> Moose's relay        keys, Git mirrors, model proxy (unix socket)
   │ /run/moose-agent.sock (runner only)
   └─> moose-agent@.service   one per command, user moose-agent, own network namespace
            127.0.0.1:3128 ──> moose-egress-proxy.service ──> allowlisted hosts
            127.0.0.1:3129 ──> the runner's model proxy ──> the model gateway
```

One host runs one job at a time.

## The host

- Linux with systemd >= 248 (`ProtectProc`, `PrivateIPC`; an older one ignores what it does not know and runs anyway) and unified cgroups, no container runtime needed.
- Packages: Node.js >= 24 at `/usr/bin/node`, `git` >= 2.38, `bash`, `nftables`, and the harness, Pi at the version
  `runner/pi.ts` supports, as `pi` in `/usr/local/bin`. Whatever the checks of the configured repositories need.
- Users and groups, without login shell, password, sudo or SSH keys:

  | User | Groups | Home |
  |---|---|---|
  | `moose-runner` | own, `moose-work` | `/var/lib/moose-runner` |
  | `moose-agent` | `moose-work` only | `/nonexistent` |
  | `moose-egress` | `moose-work` only | `/nonexistent` |

- Files:

  | Path | Owner, mode | Holds |
  |---|---|---|
  | `/opt/moose/` | root, not writable by others | `dist-runner/`, `package.json`, `node_modules/` (`npm ci && npm run build`, then `npm ci --omit=dev`) |
  | `/var/lib/moose-work/` | `moose-runner:moose-work` 0750 | the job under way |
  | `/var/lib/moose-runner/` | made by the unit, 0700 | Git mirrors |
  | `/etc/moose-runner/runner.yaml` | `root:moose-runner` 0640 | [runner.example.yaml](runner.example.yaml) |
  | `/etc/moose-runner/env` | `root` 0600 | `MOOSE_RUNNER_KEY`, `MOOSE_MODEL_API_KEY`, `MOOSE_GIT_TOKEN`; optional `OTEL_EXPORTER_OTLP_*` |
  | `/etc/moose-egress/allow.yaml` | `root` 0644 | [allow.example.yaml](allow.example.yaml) |
  | `/etc/systemd/system/` | `root` | the four units here |
  | `/etc/nftables` include | `root` | [nftables.conf](nftables.conf) |
  | `/etc/cron.allow`, `/etc/at.allow` | `root` | without `moose-agent` |

- A check must not take over the process that reports its exit code: `agent-exec` refuses to start without
  `node --disable-sigusr1`, and the sysctl below keeps its children from tracing it.
- Sysctls: `kernel.yama.ptrace_scope` >= 1,
  `fs.protected_hardlinks=1`, `fs.protected_symlinks=1`.
- Enable `moose-agent.socket`, `moose-egress-proxy.service`, `moose-runner.service` and nftables.
- No inbound port: the programs listen on unix sockets only. Outbound: the relay, the model gateway and the Git host
  (the runner), the allowlisted hosts (the proxy), the OTLP endpoint if set.
- No cloud role on the instance, instance metadata off, no Git write or cluster credential.
- Keys: the runner key is this host's own (`kinds: [code]`); the model key has a budget and no server-side tools or
  URL fetching enabled on the gateway (the agent writes the prompts); the Git token reads the
  configured repositories only.
- Rebuild the host from nothing on a schedule: two users on one kernel are weaker than a sandbox per job (design 019).

## Checking a host

```sh
# As root. Each command but the last must fail; they show the file modes and the firewall, not the unit's sandbox.
runuser -u moose-agent -- cat /etc/moose-runner/env
runuser -u moose-agent -- curl -m 3 http://169.254.169.254/
runuser -u moose-agent -- curl -m 3 https://example.com/
journalctl -u 'moose-agent@*' -u moose-runner -u moose-egress-proxy
```

## Limits

- The checkout is the runner's and the agent's user writes it through the group: a command that changes the mode of a
  file of the base commit (`chmod` on a checked-in script) is refused.
- The model proxy forwards only the fields, tools and content kinds the harness sends; a new harness release that
  sends another field shows as "model request fields not forwarded" in the runner's log.
- The model proxy takes 4 requests of a job at once, on at most 16 connections. It bounds a job by requests (twice `maxTurns`), not tokens:
  the token and cost limits count what the harness reports, and the gateway key's budget bounds the rest.
- Events of a run stay on the host's trace; the job's result carries the counts, not the events.
