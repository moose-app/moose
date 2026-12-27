import { readFileSync, writeFileSync } from "node:fs";
import { reasonOf } from "./client.js";
import { ApiDocument } from "./document.js";
import { ApiRules, lockText, RulesError } from "./rules.js";
import { lockPath } from "./store.js";

// `api-rules <rules.yaml> <openapi document> [--write]`: checks an API's rules file against its document with the code
// the bot uses, in the CI of the repository that holds it, and writes the lock file beside it
// (docs/design/024-api-operations.md §6). No bot configuration, no secrets: a document that needs a credential is
// downloaded first.

export interface CommandOutput {
  out: (line: string) => void;
  err: (line: string) => void;
}

const USAGE = "usage: api-rules <rules.yaml> <openapi.json|openapi.yaml|url> [--write]";

/** Returns the exit code: 0 when the bot would take the rules with their lock file as they are (or it was written). */
export async function apiRulesMain(args: readonly string[], io: CommandOutput = { out: console.log, err: console.error }): Promise<number> {
  const write = args.includes("--write");
  const rest = args.filter((a) => a !== "--write");
  const [path, source] = rest;
  if (rest.length !== 2 || !path || !source || rest.some((a) => a.startsWith("-"))) {
    io.err(USAGE);
    return 1;
  }
  try {
    const text = /^https?:\/\//.test(source) ? await fetched(source) : readFileSync(source, "utf8");
    // The hint is configuration, and which operations are reads changes nothing here.
    const doc = ApiDocument.parse(text);
    const rules = ApiRules.load(readFileSync(path, "utf8"), doc, undefined);
    const lock = lockPath(path);
    const now = lockText(rules);
    const reads = doc.operations.filter((op) => op.method === "GET");
    const summary = `${doc.operations.length} operations; refused or flagged by a rule: ${Object.keys(rules.covered).length}; GETs the bot may run: ${reads.filter((op) => !rules.refusesRead(op)).length} of ${reads.length}`;
    if (write) {
      writeFileSync(lock, now);
      io.out(`${lock} written. ${summary}`);
      return 0;
    }
    let was: string;
    try {
      was = readFileSync(lock, "utf8");
    } catch {
      io.err(`${lock} is missing: write it with --write`);
      return 1;
    }
    ApiRules.load(readFileSync(path, "utf8"), doc, was);
    if (was !== now) {
      io.err(`${lock} is not up to date: review what changed, then write it with --write`);
      return 1;
    }
    io.out(`rules ok. ${summary}`);
    return 0;
  } catch (err) {
    for (const p of err instanceof RulesError ? err.problems : [reasonOf(err)]) io.err(p);
    return 1;
  }
}

async function fetched(url: string): Promise<string> {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}
