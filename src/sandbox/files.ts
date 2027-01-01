import type { AgentTool } from "@earendil-works/pi-agent-core";
import { CODE_CONTENT, EXECUTED_ARGS, FULL_RESULT, markFullResult } from "../agent/executed.js";
import { MAX_FILES_BYTES } from "../guardrails/sandbox.js";
import { isObj, PAST_WINDOW_TAIL } from "../guardrails/tools.js";
import type { Json } from "../store/index.js";
import { redact, redactJson } from "../integrations/redact.js";

// A run's data files (docs/design/034-platform-boundaries.md §6): a read tool's whole result, kept by code so that a
// pack's script gets it unchanged by the model. In memory: they go with the run, and no other run can name them.

/** The triggering event. Code writes it; the model cannot take the name. */
export const EVENT_FILE = "event.json";
/** All files of one run, so that a run cannot hold memory without limit. */
export const MAX_RUN_FILES_BYTES = 4 * MAX_FILES_BYTES;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PREVIEW_LINES = 10;
const PREVIEW_CHARS = 1000;

/** Should a pattern of `redact` recurse in V8 on a long input, what it cannot scan is not kept. */
const scan = (text: string): string | undefined => {
  try {
    return redact(text).text;
  } catch (err) {
    if (err instanceof RangeError) return undefined;
    throw err;
  }
};

const count = (n: number) => n.toLocaleString("en-US");

export class RunFiles {
  private files = new Map<string, string>();
  private total = 0;

  /** `event`: what event.json holds, redacted; undefined, or one that cannot be scanned, writes none. */
  constructor(event?: unknown) {
    try {
      const json = JSON.stringify(event);
      if (json !== undefined) this.files.set(EVENT_FILE, JSON.stringify(redactJson(JSON.parse(json) as Json)));
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
    }
  }

  /** Why the model may not save under `name`. */
  refusal(name: unknown): string | undefined {
    if (typeof name !== "string" || !NAME.test(name)) return "save_as must be a file name of up to 64 letters, digits, dots, dashes and underscores, starting with a letter or digit";
    if (name.toLowerCase() === EVENT_FILE) return `${EVENT_FILE} is reserved`;
    if (this.files.has(name)) return `${name} already holds a result; save under another name`;
    return undefined;
  }

  /** Keeps a result, redacted and whole, with the call that got it; or says why not. */
  save(name: string, tool: string, args: unknown, result: string): { ok: true; bytes: number; redacted: string } | { ok: false; reason: string } {
    const tooBig = (bytes: number) => ({ ok: false as const, reason: `the result is ${count(bytes)} bytes, and a file holds at most ${count(MAX_FILES_BYTES)}; narrow the query` });
    // Checked before redaction too: a result can be far larger than any file.
    const raw = Buffer.byteLength(result);
    if (raw > MAX_FILES_BYTES) return tooBig(raw);
    const redacted = scan(result);
    if (redacted === undefined) return { ok: false, reason: "the result could not be redacted; narrow the query" };
    const content = JSON.stringify({ tool, args, time: new Date().toISOString(), result: redacted });
    const bytes = Buffer.byteLength(content);
    if (bytes > MAX_FILES_BYTES) return tooBig(bytes);
    // Again: a parallel call may have taken the name while this one ran.
    const why = this.refusal(name);
    if (why) return { ok: false, reason: why };
    if (this.total + bytes > MAX_RUN_FILES_BYTES) return { ok: false, reason: `this run's files would be over ${count(MAX_RUN_FILES_BYTES)} bytes together` };
    this.files.set(name, content);
    this.total += bytes;
    return { ok: true, bytes, redacted };
  }

  /** The files for one command: those named, and event.json whenever there is one. */
  pick(names: readonly string[]): { ok: true; files?: Record<string, string> } | { ok: false; reason: string } {
    const out: [string, string][] = [];
    for (const name of new Set([...(this.files.has(EVENT_FILE) ? [EVENT_FILE] : []), ...names])) {
      const content = this.files.get(name);
      if (content === undefined) {
        const how =
          name.toLowerCase() === EVENT_FILE
            ? `code writes ${EVENT_FILE}, and it goes with every command by itself: do not list it in \`files\``
            : "save a result with save_as first";
        return { ok: false, reason: `this run has no file ${JSON.stringify(name)}; ${how}. The command did not run.` };
      }
      out.push([name, content]);
    }
    return { ok: true, ...(out.length && { files: Object.fromEntries(out) }) };
  }
}

const preview = (text: string, max: number) => {
  const head = text.split("\n", PREVIEW_LINES).join("\n").slice(0, max);
  return head.length < text.length ? `${head}\n[first lines only; the file has all of it]` : head;
};

/** `tool`, a read tool that reports FULL_RESULT when asked, with `save_as`. `previewChars`: how much the model sees. */
export function withSaveAs(tool: AgentTool<any>, files: RunFiles, previewChars = PREVIEW_CHARS): AgentTool<any> {
  const schema = tool.parameters as { properties?: Record<string, unknown> };
  // A tool with a parameter of that name keeps it.
  if (schema.properties && "save_as" in schema.properties) return tool;
  const description =
    "File name, such as before.json: keep the whole result for run_skill_command's `files` instead of reading it. " +
    "You get its size and first lines. The file is JSON {tool, args, time, result}.";
  return {
    ...tool,
    parameters: { ...schema, properties: { ...schema.properties, save_as: { type: "string", description } } } as never,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const { save_as: name, ...args } = params as Record<string, unknown>;
      if (name === undefined || name === null || name === "") return tool.execute(toolCallId, args, signal, onUpdate);
      const refused = files.refusal(name);
      if (refused) return { content: [{ type: "text", text: `Not run: ${refused}.` }], details: {}, isError: true };
      markFullResult(args);
      const r = await tool.execute(toolCallId, args, signal, onUpdate);
      const { [FULL_RESULT]: full, ...details } = (isObj(r.details) ? r.details : {}) as Record<string | symbol, unknown>;
      const shown = r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
      const failed = (why: string) => ({ ...r, details, content: [...r.content, { type: "text" as const, text: `[Not saved as ${name as string}: ${why}.]` }] });
      if ((r as { isError?: boolean }).isError) return failed("the call failed");
      if (typeof full !== "string") return { ...failed("the tool gave no whole result"), isError: true };
      const saved = files.save(name as string, tool.name, details[EXECUTED_ARGS] ?? args, full);
      // The model does not get the cut result instead: it could take it for the file.
      if (!saved.ok) return { content: [{ type: "text", text: `Not saved as ${name as string}: ${saved.reason}.` }], details, isError: true };
      const text =
        `Saved as ${name as string} (${count(saved.bytes)} bytes). First lines of the result:\n${preview(saved.redacted, previewChars)}` +
        (PAST_WINDOW_TAIL.exec(shown)?.[0] ?? "");
      return { ...r, details: { ...details, [CODE_CONTENT]: r.content }, content: [{ type: "text", text }] };
    },
  };
}
