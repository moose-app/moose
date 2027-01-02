import { describe, expect, it } from "vitest";
import { secretLines, secretsIn } from "../src/guardrails/patch.js";
import { redact } from "../src/integrations/redact.js";
import { filterFile, filterName, filterText, secretFiles, WITHHELD } from "../runner/workspace/filter.js";

const word = (...parts: string[]) => parts.join("");
const KEY = [word("-----BEGIN RSA ", "PRIVATE KEY-----"), "MIIEpAIBAAKCAQEA1", "abcdefgh", "ijklmnop", word("-----END RSA ", "PRIVATE KEY-----")];
const PASSWORD = word("hunter2-", "hunter2");

describe("a file's filter", () => {
  it("keeps the file's line numbers after a secret of several lines, and none of its lines", () => {
    const f = filterFile("a/tls.go", ["package a", "const k = `", ...KEY, "`", "func After() {}", ""].join("\n"));
    expect(f.lines).toHaveLength(9);
    expect(f.lines[8]).toBe("func After() {}");
    expect(f.lines.slice(2, 7).join("\n")).not.toMatch(/MIIE|abcdefgh|ijklmnop/);
    expect([...f.changed].sort((a, b) => a - b)).toEqual([3, 4, 5, 6, 7]);
  });
  it("withholds the value of an assignment that goes on in the next line", () => {
    const f = filterFile("values.yaml", ["a: 1", "password:", `  ${PASSWORD}`, "b: 2"].join("\n"));
    expect(f.lines[2]).toBe(WITHHELD);
    expect([f.lines[0], f.lines[3]]).toEqual(["a: 1", "b: 2"]);
  });
  it.each([
    ["x.ts", `const apiToken: string = "${PASSWORD}";`],
    ["x.go", `if token == "${PASSWORD}" {`],
    ["x.py", `get("API_TOKEN", "${PASSWORD}")`],
    ["x.yaml", `adminPassword: ${PASSWORD}`],
  ])("withholds what only the publisher's check knows (%s)", (path, line) => {
    expect(secretsIn(path, line)).not.toEqual([]);
    const f = filterFile(path, `one\n${line}\nthree\n`);
    expect(f.lines).toEqual(["one", WITHHELD, "three"]);
    expect([...f.changed]).toEqual([2]);
  });
  it("finds every such line, not the first alone", () => {
    const line = `adminPassword: ${PASSWORD}`;
    expect([...secretLines("x.yaml", [line, "a: 1", line, "", line].join("\n"))]).toEqual([1, 3, 5]);
  });
  it("leaves ordinary code as it is", () => {
    const code = ["func (s *Svc) Retry(ctx context.Context, maxTokens int) error {", "\treturn s.do(ctx, tokenFile)", "}"].join("\n");
    expect(filterFile("svc.go", code)).toEqual({ lines: code.split("\n"), changed: new Set() });
  });
  it("counts lines as the file does", () => {
    expect(filterFile("a.txt", "").lines).toEqual([]);
    expect(filterFile("a.txt", "one\r\ntwo\r\n").lines).toEqual(["one", "two"]);
    expect(filterFile("a.txt", "one\n\n").lines).toEqual(["one", ""]);
    expect(filterFile("a.txt", "one\n\n").changed.size).toBe(0);
  });
  it("makes one line of a title and redacts it", () => {
    expect(filterText(`set adminPassword: ${PASSWORD}`)).not.toContain(PASSWORD);
    expect(filterText("fix: retry the login when the password is wrong")).toBe("fix: retry the login when the password is wrong");
    expect(filterText(`fix: rotate\npassword=${PASSWORD}`)).toBe("fix: rotate password=[REDACTED]");
  });
});

it("a name keeps its long path, and loses a token of a known shape", () => {
  const path = "vendor/github.com/example/sdk-go-v2/service/s3/internal/customizations/presigned_expires.go";
  expect(filterName(path)).toBe(path);
  expect(filterName(`backup/${word("glpat", "-", "A1b2C3d4E5f6G7h8I9j0")}.txt`)).toBe("backup/[REDACTED].txt");
});

it("redact keeps the number of lines only when asked to", () => {
  const text = ["a", ...KEY, "b"].join("\n");
  expect(redact(text).text.split("\n")).toHaveLength(3);
  expect(redact(text, { keepLines: true }).text.split("\n")).toHaveLength(7);
});

describe("files refused by name", () => {
  const refused = secretFiles(["deploy/private/**"]);
  it.each([
    ".env",
    "a/.env.prod",
    "a/B.PEM",
    "x/id_rsa",
    "k/prod-kubeconfig.yaml",
    "my.kubeconfig/readme",
    "a/.kube/config",
    "terraform.tfstate.backup",
    "a/app-Secret.yaml",
    "a/secrets.enc.yml",
    "credentials",
    "aws/credentials.csv",
    "deploy/private/a/b.txt",
    "x/deploy/private/a",
  ])("refuses %s", (p) => expect(refused(p)).toBe(true));
  it.each(["a/environment.go", "pem/main.go", "a/keys.go", "a/config", "monkey.go", "secret.go", "deploy/public/a", "src/env.ts"])("lets %s through", (p) => expect(refused(p)).toBe(false));
});
