import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Logger } from "pino";
import { boundedOutput, isObj } from "../guardrails/tools.js";
import { redact } from "../integrations/redact.js";
import { credentialIn, stripCredentials } from "./credentials.js";
import { atPointer, type ApiDocument, type ApiOperation, type SchemaAt } from "./document.js";
import { code, lines, nameShown, stateLines, tooLong, visible, type Proposal, type ProposedStep, type Warning } from "./proposal.js";
import { buildCall, textsOf, type ApiCall, type CallInput } from "./request.js";
import type { ApiStore, LoadedApi } from "./store.js";

// The agent tools over the configured APIs (docs/design/024-api-operations.md §4 and §5): find an operation, run a
// read, propose a change. They check everything themselves, on every call: the shared tool guard knows nothing of them.

export const API_SEARCH = "api_search";
export const API_READ = "api_read";
export const API_PROPOSE = "propose_api_change";

const MAX_FOUND = 12;
const MAX_STEPS = 5;
const MAX_NOTE_CHARS = 1500;
const MAX_ARG_CHARS = 32_000;
const SCHEMA_CHARS = 6000;
/** Between a step's values when they are searched together: in no value, and nothing that is ignored. */
const VALUE_END = "\n\u0001\n";

export interface ApiRunOptions {
  /** The route's APIs: the only ones the run may use. */
  apis: readonly string[];
  /** Absent: the run may only read. */
  propose?: {
    /** Whether the person who would get a key passed the identity checks. */
    recipientVerified: boolean;
  };
  /** False: the thread's audience may not see what the API holds (docs/design/024-api-operations.md §3). */
  quoteToolText: boolean;
  /** A text as the thread may see it: without what it copies from this run's tool results, where that is not allowed. */
  shareable: (text: string) => string;
  /** One tool output. */
  maxChars: number;
  log: Pick<Logger, "info" | "warn">;
}

export interface ApiRun {
  tools: AgentTool<any>[];
  /** The change the run proposed, checked: its last call, when that one passed. */
  proposal(): Proposal | undefined;
  /** What the APIs answered, as the run saw it. */
  answers: readonly string[];
}

type Obj = Record<string, unknown>;

interface ToolReply {
  content: { type: "text"; text: string }[];
  details: undefined;
  isError?: true;
}
const reply = (text: string, isError = false): ToolReply => ({ content: [{ type: "text", text }], details: undefined, ...(isError && { isError }) });

/** What came from an API or its document is data; it cannot close the tag around it. */
const fence = (api: string, body: string) => `<api_data api="${api}" untrusted="true">${body.replace(/<(\/?\s*api_data)/gi, "&lt;$1")}</api_data>`;

