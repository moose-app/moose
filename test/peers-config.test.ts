import { generateKeyPairSync } from "node:crypto";
import { stringify } from "yaml";
import { describe, expect, it, vi } from "vitest";
import { configWarnings, loadConfig } from "../src/config/index.js";

const base = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y" };
const env = (extra: Record<string, string> = {}) => ({ ...base, ...extra });
const cfgFor = (yaml: Record<string, unknown>, extra: Record<string, string> = {}) =>
  loadConfig({ ...env(extra), NEOTAGS_CONFIG: "f" }, () => stringify(yaml));

const ed25519Pem = () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const key = (n: string) => `${n}-${"x".repeat(32)}`.slice(0, 40).padEnd(32, "y");

const peer = (o: Record<string, unknown> = {}) => ({
  net: {
    displayName: "Networking agent",
    owner: { team: "networking", slack: "C1" },
    keyFromEnv: "PEER_NET_KEY",
    description: "Network reachability and topology",
    skills: ["qa", "path"],
    ...o,
  },
});

const relayEnv = (signing = ed25519Pem()) => ({ PEER_NET_KEY: key("peer"), PEER_RELAY_SIGNING_KEY: signing });

describe("peers config schema", () => {
  it("defaults peers, peerRelay and triage.channelPacks to off/empty", () => {
    const c = cfgFor({});
    expect(c.peers).toEqual({});
    expect(c.triage.channelPacks).toEqual({});
    expect(c.peerRelay).toEqual({
      port: 3002,
      signingKeyFromEnv: "PEER_RELAY_SIGNING_KEY",
      pullWaitSec: 20,
      maxQueued: 20,
    });
    expect(c.secrets.peerKeys).toBeUndefined();
    expect(c.secrets.peerSigning).toBeUndefined();
  });

  it("fills peer defaults and refuses unknown keys", () => {
    const c = cfgFor({ peers: peer() });
    expect(c.peers.net).toMatchObject({
      transport: "relay",
      notFor: "",
      mode: ["consult"],
      state: "off",
      allowedChannels: [],
      shareThread: false,
      timeoutSec: 1200,
      queueWaitSec: { default: 60, qa: 300 },
    });
    expect(() => cfgFor({ peers: { net: { ...peer().net, typo: true } } })).toThrow();
  });

  it("refuses bad peer, skill and env names", () => {
    expect(() => cfgFor({ peers: { Net_1: peer().net } })).toThrow();
    expect(() => cfgFor({ peers: peer({ skills: ["Qa"] }) })).toThrow();
    expect(() => cfgFor({ peers: peer({ keyFromEnv: "lower" }) })).toThrow();
  });
});

describe("peers startup checks", () => {
  it("refuses a peer name that is a built-in or configured route", () => {
    expect(() => cfgFor({ peers: { triage: peer().net } })).toThrow(/also a route name/);
    expect(() =>
      cfgFor({
        routes: { "ops-check": { description: "d", packs: ["p"], mcp: [], triggers: [], allowedChannels: [], allowedDmUsers: [] } },
        peers: { "ops-check": peer().net },
      }),
    ).toThrow(/also a route name/);
  });

  it("refuses duplicate skills on one peer", () => {
    expect(() => cfgFor({ peers: peer({ skills: ["qa", "qa"] }) })).toThrow(/duplicate skill/);
  });

  it("refuses relay port equal to slack.port or o2Gateway.port only when a peer is not off", () => {
    expect(cfgFor({ peers: peer(), peerRelay: { port: 3000 } }).peerRelay.port).toBe(3000);
    expect(() => cfgFor({ peers: peer({ state: "on" }), peerRelay: { port: 3000 } }, relayEnv())).toThrow(/slack\.port/);
    expect(() => cfgFor({ peers: peer({ state: "shadow" }), peerRelay: { port: 3001 } }, relayEnv())).toThrow(/o2Gateway\.port/);
  });
});

