import { isObj } from "../guardrails/tools.js";
import type { ApiDocument, ApiOperation, ApiParam, SchemaAt } from "./document.js";
import { sameName, type ApiRules, type SetField } from "./rules.js";

// One call to an API, built and checked by code (docs/design/024-api-operations.md §5, checks 2 to 4). The model says
// which operation and with what; it never writes a URL. Every check returns all it finds, for the model to correct.

/** One call as the model asked for it. Untrusted. */
export interface CallInput {
  path?: unknown;
  query?: unknown;
  header?: unknown;
  body?: unknown;
}

export interface ApiCall {
  op: ApiOperation;
  /** Path and query, encoded: goes behind the API's base URL. */
  target: string;
  headers: Record<string, string>;
  body?: unknown;
  /** Everything it sets, for the rules and the scope. */
  set: SetField[];
  /** Fields whose content the document does not describe, so nobody checked it. */
  opaque: string[];
}

export type Built = { ok: true; call: ApiCall } | { ok: false; problems: string[] };

type Obj = Record<string, unknown>;
type Scalar = string | number | boolean;
const isScalar = (v: unknown): v is Scalar => typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean";

/** Headers that are never the model's, described or not: they say who asks, or how the request itself is read. */
const OWN_HEADERS = /^(?:authorization|proxy-.*|cookie|host|connection|content-.*|transfer-encoding|te|trailer|upgrade|expect|forwarded|x-forwarded-.*|x-real-ip|x-http-method.*|x-method-override)$/i;
/** Control characters, and those that show nothing or turn the text around: a value with one is not what it looks like. */
export const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800]/u;
/** No name or id is longer, and matching one against the document's paths takes time. */
const MAX_SEGMENT_CHARS = 1000;

const PLACES = ["path", "query", "header"] as const;

/** `ownHeaders`: header names the deployment sets, which the model may not. */
export function buildCall(doc: ApiDocument, rules: ApiRules, op: ApiOperation, input: CallInput, ownHeaders: readonly string[]): Built {
  const problems: string[] = [];
  const given = { path: {} as Obj, query: {} as Obj, header: {} as Obj };
  for (const place of PLACES) {
    const v = input[place];
    if (v === undefined || v === null) continue;
    if (isObj(v)) given[place] = v;
    else problems.push(`${place} must be an object of parameters`);
  }

  const own = new Set(ownHeaders.map((h) => h.toLowerCase()));
  const set: SetField[] = [];
  const values = new Map<ApiParam, Scalar[]>();
  for (const place of PLACES) {
    const params = op.params.filter((p) => p.in === place);
    // Header names have no case; every other name does.
    const paramOf = (name: string) => params.find((p) => p.name === name || (place === "header" && p.name.toLowerCase() === name.toLowerCase()));
    const taken = new Set<ApiParam>();
    for (const [name, value] of Object.entries(given[place])) {
      const p = paramOf(name);
      if (place === "header" && (OWN_HEADERS.test(name) || own.has(name.toLowerCase()))) problems.push(`header ${name} is not yours to set`);
      // Nobody could judge it on a proposal, and nothing checked it.
      else if (!p) problems.push(`the document describes no ${place} parameter "${name}" for ${op.name}`);
      else if (taken.has(p)) problems.push(`header ${name} is given twice`);
      else {
        taken.add(p);
        const got = scalars(doc, p, value, problems);
        if (!got) continue;
        values.set(p, got);
        for (const v of got) set.push({ name: p.name, value: v });
      }
    }
    for (const p of params) if (p.required && !taken.has(p) && !(place === "header" && (OWN_HEADERS.test(p.name) || own.has(p.name.toLowerCase())))) problems.push(`${place} parameter "${p.name}" is missing`);
  }

  const opaque: string[] = [];
  checkBody(doc, op, input.body, problems, opaque);
  if (input.body !== undefined) set.push(...fieldsOf(input.body));
  const target = problems.length ? undefined : targetOf(doc, op, values, problems);
  // Judged even when something else is wrong, so that the model does not come back for it.
  problems.push(...scopeProblems(rules, op, set));
  if (problems.length || target === undefined) return { ok: false, problems };

  const headers: Record<string, string> = {};
  for (const [p, v] of values) if (p.in === "header") headers[p.name] = v.join(",");
  return { ok: true, call: { op, target, headers, ...(input.body !== undefined && { body: input.body }), set, opaque } };
}

