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
    ["ingress.enabled=true", "unset ingress.enabled"],
    ["notes=true", "unset notes"],
    ["publicUrl=https://console.example.com", "unset publicUrl"],
    ["oidc.issuer=https://sso.example.com", "unset oidc.issuer"],
    ["oidc.clientId=console", "unset oidc.clientId"],
    ["oidc.scopes=openid", "unset oidc.scopes"],
    ["oidc.groupsClaim=groups", "unset oidc.groupsClaim"],
    ["allowedEmailDomains={example.com}", "unset allowedEmailDomains"],
    ["allowedGroups={sre}", "unset allowedGroups"],
    ["networkPolicy.from[0].podSelector.matchLabels.app=x", "unset networkPolicy.from"],
    ["auth=none", "auth must be oidc or port-forward"],
  ])("fails a render without sign-in that sets %s", (set, why) => {
    const { status, stderr } = portForward(set);
    expect(status).not.toBe(0);
    expect(stderr).toContain(why);
  });

  it("keeps sidecar proxies out of a Pod without sign-in only", () => {
    const { stdout } = portForward();
    for (const optOut of ['sidecar.istio.io/inject: "false"', "istio.io/dataplane-mode: none", "linkerd.io/inject: disabled"]) {
      expect(stdout).toContain(optOut);
      expect(render()).not.toContain(optOut);
    }
  });

  it.each([[[]], [["auth=null"]]])("keeps sign-in unless asked (%j)", (set) => {
    const out = render(...set);
    expect(out).not.toContain("CONSOLE_AUTH");
    expect(out).toContain("kind: Service");
    expect(out).toContain("CONSOLE_OIDC_ISSUER");
  });

  it("sets how long a sign-in lasts", () => {
    expect(render()).toContain('{ name: CONSOLE_SESSION_HOURS, value: "1" }');
    expect(render("sessionHours=2")).toContain('{ name: CONSOLE_SESSION_HOURS, value: "2" }');
  });
});