export function apiRun(store: Pick<ApiStore, "get">, o: ApiRunOptions): ApiRun {
  let proposed: Proposal | undefined;
  const answers: string[] = [];

  const pick = (args: Obj): LoadedApi | string => {
    const name = args.api;
    if (typeof name !== "string" || !o.apis.includes(name)) return `api must be one of ${o.apis.join(", ")}`;
    const api = store.get(name);
    if ("down" in api) return `unavailable: "${name}" cannot be used now, ${api.down}. This is missing data: say in the answer that it could not be checked.`;
    return api;
  };

  /** `alone`: runs first, on every call, and the tool never runs beside another. */
  const tool = (name: string, label: string, description: string, required: string[], properties: Obj, run: (api: LoadedApi, args: Obj, signal?: AbortSignal) => Promise<ToolReply>, alone?: () => void): AgentTool<any> => ({
    name,
    label,
    description,
    parameters: { type: "object", additionalProperties: false, required: ["api", ...required], properties: { api: { type: "string", description: `One of: ${o.apis.join(", ")}.` }, ...properties } },
    ...(alone && { executionMode: "sequential" as const }),
    execute: async (_id, raw: unknown, signal?: AbortSignal) => {
      alone?.();
      const args = isObj(raw) ? raw : {};
      if (JSON.stringify(args).length > MAX_ARG_CHARS) return reply(`Not allowed: the arguments are over ${MAX_ARG_CHARS} characters`, true);
      const api = pick(args);
      return typeof api === "string" ? reply(api, true) : run(api, args, signal);
    },
  });

  const values = (what: string) => ({ type: "object", description: `${what} parameters by name, unencoded.` });
  const search = tool(
    API_SEARCH,
    "Search an API's operations",
    "Finds operations of a service's API by words of their name, path, tag or summary. With the exact name of one operation it returns its parameters and body. Always look an operation up before you call or propose it.",
    ["query"],
    { query: { type: "string", description: "Words, or one operation's exact name." } },
    async (api, args) => {
      if (typeof args.query !== "string" || !args.query.trim()) return reply("query is required", true);
      return reply(boundedOutput(searchText(api, args.query), o.maxChars, "Search for one operation by its exact name."));
    },
  );
  const read = tool(
    API_READ,
    "Read from an API",
    "Runs one read operation of a service's API and returns its JSON. Credentials in it are removed. It cannot change anything.",
    ["operation"],
    { operation: { type: "string", description: "The operation's exact name from api_search." }, path: values("Path"), query: values("Query"), header: values("Header") },
    async (api, args, signal) => {
      const op = operationOf(api, args.operation);
      if (typeof op === "string") return reply(op, true);
      if (!op.read) return reply(`Not allowed: ${op.name} is a change, not a read.${o.propose ? ` Propose it with ${API_PROPOSE}.` : ""}`, true);
      const refused = api.rules.refusesRead(op);
      if (refused) return reply(`Not allowed: ${op.name} is refused for this API: ${refused}.`, true);
      const built = buildCall(api.doc, api.rules, op, { path: args.path, query: args.query, header: args.header }, Object.keys(api.cfg.headersFromEnv));
      if (!built.ok) return reply(`Not sent:\n${built.problems.map((p) => `- ${p}`).join("\n")}`, true);
      const started = Date.now();
      const a = await api.client.read(built.call, signal);
      o.log.info({ api: api.name, operation: op.name, ...("status" in a ? { status: a.status } : { error: a.error }), ms: Date.now() - started }, "api read");
      if ("error" in a) return reply(`unavailable: no answer from "${api.name}" (${a.error}). This is missing data, not an empty result: say in the answer that it could not be checked.`, true);
      const text = a.json === undefined ? "" : boundedOutput(JSON.stringify(stripCredentials(a.json)), o.maxChars, "Use the operation's filters or a smaller page to see the rest.");
      if (text) answers.push(text);
      if (a.status >= 300) return reply(`${op.name} answered HTTP ${a.status}${a.status < 400 ? ", a redirect, which is not followed" : ""}.${text && `\n${fence(api.name, text)}`}`, true);
      return reply(`${op.name}, HTTP ${a.status}, read at ${new Date().toISOString()}.\n${text ? fence(api.name, text) : "The answer is empty."}`);
    },
  );
  const step = {
    type: "object",
    additionalProperties: false,
    required: ["operation"],
    properties: { operation: { type: "string", description: "The operation's exact name from api_search." }, path: values("Path"), query: values("Query"), header: values("Header"), body: { description: "The JSON body." } },
  };
  const propose = tool(
    API_PROPOSE,
    "Propose a change through an API",
    `Proposes changes to a service through its API, at most ${MAX_STEPS} calls in order. It runs nothing: code checks the exact calls, and people approve and run them. The proposal is posted under your answer. Calling it again withdraws the earlier proposal, also when the new one is refused. A step cannot use another step's result. When a step returns a key, name it in deliver, and code decides who gets it.`,
    ["steps", "note"],
    {
      steps: { type: "array", minItems: 1, maxItems: MAX_STEPS, items: step },
      deliver: {
        type: "object",
        additionalProperties: false,
        required: ["step", "fields"],
        description: "The step whose answer has a key for the requester, counted from 1, and JSON pointers to it.",
        properties: { step: { type: "integer", minimum: 1 }, fields: { type: "array", minItems: 1, items: { type: "string" } } },
      },
      note: { type: "string", description: "One or two sentences for the approvers: what the change allows, and what it does not do." },
    },
    async (api, args, signal) => {
      const made = await check(api, args, o, signal);
      if (Array.isArray(made)) return reply(`Not proposed. An earlier proposal is withdrawn too. What is wrong:\n${made.map((p) => `- ${p}`).join("\n")}`, true);
      proposed = made;
      o.log.info({ api: api.name, steps: made.steps.length, warnings: made.warnings }, "api change proposed");
      return reply("Every check passed. The proposal is posted under your answer, for the approvers. Nothing has run: never say that it has, or that it will. Your answer can be one sentence; do not repeat the steps.");
    },
    () => void (proposed = undefined),
  );
  return { tools: [search, read, ...(o.propose ? [propose] : [])], proposal: () => proposed, answers };
}

