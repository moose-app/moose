// Ed25519 signing keys and their public JWKs, for the tokens that name an asking user (src/mcp/requester.ts, the peer
// relay's src/peers/jwt.ts): each kind has a key, an issuer and claims of its own. node:crypto only.

import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";

export interface Jwk {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid: string;
  alg: "EdDSA";
  use: "sig";
}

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
