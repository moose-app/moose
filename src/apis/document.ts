import type { ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parse as parseYaml } from "yaml";
import { isObj } from "../guardrails/tools.js";

// An OpenAPI 3 document as the catalog of an API's operations (docs/design/024-api-operations.md A1). Everything in it
// is data from another service: what it says about an operation is believed, code never follows it anywhere else.

type Obj = Record<string, unknown>;

/** A schema of the document, kept with where it is: validation refers to it there, so its own references resolve. */
export interface SchemaAt {
  pointer: string;
  node: Obj;
}

export type ParamPlace = "path" | "query" | "header" | "cookie";

export interface ApiParam {
  name: string;
  in: ParamPlace;
  required: boolean;
  description?: string;
  schema?: SchemaAt;
  /** How an array is written in the query: one pair per value (the default), or one pair with commas. */
  explode: boolean;
  /** Why code cannot write it as the document wants. */
  unsupported?: string;
}

export interface ApiOperation {
  /** Its `operationId`, or its method and path (`GET /v1/books/{id}`) when it has none of its own. */
  name: string;
  method: string;
  path: string;
  tags: string[];
  summary?: string;
  description?: string;
  read: boolean;
  params: ApiParam[];
  /** `schema` is missing when the document does not describe the JSON body; `json` false: it takes no JSON at all. */
  body?: { required: boolean; json: boolean; schema?: SchemaAt };
  /** The JSON of its 2xx answers, as far as described. */
  responses: SchemaAt[];
  /** Some 2xx answer is not described (or none is listed). */
  undescribedResponse: boolean;
}

export class DocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocumentError";
  }
}

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
const DOC_ID = "https://openapi.invalid/document";
/** References followed from one place: a longer chain is a loop. */
const MAX_REFS = 20;
/** Schemas one value may be compared with: with one that contains itself, each level can multiply them. */
const MAX_TRIES = 50_000;
const MAX_DEPTH = 500;
/** Keywords that apply more schemas to the same value. */
const SAME_VALUE = ["allOf", "oneOf", "anyOf", "not", "if", "then", "else"] as const;

const escapePointer = (s: string) => s.replace(/~/g, "~0").replace(/\//g, "~1");
const unescapePointer = (s: string) => s.replace(/~1/g, "/").replace(/~0/g, "~");
export const pointerTo = (...parts: string[]) => parts.map((p) => `/${escapePointer(p)}`).join("");

/** The value at a JSON pointer; undefined when there is none. Own properties only. */
export function atPointer(root: unknown, pointer: string): unknown {
  let v: unknown = root;
  for (const part of pointer.split("/").slice(1).map(unescapePointer)) {
    if (Array.isArray(v)) v = /^\d+$/.test(part) ? v[Number(part)] : undefined;
    else if (isObj(v)) v = Object.hasOwn(v, part) ? v[part] : undefined;
    else return undefined;
  }
  return v;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

const UNCHECKED = new Set("pattern patternProperties dependencies dependentSchemas $dynamicRef $recursiveRef contains propertyNames unevaluatedItems unevaluatedProperties".split(" "));

/** Maps whose keys are names somebody chose, so that a property or parameter called `example` is not taken for the keyword. */
const NAME_MAPS = new Set(
  "properties patternProperties $defs definitions schemas dependentSchemas paths parameters responses requestBodies headers content pathItems callbacks links securitySchemes".split(" "),
);

/**
 * The document as JSON Schema 2020-12 reads it: OpenAPI 3.0's `nullable` and boolean `exclusiveMinimum` / `Maximum`
 * said its way, and without what is no schema and could confuse a validator (examples, extensions, `$id`s). What is
 * rare and could take a check any time is left to the API: somebody else's regular expressions, and the keywords that
 * `tries` does not count.
 */
function asJsonSchema(v: unknown, names = false): unknown {
  if (Array.isArray(v)) return v.map((x) => asJsonSchema(x));
  if (!isObj(v)) return v;
  if (names) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, asJsonSchema(x)]));
  const out: Obj = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === "example" || k === "examples" || k === "$id" || k === "id" || k === "$schema" || k === "$anchor" || k === "nullable" || k.startsWith("x-")) continue;
    if (UNCHECKED.has(k) || (k === "additionalProperties" && x === false && isObj(v.patternProperties))) continue;
    if (k === "default" || k === "enum" || k === "const") out[k] = x;
    else out[k] = asJsonSchema(x, NAME_MAPS.has(k));
  }
  for (const [flag, limit] of [["exclusiveMinimum", "minimum"], ["exclusiveMaximum", "maximum"]] as const) {
    if (typeof out[flag] !== "boolean") continue;
    if (out[flag] && typeof out[limit] === "number") {
      out[flag] = out[limit];
      delete out[limit];
    } else delete out[flag];
  }
  // Only requests are checked, and in one a field that is only ever returned is not required.
  if (Array.isArray(out.required) && isObj(v.properties)) {
    const props = v.properties;
    out.required = out.required.filter((n) => typeof n !== "string" || !Object.hasOwn(props, n) || !isObj(props[n]) || props[n].readOnly !== true);
  }
  if (v.nullable !== true) return out;
  if (out.type === undefined && isObj(out.properties)) out.type = "object";
  if (typeof out.type === "string") {
    out.type = [out.type, "null"];
    if (Array.isArray(out.enum) && !out.enum.includes(null)) out.enum = [...out.enum, null];
    return out;
  }
  return { anyOf: [out, { type: "null" }] };
}

