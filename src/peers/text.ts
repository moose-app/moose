// Peer-authored text that reaches the model or the router: fenced as untrusted, mention-neutralised, redacted and
// capped. Kept free of transport so A2A (src/a2a/) and the relay's consult tool (src/peers/ask-peer.ts) share one rule.

import { redact } from "../integrations/redact.js";

const CARD_TEXT_CHARS = 200;

/** Only the fields the model needs; card-supplied prose would be an injection vector in the tool description. */
export function stripSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(stripSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === "description" || k === "title" || k === "examples" || k === "$comment") continue;
    out[k] = stripSchema(v);
  }
  return out;
}

/** Peer card text: one capped line, so it cannot pose as instructions or blow up the tool description. */
export function unverifiedText(s: string): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > CARD_TEXT_CHARS ? `${flat.slice(0, CARD_TEXT_CHARS - 1)}…` : flat;
}

/**
 * Peer-authored text cannot mention the channel, a group or a user: what starts like `<!channel>` or `<@U…>` loses its
 * `<`, closed or not. That takes one pass, whatever the text.
 */
export function neutraliseMentions(s: string): string {
  return s.replace(/<(?=[!@])/g, "‹");
}

/** Every peer-authored piece is redacted, mention-neutralised and cannot open or close the fence tag. */
export function cleanPeerText(s: string): string {
  return neutraliseMentions(redact(s.slice(0, MAX_RAW_CHARS)).text).replace(/<(\/?peer_answer)/gi, "&lt;$1");
}

/** A canonical JSON string for the repeat guard: key order cannot make the same call look new. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const keys = Object.keys(v as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Before anything else reads it: more than any answer keeps, and little enough for every rule that follows. */
export const MAX_RAW_CHARS = 64 * 1024;

export function capText(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}… (truncated)` : s;
}

/** A peer's untrusted answer, fenced so the model can tell it apart from its own observations. */
export function fencePeerAnswer(peer: string, skill: string, body: string): string {
  return `<peer_answer peer="${peer}" skill="${skill}" untrusted="true">${body}</peer_answer>`;
}

/** The fence of an answer that came after the run and was posted in the thread, as a run's history holds it. */
export const fenceLateAnswer = (body: string): string => fencePeerAnswer("another team's agent", "late", body);

/**
 * Added to the full run's notes when an allowed peer could not be offered (its card could not be read, or the peer
 * route named a peer with no read-only skill to show): the run must name the blind spot (design 015 §5.4, 014 §8).
 */
export function unreachableNote(peers: string[]): string {
  const names = peers.map((p) => `"${p}"`).join(", ");
  return `${peers.length === 1 ? `Peer ${names} was` : `Peers ${names} were`} unreachable (the peer could not be reached); ${peers.length === 1 ? "it was" : "they were"} not consulted. Report this as a blind spot: the output names what it could not see.`;
}