const operationOf = (api: LoadedApi, name: unknown): ApiOperation | string =>
  (typeof name === "string" && api.doc.get(name)) || `"${api.name}" has no operation ${JSON.stringify(name ?? null).slice(0, 200)}. Find its exact name with ${API_SEARCH}.`;

/** The checked proposal, or everything that is wrong with it. */
async function check(api: LoadedApi, args: Obj, o: ApiRunOptions, signal: AbortSignal | undefined): Promise<Proposal | string[]> {
  if (!Array.isArray(args.steps) || !args.steps.length || args.steps.length > MAX_STEPS) return [`steps must be a list of 1 to ${MAX_STEPS} calls`];
  if (typeof args.note !== "string" || args.note.length > MAX_NOTE_CHARS) return [`note must be a text of at most ${MAX_NOTE_CHARS} characters`];
  const problems: string[] = [];
  const calls: ApiCall[] = [];
  for (const [i, raw] of args.steps.entries()) {
    const at = `step ${i + 1}`;
    const s = isObj(raw) ? raw : {};
    const op = operationOf(api, s.operation);
    if (typeof op === "string") problems.push(`${at}: ${op}`);
    else {
      const found = checkStep(api, op, { path: s.path, query: s.query, header: s.header, body: s.body }, o);
      if (Array.isArray(found)) problems.push(...found.map((p) => `${at}: ${p}`));
      else calls.push(found);
    }
  }
  const key = args.deliver === undefined || args.deliver === null ? undefined : deliverOf(api, args.deliver, calls, problems);
  // Also where the document does not say that a key comes back: the card names the person to send it to.
  if (key && !o.propose?.recipientVerified) problems.push("deliver: the person it is for has no verified account here, so no key can go to them");
  if (problems.length) return problems;

  const warnings = new Set<Warning>();
  const notices: string[] = [];
  const steps: ProposedStep[] = [];
  for (const [i, call] of calls.entries()) {
    const { op } = call;
    const at = `step ${i + 1}`;
    const flags = api.rules.flags(op, call.set);
    for (const f of flags) warnings.add(f);
    if (call.opaque.length) notices.push(`Step ${i + 1}: the document does not describe ${call.opaque.slice(0, 5).map(code).join(", ")}, so nothing checked it.`);
    if (op.undescribedResponse && !flags.has("returns_key")) notices.push(`Step ${i + 1}: the document does not describe the answer. If it has a key, do not post it.`);
    if (flags.has("returns_key") && key?.step !== i + 1) notices.push(`Step ${i + 1} returns a key, and nobody is named to get it.`);
    const now = await currentState(api, call, flags.has("deletes"), o.quoteToolText, signal);
    if ("refused" in now) problems.push(`${at}: ${now.refused}`);
    else
      steps.push({
        summary: oneLine(op.summary ?? op.name, 200),
        method: op.method,
        target: call.target,
        sends: [...Object.entries(call.headers).flatMap(([k, v]) => lines({ [`header ${k}`]: v })), ...(call.body === undefined ? [] : ["body:", ...lines(call.body).map((l) => `  ${l}`)])],
        now: now.lines,
      });
  }
  if (problems.length) return problems;
  const made: Proposal = { api: api.name, environment: api.cfg.environment, production: api.cfg.production, host: api.client.host, steps, warnings: [...warnings], notices, ...(key && { key }), note: redact(args.note).text };
  const long = tooLong(made);
  return long ? [long] : made;
}