/** One segment of a path template: a fixed text, one parameter, or a mix (`{id}:cancel`). */
interface Segment {
  text: string;
  /** 2: fixed text; 1: a parameter with fixed text around it; 0: a parameter alone. */
  rank: 0 | 1 | 2;
  matches(value: string): boolean;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function segmentOf(text: string): Segment {
  const parts = text.split(/\{[^{}]*\}/);
  // Case is ignored: a server that does the same would take `BULK` for its fixed `bulk`.
  if (parts.length === 1) return { text, rank: 2, matches: (v) => v.toLowerCase() === text.toLowerCase() };
  if (parts.every((p) => p === "")) return { text, rank: 0, matches: (v) => v !== "" };
  const re = new RegExp(`^${parts.map(escapeRe).join(".+?")}$`, "is");
  return { text, rank: 1, matches: (v) => re.test(v) };
}

interface Template {
  path: string;
  segments: Segment[];
}

export class ApiDocument {
  readonly title: string | undefined;
  readonly operations: readonly ApiOperation[];
  private readonly byName = new Map<string, ApiOperation>();
  private readonly templates: Template[] = [];
  private readonly schemaDoc: Obj;
  private readonly validators = new Map<string, ValidateFunction>();
  private strict: Ajv2020 | undefined;
  private coercing: Ajv2020 | undefined;

  private constructor(
    private readonly root: Obj,
    private readonly readHint: string | undefined,
  ) {
    this.title = isObj(root.info) ? str(root.info.title) : undefined;
    this.schemaDoc = { ...(asJsonSchema(root) as Obj), $id: DOC_ID };
    const paths = isObj(root.paths) ? root.paths : {};
    const found: { op: Omit<ApiOperation, "name">; id: string | undefined }[] = [];
    for (const [path, raw] of Object.entries(paths)) {
      if (!path.startsWith("/")) continue;
      const item = this.follow(raw, pointerTo("paths", path));
      if (!item) continue;
      const methods = METHODS.filter((m) => isObj(item.node[m]));
      if (!methods.length) continue;
      this.templates.push({ path, segments: path.split("/").slice(1).map(segmentOf) });
      for (const m of methods) {
        const node = item.node[m] as Obj;
        found.push({ op: this.operation(m, path, node, `${item.pointer}/${m}`, item), id: str(node.operationId) });
      }
    }
    const uses = new Map<string, number>();
    for (const { id } of found) if (id !== undefined) uses.set(id, (uses.get(id) ?? 0) + 1);
    this.operations = found.map(({ op, id }) => ({ ...op, name: id !== undefined && uses.get(id) === 1 ? id : `${op.method} ${op.path}` }));
    // First the names, so that no other operation's method and path can take one.
    for (const op of this.operations) this.byName.set(op.name, op);
    for (const op of this.operations) if (!this.byName.has(`${op.method} ${op.path}`)) this.byName.set(`${op.method} ${op.path}`, op);
  }