/** A parameter's value as the scalars it is written with; undefined when it cannot be, with the problem noted. */
function scalars(doc: ApiDocument, p: ApiParam, value: unknown, problems: string[]): Scalar[] | undefined {
  const where = `${p.in} parameter "${p.name}"`;
  if (p.unsupported) return void problems.push(`${where} cannot be sent: ${p.unsupported}`);
  const list = Array.isArray(value) ? value : [value];
  if ((Array.isArray(value) && p.in === "path") || !list.length || !list.every(isScalar)) return void problems.push(`${where} must be ${p.in === "path" ? "one value" : "a value or a list of values"}`);
  if (p.schema && !doc.checkable(p.schema, value)) return void problems.push(`${where} has too many parts to be checked`);
  const why = p.schema ? doc.problems(p.schema, value, true) : [];
  if (why.length) return void problems.push(...why.map((w) => `${where}: ${w}`));
  for (const v of list) {
    const text = String(v);
    if (HIDDEN.test(text)) return void problems.push(`${where} has a hidden or control character`);
    if (p.in === "path" && text.length > MAX_SEGMENT_CHARS) return void problems.push(`${where} is over ${MAX_SEGMENT_CHARS} characters`);
    if (p.in !== "query" && text !== text.trim()) return void problems.push(`${where} starts or ends with a space`);
    // With one of these it would not be one segment: `../branches/north` turns "remove a member" into "delete a branch".
    if (p.in === "path" && (text === "" || text === "." || text === ".." || /[/\\%]/.test(text))) return void problems.push(`${where} may not be empty, "." or "..", or contain "/", "\\" or "%"`);
    // Two values out of one.
    if (Array.isArray(value) && (p.in === "header" || !p.explode) && text.includes(",")) return void problems.push(`${where}: a value in a list may not contain a comma`);
  }
  return list;
}

/** The encoded path and query. The path has to lead to this very operation. */
function targetOf(doc: ApiDocument, op: ApiOperation, values: ReadonlyMap<ApiParam, Scalar[]>, problems: string[]): string | undefined {
  const inPath = new Map([...values].filter(([p]) => p.in === "path").map(([p, v]) => [p.name, String(v[0])]));
  const fill = (encode: (s: string) => string) =>
    op.path.replace(/\{([^{}]*)\}/g, (all, name: string) => {
      const v = inPath.get(name);
      if (v === undefined) problems.push(`the document describes no path parameter for ${all}`);
      return v === undefined ? all : encode(v);
    });
  // As the server reads it, decoded.
  const reached = doc.templatesFor(fill((s) => s).split("/").slice(1));
  if (problems.length) return undefined;
  if (!reached.includes(op.path)) {
    problems.push(`with these path values the request would reach ${reached[0] ?? "no operation of the document"}, not ${op.path}`);
    return undefined;
  }
  const query = new URLSearchParams();
  for (const [p, v] of values) {
    if (p.in !== "query") continue;
    if (p.explode) for (const x of v) query.append(p.name, String(x));
    else query.append(p.name, v.join(","));
  }
  const q = query.toString();
  return `${fill(encodeURIComponent)}${q && `?${q}`}`;
}

function checkBody(doc: ApiDocument, op: ApiOperation, body: unknown, problems: string[], opaque: string[]): void {
  if (body === undefined) {
    if (op.body?.required) problems.push("the body is missing");
    return;
  }
  if (!op.body) return void problems.push(`${op.name} takes no body`);
  if (!op.body.json) return void problems.push(`${op.name} takes no JSON body, and nothing else can be sent`);
  if (!op.body.schema) return void opaque.push("the body");
  if (!doc.checkable(op.body.schema, body)) return void problems.push("the body has too many parts, or is nested too deep, to be checked");
  problems.push(...doc.problems(op.body.schema, body).map((w) => `body${w}`));
  undescribed(doc, op.body.schema, body, "", problems, opaque);
}

