import { GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { describe, expect, it } from "vitest";
import { loadAwsSecretsEnv, mergeSecretEnv, parseSecretEnv, type LoadedSecrets } from "../src/config/aws-secrets.js";
import { loadConfig } from "../src/config/index.js";

const fakeClient = (secrets: Record<string, string | undefined>, calls: string[] = []) => ({
  async send(command: unknown) {
    if (!(command instanceof GetSecretValueCommand) || !command.input.SecretId) throw new Error("unexpected command");
    const id = command.input.SecretId;
    calls.push(id);
    if (!(id in secrets)) throw new Error(`ResourceNotFoundException: ${id}`);
    return { SecretString: secrets[id] };
  },
});

describe("parseSecretEnv", () => {
  it("parses a JSON object of env var names to strings", () => {
    expect(parseSecretEnv("s", '{"SLACK_BOT_TOKEN":"x","PEER_KEY":"y"}')).toEqual({ SLACK_BOT_TOKEN: "x", PEER_KEY: "y" });
  });

  it("rejects invalid JSON, non-objects, invalid keys and non-string values", () => {
    expect(() => parseSecretEnv("s", "not json")).toThrow(/secret s: SecretString is not valid JSON/);
    expect(() => parseSecretEnv("s", '["x"]')).toThrow(/must be a JSON object/);
    expect(() => parseSecretEnv("s", "null")).toThrow(/must be a JSON object/);
    expect(() => parseSecretEnv("s", '{"BAD-KEY":"x"}')).toThrow(/not a valid env var name/);
    expect(() => parseSecretEnv("s", '{"N":1}')).toThrow(/"N" must be a string/);
  });
});

describe("mergeSecretEnv", () => {
  it("merges secret layers in order and lets existing env win, including an empty value", () => {
    const env = { A: "from-env", EMPTY: "" };
    const merged = mergeSecretEnv(env, [{ A: "first", B: "1" }, { B: "2", C: "3", EMPTY: "secret" }]);
    expect(merged).toEqual({ A: "from-env", EMPTY: "", B: "2", C: "3" });
  });
});

describe("loadAwsSecretsEnv", () => {
  it("does nothing without AWS_SECRETS_MANAGER_SECRET_IDS", async () => {
    const calls: string[] = [];
    const env = { SLACK_BOT_TOKEN: "x" };
    const merged = await loadAwsSecretsEnv(env, { client: fakeClient({}, calls) });
    expect(merged).toEqual(env);
    expect(calls).toEqual([]);
  });

  it("fetches each listed secret, merges in order, and keeps env priority", async () => {
    const calls: string[] = [];
    const client = fakeClient(
      {
        one: JSON.stringify({ SLACK_BOT_TOKEN: "secret-token", SLACK_SIGNING_SECRET: "secret-sign" }),
        two: JSON.stringify({ SLACK_SIGNING_SECRET: "second-sign", ONYX_API_KEY: "onyx" }),
      },
      calls,
    );
    const loaded: LoadedSecrets[] = [];
    const merged = await loadAwsSecretsEnv(
      { AWS_SECRETS_MANAGER_SECRET_IDS: " one , two ", SLACK_BOT_TOKEN: "env-token" },
      { client, onLoaded: (r) => loaded.push(r) },
    );
    expect(calls).toEqual(["one", "two"]);
    expect(loaded).toEqual([{ secretIds: ["one", "two"], used: ["ONYX_API_KEY", "SLACK_SIGNING_SECRET"], shadowedByEnv: ["SLACK_BOT_TOKEN"] }]);
    expect(merged.SLACK_BOT_TOKEN).toBe("env-token");
    expect(merged.SLACK_SIGNING_SECRET).toBe("second-sign");
    expect(merged.ONYX_API_KEY).toBe("onyx");
    const cfg = loadConfig(merged);
    expect(cfg.secrets.slackBotToken).toBe("env-token");
    expect(cfg.secrets.slackSigningSecret).toBe("second-sign");
    expect(cfg.secrets.onyxApiKey).toBe("onyx");
  });

  it("fails startup when a secret cannot be read or has no SecretString, naming the secret", async () => {
    await expect(
      loadAwsSecretsEnv({ AWS_SECRETS_MANAGER_SECRET_IDS: "missing" }, { client: fakeClient({}) }),
    ).rejects.toThrow(/secret missing: ResourceNotFoundException/);
    await expect(
      loadAwsSecretsEnv({ AWS_SECRETS_MANAGER_SECRET_IDS: "empty" }, { client: fakeClient({ empty: undefined }) }),
    ).rejects.toThrow(/secret empty: has no SecretString/);
  });
});
