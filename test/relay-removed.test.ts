import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { loadConfig } from "../src/config/index.js";

// Versions 0.1 and 0.2 had a relay for other teams' agents. A configuration of theirs must not lose it in silence.
const load = (yaml: unknown) => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => stringify(yaml));

describe("configuration of the relay for other teams' agents", () => {
  it("stops the start, names what to remove and says where to read on", () => {
    // Off, too: nobody would find out before turning it on.
    expect(() => load({ peers: { net: { state: "off" } } })).toThrow(/^peers: this version has no relay for other teams' agents.*a2a\.agents.*docs\/deployment\.md/);
    expect(() => load({ peerRelay: { port: 3005, signingKeyFromEnv: "K", maxQueued: 5 } })).toThrow(/^peerRelay\.signingKeyFromEnv, peerRelay\.maxQueued: /);
    expect(() => load({ peers: { net: {} }, peerRelay: { issuer: "x" } })).toThrow(/^peers, peerRelay\.issuer: /);
  });

  it("leaves the port and the waiting time to the others that dial in", () => {
    expect(load({ peers: {}, peerRelay: { port: 3005, pullWaitSec: 10 } }).peerRelay).toEqual({ port: 3005, pullWaitSec: 10 });
    expect(load({}).peerRelay).toEqual({ port: 3002, pullWaitSec: 20 });
  });
});
