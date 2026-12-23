// Time-ordered task ids (UUIDv7): the sweeper lists due tasks oldest first, and a sorted id is a sorted queue.

import { createHash } from "node:crypto";

export const uuidv7 = (now: number = Date.now()): string => {
  const b = crypto.getRandomValues(new Uint8Array(16));
  const ts = BigInt(now) & 0xffff_ffff_ffffn;
  // The 48-bit millisecond timestamp first (so ids sort by submission time), then version 7 and variant 10.
  for (let i = 0; i < 6; i++) b[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Buffer.from(b).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

/**
 * A peer contextId that is stable across runs and Pods for one (contextKey, peer), with a rotation counter so a
 * follow-up after a timeout or cancel starts a new peer conversation within the run. Same UUIDv7 shape as `uuidv7`.
 */
export const derivedContextId = (contextKey: string, peer: string, rotation = 0): string => {
  const h = createHash("sha256").update(`${contextKey}\u0000${peer}\u0000${rotation}`).digest("hex");
  // Version 7 nibble and RFC 4122 variant bits, as uuidv7 emits, so every id validator accepts the value.
  const variant = (8 + (parseInt(h[16]!, 16) & 0x3)).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-7${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
