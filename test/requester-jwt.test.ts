import { createPublicKey, generateKeyPairSync, verify as cryptoVerify, type JsonWebKeyInput } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createMcpRequesterSigner, REQUESTER_TTL_MAX_SEC, REQUESTER_TTL_SEC, type McpRequesterSigner } from "../src/mcp/index.js";

const keypair = () => generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const KEY = keypair();
const NEXT = keypair();
const NOW = Date.parse("2026-12-16T12:00:00Z");

const signerFor = (o: Record<string, unknown> = {}): McpRequesterSigner =>
  createMcpRequesterSigner({ issuer: "example-bot", key: KEY, now: () => NOW, ...o });

const parts = (token: string) => {
  const [h, b, s] = token.split(".");
  return {
    header: JSON.parse(Buffer.from(h!, "base64url").toString()) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(b!, "base64url").toString()) as Record<string, unknown>,
    input: `${h}.${b}`,
    sig: s!,
  };
};

const verifyWith = (token: string, jwk: { kty: string; crv: string; x: string }): boolean => {
  const { input, sig } = parts(token);
  const pub = createPublicKey({ key: jwk, format: "jwk" } as JsonWebKeyInput);
  return cryptoVerify(null, Buffer.from(input), pub, Buffer.from(sig, "base64url"));
};

describe("MCP requester JWT", () => {
  it("signs the plan's header and claims, with nbf = iat - 5, exp = iat + 30 and a random jti", () => {
    const signer = signerFor();
    const token = signer.sign({ userId: "U123", email: "Alice@Example.com", audience: "tools" });
    expect(token.split(".")).toHaveLength(3);
    expect(token).not.toContain("=");
    const { header, claims } = parts(token);
    const jwk = signer.jwks().keys[0]!;
    expect(header).toEqual({ alg: "EdDSA", typ: "JWT", kid: jwk.kid });
    expect(claims).toEqual({
      iss: "example-bot",
      aud: "tools",
      sub: "slack:U123",
      email: "alice@example.com",
      iat: NOW / 1000,
      nbf: NOW / 1000 - 5,
      exp: NOW / 1000 + REQUESTER_TTL_SEC,
      jti: expect.any(String),
    });
    expect((claims.jti as string).length).toBeGreaterThan(0);
    expect(verifyWith(token, jwk)).toBe(true);
  });

  it("signs a fresh token every call: a new jti and the current iat", () => {
    let t = NOW;
    const signer = signerFor({ now: () => t });
    const a = parts(signer.sign({ userId: "U1", email: "a@example.com", audience: "aud" })).claims;
    const b = parts(signer.sign({ userId: "U1", email: "a@example.com", audience: "aud" })).claims;
    t += 1000;
    const c = parts(signer.sign({ userId: "U1", email: "a@example.com", audience: "aud" })).claims;
    expect(a.jti).not.toBe(b.jti);
    expect(c.iat).toBe(NOW / 1000 + 1);
    expect(c.jti).not.toBe(b.jti);
  });

  it("clamps exp - iat to [1, 60] seconds and takes a per-call ttl", () => {
    const signer = signerFor({ ttlSec: 600 });
    const capped = parts(signer.sign({ userId: "U1", email: "a@example.com", audience: "aud" })).claims;
    expect((capped.exp as number) - (capped.iat as number)).toBe(REQUESTER_TTL_MAX_SEC);
    const short = parts(signer.sign({ userId: "U1", email: "a@example.com", audience: "aud", ttlSec: 10 })).claims;
    expect((short.exp as number) - (short.iat as number)).toBe(10);
    const tiny = parts(signerFor({ ttlSec: 0 }).sign({ userId: "U1", email: "a@example.com", audience: "aud" })).claims;
    expect((tiny.exp as number) - (tiny.iat as number)).toBe(1);
  });

  it("includes run when the run id is known and omits it otherwise", () => {
    const signer = signerFor();
    expect(parts(signer.sign({ userId: "U1", email: "a@example.com", audience: "aud", runId: "r-1" })).claims).toMatchObject({ run: "r-1" });
    expect(parts(signer.sign({ userId: "U1", email: "a@example.com", audience: "aud" })).claims).not.toHaveProperty("run");
  });

  it("publishes the current key and its next rotation, and signs with the current kid", () => {
    const signer = signerFor({ nextKey: NEXT });
    const keys = signer.jwks().keys;
    expect(keys).toHaveLength(2);
    const { header } = parts(signer.sign({ userId: "U1", email: "a@example.com", audience: "aud" }));
    expect(header.kid).toBe(keys[0]!.kid);
    expect(signer.jwks().keys).not.toBe(keys);
    // Without a next key, or with the same key, only one key.
    expect(signerFor().jwks().keys).toHaveLength(1);
    expect(signerFor({ nextKey: KEY }).jwks().keys).toHaveLength(1);
  });

  it("refuses invalid keys, an empty issuer and tokens with no user id, email or audience", () => {
    expect(() => signerFor({ key: "not a key" })).toThrow(/valid PKCS#8 PEM private key/);
    expect(() => signerFor({ key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString() })).toThrow(/Ed25519/);
    expect(() => signerFor({ issuer: "" })).toThrow(/issuer/);
    const signer = signerFor();
    expect(() => signer.sign({ userId: "  ", email: "a@example.com", audience: "aud" })).toThrow(/user id/);
    expect(() => signer.sign({ userId: "U1", email: "", audience: "aud" })).toThrow(/email/);
    expect(() => signer.sign({ userId: "U1", email: "a@example.com", audience: "" })).toThrow(/audience/);
  });
});
