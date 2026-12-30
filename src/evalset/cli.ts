// `node dist/index.js evalset export|outcome|replay|compare` (docs/design/006-alert-triage.md §12).
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pino } from "pino";
import { S3ArtifactStore } from "../artifacts/index.js";
import { redact } from "../integrations/redact.js";
import { outcomeDir } from "../triage/service.js";
import { exportCases, OUTCOME_KINDS, type EvalCase, type OutcomeKind } from "./cases.js";
import { compare, replayAll, type Results } from "./replay.js";

const USAGE = `usage:
  evalset export --bucket B --dev DIR --holdout DIR --holdout-from YYYY-MM-DD
  evalset outcome --bucket B --record triage/DAY/NAME --kind ${OUTCOME_KINDS.join("|")} [--ref TEXT]
  evalset replay --cases DIR --out FILE [--name VERSION]     (MOOSE_CONFIG and the bot's env: the version under test)
  evalset compare A.json B.json`;

export async function evalsetMain(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const option = { type: "string" } as const;
  const parse = () =>
    parseArgs({
      args: rest,
      allowPositionals: true,
      options: { bucket: option, dev: option, holdout: option, "holdout-from": option, record: option, kind: option, ref: option, cases: option, out: option, name: option },
    });
  let args: ReturnType<typeof parse>;
  try {
    args = parse();
  } catch (err) {
    console.error(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values: v, positionals } = args;
  const need = (name: keyof typeof v): string => {
    const x = v[name];
    if (!x) throw new Error(`--${name} is required\n${USAGE}`);
    return x;
  };
  try {
    if (command === "export") {
      const holdoutFrom = new Date(need("holdout-from"));
      if (Number.isNaN(holdoutFrom.getTime())) throw new Error("--holdout-from is not a date");
      const s = await exportCases(new S3ArtifactStore({ bucket: need("bucket") }), { dev: need("dev"), holdout: need("holdout"), holdoutFrom });
      const ratio = s.triaged ? Math.round((100 * s.labelled) / s.triaged) : 0;
      console.log(`triaged ${s.triaged}, labelled ${s.labelled} (${ratio}%), ${s.skipped} left out (incident or thread context); dev ${s.dev}, holdout ${s.holdout}`);
    } else if (command === "outcome") {
      const record = need("record");
      const kind = need("kind") as OutcomeKind;
      if (!OUTCOME_KINDS.includes(kind)) throw new Error(`--kind is one of ${OUTCOME_KINDS.join(", ")}`);
      const store = new S3ArtifactStore({ bucket: need("bucket") });
      if (!(await store.get(`${record}/run.json`))) throw new Error(`no run record ${record}`);
      const at = new Date();
      await store.put(`${outcomeDir(record)}/${at.getTime()}-${kind}.json`, JSON.stringify({ kind, at: at.toISOString(), ...(v.ref && { ref: v.ref }) }));
    } else if (command === "replay") {
      return await replay(need("cases"), need("out"), v.name);
    } else if (command === "compare" && positionals.length === 2) {
      const [a, b] = positionals.map((p) => JSON.parse(readFileSync(p, "utf8")) as Results);
      console.log(compare(a!, b!));
    } else {
      console.error(USAGE);
      return 2;
    }
    return 0;
  } catch (err) {
    console.error(redact(err instanceof Error ? err.message : String(err)).text);
    return 1;
  }
}

/** The exit code: 1 when a case failed to run. */
async function replay(dir: string, out: string, name?: string): Promise<number> {
  // Loaded here: only a replay needs the bot's configuration, models and MCP servers.
  const { loadConfig } = await import("../config/index.js");
  const { createLlmModels } = await import("../llm/models.js");
  const { createRunManager, loadConfiguredSkillPacks, entryVersions } = await import("../runs/index.js");
  const { startMcp } = await import("../mcp/index.js");
  const { createSkillExecutor } = await import("../sandbox/index.js");
  const cfg = loadConfig();
  // To stderr: stdout has the summary alone.
  const log = pino({ level: cfg.logLevel }, pino.destination(2));
  const cases = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as EvalCase);
  if (!cases.length) throw new Error(`no case in ${dir}`);
  const index = await loadConfiguredSkillPacks(cfg, log);
  const mcp = await startMcp(cfg, log);
  try {
    const llmModels = createLlmModels(cfg);
    const runs = createRunManager(cfg, { llmModels, index, log, mcp, executor: createSkillExecutor(cfg, index, log) });
    const r: Results = { v: 1, name: name ?? entryVersions(cfg, index).triage ?? "unnamed", at: new Date().toISOString(), cases: [] };
    await replayAll(cases, { cfg, runs, mcp, log, model: llmModels.model.id }, (result) => {
      r.cases.push(result);
      // Written as cases end: an abort keeps what ran.
      writeFileSync(out, `${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 });
    });
    console.log(compare(r, r));
    return r.cases.some((c) => c.error) ? 1 : 0;
  } finally {
    await mcp.close();
  }
}
