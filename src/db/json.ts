import type { Json } from "../store/index.js";

/** jsonb takes no NUL and no lone surrogate: the statement would fail and abort the caller's transaction. */
export function storable(v: Json): Json {
  // With the u flag a surrogate pair is one code point, so only lone ones match.
  if (typeof v === "string") return v.replace(/[\0\uD800-\uDFFF]/gu, "\uFFFD");
  if (Array.isArray(v)) return v.map(storable);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [storable(k) as string, storable(x)]));
  return v;
}

export const jsonb = (v: Json): string => JSON.stringify(storable(v));

/** A slice may cut a surrogate pair, and PostgreSQL refuses a lone half. */
export const wellFormed = (s: string): string => s.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