function checkStep(api: LoadedApi, op: ApiOperation, input: CallInput, o: Pick<ApiRunOptions, "shareable">): ApiCall | string[] {
  if (op.read) return [`${op.name} is a read: run it with ${API_READ}`];
  const never = api.rules.neverChanges(op);
  // Nothing about it could make it pass: the model should explain, not correct.
  if (never) return [`${op.name} is refused even with an approval: ${never}`];
  const built = buildCall(api.doc, api.rules, op, input, Object.keys(api.cfg.headersFromEnv));
  if (!built.ok) return built.problems;
  const { call } = built;
  const out: string[] = [];
  const refused = api.rules.refusesChange(op, call.set);
  if (refused) out.push(`refused even with an approval: ${refused}`);
  const texts = [input.path, input.query, input.header, input.body].flatMap(textsOf);
  const held = api.rules.protects(texts);
  if (held !== undefined) out.push(`"${visible(held).slice(0, 100)}" is protected: it may not be part of a change`);
  const secret = credentialIn({ path: input.path, query: input.query, header: input.header, body: input.body });
  if (secret) out.push(`${secret} is a credential: a proposal may not contain one`);
  else if (texts.some(looksSecret)) out.push("one value looks like a credential: a proposal may not contain one");
  // The card has to show every value as it is, so there is nothing to remove from it.
  const seen = o.shareable(texts.join(VALUE_END)).split(VALUE_END);
  const copy = texts.find((t, i) => t !== seen[i]);
  if (copy !== undefined) out.push(`the value "${visible(copy).slice(0, 30)}…" repeats what a tool returned, which this channel may not see: this change cannot be proposed here`);
  return out.length ? out : call;
}

/** A plain resource name is kept even when it is long: the redactor would take it for a random key. */
const PLAIN_NAME = /^[a-z0-9](?:[a-z0-9._@-]*[a-z0-9])?$/;
const looksSecret = (text: string) => !PLAIN_NAME.test(text) && redact(text).text !== text;

function deliverOf(api: LoadedApi, raw: unknown, calls: readonly ApiCall[], problems: string[]): Proposal["key"] | undefined {
  const d = isObj(raw) ? raw : {};
  const { step, fields } = d;
  if (typeof step !== "number" || !Number.isInteger(step) || !Array.isArray(fields) || !fields.length || !fields.every((f): f is string => typeof f === "string" && f.startsWith("/"))) {
    problems.push("deliver must name a step and JSON pointers such as /key");
    return undefined;
  }
  const op = calls[step - 1]?.op;
  if (!op) {
    if (!problems.length) problems.push(`deliver: there is no step ${step}`);
    return undefined;
  }
  // Only as far as the document says what comes back.
  if (!op.undescribedResponse) for (const f of fields) if (!op.responses.some((r) => hasField(api.doc, r, f))) problems.push(`deliver: the answer of ${op.name} has no field ${f}`);
  return { step, fields };
}

function hasField(doc: ApiDocument, schema: SchemaAt, pointer: string): boolean {
  let at: SchemaAt[] = [schema];
  for (const part of pointer.split("/").slice(1)) {
    const name = part.replace(/~1/g, "/").replace(/~0/g, "~");
    at = at.flatMap((s) => [
      ...(doc.properties(s).get(name) ?? []),
      ...doc.parts(s).flatMap((p) => (/^\d+$/.test(name) && isObj(p.node.items) ? [{ pointer: `${p.pointer}/items`, node: p.node.items }] : isObj(p.node.additionalProperties) ? [{ pointer: `${p.pointer}/additionalProperties`, node: p.node.additionalProperties }] : [])),
    ]);
  }
  return at.length > 0;
}

/**
 * What the change would replace: read with the same path from the object's own GET, if the API has one that may be read.
 * Where the thread may not see the API's data, only the fields the rules file names.
 */
