import { describe, expect, it } from "vitest";
import { redact } from "../src/integrations/redact.js";

// Pod logs reach the redactor a megabyte at a time: a quadratic pattern would stall the process.

describe("redact on long input", () => {
  it.each(["a.", "a-", "eyJ-", "token-", "secrets_", "x://", "a://b:"])("stays fast on a long run of %j", (unit) => {
    const text = unit.repeat(Math.ceil((1024 * 1024) / unit.length));
    const started = performance.now();
    redact(text);
    expect(performance.now() - started).toBeLessThan(3000);
  }, 30_000);

  it("still redacts a JWT after a near miss, and a URL's password", () => {
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NSJ9", "c2lnbmF0dXJlLXZhbHVl"].join(".");
    expect(redact(`eyJnot-a-token ${jwt} end`)).toEqual({ text: "eyJnot-a-token [REDACTED] end", count: 1 });
    expect(redact("postgres://app:s3cretpw@db.example.com/x").text).toBe("postgres://app:[REDACTED]@db.example.com/x");
  });
});
