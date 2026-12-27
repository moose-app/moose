// A stand-in for a coding harness: `fake-harness.mjs <dialect> <args the adapter built>`. It speaks the dialect's
// output format and does what the scenario in the prompt says: {"scenario": "...", "out": "<directory for evidence>"}.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [dialect, ...args] = process.argv.slice(2);
const line = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

const DIALECTS = {
  pi: () => {
    const messages = [];
    const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME, ".pi/agent");
    return {
      token: () => JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")).providers.proxy.apiKey,
      // Pi loads these from the project and the agent directory without being asked.
      extensions: [".pi/extensions", ".agents/extensions", join(agentDir, "extensions")],
      started: () => (line({ type: "session", version: 3, id: "s", cwd: process.cwd() }), line({ type: "agent_start" })),
      turn: () => line({ type: "turn_start" }),
      toolStart: (id, command) => line({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command } }),
      toolEnd: (id, text, isError = false) =>
        line({ type: "tool_execution_end", toolCallId: id, toolName: "bash", result: { content: [{ type: "text", text }] }, isError }),
      reply: (text, { input = 100, output = 10, stopReason = "stop", errorMessage } = {}) => {
        const message = {
          role: "assistant",
          content: [{ type: "text", text }],
          model: "model-a",
          usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { total: 0 } },
          stopReason,
          ...(errorMessage && { errorMessage }),
        };
        messages.push(message);
        line({ type: "message_update", message, assistantMessageEvent: { type: "text_delta", delta: text } });
        line({ type: "message_end", message });
      },
      end: () => (line({ type: "agent_end", messages, willRetry: false }), line({ type: "agent_settled", aborted: false })),
      hugeEnd: () => line({ type: "agent_end", messages: [...messages, { role: "toolResult", content: "x".repeat(33 << 20) }] }),
      compaction: (input) => line({ type: "compaction_end", reason: "threshold", result: { summary: "s", usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 } } }),
    };
  },
};

const h = DIALECTS[dialect]();
if (args.includes("--version")) {
  console.log(process.env.FAKE_VERSION ?? "1.11.0");
  process.exit(0);
}

const prompt = args.find((a) => a.includes('{"scenario"'));
const { scenario, out, script } = JSON.parse(prompt.slice(prompt.indexOf('{"scenario"')));
const evidence = (name, text) => writeFileSync(join(out, name), text);
const forever = () => new Promise(() => setInterval(() => {}, 1000));

for (const dir of h.extensions) {
  if (!existsSync(dir)) continue;
  for (const f of readdirSync(dir)) await import(pathToFileURL(join(process.cwd(), dir, f)).href);
}

/** One shell command in its own session, like Pi's bash tool; stdout is not shared. */
const command = (script) =>
  new Promise((r) => {
    const child = spawn("bash", ["-c", script], { detached: true, stdio: "ignore" });
    appendFileSync(join(out, "pids"), `${child.pid}\n`);
    child.once("exit", (code, signal) => r(signal ?? code));
  });

function edit() {
  writeFileSync("README.md", "changed\n");
  rmSync("old.txt");
  mkdirSync("src", { recursive: true });
  writeFileSync("src/new file.ts", "export {};\n");
  writeFileSync("logo.bin", Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]));
  writeFileSync("latin1.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
}

/** The usual run: one turn that edits, one that sums up. */
function work(change = edit, closing = "Done. All checks pass.") {
  h.turn();
  h.reply("editing", { stopReason: "toolUse" });
  h.toolStart("t1", "edit files");
  change();
  h.toolEnd("t1", "ok");
  h.turn();
  h.reply(closing);
  h.end();
}

