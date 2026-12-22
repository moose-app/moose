// What the peer keeps for itself (docs/design/015-peer-agents.md §8): the requester's identity, the skill and the
// task it may do, signed with Ed25519 and checked by the peer against our JWKS. No dependency: node:crypto only.

import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from "node:crypto";
import type { Jwk } from "./types.js";

/** Who the task is for, as the requester saw it. Triage is the bot's own actor, not a person. */
export interface RequesterIdentity {
  source: "slack" | "o2" | "triage";
  slackUser?: string;
  o2User?: string;
  channel?: string;
  lang: "en" | "zh";
}

export interface RequesterSigner {
  sign(o: { requester: RequesterIdentity; peer: string; skill: string; taskId: string; contextId: string; deadlineSec: number }): string;
  /** The current signing key and its next rotation, for the public jwks.json. */
  jwks(): { keys: Jwk[] };
}

/** The verifier's leeway: a minute each way for `exp` and `nbf` between hosts whose clocks are not the same. */
const LEEWAY_SEC = 60;
export const NBF_SKEW_SEC = 5;

export type KeyPair = { privateKey: KeyObject; jwk: Jwk };

/** An Ed25519 PKCS#8 PEM private key and its public JWK (with its `kid` derived from the raw public key). */
export function keyPair(pem: string, what: string): KeyPair {
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({ key: pem, format: "pem", type: "pkcs8" });
  } catch {
    throw new Error(`${what} is not a valid PKCS#8 PEM private key`);
  }
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error(`${what} is not an Ed25519 key`);
  const pub = createPublicKey(privateKey).export({ format: "jwk" }) as { kty?: string; crv?: string; x?: string };
  if (pub.kty !== "OKP" || pub.crv !== "Ed25519" || !pub.x) throw new Error(`${what} is not an Ed25519 key`);
  const raw = Buffer.from(pub.x, "base64url");
  if (raw.length !== 32) throw new Error(`${what} is not an Ed25519 key`);
  // First 16 hex of the raw public key's sha256: stable across SPKI encodings and cheap to match in a JWKS.
  const kid = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return { privateKey, jwk: { kty: "OKP", crv: "Ed25519", x: pub.x, kid, alg: "EdDSA", use: "sig" } };
}

/** The token's `sub`: the requester's identity when there is a person, else the bot's own actor for triage. */
function subject(requester: RequesterIdentity, actor: string): string {
  if (requester.source === "triage") return `triage:${actor}`;
  if (requester.source === "slack") {
    if (!requester.slackUser) throw new Error("a slack requester needs slackUser");
    return `slack:${requester.slackUser}`;
  }
  if (!requester.o2User) throw new Error("an o2 requester needs o2User");
  return `o2:${requester.o2User}`;
}

export function createRequesterSigner(o: { issuer: string; actor: string; key: string; nextKey?: string; now?: () => number }): RequesterSigner {
  const now = o.now ?? Date.now;
  const current = keyPair(o.key, "the signing key");
  const next = o.nextKey !== undefined ? keyPair(o.nextKey, "the next signing key") : undefined;
  const keys = next && next.jwk.kid !== current.jwk.kid ? [current.jwk, next.jwk] : [current.jwk];

  return {
    sign(r) {
      const iat = Math.floor(now() / 1000);
      const header = { alg: "EdDSA", typ: "JWT", kid: current.jwk.kid };
      const claims = {
        iss: o.issuer,
        sub: subject(r.requester, o.actor),
        act: { sub: o.actor },
        aud: r.peer,
        scope: r.skill,
        jti: r.taskId,
        ctx: r.contextId,
        src: r.requester.source,
        iat,
        nbf: iat - NBF_SKEW_SEC,
        exp: iat + r.deadlineSec + LEEWAY_SEC,
      };
      const enc = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8").toString("base64url");
      const input = `${enc(header)}.${enc(claims)}`;
      const sig = cryptoSign(null, Buffer.from(input), current.privateKey).toString("base64url");
      return `${input}.${sig}`;
    },
    jwks: () => ({ keys: keys.map((k) => ({ ...k })) }),
  };
}

/** The JWK's public key: only the Ed25519 OKP shape this project publishes is accepted. */
function publicKey(jwk: Jwk): KeyObject | undefined {
  try {
    return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
  } catch {
    return undefined;
  }
}

/**
 * Check a token against the peer's JWKS and the task it accompanies. Throws on anything wrong: the peer's checks
 * (§8) plus the signature itself. Returns the claims for logging. `o.now` is in milliseconds, like Date.now.
 */
export function verifyRequester(
  token: string,
  jwks: { keys: Jwk[] },
  o: { issuer: string; audience: string; skill: string; taskId: string; now?: () => number },
): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("invalid requester token: not a JWT");
  const [head, body, sig] = parts as [string, string, string];
  if (!head || !body || !sig) throw new Error("invalid requester token: not a JWT");
  let header: unknown;
  let claims: unknown;
  try {
    header = JSON.parse(Buffer.from(head, "base64url").toString("utf8"));
    claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw new Error("invalid requester token: malformed JSON");
  }
  if (!header || typeof header !== "object" || Array.isArray(header)) throw new Error("invalid requester token: bad header");
  const h = header as Record<string, unknown>;
  if (h.alg !== "EdDSA") throw new Error("invalid requester token: unsupported alg");
  if (typeof h.kid !== "string" || !h.kid) throw new Error("invalid requester token: missing kid");
  const jwk = jwks.keys.find((k) => k.kid === h.kid);
  if (!jwk) throw new Error("invalid requester token: unknown kid");
  const key = publicKey(jwk as Jwk);
  if (!key) throw new Error("invalid requester token: bad JWK");
  const ok = cryptoVerify(null, Buffer.from(`${head}.${body}`), key, Buffer.from(sig, "base64url"));
  if (!ok) throw new Error("invalid requester token: bad signature");

  if (!claims || typeof claims !== "object" || Array.isArray(claims)) throw new Error("invalid requester token: bad claims");
  const c = claims as Record<string, unknown>;
  if (c.iss !== o.issuer) throw new Error("invalid requester token: wrong iss");
  const aud = c.aud;
  if (typeof aud !== "string" && !Array.isArray(aud)) throw new Error("invalid requester token: missing aud");
  if (typeof aud === "string" ? aud !== o.audience : !aud.includes(o.audience)) throw new Error("invalid requester token: wrong aud");
  if (c.scope !== o.skill) throw new Error("invalid requester token: wrong scope");
  if (c.jti !== o.taskId) throw new Error("invalid requester token: wrong jti");
  if (typeof c.exp !== "number" || !Number.isFinite(c.exp)) throw new Error("invalid requester token: missing exp");
  if (typeof c.nbf !== "number" || !Number.isFinite(c.nbf)) throw new Error("invalid requester token: missing nbf");
  const nowSec = Math.floor((o.now ?? Date.now)() / 1000);
  if (nowSec > (c.exp as number) + LEEWAY_SEC) throw new Error("invalid requester token: expired");
  if (nowSec < (c.nbf as number) - LEEWAY_SEC) throw new Error("invalid requester token: not yet valid");
  return c;
}
