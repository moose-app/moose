import type { HarnessAdapter, HarnessEvent, HarnessLaunch, LaunchRequest } from "./types.js";

/** The provider name in the generated configuration; it has the run's only model. */
const PROVIDER = "proxy";
/** Linux takes at most 128 KiB per argument. */
const MAX_PROMPT_BYTES = 100_000;

/**
 * Pi's bash tool has no default timeout and takes whatever the model asks for, so this extension sets one. It is the
 * only extension loaded: `-e` still works under `--no-extensions`, and Pi exits when it cannot load it.
 */
const timeoutExtension = (seconds: number) => `export default function (pi) {
  pi.on("tool_call", (event) => {
    if (event.toolName !== "bash") return;
    const asked = event.input.timeout;
    event.input.timeout = typeof asked === "number" && asked > 0 ? Math.min(asked, ${seconds}) : ${seconds};
  });
}
`;

/**
 * Pi (https://github.com/earendil-works/pi, MIT), run once with `--mode json`: one JSON object per line. Flags, files
 * and events were checked against the pinned release (docs/design/021 §5).
 */
export class PiAdapter implements HarnessAdapter {
  readonly name = "pi";
  readonly versionArgs = ["--version"];
  // One release. Raise it only after test/harness-pi-real.test.ts passes with the new one.
  readonly supported = { min: "1.11.0", below: "1.11.1" };

  constructor(readonly command = "pi") {}

  launch(req: LaunchRequest): HarnessLaunch {
    // Never first in the argument: Pi would read "-..." as a flag and "@..." as a file to attach.
    const prompt = `Task:\n\n${req.prompt}`;
    if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw new Error(`the prompt is over ${MAX_PROMPT_BYTES} bytes`);
    const agentDir = ".pi/agent";
    const { model } = req;
    const extension = `${agentDir}/command-timeout.mjs`;
    const argv = [
      this.command,
      "--mode",
      "json",
      "--no-session",
      // Nothing from the checkout: its settings, extensions, skills, prompts, themes, MCP servers and AGENTS.md.
      "--no-approve",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-mcp",
      "--tools",
      "read,bash,edit,write",
      "--extension",
      `${req.home}/${extension}`,
      ...req.skills.flatMap((s) => ["--skill", s]),
      prompt,
    ];
    const models = {
      providers: {
        [PROVIDER]: {
          baseUrl: req.proxy.baseUrl,
          api: "openai-completions",
          // The token itself, not a variable's name: the environment is inherited by every command the agent runs.
          apiKey: req.proxy.token,
          models: [
            {
              id: model.id,
              ...(model.reasoning !== undefined && { reasoning: model.reasoning }),
              ...(model.contextWindow !== undefined && { contextWindow: model.contextWindow }),
              ...(model.maxTokens !== undefined && { maxTokens: model.maxTokens }),
            },
          ],
        },
      },
    };
    return {
      argv,
      env: { PI_CODING_AGENT_DIR: `${req.home}/${agentDir}`, PI_OFFLINE: "1" },
      files: [
        { path: `${agentDir}/models.json`, content: JSON.stringify(models) },
        {
          path: `${agentDir}/settings.json`,
          content: JSON.stringify({ defaultProvider: PROVIDER, defaultModel: model.id, defaultProjectTrust: "never", enableInstallTelemetry: false }),
        },
        { path: extension, content: timeoutExtension(req.commandTimeoutMs / 1000) },
      ],
      // Belt and braces for the flags: where Pi looks for the repository's extensions, settings and skills.
      hide: [".pi", ".agents"],
    };
  }

  isEnd(head: string): boolean {
    return head.startsWith('{"type":"agent_end"');
  }

  parse(line: string): HarnessEvent | undefined {
    if (line.trim() === "") return undefined;
    // Repeats the whole reply so far for every token; not worth parsing.
    if (line.startsWith('{"type":"message_update"')) return undefined;
    const e = object(JSON.parse(line), "line");
    switch (e.type) {
      case "agent_start":
        return { type: "progress", phase: "started" };
      case "turn_start":
        return { type: "progress", phase: "turn" };
      case "tool_execution_start":
        return { type: "tool_call", phase: "start", id: text(e.toolCallId, "toolCallId"), name: text(e.toolName, "toolName"), input: JSON.stringify(e.args ?? null) };
      case "tool_execution_end":
        return {
          type: "tool_call",
          phase: "end",
          id: text(e.toolCallId, "toolCallId"),
          name: text(e.toolName, "toolName"),
          isError: e.isError === true,
          output: contentText((e.result as { content?: unknown } | undefined)?.content),
        };
      case "message_end": {
        const m = object(e.message, "message");
        if (m.role !== "assistant") return undefined;
        return {
          type: "usage",
          model: text(m.model, "model"),
          ...tokens(m.usage),
          ...(typeof m.stopReason === "string" && { stopReason: m.stopReason }),
        };
      }
      case "compaction_end": {
        // A summary costs tokens too, and has no message_end of its own.
        const usage = (e.result as { usage?: unknown } | undefined)?.usage;
        if (usage === undefined) return undefined;
        return { type: "usage", ...tokens(usage) };
      }
      case "agent_end": {
        if (!Array.isArray(e.messages)) throw new Error("agent_end without messages");
        const last = (e.messages as Record<string, unknown>[]).findLast((m) => m?.role === "assistant");
        const said = contentText(last?.content);
        if (last?.stopReason === "stop") return { type: "end", ok: true, text: said };
        const error = typeof last?.errorMessage === "string" ? last.errorMessage : `stopped: ${last ? String(last.stopReason) : "no reply"}`;
        return { type: "end", ok: false, ...(said && { text: said }), error };
      }
      default:
        // turn_end repeats message_end; retries, agent_settled and later additions have no unified event.
        text(e.type, "type");
        return undefined;
    }
  }
}

function object(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${what} is not an object`);
  return v as Record<string, unknown>;
}

function text(v: unknown, what: string): string {
  if (typeof v !== "string" || v === "") throw new Error(`${what} is missing`);
  return v;
}

function tokens(usage: unknown) {
  const u = object(usage, "usage");
  return {
    input: count(u.input, "input"),
    output: count(u.output, "output"),
    cacheRead: count(u.cacheRead, "cacheRead"),
    cacheWrite: count(u.cacheWrite, "cacheWrite"),
  };
}

/** The limits rest on these numbers, so a bad one is an error, not a zero. */
function count(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`usage.${what} is not a count`);
  return v;
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === "string" ? content : "";
  return content.flatMap((c) => (c?.type === "text" && typeof c.text === "string" ? [c.text] : [])).join("\n");
}
