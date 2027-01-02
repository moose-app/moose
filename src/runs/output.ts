import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { markRepaired } from "../agent/executed.js";
import { repeatable } from "../agent/parts.js";
import { isObj } from "../guardrails/tools.js";

/** The tool a run with an `outputSchema` delivers its result through (S-D11). */
export const SUBMIT_TOOL = "submit_output";
/** Invalid submit_output calls a run may make: the first gets the errors back to fix them, the second fails the run. */
export const MAX_INVALID_SUBMITS = 2;

// ajv-formats is CommonJS with a default export; under NodeNext its default import is the module object.
const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (ajv: Ajv2020) => Ajv2020;

const compiled = new WeakMap<object, ValidateFunction>();

/**
 * A validator for an output schema; throws with why the schema is unusable. Always draft 2020-12, whatever `$schema`
 * says: pi checks the tool's arguments first and reads every schema as 2020-12, so a second check under another draft
 * could read the same schema differently (`items` arrays, `unevaluatedProperties`). Each schema gets an Ajv instance
 * of its own: a shared one keeps every compiled schema for the life of the process and refuses a second schema with
 * the same `$id`, and every request brings a new schema object. Cached per schema object (the runner reuses
 * runJob's). strict: false so schemas written for other validators (unknown keywords, `$comment`) still work.
 */
export function outputValidator(schema: Record<string, unknown>): ValidateFunction {
  // Tool parameters are an object on every model API.
  if (schema.type !== "object") throw new Error('the output schema must have type "object"');
  return schemaValidator(schema);
}

/** A validator for any JSON Schema, read as draft 2020-12 like output schemas (a routine type's params); throws when unusable. */
export function schemaValidator(schema: Record<string, unknown>): ValidateFunction {
  const hit = compiled.get(schema);
  if (hit) return hit;
  const { $schema: _draft, ...body } = schema;
  const v = addFormats(new Ajv2020({ strict: false, allErrors: true })).compile(body);
  compiled.set(schema, v);
  return v;
}

/** ajv's errors, one per line (at most 20), for configuration errors and the model alike. */
export function schemaErrors(v: ValidateFunction): string {
  return describe(v);
}

const MAX_ERRORS = 20;

/** ajv's errors as the model reads them: one line per problem, at the path it is at. */
function describe(v: ValidateFunction): string {
  const errs = v.errors ?? [];
  const lines = errs.slice(0, MAX_ERRORS).map((e) => `- ${e.instancePath || "(root)"}: ${e.message ?? e.keyword}${e.params && Object.keys(e.params).length ? ` ${JSON.stringify(e.params)}` : ""}`);
  if (errs.length > MAX_ERRORS) lines.push(`- ... ${errs.length - MAX_ERRORS} more`);
  return lines.join("\n");
}

/**
 * On an output schema: move leaked fields back even from valid arguments, whatever tag or line break ends the field they
 * are in, and refuse a leak that cannot be moved. For schemas whose optional fields must not get lost. A symbol, so it
 * never goes to the model API.
 */
export const REPAIR_VALID = Symbol("repairValid");

// Tool-call markup a model leaks into a string: `text</a>\n<parameter name="b">value of b`.
const LEAKED_FIELD = /<parameter name="([^"<>]*)">/;
const CLOSING_TAG = /^<\/([\w:-]+)>$/;

/**
 * `text` without the closing tags it ends with, and their names, the last one first. Stops at `field`'s own: tags
 * before it belong to the text. A loop: one regex backtracks.
 */
function splitClosingTags(text: string, field: string): { body: string; tags: string[] } {
  let body = text.trimEnd();
  const tags: string[] = [];
  for (;;) {
    const at = body.lastIndexOf("</");
    const tag = at < 0 ? null : CLOSING_TAG.exec(body.slice(at));
    if (!tag) return { body, tags };
    tags.push(tag[1]!);
    body = body.slice(0, at).trimEnd();
    if (tag[1] === field) return { body, tags };
  }
}

