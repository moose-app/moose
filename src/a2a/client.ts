import { z } from "zod";
import { uuidv7 } from "../peers/ids.js";

// The few calls of A2A 1.0 that Moose makes (https://a2a-protocol.org/latest/specification/, §9, JSON-RPC binding).
// The agent is another team's: its replies are bounded, checked, and never followed to another address.

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const TASK_NOT_FOUND = -32001;

const partSchema = z.object({ text: z.string().optional(), data: z.unknown().optional(), raw: z.string().optional(), url: z.string().optional() });
const messageSchema = z.object({ contextId: z.string().max(256).optional(), parts: z.array(partSchema).default([]) });
const taskSchema = z.object({
  id: z.string().min(1).max(256),
  contextId: z.string().max(256).optional(),
  status: z.object({ state: z.string(), message: messageSchema.optional() }),
  artifacts: z.array(z.object({ parts: z.array(partSchema).default([]) })).default([]),
});
const sendResultSchema = z.union([z.object({ task: taskSchema }), z.object({ message: messageSchema })]);
const envelopeSchema = z.object({ result: z.unknown().optional(), error: z.object({ code: z.number(), message: z.string().default("") }).optional() });

type A2aPart = z.infer<typeof partSchema>;
type A2aTask = z.infer<typeof taskSchema>;

/** What a task or message comes to for the caller. Texts are the agent's, untouched. */
export type A2aState =
  | { state: "working"; taskId: string; contextId?: string }
  | { state: "completed"; taskId?: string; contextId?: string; text: string; files: number }
  | { state: "input_required"; taskId: string; contextId?: string; question: string }
  | { state: "failed"; taskId?: string; contextId?: string; reason: string };

/** `gone`: the agent has no such task, so asking again is of no use. */
export class A2aError extends Error {
  constructor(
    message: string,
    readonly gone = false,
  ) {
    super(message);
    this.name = "A2aError";
  }
}

const textOf = (parts: readonly A2aPart[]): string =>
  parts
    .flatMap((p) => (p.text !== undefined ? [p.text] : p.data !== undefined ? [JSON.stringify(p.data)] : []))
    .filter((t) => t.trim())
    .join("\n\n");
const filesIn = (parts: readonly A2aPart[]): number => parts.filter((p) => p.raw !== undefined || p.url !== undefined).length;

function stateOf(task: A2aTask): A2aState {
  const at = { taskId: task.id, ...(task.contextId && { contextId: task.contextId }) };
  const said = textOf(task.status.message?.parts ?? []);
  switch (task.status.state) {
    case "TASK_STATE_SUBMITTED":
    case "TASK_STATE_WORKING":
      return { state: "working", ...at };
    case "TASK_STATE_COMPLETED": {
      const parts = task.artifacts.flatMap((a) => a.parts);
      // An agent without artifacts says its answer in the status message.
      return { state: "completed", ...at, text: textOf(parts) || said, files: filesIn(parts) };
    }
    case "TASK_STATE_INPUT_REQUIRED":
      return { state: "input_required", ...at, question: said };
    case "TASK_STATE_AUTH_REQUIRED":
      return { state: "failed", ...at, reason: "it asks for an authorization that cannot be given here" };
    case "TASK_STATE_REJECTED":
      return { state: "failed", ...at, reason: said || "it rejected the request" };
    case "TASK_STATE_CANCELED":
      return { state: "failed", ...at, reason: "it canceled the request" };
    default:
      return { state: "failed", ...at, reason: said || "it failed" };
  }
}

export class A2aClient {
  constructor(private o: { url: string; token?: string; requestTimeoutMs?: number }) {}

  /** Asks; the agent answers at once or starts a task, which `get` follows. */
  async send(text: string, contextId?: string, signal?: AbortSignal): Promise<A2aState> {
    const message = { messageId: uuidv7(), role: "ROLE_USER", parts: [{ text }], ...(contextId && { contextId }) };
    const result = sendResultSchema.safeParse(await this.call("SendMessage", { message, configuration: { returnImmediately: true, acceptedOutputModes: ["text/plain", "application/json"] } }, signal));
    if (!result.success) throw new A2aError("its reply is not a task or a message of A2A 1.0");
    if ("task" in result.data) return stateOf(result.data.task);
    const m = result.data.message;
    return { state: "completed", ...(m.contextId && { contextId: m.contextId }), text: textOf(m.parts), files: filesIn(m.parts) };
  }

  async get(taskId: string, signal?: AbortSignal): Promise<A2aState> {
    const task = taskSchema.safeParse(await this.call("GetTask", { id: taskId, historyLength: 0 }, signal));
    if (!task.success) throw new A2aError("its reply is not a task of A2A 1.0");
    return stateOf(task.data);
  }

  /** Best effort: a task that cannot be canceled goes on without anybody waiting for it. */
  async cancel(taskId: string): Promise<void> {
    await this.call("CancelTask", { id: taskId }).catch(() => {});
  }

  private async call(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.o.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    let raw: string;
    let status: number;
    try {
      const res = await fetch(this.o.url, {
        method: "POST",
        // A redirect would take the token and the question to an address nobody configured.
        redirect: "error",
        headers: { "content-type": "application/json", accept: "application/json", "a2a-version": "1.0", ...(this.o.token && { authorization: `Bearer ${this.o.token}` }) },
        body: JSON.stringify({ jsonrpc: "2.0", id: uuidv7(), method, params }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      status = res.status;
      raw = await readBounded(res);
    } catch (err) {
      if (err instanceof A2aError) throw err;
      // Not fetch's message: it may name the address.
      throw new A2aError(timeout.aborted ? "it did not reply in time" : signal?.aborted ? "aborted" : "it could not be reached");
    }
    let body: z.infer<typeof envelopeSchema> | undefined;
    try {
      body = envelopeSchema.parse(JSON.parse(raw));
    } catch {
      throw new A2aError(status === 200 ? "its reply is not JSON-RPC" : `it answered HTTP ${status}`);
    }
    if (body.error) throw new A2aError(body.error.message.slice(0, 300) || `error ${body.error.code}`, body.error.code === TASK_NOT_FOUND);
    if (status !== 200) throw new A2aError(`it answered HTTP ${status}`);
    return body.result;
  }
}

async function readBounded(res: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop cancels the body.
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) throw new A2aError("its reply is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
