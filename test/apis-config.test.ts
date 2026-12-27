import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { quietFor } from "../src/config/apis.js";

// Built on loadConfig so schema, defaults and the cross-route checks are exercised together, as at startup.
const doc = (
  routes: Record<string, string>,
  opts: { slack?: string; emailDomains?: string; apiExtra?: string } = {},
): string => `
${opts.slack ? `slack: ${opts.slack}\n` : ""}skillPacks:
  packs: [library-help]
mcp:
  servers:
    - name: library
      url: https://library.example.com/mcp
      allowTools: [list_books]
      readOnly: true
    - name: writer
      url: https://writer.example.com/mcp
      allowTools: [write_book]
  requester: { emailDomains: ${opts.emailDomains ?? "[example.com]"} }
apis:
  library-test:
    environment: test
    baseUrl: https://library.test.example.com
    spec: https://library.test.example.com/openapi.json
    headersFromEnv: { Authorization: LIBRARY_TEST_READ_AUTH }
    readHint: /x-library/readOnly
    rules: /etc/moose/api-rules/library.yaml
${opts.apiExtra ?? ""}
  other-api:
    environment: staging
    production: false
    baseUrl: https://other.example.com
    spec: https://other.example.com/openapi.json
    rules: /etc/moose/api-rules/other.yaml
routes:
${Object.entries(routes)
  .map(([name, body]) => `  ${name}:\n${body.split("\n").map((l) => (l ? `    ${l}` : l)).join("\n")}`)
  .join("\n")}
`;