describe("peer secrets and startup env", () => {
  it("requires peer keys and signing key only when a peer is not off", () => {
    expect(cfgFor({ peers: peer({ state: "off" }) }).secrets.peerKeys).toBeUndefined();
    expect(() => cfgFor({ peers: peer({ state: "shadow" }) }, { PEER_RELAY_SIGNING_KEY: ed25519Pem() })).toThrow(/PEER_NET_KEY/);
    expect(() => cfgFor({ peers: peer({ state: "on" }) }, { PEER_NET_KEY: key("peer") })).toThrow(/PEER_RELAY_SIGNING_KEY/);
  });

  it("loads current then next keys and the signing key", () => {
    const pem = ed25519Pem();
    const nextPem = ed25519Pem();
    const c = cfgFor(
      {
        peers: peer({ state: "on", keyFromEnv: "PEER_NET_KEY", nextKeyFromEnv: "PEER_NET_KEY_NEXT" }),
        peerRelay: { signingKeyFromEnv: "RELAY_KEY", nextSigningKeyFromEnv: "RELAY_KEY_NEXT" },
      },
      { PEER_NET_KEY: key("a"), PEER_NET_KEY_NEXT: key("b"), RELAY_KEY: pem, RELAY_KEY_NEXT: nextPem },
    );
    expect(c.secrets.peerKeys).toEqual({ net: [key("a"), key("b")] });
    expect(c.secrets.peerSigning).toEqual({ key: pem, nextKey: nextPem });
  });

  it("ignores an optional next key whose env var is unset", () => {
    const c = cfgFor(
      { peers: peer({ state: "on", nextKeyFromEnv: "PEER_NET_KEY_NEXT" }) },
      { ...relayEnv() },
    );
    expect(c.secrets.peerKeys).toEqual({ net: [key("peer")] });
  });

  it("refuses peer keys shorter than 32 characters", () => {
    expect(() => cfgFor({ peers: peer({ state: "on" }) }, { ...relayEnv(), PEER_NET_KEY: "short" })).toThrow(/at least 32/);
  });

  it("refuses peer keys that repeat another peer's, a next key, O2, a job key or admission", () => {
    const shared = key("shared");
    const twoPeers = {
      ...peer({ state: "on", keyFromEnv: "A_KEY" }),
      other: { ...peer().net, keyFromEnv: "B_KEY", state: "on" },
    };
    expect(() => cfgFor({ peers: twoPeers }, { ...relayEnv(), A_KEY: shared, B_KEY: shared })).toThrow(/give each its own/);
    expect(() =>
      cfgFor({ peers: peer({ state: "on", nextKeyFromEnv: "A_NEXT" }) }, { ...relayEnv(), PEER_NET_KEY: shared, A_NEXT: shared }),
    ).toThrow(/give each its own/);
    expect(() =>
      cfgFor(
        { o2Gateway: { enabled: true }, peers: peer({ state: "on" }) },
        { ...relayEnv(), O2_AGENT_API_KEY: shared, PEER_NET_KEY: shared },
      ),
    ).toThrow(/give each its own/);
    expect(() =>
      cfgFor(
        { jobsApi: { enabled: true, callers: { job: { keyFromEnv: "JOB_KEY" } } }, peers: peer({ state: "on" }) },
        { ...relayEnv(), JOB_KEY: shared, PEER_NET_KEY: shared },
      ),
    ).toThrow(/give each its own/);
    expect(() =>
      cfgFor(
        {
          jobsApi: { enabled: true, callers: { job: { keyFromEnv: "JOB_KEY" } } },
          admission: { enabled: true, keyFromEnv: "ADM_KEY" },
          peers: peer({ state: "on" }),
        },
        { ...relayEnv(), JOB_KEY: key("job"), ADM_KEY: shared, PEER_NET_KEY: shared },
      ),
    ).toThrow(/give each its own/);
  });

  it("refuses a signing key that is not Ed25519 PKCS#8 PEM", () => {
    expect(() => cfgFor({ peers: peer({ state: "on" }) }, { ...relayEnv("not a pem") })).toThrow(/valid PKCS#8/);
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(() => cfgFor({ peers: peer({ state: "on" }) }, { ...relayEnv(rsa) })).toThrow(/Ed25519/);
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(() => cfgFor({ peers: peer({ state: "on" }) }, { ...relayEnv(ec) })).toThrow(/Ed25519/);
  });

  it("checks the next signing key too when configured", () => {
    expect(() =>
      cfgFor(
        { peers: peer({ state: "on" }), peerRelay: { nextSigningKeyFromEnv: "RELAY_NEXT" } },
        { ...relayEnv(), RELAY_NEXT: "bad" },
      ),
    ).toThrow(/RELAY_NEXT/);
  });
});

describe("triage.channelPacks checks", () => {
  it("requires each key in triage.channels and each pack in skillPacks.packs", () => {
    const baseCfg = {
      skillPacks: { packs: ["net-triage"] },
      triage: { channels: ["C1"] },
    };
    const ok = cfgFor({ ...baseCfg, triage: { channels: ["C1"], channelPacks: { C1: ["net-triage"] } } });
    expect(ok.triage.channelPacks).toEqual({ C1: ["net-triage"] });
    expect(() => cfgFor({ ...baseCfg, triage: { channels: ["C1"], channelPacks: { C2: ["net-triage"] } } })).toThrow(/triage\.channels/);
    expect(() => cfgFor({ ...baseCfg, triage: { channels: ["C1"], channelPacks: { C1: ["missing-pack"] } } })).toThrow(/not in skillPacks\.packs/);
  });
});

describe("delegate mode warning", () => {
  it("is a warning, not an error, and names the peer", () => {
    const emit = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const c = cfgFor({ peers: peer({ mode: ["delegate", "consult"] }) });
      expect(configWarnings(c).join("\n")).toMatch(/peers\.net.*delegate.*phase 1/);
      expect(c.peers.net?.mode).toEqual(["delegate", "consult"]);
      expect(configWarnings(cfgFor({ peers: peer({ mode: ["consult"] }) }))).toEqual([]);
    } finally {
      emit.mockRestore();
    }
  });

  it("loadConfig emits the warning as a process warning without failing", () => {
    const emit = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const c = cfgFor({ peers: peer({ mode: ["delegate"] }) });
      expect(c.peers.net?.mode).toEqual(["delegate"]);
      expect(emit).toHaveBeenCalledWith(expect.stringContaining('peers.net: mode "delegate"'), "NeotagsConfigWarning");
    } finally {
      emit.mockRestore();
    }
  });
});