  /** Throws a DocumentError when it is no OpenAPI 3 document. */
  static parse(text: string, o: { readHint?: string | undefined } = {}): ApiDocument {
    let root: unknown;
    try {
      root = /^\s*\{/.test(text) ? JSON.parse(text) : parseYaml(text, { maxAliasCount: 100 });
    } catch (err) {
      throw new DocumentError(`neither JSON nor YAML: ${(err as Error).message.split("\n")[0]}`);
    }
    if (!isObj(root) || typeof root.openapi !== "string" || !root.openapi.startsWith("3.")) throw new DocumentError("not an OpenAPI 3 document (no `openapi: 3.x`)");
    const doc = new ApiDocument(root, o.readHint);
    if (!doc.operations.length) throw new DocumentError("the document lists no operations");
    return doc;
  }

  /** By its name, or by method and path. */
  get(name: string): ApiOperation | undefined {
    return this.byName.get(name.trim());
  }

  /**
   * The path templates a request for these path segments (decoded) could reach on the server, best match first, fixed
   * text before parameters as OpenAPI says. Of every method: a server may take a fixed path for any of them. More than
   * one only when they cannot be told apart.
   */
  templatesFor(segments: readonly string[]): string[] {
    const ranked = this.templates
      .filter((t) => t.segments.length === segments.length && t.segments.every((s, i) => s.matches(segments[i]!)))
      .map((t) => ({ path: t.path, rank: t.segments.map((s) => s.rank).join("") }))
      .sort((a, b) => (a.rank < b.rank ? 1 : a.rank > b.rank ? -1 : 0));
    return ranked.filter((t) => t.rank === ranked[0]!.rank).map((t) => t.path);
  }

  /** What a schema stands for, its references followed; undefined for one outside the document or a loop. */
  resolve(schema: SchemaAt): SchemaAt | undefined {
    return this.follow(schema.node, schema.pointer);
  }

  /** The parts of a composed schema (`allOf`, `oneOf`, `anyOf`), itself included, each resolved once. */
  parts(schema: SchemaAt, seen = new Set<string>()): SchemaAt[] {
    const s = this.resolve(schema);
    if (!s || seen.has(s.pointer)) return [];
    seen.add(s.pointer);
    const out = [s];
    for (const k of ["allOf", "oneOf", "anyOf"] as const) {
      const list = s.node[k];
      if (!Array.isArray(list)) continue;
      list.forEach((x, i) => {
        if (isObj(x)) out.push(...this.parts({ pointer: `${s.pointer}/${k}/${i}`, node: x }, seen));
      });
    }
    return out;
  }

  /** The named properties of an object schema, over all its parts. */
  properties(schema: SchemaAt): Map<string, SchemaAt[]> {
    const out = new Map<string, SchemaAt[]>();
    for (const part of this.parts(schema)) {
      if (!isObj(part.node.properties)) continue;
      for (const [name, x] of Object.entries(part.node.properties)) {
        out.set(name, [...(out.get(name) ?? []), { pointer: `${part.pointer}/properties/${escapePointer(name)}`, node: isObj(x) ? x : {} }]);
      }
    }
    return out;
  }

  /** Whether a check of `value` ends soon: the validator has no limit of its own, and holds the whole process. */
  checkable(schema: SchemaAt, value: unknown): boolean {
    const left = { tries: MAX_TRIES };
    this.tries(schema.node, value, left, 0);
    return left.tries > 0;
  }

  /** Counts as the validator works: a schema again each time a value meets it, however many lead there. */
  private tries(node: unknown, value: unknown, left: { tries: number }, depth: number): void {
    if (!isObj(node)) return;
    if (depth > MAX_DEPTH) left.tries = 0;
    if (left.tries-- <= 0) return;
    const next = (n: unknown, v: unknown) => this.tries(n, v, left, depth + 1);
    if (typeof node.$ref === "string") next(this.target(node.$ref), value);
    for (const k of SAME_VALUE) for (const n of Array.isArray(node[k]) ? node[k] : [node[k]]) next(n, value);
    if (Array.isArray(value)) {
      const first = Array.isArray(node.prefixItems) ? node.prefixItems : [];
      value.forEach((v, i) => next(first[i] ?? node.items, v));
    } else if (isObj(value)) {
      const props = isObj(node.properties) ? node.properties : {};
      for (const [k, v] of Object.entries(value)) next(Object.hasOwn(props, k) ? props[k] : node.additionalProperties, v);
    }
  }

  /** What a reference inside the document points to. */
  private target(ref: string): unknown {
    if (!ref.startsWith("#/")) return undefined;
    try {
      return atPointer(this.root, decodeURIComponent(ref.slice(1)));
    } catch {
      return undefined;
    }
  }

  /**
   * What is wrong with `value` by the schema, one line each; empty when it is valid. `coerce` reads text as the number
   * or boolean the schema asks for, for what goes into a URL or a header anyway. Only for a `checkable` value.
   */
  problems(schema: SchemaAt, value: unknown, coerce = false): string[] {
    let v: ValidateFunction;
    try {
      v = this.validator(schema.pointer, coerce);
    } catch (err) {
      return [`the document's schema cannot be checked: ${(err as Error).message.slice(0, 200)}`];
    }
    // Coercion changes its input, so it gets a copy.
    if (v(coerce ? structuredClone(value) : value)) return [];
    return (v.errors ?? []).slice(0, 10).map((e) => `${e.instancePath || "(value)"} ${e.message ?? e.keyword}${e.keyword === "enum" ? `: ${JSON.stringify((e.params as { allowedValues?: unknown }).allowedValues).slice(0, 300)}` : ""}`);
  }

  private validator(pointer: string, coerce: boolean): ValidateFunction {
    const key = `${coerce ? "c" : "s"}${pointer}`;
    const hit = this.validators.get(key);
    if (hit) return hit;
    const make = () => new Ajv2020({ strict: false, allErrors: true, validateFormats: false, logger: false, coerceTypes: coerce }).addSchema(this.schemaDoc);
    const ajv = coerce ? (this.coercing ??= make()) : (this.strict ??= make());
    const v = ajv.compile({ $ref: `${DOC_ID}#${encodeURI(pointer).replace(/#/g, "%23")}` });
    this.validators.set(key, v);
    return v;
  }

  private follow(raw: unknown, pointer: string): SchemaAt | undefined {
    let v = raw;
    let at = pointer;
    for (let i = 0; i < MAX_REFS; i++) {
      if (!isObj(v)) return undefined;
      const ref = v.$ref;
      if (typeof ref !== "string") return { pointer: at, node: v };
      if (!ref.startsWith("#/")) return undefined;
      try {
        at = decodeURIComponent(ref.slice(1));
      } catch {
        return undefined;
      }
      v = atPointer(this.root, at);
    }
    return undefined;
  }

  private operation(method: (typeof METHODS)[number], path: string, node: Obj, pointer: string, item: SchemaAt): Omit<ApiOperation, "name"> {
    const params = new Map<string, ApiParam>();
    // The operation's own parameters replace the path's of the same name and place.
    for (const [list, at] of [[item.node.parameters, `${item.pointer}/parameters`], [node.parameters, `${pointer}/parameters`]] as const) {
      if (!Array.isArray(list)) continue;
      list.forEach((raw, i) => {
        const p = this.param(raw, `${at}/${i}`);
        if (p) params.set(`${p.in} ${p.name}`, p);
      });
    }
    const body = this.follow(node.requestBody, `${pointer}/requestBody`);
    const responses = this.responses(node, pointer);
    return {
      method: method.toUpperCase(),
      path,
      tags: Array.isArray(node.tags) ? node.tags.filter((t): t is string => typeof t === "string") : [],
      ...(str(node.summary) && { summary: str(node.summary)! }),
      ...(str(node.description) && { description: str(node.description)! }),
      read: method === "get" || (this.readHint !== undefined && atPointer(node, this.readHint) === true),
      params: [...params.values()],
      ...(body && { body: { required: body.node.required === true, ...this.json(body) } }),
      ...responses,
    };
  }

  private param(raw: unknown, pointer: string): ApiParam | undefined {
    const p = this.follow(raw, pointer);
    const name = p && str(p.node.name);
    const place = p?.node.in;
    if (!p || !name || (place !== "path" && place !== "query" && place !== "header" && place !== "cookie")) return undefined;
    const style = str(p.node.style);
    const plain = style === undefined || style === (place === "query" || place === "cookie" ? "form" : "simple");
    return {
      name,
      in: place,
      required: place === "path" || p.node.required === true,
      ...(str(p.node.description) && { description: str(p.node.description)! }),
      ...(isObj(p.node.schema) && { schema: { pointer: `${p.pointer}/schema`, node: p.node.schema } }),
      explode: typeof p.node.explode === "boolean" ? p.node.explode : place === "query",
      ...(place === "cookie" ? { unsupported: "cookies are not sent" } : p.node.content !== undefined ? { unsupported: "it is itself a document" } : !plain ? { unsupported: `style ${style} is not supported` } : {}),
    };
  }

  /** The JSON content of a request body or response. */
  private json(at: SchemaAt): { json: boolean; schema?: SchemaAt } {
    if (!isObj(at.node.content)) return { json: false };
    const type = Object.keys(at.node.content).find((t) => /^application\/(?:[\w.+-]+\+)?json\b/i.test(t) || t === "*/*");
    if (type === undefined) return { json: false };
    const media = at.node.content[type];
    const schema = isObj(media) ? media.schema : undefined;
    // `{}` says nothing.
    if (!isObj(schema) || !Object.keys(schema).length) return { json: true };
    return { json: true, schema: { pointer: `${at.pointer}/content/${escapePointer(type)}/schema`, node: schema } };
  }

  private responses(node: Obj, pointer: string): Pick<ApiOperation, "responses" | "undescribedResponse"> {
    const all = isObj(node.responses) ? node.responses : {};
    const ok = Object.keys(all).filter((code) => /^2/.test(code));
    // Without a 2xx, `default` is what a success looks like.
    const codes = ok.length ? ok : Object.keys(all).filter((code) => code === "default");
    const schemas: SchemaAt[] = [];
    let undescribed = codes.length === 0;
    for (const code of codes) {
      const r = this.follow(all[code], `${pointer}/responses/${escapePointer(code)}`);
      // An answer the document gives no content has none.
      if (r && r.node.content === undefined && /^20[45]$/.test(code)) continue;
      const { schema } = r ? this.json(r) : { schema: undefined };
      if (schema && this.resolve(schema)) schemas.push(schema);
      else undescribed = true;
    }
    return { responses: schemas, undescribedResponse: undescribed };
  }
}