async function currentState(api: LoadedApi, call: ApiCall, remove: boolean, quote: boolean, signal: AbortSignal | undefined): Promise<{ lines: string[] } | { refused: string }> {
  const { op } = call;
  const show = api.rules.shows(op);
  // A POST to `…/cards` makes a new one: a GET there is the list, not what the change replaces.
  if (op.method === "POST" && !remove && !show.length && !op.path.endsWith("}")) return { lines: [] };
  if (remove && !quote && !show.length) return { refused: `${op.name} deletes something this channel may not see, so its approvers could not judge it: a rule has to name the fields to show` };
  const got = await readObject(api, call, signal);
  if ("missing" in got) {
    if (show.length) return { refused: `the current state has to be shown, and ${got.missing}` };
    return { lines: [`(the current state is not available: ${got.missing})`] };
  }
  const state = got.state;
  if (remove) {
    const held = api.rules.protects(textsOf(state));
    if (held !== undefined) return { refused: `it would delete something protected ("${visible(held).slice(0, 100)}")` };
  }
  const named: Obj = {};
  for (const f of show) {
    const v = f.startsWith("/") ? atPointer(state, f) : isObj(state) && Object.hasOwn(state, f) ? state[f] : undefined;
    if (v === undefined) return { refused: `the current state has to show "${f}", and the API did not return it` };
    named[f] = v;
  }
  const has = (k: string) => isObj(state) && Object.hasOwn(state, k);
  const body = isObj(call.body) ? call.body : {};
  // What the request sets, and what it could: a PUT that leaves a field out may clear it.
  const settable = [...new Set([...(op.body?.schema ? api.doc.properties(op.body.schema).keys() : []), ...Object.keys(body)])];
  const known = settable.filter((k) => has(k) && !Object.hasOwn(named, k));
  const out = Object.keys(named).length ? stateLines(named) : [];
  if (remove && quote) out.splice(0, out.length, ...stateLines(isObj(state) ? Object.fromEntries(Object.entries(state).filter(([k]) => !api.rules.volatile.includes(k))) : state));
  else if (quote && isObj(state)) for (const k of known) out.push(...stateLines({ [k]: state[k] }));
  else if (known.length) out.push(`(not shown in this channel: ${known.map(nameShown).join(", ")})`);
  const left = op.method === "PUT" ? settable.filter((k) => has(k) && !Object.hasOwn(body, k)) : [];
  if (left.length) out.push(`(the request leaves out: ${left.map(nameShown).join(", ")})`);
  const unseen = Object.keys(body).filter((k) => !has(k) && !show.some((f) => f.endsWith(`/${k}`)));
  if (unseen.length) out.push(`(no present value found for: ${unseen.map(nameShown).join(", ")})`);
  return { lines: out };
}

async function readObject(api: LoadedApi, call: ApiCall, signal: AbortSignal | undefined): Promise<{ state: unknown } | { missing: string }> {
  const get = api.doc.operations.find((x) => x.method === "GET" && x.path === call.op.path);
  if (!get) return { missing: "the API has no read of this object" };
  if (api.rules.refusesRead(get)) return { missing: "reading this object is refused" };
  const input = { path: {} as Obj, query: {} as Obj };
  for (const f of call.op.params) {
    if (f.in !== "path" && f.in !== "query") continue;
    const v = call.set.find((s) => s.name === f.name)?.value;
    if (v !== undefined && get.params.some((p) => p.in === f.in && p.name === f.name)) input[f.in][f.name] = v;
  }
  const built = buildCall(api.doc, api.rules, get, input, Object.keys(api.cfg.headersFromEnv));
  if (!built.ok) return { missing: "the read of this object needs more parameters" };
  const a = await api.client.read(built.call, signal);
  if ("error" in a) return { missing: "the API did not answer" };
  if (a.status === 404) return { missing: "it does not exist" };
  if (a.status >= 300 || a.json === undefined) return { missing: `the API answered HTTP ${a.status}` };
  return { state: stripCredentials(a.json) };
}

/** One operation in full for its exact name, else the best matches, one per line. */
function searchText(api: LoadedApi, query: string): string {
  const exact = api.doc.get(query);
  if (exact) return `One operation of "${api.name}":\n${fence(api.name, detail(api, exact))}`;
  const asked = wordsOf(query);
  const found = api.doc.operations
    .map((op) => {
      const strong = new Set(wordsOf(`${op.name} ${op.path} ${op.tags.join(" ")} ${op.summary ?? ""}`));
      const weak = new Set(wordsOf(op.description ?? ""));
      return { op, score: asked.reduce((n, w) => n + (strong.has(w) ? 3 : [...strong].some((s) => s.startsWith(w) || (s.length > 3 && w.startsWith(s))) ? 2 : weak.has(w) ? 1 : 0), 0) };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.op.path.length - b.op.path.length);
  if (!found.length) return `Nothing in "${api.name}" matches. Its tags are: ${fence(api.name, [...new Set(api.doc.operations.flatMap((op) => op.tags))].slice(0, 80).join(", "))}`;
  const more = found.length > MAX_FOUND ? ` The best ${MAX_FOUND} of ${found.length}; use other words to see more.` : "";
  return `Operations of "${api.name}".${more} Search for one by its exact name to get its parameters.\n${fence(api.name, found.slice(0, MAX_FOUND).map(({ op }) => headline(api, op)).join("\n"))}`;
}

const wordsOf = (s: string): string[] => [
  ...new Set(
    s
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 1),
  ),
];