const load = (yaml: string) => loadConfig({ SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", NEOTAGS_CONFIG: "f" }, () => yaml);

const fullRoute = [
  "description: Questions and requests about the library service",
  "packs: [library-help]",
  "mcp: [library]",
  "apis: [library-test]",
  "actions:",
  "  api_change:",
  "    approvers: [U0123456789, S0123456789]",
  "allowedChannels: [C0123456789]",
  "listen: { quietFor: approvers }",
  "quoteToolText: false",
].join("\n");

const proposeRoute = (api: string, channel: string, approvers = "U0123456789"): string =>
  [
    "description: Questions and requests about the library service",
    "packs: [library-help]",
    "mcp: [library]",
    `apis: [${api}]`,
    "actions:",
    "  api_change:",
    `    approvers: [${approvers}]`,
    `allowedChannels: [${channel}]`,
    "quoteToolText: true",
  ].join("\n");

const listenRoute = (channel: string): string =>
  ["description: Questions and requests about the library service", "packs: [library-help]", `allowedChannels: [${channel}]`, "listen: { quietFor: [U0123456789] }"].join("\n");

describe("APIs config", () => {
  it("accepts the full configuration, with readOnly defaulting to false and production to true", () => {
    const cfg = load(doc({ "library-help": fullRoute, plain: "description: Plain questions\npacks: [library-help]" }));
    expect(cfg.apis["library-test"]).toMatchObject({
      environment: "test",
      production: true,
      baseUrl: "https://library.test.example.com",
      spec: "https://library.test.example.com/openapi.json",
      headersFromEnv: { Authorization: "LIBRARY_TEST_READ_AUTH" },
      readHint: "/x-library/readOnly",
      rules: "/etc/moose/api-rules/library.yaml",
    });
    expect(cfg.apis["other-api"]!.production).toBe(false);
    expect(cfg.routes["library-help"]).toMatchObject({
      apis: ["library-test"],
      actions: { api_change: { approvers: ["U0123456789", "S0123456789"] } },
      listen: { quietFor: "approvers" },
      quoteToolText: false,
    });
    expect(cfg.routes.plain).toMatchObject({ apis: [], actions: {} });
    expect(cfg.routes.plain!.quoteToolText).toBeUndefined();
    expect(cfg.mcp.servers.map((s) => [s.name, s.readOnly])).toEqual([
      ["library", true],
      ["writer", false],
    ]);
    expect(quietFor(cfg.routes["library-help"]!)).toEqual(["U0123456789", "S0123456789"]);
    expect(quietFor(cfg.routes.plain!)).toEqual([]);
  });

  it("refuses an API a route names that apis does not define, and a route with apis that has not chosen quoteToolText", () => {
    expect(() => load(doc({ "library-help": proposeRoute("missing", "C0123456789") }))).toThrow(/API \W+missing\W+ is not in apis/);
    const noChoice = proposeRoute("library-test", "C0123456789").replace("quoteToolText: true", "");
    expect(() => load(doc({ "library-help": noChoice }))).toThrow(/a route with apis has to choose/);
    expect(load(doc({ "library-help": `${noChoice}quoteToolText: true` })).routes["library-help"]!.quoteToolText).toBe(true);
    expect(load(doc({ "library-help": `${noChoice}quoteToolText: false` })).routes["library-help"]!.quoteToolText).toBe(false);
  });

  it("refuses api_change without apis, allowedChannels, a non-ephemeral route, requester emailDomains or readOnly MCP servers", () => {
    const noApis = [
      "description: Questions and requests",
      "packs: [library-help]",
      "mcp: [library]",
      "actions:",
      "  api_change:",
      "    approvers: [U0123456789]",
      "allowedChannels: [C0123456789]",
      "quoteToolText: true",
    ].join("\n");
    expect(() => load(doc({ "library-help": noApis }))).toThrow(/needs apis: the ones it may propose changes to/);

    const noChannels = proposeRoute("library-test", "C0123456789").replace("allowedChannels: [C0123456789]", "");
    expect(() => load(doc({ "library-help": noChannels }))).toThrow(/needs allowedChannels: the approvers have to see the proposal/);

    const ephemeral = proposeRoute("library-test", "C0123456789") + "\nephemeral: true";
    expect(() => load(doc({ "library-help": ephemeral }))).toThrow(/a route with ephemeral: true cannot propose changes/);

    expect(() => load(doc({ "library-help": proposeRoute("library-test", "C0123456789") }, { emailDomains: "[]" }))).toThrow(
      /needs mcp\.requester\.emailDomains: only people of these domains may propose changes/,
    );

    const writer = proposeRoute("library-test", "C0123456789").replace("mcp: [library]", "mcp: [writer]");
    expect(() => load(doc({ "library-help": writer }))).toThrow(/MCP server \W+writer\W+ needs readOnly: true on a route with actions/);
  });

  it("allows one API in different channels and different APIs in one channel, but not two routes proposing changes to one API in one channel", () => {
    const a = proposeRoute("library-test", "C0123456789", "U0123456789");
    const b = proposeRoute("library-test", "C0987654321", "U0987654321");
    const loaded = load(doc({ a, b }));
    expect(loaded.routes.a!.actions.api_change!.approvers).toEqual(["U0123456789"]);
    expect(loaded.routes.b!.actions.api_change!.approvers).toEqual(["U0987654321"]);

    const other = proposeRoute("other-api", "C0123456789", "U0123456789");
    expect(() => load(doc({ a, other }))).not.toThrow();

    const sameChannel = proposeRoute("library-test", "C0123456789", "U0987654321");
    expect(() => load(doc({ a, b: sameChannel }))).toThrow(/route \W+a\W+ may propose changes to \W+library-test\W+ in channel C0123456789 too/);
  });

  it("checks listening routes: allowedChannels, one listener per channel, quietFor approvers and slack.allowedChannels", () => {
    const noChannels = ["description: Questions", "packs: [library-help]", "listen: { quietFor: [U0123456789] }"].join("\n");
    expect(() => load(doc({ "library-help": noChannels }))).toThrow(/needs allowedChannels: the channels to listen in/);

    expect(() => load(doc({ first: listenRoute("C1"), second: listenRoute("C1") }))).toThrow(/route \W+first\W+ listens in channel C1 too: a channel has one listening route/);
    expect(() => load(doc({ first: listenRoute("C1"), second: listenRoute("C2") }))).not.toThrow();

    const quietApprovers = ["description: Questions", "packs: [library-help]", "allowedChannels: [C1]", "listen: { quietFor: approvers }"].join("\n");
    expect(() => load(doc({ "library-help": quietApprovers }))).toThrow(/approvers: the route has none \(actions\.api_change\.approvers\); list the people/);

    expect(() => load(doc({ "library-help": listenRoute("C2") }, { slack: "{ allowedChannels: [C1] }" }))).toThrow(
      /channel C2 is not in slack\.allowedChannels: nothing there would be answered/,
    );
  });

  it("refuses the API route keys on built-in routes", () => {
    for (const [name, body] of [
      ["kb-collect", "apis: [library-test]"],
      ["triage", "actions: { api_change: { approvers: [U0123456789] } }"],
      ["kb-collect", "listen: { quietFor: [U0123456789] }"],
      ["kb-ask", "quoteToolText: true"],
    ] as const) {
      expect(() => load(doc({ [name]: body })), `${name} with ${body}`).toThrow(/a built-in route takes only triggers/);
    }
  });

  it("refuses an empty approver list, unknown keys from a later ticket and malformed API entries", () => {
    const emptyApprovers = proposeRoute("library-test", "C0123456789").replace("approvers: [U0123456789]", "approvers: []");
    expect(() => load(doc({ "library-help": emptyApprovers }))).toThrow(/approvers/);

    const withTtl = proposeRoute("library-test", "C0123456789").replace("approvers: [U0123456789]", "approvers: [U0123456789]\n    ttlMinutes: 1440");
    expect(() => load(doc({ "library-help": withTtl }))).toThrow(/ttlMinutes/);

    expect(() =>
      load(doc({ "library-help": fullRoute }, { apiExtra: "    executor: { keyFromEnv: LIBRARY_TEST_EXECUTOR_KEY }" })),
    ).toThrow(/executor/);

    expect(() => load(doc({ "library-help": fullRoute }, { apiExtra: "    environment: test" }))).toThrow();
    expect(() =>
      load(
        doc({ "library-help": fullRoute }).replace("baseUrl: https://library.test.example.com", "baseUrl: ftp://library.test.example.com"),
      ),
    ).toThrow();
    expect(() => load(doc({ "library-help": fullRoute }).replace("readHint: /x-library/readOnly", "readHint: x-library/readOnly"))).toThrow();
  });
});
