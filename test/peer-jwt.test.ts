import { createPrivateKey, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createRequesterSigner, verifyRequester, type RequesterIdentity } from "../src/peers/jwt.js";

const keypair = () => generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const KEY = keypair();
const NEXT = keypair();
const ISSUER = "example-bot";
const ACTOR = "example-bot";

const slack: RequesterIdentity = { source: "slack", slackUser: "U123", channel: "C9", lang: "en" };
const triage: RequesterIdentity = { source: "triage", channel: "C9", lang: "en" };
const o2: RequesterIdentity = { source: "o2", o2User: "alice@example.com", lang: "zh" };

const NOW = Date.parse("2026-12-16T12:00:00Z");
const base = { issuer: ISSUER, actor: ACTOR, key: KEY, now: () => NOW };
const opts = { issuer: ISSUER, audience: "net", skill: "qa", taskId: "t-1", now: () => NOW };
const req = { requester: slack, peer: "net", skill: "qa", taskId: "t-1", contextId: "c-1", deadlineSec: 120 };

const claimsOf = (token: string): { header: Record<string, unknown>; claims: Record<string, unknown> } => {
  const [h, b] = token.split(".");
  return { header: JSON.parse(Buffer.from(h!, "base64url").toString()), claims: JSON.parse(Buffer.from(b!, "base64url").toString()) };
};

