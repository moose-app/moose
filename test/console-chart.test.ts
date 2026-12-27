import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// The web console's chart (deploy/helm/console). Needs helm, which CI has.
const helm = spawnSync("helm", ["version"]).status === 0;
const render = (...set: string[]) =>
  execFileSync("helm", ["template", "c", "deploy/helm/console", "-f", "deploy/helm/console/ci/full-values.yaml", ...set.flatMap((s) => ["--set", s])], { encoding: "utf8" });

describe.skipIf(!helm)("console chart", () => {
  it("sets how long a sign-in lasts", () => {
    expect(render()).toContain('{ name: CONSOLE_SESSION_HOURS, value: "1" }');
    expect(render("sessionHours=2")).toContain('{ name: CONSOLE_SESSION_HOURS, value: "2" }');
  });
});
