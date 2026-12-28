import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// The web console's chart (deploy/helm/console). Needs helm, which CI has.
const helm = spawnSync("helm", ["version"]).status === 0;
const render = (...set: string[]) =>
  execFileSync("helm", ["template", "c", "deploy/helm/console", "-f", "deploy/helm/console/ci/full-values.yaml", ...set.flatMap((s) => ["--set", s])], { encoding: "utf8" });

const portForward = (...set: string[]) =>
  spawnSync("helm", ["template", "c", "deploy/helm/console", "-f", "deploy/helm/console/ci/port-forward-values.yaml", ...set.flatMap((s) => ["--set", s])], { encoding: "utf8" });

describe.skipIf(!helm)("console chart", () => {
  it("exposes nothing without sign-in: no Service or Ingress, a closed policy, probes from inside", () => {
    const { stdout, status } = portForward();
    expect(status).toBe(0);
    expect(stdout.match(/^kind: \w+/gm)).toEqual(["kind: NetworkPolicy", "kind: Deployment"]);
    expect(stdout).toContain("ingress: []");
    expect(stdout).toContain("{ name: CONSOLE_AUTH, value: port-forward }");
    expect(stdout).not.toMatch(/httpGet|CONSOLE_OIDC|CONSOLE_SESSION|CONSOLE_NOTES|CONSOLE_PUBLIC_URL/);
    expect(stdout).toContain("exec:");
  });

  it.each([
    "ingress.enabled=true", "notes=true", "publicUrl=https://console.example.com", "oidc.issuer=https://sso.example.com",
    "allowedGroups={sre}", "networkPolicy.from[0].podSelector.matchLabels.app=x", "auth=none",
  ])("fails a render without sign-in that sets %s", (set) => {
    expect(portForward(set).status).not.toBe(0);
  });

  it("keeps sign-in unless asked", () => {
    expect(render()).not.toContain("CONSOLE_AUTH");
    expect(render()).toContain("kind: Service");
  });

  it("sets how long a sign-in lasts", () => {
    expect(render()).toContain('{ name: CONSOLE_SESSION_HOURS, value: "1" }');
    expect(render("sessionHours=2")).toContain('{ name: CONSOLE_SESSION_HOURS, value: "2" }');
  });
});