/**
 * Fields the document does not describe. JSON Schema lets them pass, and a server may still act on one, so they are
 * refused like an undescribed parameter; where the document allows any content by name, that is noted instead.
 */
function undescribed(doc: ApiDocument, schema: SchemaAt, value: unknown, at: string, problems: string[], opaque: string[]): void {
  const parts = doc.parts(schema);
  if (Array.isArray(value)) {
    const items = parts.flatMap((p) => (isObj(p.node.items) ? [{ pointer: `${p.pointer}/items`, node: p.node.items }] : []));
    if (!items.length) return void opaque.push(at || "the body");
    for (const [i, v] of value.entries()) eachOf(doc, items, v, `${at}/${i}`, problems, opaque);
    return;
  }
  if (!isObj(value)) return;
  const props = doc.properties(schema);
  const maps = parts.flatMap((p) => (isObj(p.node.additionalProperties) && Object.keys(p.node.additionalProperties).length ? [{ pointer: `${p.pointer}/additionalProperties`, node: p.node.additionalProperties }] : []));
  const open = !props.size || parts.some((p) => p.node.additionalProperties === true || isObj(p.node.patternProperties) || (isObj(p.node.additionalProperties) && !Object.keys(p.node.additionalProperties).length));
  if (!props.size && !maps.length) {
    if (Object.keys(value).length) opaque.push(at || "the body");
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    const known = props.get(k) ?? (maps.length ? maps : undefined);
    if (known) eachOf(doc, known, v, `${at}/${k}`, problems, opaque);
    else if (open) opaque.push(`${at}/${k}`);
    else problems.push(`body${at}: the document describes no field "${k}"`);
  }
}

/** Judged by all schemas a value has (one per part of a composed one): a field any of them describes is described. */
function eachOf(doc: ApiDocument, schemas: readonly SchemaAt[], value: unknown, at: string, problems: string[], opaque: string[]): void {
  let best: { problems: string[]; opaque: string[] } | undefined;
  for (const s of schemas) {
    const found = { problems: [] as string[], opaque: [] as string[] };
    undescribed(doc, s, value, at, found.problems, found.opaque);
    if (!best || found.problems.length < best.problems.length) best = found;
  }
  problems.push(...(best?.problems ?? []));
  opaque.push(...(best?.opaque ?? []));
}

/** Every field of a body, at any depth, with its value. */
function fieldsOf(body: unknown): SetField[] {
  if (Array.isArray(body)) return body.flatMap(fieldsOf);
  if (!isObj(body)) return [];
  return Object.entries(body).flatMap(([name, value]) => [{ name, value }, ...fieldsOf(value)]);
}

/** A call names each scope parameter, with allowed values, and the same one everywhere: a card shows one of them. */
function scopeProblems(rules: ApiRules, op: ApiOperation, set: readonly SetField[]): string[] {
  const out: string[] = [];
  for (const [name, allowed] of Object.entries(rules.scope)) {
    if (!op.params.some((p) => sameName(p.name, name))) {
      out.push(`${op.name} has no parameter "${name}", which every call here must name`);
      continue;
    }
    const values = set.filter((f) => sameName(f.name, name)).flatMap((f) => (Array.isArray(f.value) ? f.value : [f.value]));
    const bad = values.find((v) => !isScalar(v) || !allowed.includes(String(v)));
    if (!values.length) out.push(`"${name}" must be given: one of ${allowed.join(", ")}`);
    else if (bad !== undefined) out.push(`"${name}" must be one of ${allowed.join(", ")}`);
    else if (new Set(values.map(String)).size > 1) out.push(`"${name}" has two different values`);
  }
  return out;
}

/** Every text in a value, names of fields included. */
export function textsOf(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap(textsOf);
  if (isObj(v)) return Object.entries(v).flatMap(([k, x]) => [k, ...textsOf(x)]);
  return isScalar(v) ? [String(v)] : [];
}
