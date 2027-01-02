import { once } from "node:events";
import { type IncomingMessage, request } from "node:http";
import { z } from "zod";
import { ERROR_CODES } from "../../src/investigate/protocol.js";
import { CallFailed, type Hit, type Ops, type SyncOps, type Unsearched, type WorkspaceConfig, type WorkspaceOps } from "./contract.js";

// The executor's way to the workspace and the sync (contract.ts): JSON over HTTP on a Unix socket.

const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
/** One line of a search's answer. */
const MAX_LINE_BYTES = 64 * 1024;

const opError = z.object({ error: z.object({ code: z.enum(ERROR_CODES), message: z.string() }) });
const searchLine = z.union([
  opError,
  z.object({ end: z.literal(true) }),
  z.object({ repo: z.string(), why: z.string() }),
  z.object({ repo: z.string(), path: z.string(), line: z.number().int().min(1) }),
]);

async function post(socketPath: string, path: string, body: unknown, signal: AbortSignal): Promise<IncomingMessage> {
  const req = request({ socketPath, path, method: "POST", agent: false, signal, headers: { "content-type": "application/json" } });
  req.end(JSON.stringify(body));
  const [res] = (await once(req, "response")) as [IncomingMessage];
  // Aborting ends the answer too, and the error is the reader's.
  req.on("error", () => {});
  if (res.statusCode === 200) return res;
  res.destroy();
  throw new CallFailed("unavailable", `${path}: HTTP ${String(res.statusCode)}`);
}

/** Every failure as a CallFailed: what a socket says of itself is `unavailable`, or `timeout` once the signal is up. */
function failure(err: unknown, path: string, signal: AbortSignal): CallFailed {
  if (signal.aborted) return new CallFailed("timeout", `${path} took too long`);
  return err instanceof CallFailed ? err : new CallFailed("unavailable", `${path}: ${(err as NodeJS.ErrnoException).code ?? "no answer"}`);
}

async function ask(socketPath: string, path: string, body: unknown, signal: AbortSignal): Promise<unknown> {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of (await post(socketPath, path, body, signal)) as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_ANSWER_BYTES) throw new CallFailed("unavailable", `${path}: the answer is too large`);
      chunks.push(chunk);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const { data } = opError.safeParse(value);
    if (data) throw new CallFailed(data.error.code, data.error.message);
    return value;
  } catch (err) {
    throw failure(err, path, signal);
  }
}

/** One JSON value a line: hits, then `{end: true}` or an error. A caller that stops early ends the search there. */
async function* search(socketPath: string, body: WorkspaceOps["/search"]["req"], signal: AbortSignal): AsyncGenerator<Hit | Unsearched> {
  const path = "/search";
  let res: IncomingMessage | undefined;
  try {
    res = await post(socketPath, path, body, signal);
    let rest: Buffer = Buffer.alloc(0);
    for await (const chunk of res as AsyncIterable<Buffer>) {
      rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
        const line = searchLine.parse(JSON.parse(rest.toString("utf8", 0, end)));
        rest = rest.subarray(end + 1);
        if ("error" in line) throw new CallFailed(line.error.code, line.error.message);
        if ("end" in line) return;
        yield line;
      }
      if (rest.length > MAX_LINE_BYTES) throw new CallFailed("unavailable", `${path}: a line is too long`);
    }
    throw new CallFailed("unavailable", `${path}: the answer has no end`);
  } catch (err) {
    throw failure(err, path, signal);
  } finally {
    res?.destroy();
  }
}

export function createOps(sockets: WorkspaceConfig["sockets"]): Ops {
  return {
    workspace: async <K extends Exclude<keyof WorkspaceOps, "/search">>(op: K, req: WorkspaceOps[K]["req"], signal: AbortSignal) =>
      (await ask(sockets.workspace, op, req, signal)) as WorkspaceOps[K]["res"],
    search: (req, signal) => search(sockets.workspace, req, signal),
    sync: async (repo, signal) => (await ask(sockets.sync, "/sync", { repo }, signal)) as SyncOps["/sync"]["res"],
  };
}