/** Whether `text`, right before a `<parameter>` tag, ends like a finished field; quoted markup sits mid-line. */
const endsField = (text: string, field: string) => splitClosingTags(text, field).tags.length > 0 || text.slice(text.trimEnd().length).includes("\n");

/** The first of the schema's fields leaked into a string field of `args`. */
function leakedField(properties: Record<string, unknown>, args: unknown): string | undefined {
  if (!isObj(args)) return undefined;
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string") continue;
    const parts = value.split(LEAKED_FIELD);
    for (let i = 1; i < parts.length; i += 2) if (Object.hasOwn(properties, parts[i]!) && endsField(parts[i - 1]!, key)) return parts[i];
  }
  return undefined;
}

const isText = (p: unknown) => !isObj(p) || p.type === "string" || (Array.isArray(p.enum) && p.enum.every((v) => typeof v === "string"));

/** `args` with the fields leaked into string fields moved back, if the result then validates; else `args` itself. */
function moveLeakedFields(validate: ValidateFunction, properties: Record<string, unknown>, args: unknown, repairValid: boolean): unknown {
  if (!isObj(args)) return args;
  const valid = validate(args);
  const out = { ...args };
  // A model may leak a field and also send it empty.
  const taken = (name: string) => Object.hasOwn(out, name) && !(repairValid && typeof out[name] === "string" && !out[name].trim());
  let moved = false;
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string" || !value.includes('<parameter name="')) continue;
    // [own value, name, value, name, value, ...]
    const parts = value.split(LEAKED_FIELD);
    if (parts.length === 1) continue;
    for (let i = 0; i < parts.length; i += 2) {
      const name = i === 0 ? key : parts[i - 1]!;
      if (i > 0 && (!Object.hasOwn(properties, name) || taken(name))) return args;
      const { body, tags } = splitClosingTags(parts[i]!, name);
      // Valid arguments may only quote the markup: a real leak then closes the field it is in.
      if (valid && i < parts.length - 1 && !(repairValid ? endsField(parts[i]!, name) : tags[0] === name)) return args;
      try {
        out[name] = isText(properties[name]) ? body : JSON.parse(body);
      } catch {
        return args;
      }
      if (i > 0) moved = true;
    }
  }
  return moved && validate(out) ? out : args;
}

/**
 * `submit_output`: its parameters are the output schema, and a call is the run's result once it validates. An
 * invalid call is a tool error with ajv's errors, so the model can fix it. `onValid` gets the arguments.
 */
export function submitOutputTool(schema: Record<string, unknown>, onValid: (output: unknown) => void): AgentTool<any> {
  const validate = outputValidator(schema);
  const { $schema: _ignored, ...parameters } = schema;
  return repeatable({
    name: SUBMIT_TOOL,
    label: "Submit output",
    description:
      "Deliver the result of this run. The arguments are the result and must match the schema exactly. Call it once, when the work is done; if it returns errors, fix them and call it again.",
    parameters,
    prepareArguments: (args: unknown) => {
      const fixed = moveLeakedFields(validate, isObj(schema.properties) ? schema.properties : {}, args, REPAIR_VALID in schema);
      if (fixed !== args) markRepaired(args as object);
      return fixed as never;
    },
    executionMode: "sequential",
    execute: async (_id, params) => {
      if (!validate(params)) {
        return { content: [{ type: "text", text: `The output does not match the schema:\n${describe(validate)}\nFix it and call ${SUBMIT_TOOL} again.` }], details: undefined, isError: true };
      }
      const leaked = REPAIR_VALID in schema ? leakedField(isObj(schema.properties) ? schema.properties : {}, params) : undefined;
      if (leaked) {
        return {
          content: [{ type: "text", text: `A text field contains tool-call markup for "${leaked}". Pass "${leaked}" as its own argument, without the markup, and call ${SUBMIT_TOOL} again.` }],
          details: undefined,
          isError: true,
        };
      }
      onValid(params);
      return { content: [{ type: "text", text: "Output accepted." }], details: undefined, terminate: true };
    },
  });
}
