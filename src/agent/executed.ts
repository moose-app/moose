/** Key of a tool result's `details` with the arguments that ran (MCP tools, after the tool guard's defaults). */
export const EXECUTED_ARGS = "mooseExecutedArgs";
/** Key of a tool result's `details` with what code parsed out of the whole result, before the output was cut. */
export const RESULT_DATA = "mooseResultData";

function detail(result: unknown, key: string): unknown {
  const details = (result as { details?: unknown })?.details;
  return details && typeof details === "object" && key in details ? (details as Record<string, unknown>)[key] : undefined;
}

/** Key of a tool result's `details` with the content code reads, where the model got a preview instead. */
export const CODE_CONTENT = "mooseCodeContent";

/** Key of a tool result's `details` with `moose.*` attributes for its `execute_tool` span (e.g. sandbox queue time). */
export const SPAN_ATTRIBUTES = "mooseSpanAttributes";

/** The arguments a tool ran with when it reports them under {@link EXECUTED_ARGS}; else undefined (the model's ran). */
export const executedArgs = (result: unknown): unknown => detail(result, EXECUTED_ARGS);

/** The data a tool reports under {@link RESULT_DATA} (e.g. the listed dashboards); else undefined. */
export const resultData = (result: unknown): unknown => detail(result, RESULT_DATA);

/** The result as code reads it: what {@link CODE_CONTENT} holds stands for the preview, which is the last item. */
export function codeResult(result: unknown): unknown {
  const kept = detail(result, CODE_CONTENT) as unknown[] | undefined;
  return kept ? { content: [...(result as { content: unknown[] }).content.slice(0, -1), ...kept] } : result;
}

/** The span attributes a tool reports under {@link SPAN_ATTRIBUTES}: only `moose.*` keys with number, string or boolean values. */
export function spanAttributes(result: unknown): Record<string, number | string | boolean> | undefined {
  const raw = detail(result, SPAN_ATTRIBUTES);
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, number | string | boolean> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith("moose.") && (typeof v === "number" || typeof v === "string" || typeof v === "boolean")) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Key of a tool result's `details` with the whole result text, there only for a call marked with {@link markFullResult}. */
export const FULL_RESULT = "mooseFullResult";
const fullResult = new WeakSet<object>();
/** `args`: the object the tool's `execute` gets. */
export const markFullResult = (args: object): void => void fullResult.add(args);
export const wantsFullResult = (args: unknown): boolean => typeof args === "object" && args !== null && fullResult.has(args);

/** Span attribute of a call whose arguments were repaired before validation. */
export const ARGS_REPAIRED = "moose.tool.args_repaired";
// pi gives `prepareArguments` the same object its start event carries, and `execute` only a copy: so not result details.
const repaired = new WeakSet<object>();
/** `args`: the model's own arguments, as `prepareArguments` got them. */
export const markRepaired = (args: object): void => void repaired.add(args);
export const wasRepaired = (args: unknown): boolean => typeof args === "object" && args !== null && repaired.has(args);