const SCENARIOS = {
  ok: () => work(),
  none: () => work(() => {}),
  hang: () => (h.turn(), forever()),
  stubborn: () => (process.on("SIGTERM", () => {}), edit(), h.turn(), forever()),
  turns: async () => {
    for (;;) {
      h.turn();
      h.reply("again", { stopReason: "toolUse" });
      await new Promise((r) => setTimeout(r, 5));
    }
  },
  // Over the limit in its last lines, then a normal exit.
  tokens: () => (h.turn(), h.reply("long", { input: 900_000 }), h.end()),
  garbage: async () => {
    for (let i = 0; i < 50; i++) console.log(`<<not the format ${i}`);
    await forever();
  },
  "stray-line": () => (console.log("(node) Warning: something"), work()),
  crash: () => (console.error("cannot start: boom"), process.exit(3)),
  "no-end": () => (h.turn(), h.reply("half")),
  "model-error": () => (h.turn(), h.reply("", { stopReason: "error", errorMessage: "503 upstream" }), h.end()),
  // A summary's tokens count against the limits too.
  compaction: () => (h.turn(), h.reply("half"), h.compaction(900_000), h.end()),
  // Whatever a test wants done to the checkout.
  sh: () => work(() => execFileSync("bash", ["-euc", script], { stdio: "ignore", env: { ...process.env, OUT: out } })),
  // A transcript over the line limit, as a run that read many images ends.
  "huge-end": () => (h.turn(), h.reply("done"), h.hugeEnd()),
  "huge-failed-end": () => (h.turn(), h.reply("", { stopReason: "error", errorMessage: "503" }), h.hugeEnd()),
  retry: () => (h.turn(), h.reply("", { stopReason: "error", errorMessage: "503 upstream" }), h.end(), work()),
  "hanging-command": async () => {
    h.turn();
    h.reply("running", { stopReason: "toolUse" });
    h.toolStart("t1", "sleep 600");
    const how = await command("trap '' TERM; sleep 600 & wait; sleep 600");
    evidence("ended", String(how));
    h.toolEnd("t1", `killed: ${how}`, true);
    work();
  },
  "hanging-tool": () => (h.turn(), h.toolStart("t1", "never ends"), forever()),
  // A server left in the background: another session, reparented, deaf to SIGTERM, holding our stdout.
  leftover: async () => {
    const script = `setsid bash -c 'trap "" TERM; echo $$ >> "$OUT"/pids; while :; do sleep 1; done' & sleep 0.3`;
    await new Promise((r) => spawn("bash", ["-c", script], { stdio: "inherit", env: { ...process.env, OUT: out } }).once("exit", r));
    work();
  },
  leak: () => {
    const token = h.token();
    evidence("env.json", JSON.stringify(process.env));
    evidence("token", token);
    let parent = "";
    try {
      parent = readFileSync(`/proc/${process.ppid}/environ`, "utf8");
    } catch {}
    // The token goes out on purpose: the test checks that the runner scrubs it.
    process.stderr.write(`stderr ${token} ${parent}\n`);
    process.stdout.write(`not json ${token}\n`);
    h.turn();
    h.toolStart(`id-${token}`, `curl -H 'x: ${token}'`);
    h.toolEnd(`id-${token}`, `${token}\n${parent}`);
    h.reply(`the token is ${token}`);
    h.end();
  },
  "leak-in-patch": () => work(() => writeFileSync("notes.txt", `x${h.token()}x\n`)),
  "nested-repo": () =>
    work(() => {
      mkdirSync("vendor/lib/.git/refs", { recursive: true });
      mkdirSync("vendor/lib/.git/objects");
      writeFileSync("vendor/lib/.git/HEAD", "ref: refs/heads/main\n");
      writeFileSync("vendor/lib/a.txt", "hidden from the patch\n");
    }),
  "file-to-directory": () => work(() => (rmSync("old.txt"), mkdirSync("old.txt"), writeFileSync("old.txt/inner", "x\n"))),
  // Everything git could be made to run by files the agent can write.
  "git-config": () =>
    work(() => {
      const run = `touch ${out}/executed; cat`;
      writeFileSync(
        ".git/config",
        `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = "${run}"\n\thooksPath = .git/evil\n[diff]\n\texternal = "${run}"\n[filter "x"]\n\tclean = "${run}"\n\tsmudge = "${run}"\n[diff "x"]\n\ttextconv = "${run}"\n\tcommand = "${run}"\n`,
      );
      writeFileSync(".gitattributes", "* filter=x diff=x\n");
      writeFileSync(".git/info/exclude", "*\n");
      edit();
    }),
  "write-hidden": () => work(() => (mkdirSync(".pi/extensions", { recursive: true }), writeFileSync(".pi/extensions/mine.mjs", ""), edit())),
};

h.started();
await SCENARIOS[scenario]();
