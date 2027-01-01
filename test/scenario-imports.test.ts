import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { API } from "typescript/sync";
import { expect, it } from "vitest";

// docs/design/034 §8: the core imports no scenario.
const CORE = [
  "a2a", "action-executor", "actions", "agent", "agents", "app", "artifacts", "catalog", "cluster-reader", "config", "connector", "db", "entries",
  "guardrails", "identity", "inbox", "integrations", "job-queue", "llm", "mcp", "outbox", "peers", "replies", "router", "routines", "runs",
  "sandbox", "sessions", "skillpacks", "state", "store", "tasks", "telemetry", "tickets", "timers", "write-controls",
];
const SCENARIOS = ["admission", "code-changes", "handover", "incident-record", "review", "rule-tickets", "skills", "triage"];
/** A command of its own: it may import scenarios, and only `index.ts` starts it. */
const COMMAND = "evalset";

/** Files outside the scenarios, with the scenarios each still imports. Only ever remove from it. */
const VIOLATIONS: Record<string, string[]> = {
  "a2a/index.ts": ["skills"],
  "actions/card.ts": ["triage"],
  "actions/follow-up.ts": ["triage"],
  "actions/route.ts": ["skills", "triage"],
  "actions/tool.ts": ["triage"],
  "actions/verify.ts": ["admission"],
  "app/wake.ts": ["review"],
  "config/rule-tickets.ts": ["rule-tickets"],
  "connector/routes.ts": ["code-changes"],
  "entries/durable.ts": ["triage"],
  "entries/github.ts": ["review"],
  "entries/gitlab.ts": ["review"],
  "entries/internal.ts": ["admission"],
  "entries/metrics.ts": ["admission"],
  "entries/slack.ts": ["triage"],
  "inbox/context.ts": ["triage"],
  "integrations/github.ts": ["review"],
  "router/agent.ts": ["skills"],
  "router/index.ts": ["skills", "triage"],
  "router/registry.ts": ["admission", "code-changes", "skills"],
  "router/routes.ts": ["admission", "code-changes", "handover", "incident-record", "skills", "triage"],
  "router/slack-blocks.ts": ["skills"],
  "routines/triage-context.ts": ["triage"],
  "server.ts": ["admission", "code-changes", "handover", "incident-record", "review", "rule-tickets", "skills", "triage"],
  "sessions/commands.ts": ["code-changes", "incident-record"],
};

const ROOT = join(import.meta.dirname, "..");
const SRC = join(ROOT, "src");

/** The directory of `src/` a file is in: "" directly in it, undefined outside. */
function dirOf(file: string): string | undefined {
  const parts = relative(SRC, file).split(sep);
  return parts[0] === ".." ? undefined : parts.length > 1 ? parts[0] : "";
}

/** "file -> scenario" for each import, of a type too, as the compiler resolves it. */
function scenarioImports(): string[] {
  const api = new API();
  try {
    const { program } = api.createSnapshot({ openProjects: [join(ROOT, "tsconfig.build.json")] }).getProjects()[0]!;
    const found = new Set<string>();
    const isCore = (dir: string) => dir === "" || CORE.includes(dir);
    for (const file of program.getSourceFileNames()) {
      const from = dirOf(file);
      if (from === undefined || !isCore(from)) continue;
      for (const specifier of program.getSourceFile(file)!.imports) {
        const target = program.getResolvedModuleFromModuleSpecifier(specifier as Parameters<typeof program.getResolvedModuleFromModuleSpecifier>[0]);
        const to = target && dirOf(target.resolvedFileName);
        const name = relative(SRC, file).replaceAll(sep, "/");
        if (to !== undefined && !isCore(to) && !(to === COMMAND && name === "index.ts")) found.add(`${name} -> ${to}`);
      }
    }
    return [...found];
  } finally {
    api.close();
  }
}

it("has no directory in src/ that is neither core nor a known scenario", () => {
  const dirs = readdirSync(SRC, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  const known = [...CORE, ...SCENARIOS, COMMAND];
  expect(
    dirs.filter((d) => !known.includes(d)),
    "A scenario belongs outside src/, as a skill pack or an agent definition. A new core directory needs a change of docs/design/034 and of CORE",
  ).toEqual([]);
  expect(known.filter((d) => !dirs.includes(d)), "These directories are gone: remove them from the lists").toEqual([]);
});

it("imports no scenario from the core, but for today's violations", () => {
  const found = scenarioImports();
  const listed = Object.entries(VIOLATIONS).flatMap(([file, dirs]) => dirs.map((d) => `${file} -> ${d}`));
  expect(found.filter((i) => !listed.includes(i)), "The core must not import a scenario (docs/design/034 §8)").toEqual([]);
  expect(listed.filter((i) => !found.includes(i)), "These imports are gone: remove them from VIOLATIONS").toEqual([]);
});
