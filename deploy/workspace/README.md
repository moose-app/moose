# Investigation workspace

Lets a triage read source code and configuration at the version that was running, without a way into the network where
the code is ([design 036](../../docs/design/036-investigation-workspace.md)). Everything here reads; nothing runs code
from a repository.

One image, three programs, each a container of its own in one Pod (or a user of its own on one host):

| Program | Environment | Mounts | Network |
|---|---|---|---|
| `workspace-sync` | `MOOSE_GIT_TOKEN`: a token that can only read the listed projects (`read_repository`) | the mirrors, writable; the sync socket's directory | the Git host |
| `workspace` | none | the mirrors, read-only; its scratch directory; the workspace socket's directory | none |
| `workspace-executor` | `MOOSE_INVESTIGATE_KEY`: the key that `investigate.keyFromEnv` names in Moose's configuration, at least 32 characters | both sockets' directories | Moose's relay |

All three read one file without secrets, [config.example.yaml](config.example.yaml):

```sh
node dist-runner/runner/main.js workspace-sync /etc/moose-workspace/config.yaml
```

- **Give each secret to its one container.** That split is what the design rests on: the program that reads
  repositories has nothing to steal, and the one that filters is not the one that reads.
- **Same release on both ends.** The image is built with every Moose image, under the same tag, as
  `ghcr.io/<owner>/<repo>-workspace`. Moose gives no calls to an executor that speaks another version of the protocol;
  both logs then say so.
- **One replica.** The mirrors have one writer. Use `strategy: Recreate` with a ReadWriteOnce volume.
- **Sockets** are in volumes of their own (`emptyDir`), so that the workspace cannot reach the sync. All programs run
  as user 65532.
- **Root file system read-only,** no service account token, no capabilities. `/tmp` is a small `emptyDir`, the scratch
  directory one with a size limit: at most 1 GB for each of 8 triages, and for most far less.
- **Ready** when the sync has fetched every repository since it started, and lately: the file `<mirrors>/.synced` is
  removed at the start and touched after a sync while the latest one of every repository was good.
- **Egress:** DNS, the Git host and Moose's relay, which the containers of a Pod share. No ingress.
- **The edge in front of Moose's relay** has to let the executor's address in on `/runners/v1/calls/`, and hold a
  request for at least 30 s.

The names under `repos` have to be those of `investigate.repos` in Moose's configuration. A repository that only one of
the two lists cannot be read.
