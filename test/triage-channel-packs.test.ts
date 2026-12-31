import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { loadConfig } from "../src/config/index.js";

const load = (yaml: unknown) => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", MOOSE_CONFIG: "f" }, () => stringify(yaml));

describe("triage.channelPacks checks", () => {
  it("requires each key in triage.channels and each pack in skillPacks.packs", () => {
    const baseCfg = {
      skillPacks: { packs: ["net-triage"] },
      triage: { channels: ["C1"] },
    };
    const ok = load({ ...baseCfg, triage: { channels: ["C1"], channelPacks: { C1: ["net-triage"] } } });
    expect(ok.triage.channelPacks).toEqual({ C1: ["net-triage"] });
    expect(() => load({ ...baseCfg, triage: { channels: ["C1"], channelPacks: { C2: ["net-triage"] } } })).toThrow(/triage\.channels/);
    expect(() => load({ ...baseCfg, triage: { channels: ["C1"], channelPacks: { C1: ["missing-pack"] } } })).toThrow(/not in skillPacks\.packs/);
  });
});

