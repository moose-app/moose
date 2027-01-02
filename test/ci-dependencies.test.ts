import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// Tests skip what a machine lacks. CI provides what is listed here, so there a missing one fails the run. Opt-in
// suites (PI_BIN, MOOSE_TEST_PERF) are not listed.
describe.runIf(process.env.CI)("CI provides what tests would skip without", () => {
  it.each(["MOOSE_TEST_DATABASE_URL", "MOOSE_TEST_REDIS_URL"])("%s", (name) => {
    expect(process.env[name], `CI is set, and ${name} is not`).toBeTruthy();
  });

  it.each([
    ["helm", "version"],
    ["git", "--version"],
    ["rg", "--version"],
    ["openssl", "version"],
  ])("%s", (program, flag) => {
    expect(spawnSync(program, [flag]).status, `CI is set, and \`${program}\` does not run`).toBe(0);
  });
});
