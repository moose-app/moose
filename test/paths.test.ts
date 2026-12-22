import { describe, expect, it } from "vitest";
import { matchesPathPattern, pathPatternError } from "../src/guardrails/paths.js";

describe("pathPatternError", () => {
  it("accepts absolute paths of literal segments and {name} placeholders, with an optional trailing slash", () => {
    for (const p of ["/", "/files", "/files/", "/files/report.txt", "/users/{userId}/files", "/users/{userId}/files/", "/a-b/{c_1}/d.e"]) {
      expect(pathPatternError(p)).toBeUndefined();
    }
  });

  it("refuses relative, empty-segment, unsafe and malformed patterns", () => {
    for (const p of ["", "files", "//files", "/a//b", "/a?x=1", "/a#b", "/a b", "/a%2f", "/a\\b", "/a/../b", "/a/..", "/{}/b", "/{1x}/b", "/{a-b}/c", "/a/{b"]) {
      expect(pathPatternError(p), p).toBeDefined();
    }
    expect(pathPatternError("/a//b")).toMatch(/literal|segment/);
    expect(pathPatternError("/a?b")).toMatch(/must not contain/);
  });
});

describe("matchesPathPattern", () => {
  it("matches literal segments, one segment per placeholder, and every safe path under a trailing slash", () => {
    expect(matchesPathPattern("/files/report.txt", "/files/report.txt")).toBe(true);
    expect(matchesPathPattern("/users/U123/files", "/users/{userId}/files")).toBe(true);
    expect(matchesPathPattern("/users/U123/files/a", "/users/{userId}/files/")).toBe(true);
    expect(matchesPathPattern("/users/U123/other", "/users/{userId}/files/")).toBe(false);
    expect(matchesPathPattern("/anything/here", "/")).toBe(true);
    expect(matchesPathPattern("/users/U123/files", "/users/{userId}")).toBe(false);
    expect(matchesPathPattern("/users//files", "/users/{userId}/files")).toBe(false);
    expect(matchesPathPattern("/files/report.txt", "/files")).toBe(false);
    expect(matchesPathPattern("/files", "/files/")).toBe(false);
  });

  it("never matches an unsafe value: traversal, dot segments, encoded separators, query, fragment, whitespace", () => {
    const pattern = "/files/{name}";
    for (const v of [
      "/files/..",
      "/files/.",
      "/files/%2e%2e",
      "/files/%2E%2E",
      "/files/a%2fb",
      "/files/a%2Fb",
      "/files/a%5cb",
      "/files/a%00",
      "/files/a?x=1",
      "/files/a#b",
      "/files/a b",
      "/files/a\\b",
      "/files//a",
      "/files/./a",
      "files/a",
      "/files/a\u0000b",
      "/files/a%20b",
      "/files/%252e%252e",
      "/files/a%41",
    ]) {
      expect(matchesPathPattern(v, pattern), v).toBe(false);
    }
    expect(matchesPathPattern("/files/a%41", "/files/{name}")).toBe(false);
    // Root pattern still rejects unsafe values.
    expect(matchesPathPattern("/files/../secret", "/")).toBe(false);
    expect(matchesPathPattern("/files/./a", "/")).toBe(false);
    expect(matchesPathPattern("/files//a", "/")).toBe(false);
  });

  it("never matches an invalid pattern", () => {
    expect(matchesPathPattern("/files/a", "files/{name}")).toBe(false);
    expect(matchesPathPattern("/files/a", "/files/{}/")).toBe(false);
  });
});
