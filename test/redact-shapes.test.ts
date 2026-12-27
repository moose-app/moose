import { describe, expect, it } from "vitest";
import { redact } from "../src/integrations/redact.js";

// Every value is made up.
describe("redact credential shapes", () => {
  it.each([
    ["Authorization: Basic dXNlcjpmYWtlcGFzcw==", "Authorization: Basic [REDACTED]"],
    ["Cookie: session=fakeSESSIONvalue1234567; theme=dark", "Cookie: [REDACTED]"],
    ['{"set-cookie":"sid=fakeSESSIONvalue; Path=/"}', '{"set-cookie":"[REDACTED]"}'],
    ["started with --password Zq8kfakepw --port 1", "started with --password [REDACTED] --port 1"],
    ["mysql -u root -pZq8kfakepw db", "mysql -u root -p[REDACTED] db"],
    ["数据库密码：Zq8kfakepw", "数据库密码：[REDACTED]"],
    ["<password>Zq8kfakepw</password>", "<password>[REDACTED]</password>"],
    ["postgres://app:Zq8k@fakepw@db.example.com/x", "postgres://app:[REDACTED]@db.example.com/x"],
  ])("redacts %s", (input, out) => {
    expect(redact(input).text).toBe(out);
  });

  it.each([
    "Basic understanding of the problem",
    "the cookie: expired",
    "read --password-file /etc/app/pw",
    "kubectl get pods -performance",
    "密码错误，请重试",
    "<http://host.example.com|ops@example.com>",
  ])("keeps %s", (input) => {
    expect(redact(input).text).toBe(input);
  });
});
