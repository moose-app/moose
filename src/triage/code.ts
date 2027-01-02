import { bareLine } from "../investigate/tool.js";
import type { RunResult } from "../runs/types.js";
import type { TriageMemory } from "./followup.js";
import type { Evidence, Ledger } from "./ledger.js";
import { CODE_FREE_FIELDS, type TriageOutput } from "./output.js";
import { CITATION } from "./render.js";

// What becomes of a triage that read source code (docs/design/036 §8, §9): its answer says what the code does without
// showing it, and who may not read its repositories learns neither their links nor the reasoning in full.

/** Whether all of these repositories may be read where something goes. */
export type Readable = (repos: readonly string[]) => boolean;

const hidden = (e: Evidence | undefined, readable: Readable): boolean => e?.trust === "code" && !(e.code && readable(e.code.repos));

/** What a line of an answer may be a copy of: itself, or what is left without its citations, backticks and last mark. */
function copies(line: string): string[] {
  const uncited = bareLine(line.replace(CITATION, ""));
  const unmarked = uncited.replace(/\s*[.,;:]$/, "");
  const unquoted = unmarked.replace(/^`+|`+$/g, "").trim();
  return [bareLine(line), uncited, unmarked, unquoted, bareLine(unquoted)];
}

/** Takes copied code out of a text: code blocks, and lines that the run has seen word for word. */
export function withoutCode(ledger: Pick<Ledger, "codeLines">): (text: string) => string {
  const read = ledger.codeLines();
  return (text) =>
    text
      .replace(/```[\s\S]*?(?:```|$)/g, "")
      .split("\n")
      .filter((l) => !copies(l).some((c) => read.has(c)))
      .join("\n")
      .trim() ||
    (text && "(source code, left out)");
}

/**
 * The answer as it is shown, kept and handed on: without copied code, and with code's own label on each result of a code
 * tool, since the model's could leave out that the version was not the running one.
 */
export function cleanOutput(out: TriageOutput, ledger: Pick<Ledger, "get" | "codeLines">): TriageOutput {
  const clean = withoutCode(ledger);
  const text = (v: unknown): unknown =>
    typeof v === "string" ? clean(v) : Array.isArray(v) ? v.map(text) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, text(x)])) : v;
  const evidence = out.evidence.map((e) => ({ id: e.id, label: ledger.get(e.id)?.code?.label ?? clean(e.label) }));
  return { ...(text({ ...out, evidence: [] }) as TriageOutput), ...withoutText(out), evidence };
}

/** A triage's memory for a place that may read only some of its repositories: without the results of the others, and without the full reasoning unless it may read them all. */
export function memoryFor(m: TriageMemory, readable: Readable): TriageMemory {
  if (!m.code) return m;
  const evidence = m.evidence.filter((e) => !hidden(e, readable));
  // A label whose entry is gone, hidden or past what a memory keeps, may be code's.
  const have = new Set(evidence.map((e) => e.id));
  const { detail, ...answer } = m.answer ?? {};
  return {
    ...m,
    evidence,
    ...(m.answer && { answer: { ...(answer as TriageOutput), evidence: m.answer.evidence.filter((e) => have.has(e.id)), ...(detail !== undefined && readable(m.code) && { detail }) } }),
  };
}

/** What the session's readers, in whatever thread, get of a run that has read code: what its reply shows, without links and labels of code. A follow-up's answer may rest on code alone. */
export function toldOf(r: RunResult, ledger: Pick<Ledger, "get" | "codeLines">): Pick<RunResult, "answer" | "output"> | undefined {
  if (!r.output) return undefined;
  const { detail: _, ...out } = cleanOutput(r.output as TriageOutput, ledger);
  return { answer: "", output: { ...out, evidence: out.evidence.filter((e) => !hidden(ledger.get(e.id), () => false)) } };
}

/** For agents that subscribe to triage's conclusions: the fields that hold no text. */
export const withoutText = (out: TriageOutput): Partial<TriageOutput> => Object.fromEntries(Object.entries(out).filter(([k]) => CODE_FREE_FIELDS.includes(k as keyof TriageOutput)));