function headline(api: LoadedApi, op: ApiOperation): string {
  const refused = op.read ? api.rules.refusesRead(op) : api.rules.neverChanges(op);
  return `${op.name} · ${op.method} ${op.path} · ${op.read ? "read" : "change"}${refused ? `, refused: ${refused}` : ""}${op.summary ? ` · ${oneLine(op.summary, 200)}` : ""}`;
}

function detail(api: LoadedApi, op: ApiOperation): string {
  const { doc } = api;
  const param = (p: ApiOperation["params"][number]) =>
    `- ${p.in} ${p.name}${p.required ? " (required)" : ""}: ${p.schema ? schemaText(doc, p.schema) : "text"}${p.unsupported ? ` (cannot be sent: ${p.unsupported})` : ""}${p.description ? `. ${oneLine(p.description, 200)}` : ""}`;
  const scope = Object.entries(api.rules.scope).map(([k, v]) => `- ${k} must be ${v.join(" or ")}`);
  return [
    headline(api, op),
    ...(op.description ? [oneLine(op.description, 600)] : []),
    ...(op.params.length ? ["Parameters:", ...op.params.map(param)] : ["No parameters."]),
    ...(op.body ? [`Body${op.body.required ? " (required)" : ""}: ${op.body.schema ? cut(schemaText(doc, op.body.schema), SCHEMA_CHARS) : op.body.json ? "JSON, not described" : "not JSON: it cannot be sent"}`] : []),
    ...(op.responses.length ? [`Answer: ${cut(op.responses.map((r) => schemaText(doc, r)).join(" or "), SCHEMA_CHARS / 2)}`] : []),
    ...(scope.length ? ["Rules:", ...scope] : []),
  ].join("\n");
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… (cut)` : s);
const oneLine = (s: string, n: number) => cut(s.replace(/\s+/g, " ").trim(), n);

/** Schemas one text may visit: a wide one, a few levels deep, has millions. */
const MAX_SCHEMAS = 500;

/** A schema as a short type: `{ name*: string, state: "on" | "off" }`, `*` for required. */
function schemaText(doc: ApiDocument, schema: SchemaAt, depth = 0, seen: readonly string[] = [], left = { schemas: MAX_SCHEMAS }): string {
  const s = doc.resolve(schema);
  if (!s) return "any";
  if (seen.includes(s.pointer) || depth > 5 || left.schemas-- <= 0) return "…";
  const next = [...seen, s.pointer];
  const { node } = s;
  if (Array.isArray(node.enum)) return cut(node.enum.map((v) => JSON.stringify(v)).join(" | "), 400);
  for (const k of ["oneOf", "anyOf"] as const) {
    const list = node[k];
    if (Array.isArray(list)) return list.map((x, i) => schemaText(doc, { pointer: `${s.pointer}/${k}/${i}`, node: isObj(x) ? x : {} }, depth + 1, next, left)).join(" | ");
  }
  const props = doc.properties(s);
  if (props.size) {
    const required = new Set(doc.parts(s).flatMap((p) => (Array.isArray(p.node.required) ? p.node.required : [])));
    return `{ ${[...props].map(([name, list]) => `${name}${required.has(name) ? "*" : ""}: ${schemaText(doc, list[0]!, depth + 1, next, left)}`).join(", ")} }`;
  }
  if (isObj(node.items)) return `[${schemaText(doc, { pointer: `${s.pointer}/items`, node: node.items }, depth + 1, next, left)}]`;
  if (isObj(node.additionalProperties)) return `{ [name]: ${schemaText(doc, { pointer: `${s.pointer}/additionalProperties`, node: node.additionalProperties }, depth + 1, next, left)} }`;
  const type = Array.isArray(node.type) ? node.type.join(" | ") : typeof node.type === "string" ? node.type : "any";
  return typeof node.format === "string" ? `${type} (${node.format})` : type;
}
