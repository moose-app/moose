import { chmod, chown, readFile, rm, stat } from "node:fs/promises";
import type { Server } from "node:http";
import { Socket } from "node:net";
import { userInfo } from "node:os";
import { pino } from "pino";
import { parse } from "yaml";
import { z } from "zod";
import { outsideInterfaces, reapUser, serveAgent } from "./isolation.js";
import { bridge, EGRESS_PORT, EGRESS_SOCKET, egressProxy, MODEL_PORT, MODEL_SOCKET, modelProxy } from "./proxies.js";

// The coding host's three programs, each its own service (deploy/coding-runner), the review runner
// (deploy/review-runner) and the three programs of an investigation workspace (deploy/workspace):
//   run <config.yaml>          claims jobs, as the runner's user; holds the secrets
//   agent-exec                 one command, as the agent's user, in a network namespace of its own
//   egress-proxy <allow.yaml>  the allowlisting proxy
//   review <config.yaml>       claims review or command jobs and runs the review engine
//   workspace-sync <config.yaml>      keeps the mirrors up to date; holds the Git token
//   workspace <config.yaml>           reads the mirrors for the executor; holds nothing
//   workspace-executor <config.yaml>  takes Moose's calls and filters what leaves; holds the relay key

const log = pino(pino.destination(2));

const listen = async (server: Server, path: string) => {
  await rm(path, { force: true });
  await new Promise<void>((r, reject) => server.once("error", reject).listen(path, r));
};

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env var ${name}`);
  return v;
}

async function agentExec(): Promise<void> {
  // Fails closed where the service manager could not give this process a namespace of its own.
  const outside = outsideInterfaces();
  if (outside.length) throw new Error(`refusing to run with a network: ${outside.join(", ")}`);
  // Its children are its own user's: SIGUSR1 would open an inspector through which one of them could report for it.
  if (!process.execArgv.includes("--disable-sigusr1")) throw new Error("refusing to run without node --disable-sigusr1");
  const reap = reapUser(env("MOOSE_AGENT_USER"), userInfo().username);
  const bridges = [bridge(EGRESS_PORT, EGRESS_SOCKET), bridge(MODEL_PORT, MODEL_SOCKET)];
  await Promise.all(bridges.map((b) => new Promise((r, reject) => b.once("error", reject).once("listening", r))));
  // fd 0 is the connection (StandardInput=socket).
  const socket = new Socket({ fd: 0, readable: true, writable: true });
  await serveAgent(socket, { reap });
  socket.once("finish", () => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
}

async function serveEgress(path: string): Promise<void> {
  const { allow } = z.strictObject({ allow: z.array(z.string().min(1)) }).parse(parse(await readFile(path, "utf8")));
  // The unit's Group and UMask make it the agent's to connect to.
  await listen(egressProxy({ allow, log }), EGRESS_SOCKET);
  log.info({ allow }, "egress proxy listening");
}

async function runHost(path: string): Promise<void> {
  const [{ codingHost, hostSchema }, { OtherUser }, { runQueueRunner }, { startTelemetry }] = await Promise.all([
    import("./coding-host.js"),
    import("./isolation.js"),
    import("./queue-client.js"),
    import("../src/telemetry/index.js"),
  ]);
  const config = hostSchema.parse(parse(await readFile(path, "utf8")));
  // What the runner writes into a job, the agent's user must be able to change.
  process.umask(0o007);
  const telemetry = startTelemetry({ log });
  const models = modelProxy({ baseUrl: config.gateway.baseUrl, apiKey: env("MOOSE_MODEL_API_KEY"), log });
  await listen(models.server, MODEL_SOCKET);
  await chown(MODEL_SOCKET, -1, (await stat(config.workDir)).gid);
  await chmod(MODEL_SOCKET, 0o660);
  const agent = new OtherUser({ socket: config.agentSocket, root: config.workDir });
  const host = codingHost({ config, agent, models, log, ...(process.env.MOOSE_GIT_TOKEN && { gitToken: process.env.MOOSE_GIT_TOKEN }) });
  const stop = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => stop.abort(new Error("the runner is stopping")));
  await runQueueRunner({
    url: config.moose.url,
    allowHttp: config.moose.allowHttp,
    key: env("MOOSE_RUNNER_KEY"),
    kind: "code",
    prepare: host.clean,
    execute: host.execute,
    signal: stop.signal,
    log,
  });
  models.server.close();
  await telemetry?.shutdown();
  process.exit(0);
}

async function runReview(path: string): Promise<void> {
  const [{ reviewHost, reviewHostSchema }, { runQueueRunner }] = await Promise.all([import("./review.js"), import("./queue-client.js")]);
  const config = reviewHostSchema.parse(parse(await readFile(path, "utf8")));
  const stop = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => stop.abort(new Error("the runner is stopping")));
  await runQueueRunner({
    url: config.moose.url,
    allowHttp: config.moose.allowHttp,
    key: env("MOOSE_RUNNER_KEY"),
    kind: config.kind,
    execute: reviewHost({ config, env: process.env, log }).execute,
    signal: stop.signal,
    log,
  });
  process.exit(0);
}

async function runWorkspace(program: "sync" | "workspace" | "executor", path: string): Promise<void> {
  const { workspaceConfigSchema } = await import("./workspace/contract.js");
  const config = workspaceConfigSchema.parse(parse(await readFile(path, "utf8")));
  const stop = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => stop.abort(new Error("the program is stopping")));
  if (program === "sync") await (await import("./workspace/sync.js")).syncMain(config, process.env, log, stop.signal);
  else if (program === "workspace") await (await import("./workspace/workspace.js")).workspaceMain(config, log, stop.signal);
  else await (await import("./workspace/executor.js")).executorMain(config, process.env, log, stop.signal);
  process.exit(0);
}

const [command, file] = process.argv.slice(2);
const commands: Record<string, (() => Promise<void>) | undefined> = {
  "agent-exec": agentExec,
  ...(file && {
    run: () => runHost(file),
    "egress-proxy": () => serveEgress(file),
    review: () => runReview(file),
    "workspace-sync": () => runWorkspace("sync", file),
    workspace: () => runWorkspace("workspace", file),
    "workspace-executor": () => runWorkspace("executor", file),
  }),
};
const chosen = commands[command ?? ""];
if (!chosen) {
  console.error(
    "usage: main.js run <config.yaml> | agent-exec | egress-proxy <allow.yaml> | review <config.yaml> | workspace-sync <config.yaml> | workspace <config.yaml> | workspace-executor <config.yaml>",
  );
  process.exit(2);
}
chosen().catch((err: Error) => {
  log.error({ error: err.message }, `${command} failed`);
  process.exit(1);
});
