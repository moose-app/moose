// Per-request requester JWTs for MCP servers configured with `auth: "requester"`. The token names the person
// behind one MCP call so the server can act as them; it shares only the Ed25519 key/JWK primitives with the
// peer relay's requester token (src/peers/jwt.ts) and uses a separate key, issuer and claim shape.

import { randomUUID, sign as cryptoSign } from "node:crypto";
import { keyPair, NBF_SKEW_SEC } from "../peers/jwt.js";
import type { Jwk } from "../peers/types.js";

/** Short default lifetime of a requester JWT: one MCP request, never a whole run. */
export const REQUESTER_TTL_SEC = 30;
/** Hard cap for a requester JWT's `exp - iat`; a verifier refuses anything longer. */
export const REQUESTER_TTL_MAX_SEC = 60;

/** What a requester JWT says about the person: fixed by the entry from Slack's users.info, never from the model. */
export interface RequesterIdentity {
  /** The Slack user id (not the `slack:` subject): signed as `sub: "slack:<userId>"`. */
  userId: string;
  /** Lowercased before signing. */
  email: string;
  /** The run this call belongs to, for the server's audit log; not an authorization input. */
  runId?: string;
}

export interface RequesterSignInput extends RequesterIdentity {
  /** The server's expected audience (the server's `audience` config, else its name). */
  audience: string;
  /** Overrides the signer's lifetime; still capped at REQUESTER_TTL_MAX_SEC. */
  ttlSec?: number;
}

export interface McpRequesterSigner {
  /** A freshly signed JWT for one call: a new `jti` and `iat` every time. Never cache the result across calls. */
  sign(o: RequesterSignInput): string;
  /** The current signing key and its next rotation, as a JWKS for the MCP server's verifier. */
  jwks(): { keys: Jwk[] };
}

/**
 * Signer for MCP requester tokens (docs design §2): EdDSA over Ed25519, header `{ alg, typ, kid }`, claims `iss`,
 * `aud`, `sub: "slack:<userId>"`, lowercased `email`, `iat`, `nbf: iat - 5`, `exp: iat + ttlSec` (at most 60 s),
 * a random `jti`, and `run` when the run id is known. `now` is in milliseconds, like Date.now.
 */
export function createMcpRequesterSigner(o: { issuer: string; key: string; nextKey?: string; ttlSec?: number; now?: () => number }): McpRequesterSigner {
  if (!o.issuer) throw new Error("MCP requester signer needs an issuer");
  const now = o.now ?? Date.now;
  const ttl = clampTtl(o.ttlSec ?? REQUESTER_TTL_SEC);
  const current = keyPair(o.key, "the MCP requester signing key");
  const next = o.nextKey !== undefined ? keyPair(o.nextKey, "the next MCP requester signing key") : undefined;
  const keys = next && next.jwk.kid !== current.jwk.kid ? [current.jwk, next.jwk] : [current.jwk];

  return {
    sign(r) {
      const userId = r.userId.trim();
      if (!userId) throw new Error("a requester JWT needs a user id");
      const email = r.email.trim().toLowerCase();
      if (!email) throw new Error("a requester JWT needs an email");
      if (!r.audience) throw new Error("a requester JWT needs an audience");
      const iat = Math.floor(now() / 1000);
      const header = { alg: "EdDSA", typ: "JWT", kid: current.jwk.kid };
      const claims = {
        iss: o.issuer,
        aud: r.audience,
        sub: `slack:${userId}`,
        email,
        iat,
        nbf: iat - NBF_SKEW_SEC,
        exp: iat + clampTtl(r.ttlSec ?? ttl),
        jti: randomUUID(),
        ...(r.runId !== undefined && { run: r.runId }),
      };
      const head = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
      const body = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
      const input = `${head}.${body}`;
      const sig = cryptoSign(null, Buffer.from(input), current.privateKey).toString("base64url");
      return `${input}.${sig}`;
    },
    jwks: () => ({ keys: keys.map((k) => ({ ...k })) }),
  };
}

function clampTtl(ttlSec: number): number {
  return Math.max(1, Math.min(Math.floor(ttlSec), REQUESTER_TTL_MAX_SEC));
}
