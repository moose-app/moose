// Time-ordered task ids (UUIDv7): the sweeper lists due tasks oldest first, and a sorted id is a sorted queue.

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
