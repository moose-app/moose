import { isObj } from "../guardrails/tools.js";
import type { ApiDocument, SchemaAt } from "./document.js";

// Credentials in an API's answers, found by the name of their field (docs/design/024-api-operations.md §4). The
// redactor works by the shape of a value, so a short key passes it; a field called `token` says what it holds.

const SECRET_WORDS = new Set(
  "token tokens secret secrets password passwords passwd pwd passcode passcodes passphrase passphrases credential credentials authorization cookie cookies jwt apikey apikeys accesskey secretkey privatekey signingkey authkey bearer otp".split(" "),
);
/** What makes a `key` a credential; `sort_key` and `primary_key` are none. */
const KEY_KINDS = new Set("api access secret private signing encryption auth master shared session license service client webhook hmac ssh aes rsa ingestion write admin".split(" "));
/** What may follow such a key's name and still mean the key: `private_key_pem`, not `api_key_scopes`. */
const KEY_FORMS = new Set("pem data value base64 b64 hex json string text content material plaintext".split(" "));
/** A last word that says the field is about a credential, not one: `token_type`, `secret_name`, `password_expires_at`. */
const ABOUT = new Set("name names id ids type types kind count counts limit limits length size expiry expires expiration expired at policy enabled disabled required status ttl usage used".split(" "));

/** `apiKey`, `API_KEY` and `api-key` as `api key`. Only the end of a long text: it is no name, and it costs time. */
const words = (name: string): string[] =>
  name
    .slice(-200)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** Whether a field of this name holds a credential. `key` alone is judged by the caller: it is often a map's key. */
export function credentialName(name: string): boolean {
  const w = words(name);
  const last = w.at(-1);
  if (last === undefined || ABOUT.has(last)) return false;
  // Where the next page of a list starts.
  if (last === "token" && w.some((x) => x === "page" || x === "next" || x === "continuation")) return false;
  return w.some((x, i) => SECRET_WORDS.has(x) || ((x === "key" || x === "keys") && i > 0 && KEY_KINDS.has(w[i - 1]!) && w.slice(i + 1).every((y) => KEY_FORMS.has(y))));
}

/** `max_tokens: 100` counts something; a number called `otp` or `passcode` is one. */
const mayCount = (name: string): boolean => /tokens?$/i.test(name);

const REMOVED = "[removed: a credential]";
const NAMES = ["name", "key", "field", "header"];
/** `{ name: "token", value: "…" }` says in two fields what `{ token: "…" }` says in one. */
const inPair = (o: Record<string, unknown>, field: string): boolean => field.toLowerCase() === "value" && NAMES.some((n) => typeof o[n] === "string" && credentialName(o[n]));

/**
 * `value` without its credentials: the value of every credential-named field, at any depth, whatever its form. A
 * boolean stays, and a number that counts tokens. A lone `key` next to no `value` is one too.
 */
export function stripCredentials(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCredentials);
  if (!isObj(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const secret = credentialName(k) || inPair(value, k) || (k.toLowerCase() === "key" && !("value" in value) && !("values" in value));
    const removed = secret && (Array.isArray(v) ? v.length > 0 : isObj(v) ? Object.keys(v).length > 0 : typeof v === "number" ? !mayCount(k) : typeof v === "string" && v !== "");
    // Own data property, also for a key such as `__proto__`.
    Object.defineProperty(out, k, { value: removed ? REMOVED : stripCredentials(v), enumerable: true, configurable: true, writable: true });
  }
  return out;
}

/** The first credential-named field of a value that holds something, as a path; undefined when there is none. */
export function credentialIn(value: unknown, at = ""): string | undefined {
  if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) {
      const hit = credentialIn(v, `${at}/${i}`);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!isObj(value)) return undefined;
  for (const [k, v] of Object.entries(value)) {
    if ((credentialName(k) || inPair(value, k)) && v !== null && v !== "" && typeof v !== "boolean" && !(typeof v === "number" && mayCount(k))) return `${at}/${k}`;
    const hit = credentialIn(v, `${at}/${k}`);
    if (hit) return hit;
  }
  return undefined;
}

const holdsOne = (name: string, node: Record<string, unknown>): boolean => {
  const types = Array.isArray(node.type) ? node.type : [node.type];
  return types.some((t) => (t === "integer" || t === "number" ? !mayCount(name) : t !== "boolean" && t !== "null"));
};

/**
 * What a schema says about credentials: the pointers of its credential-named fields, and whether it names any field at
 * all. A list of plain values or `type: object` alone does not say what comes back.
 */
export function credentialFields(doc: ApiDocument, schemas: readonly SchemaAt[]): { described: boolean; fields: string[] } {
  const fields = new Set<string>();
  const seen = new Set<string>();
  let described = false;
  const walk = (schema: SchemaAt, at: string): void => {
    for (const part of doc.parts(schema)) {
      if (seen.has(part.pointer)) continue;
      seen.add(part.pointer);
      const props = isObj(part.node.properties) ? part.node.properties : {};
      for (const [name, raw] of Object.entries(props)) {
        described = true;
        const child: SchemaAt = { pointer: `${part.pointer}/properties/${name.replace(/~/g, "~0").replace(/\//g, "~1")}`, node: isObj(raw) ? raw : {} };
        const secret = credentialName(name) || (name.toLowerCase() === "key" && !("value" in props) && !("values" in props));
        if (secret && doc.parts(child).some((p) => holdsOne(name, p.node))) fields.add(`${at}/${name}`);
        walk(child, `${at}/${name}`);
      }
      for (const k of ["items", "additionalProperties"] as const) {
        const x = part.node[k];
        if (isObj(x)) walk({ pointer: `${part.pointer}/${k}`, node: x }, `${at}/*`);
      }
    }
  };
  for (const s of schemas) walk(s, "");
  return { described, fields: [...fields] };
}
