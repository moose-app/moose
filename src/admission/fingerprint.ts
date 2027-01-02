import { createHash } from "node:crypto";

// Cache key of one group (docs/design/013 §3). The value is left out so a changing value keeps the verdict; updated_at
// is in, so editing the rule drops it. JSON encoding keeps `|` or `=` in labels from colliding.
export function fingerprint(org: string, alertId: string, updatedAt: string | null, labels: Record<string, string>): string {
  const pairs = Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256")
    .update(JSON.stringify([org, alertId, updatedAt, pairs]))
    .digest("hex")
    .slice(0, 32);
}

/** A short hash of a group_key for traces: the key itself is not recorded. */
export const groupHash = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 16);
