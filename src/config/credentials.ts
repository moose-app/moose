import { createPrivateKey } from "node:crypto";
import type { Secrets } from "./index.js";

// Which keys name a caller, or the bot, so that no key is given to two.

/** What identifies a credential: a private key by its bytes, however its PEM is wrapped. */
export function credentialId(key: string): string {
  if (!key.includes("PRIVATE KEY")) return key;
  try {
    return createPrivateKey(key).export({ type: "pkcs8", format: "der" }).toString("base64");
  } catch {
    return key;
  }
}

/** Every key a caller of the bot presents or signs with, and every key the bot itself signs with. */
export function inboundCredentials(s: Secrets): Set<string> {
  const lists = [s.peerKeys, s.clusterKeys, s.executorKeys, s.connectorKeys, s.tasksApiKeys].flatMap((m) => Object.values(m ?? {}).flat());
  const all = [
    s.o2AgentKey,
    s.admissionKey,
    ...Object.values(s.jobKeys ?? {}),
    ...(s.writeControlKeys ?? []),
    ...lists,
    ...Object.values(s.runners ?? {}).flatMap((r) => r.keys),
    s.slackSigningSecret,
    s.gitlab?.webhookSecret,
    s.github?.webhookSecret,
    s.github?.privateKey,
    ...[s.peerSigning, s.requesterSigning].flatMap((k) => [k?.key, k?.nextKey]),
  ];
  return new Set(all.filter((k): k is string => !!k).map(credentialId));
}