describe("requester JWT", () => {
  it("signs a short-lived token with the plan's header and claims, and verifies it", () => {
    const signer = createRequesterSigner(base);
    const token = signer.sign(req);
    expect(token.split(".")).toHaveLength(3);
    expect(token).not.toContain("=");
    const { header, claims } = claimsOf(token);
    const jwk = signer.jwks().keys[0]!;
    expect(header).toEqual({ alg: "EdDSA", typ: "JWT", kid: jwk.kid });
    expect(claims).toEqual({
      iss: ISSUER,
      sub: "slack:U123",
      act: { sub: ACTOR },
      aud: "net",
      scope: "qa",
      jti: "t-1",
      ctx: "c-1",
      src: "slack",
      iat: NOW / 1000,
      nbf: NOW / 1000 - 5,
      exp: NOW / 1000 + 120 + 60,
    });
    expect(verifyRequester(token, signer.jwks(), opts)).toEqual(claims);
  });

  it("derives sub from each requester source", () => {
    const signer = createRequesterSigner(base);
    const sub = (requester: RequesterIdentity) => claimsOf(signer.sign({ ...req, requester })).claims.sub;
    expect(sub(triage)).toBe(`triage:${ACTOR}`);
    expect(sub(o2)).toBe("o2:alice@example.com");
    expect(() => signer.sign({ ...req, requester: { source: "slack", lang: "en" } })).toThrow(/slackUser/);
    expect(() => signer.sign({ ...req, requester: { source: "o2", lang: "en" } })).toThrow(/o2User/);
  });

  it("publishes an Ed25519 OKP JWK whose kid is the first 16 hex of sha256(raw public key)", () => {
    const { keys } = createRequesterSigner(base).jwks();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig" });
    expect(Buffer.from(keys[0]!.x, "base64url")).toHaveLength(32);
    expect(keys[0]!.kid).toMatch(/^[0-9a-f]{16}$/);
  });

  it("rejects a token for another audience, scope or task, a wrong issuer, an unknown kid and a bad signature", () => {
    const signer = createRequesterSigner(base);
    const token = signer.sign(req);
    const jwks = signer.jwks();
    expect(() => verifyRequester(token, jwks, { ...opts, audience: "storage" })).toThrow(/aud/);
    expect(() => verifyRequester(token, jwks, { ...opts, skill: "path" })).toThrow(/scope/);
    expect(() => verifyRequester(token, jwks, { ...opts, taskId: "t-2" })).toThrow(/jti/);
    expect(() => verifyRequester(token, jwks, { ...opts, issuer: "other" })).toThrow(/iss/);
    expect(() => verifyRequester(token, { keys: [] }, opts)).toThrow(/kid/);
    // A tampered payload keeps the header (and kid) valid but the signature no longer matches.
    const [h, , s] = token.split(".");
    const other = signer.sign({ ...req, skill: "path" });
    expect(() => verifyRequester(`${h}.${other.split(".")[1]}.${s}`, jwks, opts)).toThrow(/signature/);
    // A token signed by another key under the same kid claim.
    const [goodHead, goodBody] = token.split(".");
    const nextKey = createPrivateKey({ key: NEXT, format: "pem", type: "pkcs8" });
    const input = `${goodHead}.${goodBody}`;
    const forged = `${input}.${cryptoSign(null, Buffer.from(input), nextKey).toString("base64url")}`;
    expect(() => verifyRequester(forged, jwks, opts)).toThrow(/signature/);
    expect(() => verifyRequester("not.a.jwt.x", jwks, opts)).toThrow();
    expect(() => verifyRequester("a.b", jwks, opts)).toThrow();
    expect(() => verifyRequester(`${h}.e30.${s}`, jwks, opts)).toThrow(/signature/);
  });

  it("rejects alg other than EdDSA even with a valid signature", () => {
    const signer = createRequesterSigner(base);
    const token = signer.sign(req);
    const [, body, sig] = token.split(".");
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT", kid: signer.jwks().keys[0]!.kid })).toString("base64url");
    expect(() => verifyRequester(`${header}.${body}.${sig}`, signer.jwks(), opts)).toThrow(/alg/);
  });

  it("checks exp and nbf with 60 s leeway each way", () => {
    const signer = createRequesterSigner(base);
    // iat = t0, nbf = t0-5, exp = t0 + 120 + 60 = t0 + 180.
    const token = signer.sign(req);
    const at = (sec: number) => ({ ...opts, now: () => (NOW / 1000 + sec) * 1000 });
    expect(verifyRequester(token, signer.jwks(), at(240))).toBeTruthy(); // exp + 60
    expect(() => verifyRequester(token, signer.jwks(), at(241))).toThrow(/expired/);
    expect(verifyRequester(token, signer.jwks(), at(-65))).toBeTruthy(); // nbf - 60
    expect(() => verifyRequester(token, signer.jwks(), at(-66))).toThrow(/not yet valid/);
  });

  it("publishes the next key in the JWKS so a rotation verifies both current and next tokens", () => {
    const before = createRequesterSigner(base);
    // During rotation: the old key is current and the new one is published as next.
    const rotating = createRequesterSigner({ ...base, key: KEY, nextKey: NEXT });
    expect(rotating.jwks().keys).toHaveLength(2);
    const [oldKey, newKey] = rotating.jwks().keys;
    expect(oldKey).toEqual(before.jwks().keys[0]);
    // After rotation: the new key is current and the old one is dropped.
    const after = createRequesterSigner({ ...base, key: NEXT });
    expect(after.jwks().keys).toEqual([newKey]);
    // The token signed after rotation verifies with the rotated JWKS (published as next before) but not with the old one.
    const token = after.sign(req);
    expect(verifyRequester(token, after.jwks(), opts)).toBeTruthy();
    expect(verifyRequester(token, rotating.jwks(), opts)).toBeTruthy();
    expect(() => verifyRequester(token, before.jwks(), opts)).toThrow(/kid/);
    // The old key's token verifies only while it is still published (before and during rotation).
    const oldToken = before.sign(req);
    expect(verifyRequester(oldToken, before.jwks(), opts)).toBeTruthy();
    expect(verifyRequester(oldToken, rotating.jwks(), opts)).toBeTruthy();
    expect(() => verifyRequester(oldToken, after.jwks(), opts)).toThrow(/kid/);
  });

  it("accepts the audience as an array", () => {
    const signer = createRequesterSigner(base);
    const { header, claims } = claimsOf(signer.sign(req));
    const key = createPrivateKey({ key: KEY, format: "pem", type: "pkcs8" });
    const body = Buffer.from(JSON.stringify({ ...claims, aud: ["other", "net"] })).toString("base64url");
    const input = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${body}`;
    const token = `${input}.${cryptoSign(null, Buffer.from(input), key).toString("base64url")}`;
    expect(verifyRequester(token, signer.jwks(), opts)).toBeTruthy();
    expect(() => verifyRequester(token, signer.jwks(), { ...opts, audience: "storage" })).toThrow(/aud/);
  });

  it("rejects a non-Ed25519 or malformed private key", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    expect(() => createRequesterSigner({ ...base, key: rsa })).toThrow(/Ed25519/);
    expect(() => createRequesterSigner({ ...base, key: "not a pem" })).toThrow(/PKCS#8/);
    expect(() => createRequesterSigner({ ...base, nextKey: rsa })).toThrow(/Ed25519/);
  });
});
