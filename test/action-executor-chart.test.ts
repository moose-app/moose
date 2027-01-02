import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

// The executor is the only thing that writes to a cluster: its whole RBAC, verb by verb.
const RULES = [{ apiGroups: ["apps"], resources: ["deployments"], verbs: ["get", "patch"] }];

const helm = spawnSync("helm", ["version", "--short"]).status === 0;

const render = (chart: string, args: string[], ...set: string[]) =>
  parseAllDocuments(execFileSync("helm", ["template", "t", `deploy/helm/${chart}`, "--namespace", "ops", ...args, ...set.flatMap((s) => ["--set-json", s])], { encoding: "utf8", stdio: "pipe" }))
    .map((d) => d.toJS() as Record<string, any> | null)
    .filter((d): d is Record<string, any> => !!d);
const chart = (...set: string[]) => render("action-executor", ["-f", "deploy/helm/action-executor/ci/full-values.yaml"], ...set);

it("has these templates and no other", () => {
  expect(readdirSync("deploy/helm/action-executor/templates").sort()).toEqual(["_helpers.tpl", "deployment.yaml", "networkpolicy.yaml", "rbac.yaml"]);
});

// Needs helm on PATH (CI installs it); skipped without.
describe.skipIf(!helm)("action-executor chart, rendered", () => {
  it("grants get and patch on Deployments in the listed namespaces, and nothing else", () => {
    const docs = chart();
    expect(docs.map((d) => d.kind).sort()).toEqual(["Deployment", "NetworkPolicy", "Role", "Role", "RoleBinding", "RoleBinding", "ServiceAccount"]);
    for (const role of docs.filter((d) => d.kind === "Role")) expect(role.rules).toEqual(RULES);
    expect(docs.filter((d) => d.kind === "Role").map((d) => d.metadata.namespace)).toEqual(["payments", "checkout"]);
    for (const b of docs.filter((d) => d.kind === "RoleBinding")) {
      expect(b.roleRef).toMatchObject({ kind: "Role", name: "ops-t-action-executor" });
      expect(b.subjects).toEqual([{ kind: "ServiceAccount", name: "t-action-executor", namespace: "ops" }]);
    }
  });

  it("runs a hardened Pod that nothing can connect to, with its allowlists in its environment", () => {
    const docs = chart();
    const d = docs.find((x) => x.kind === "Deployment")!.spec;
    expect(d).toMatchObject({ replicas: 1, strategy: { type: "Recreate" } });
    const spec = d.template.spec;
    expect(spec.securityContext).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } });
    const c = spec.containers[0];
    expect(c).toMatchObject({ args: ["action-executor"], securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } } });
    expect(c.ports).toBeUndefined();
    expect(Object.fromEntries(c.env.map((e: { name: string; value?: string }) => [e.name, e.value]))).toMatchObject({
      EXECUTOR_CLUSTER: "cluster-a",
      EXECUTOR_ACTIONS: "restart_deployment",
      EXECUTOR_NAMESPACES: "payments,checkout",
      EXECUTOR_PROTECTED_NAMESPACES: "chat",
    });
    expect(docs.find((x) => x.kind === "NetworkPolicy")!.spec.ingress).toBeUndefined();
  });

  it("does not render without namespaces, or with a protected one", () => {
    expect(() => chart("namespaces=[]")).toThrow("at least one entry");
    for (const ns of [
      "moose",
      "neotags",
      "openobserve",
      "openobserve-collector",
      "ingress-nginx",
      "istio-ingress",
      "traefik",
      "istio-operator",
      "linkerd",
      "linkerd-viz",
      "consul",
      "kuma-system",
      "kube-system",
      "ops",
      "chat",
    ]) {
      expect(() => chart(`namespaces=["${ns}"]`), ns).toThrow("protected");
    }
  });

  it("opens the bot's relay port and routes /executors/v1/ with an executor key configured", () => {
    const bot = (...set: string[]) =>
      render("moose", ["--set", "image.repository=r,image.tag=t,existingSecret=s,peerRelay.ingress.enabled=true"], ...set).filter((d) => d.metadata?.name?.endsWith("-relay"));
    expect(bot('config.actions={"clusters":{"a":{"environment":"staging","namespaces":["pay"]}}}')).toEqual([]);
    const docs = bot('config.actions={"clusters":{"a":{"environment":"staging","namespaces":["pay"],"executor":{"keyFromEnv":"A_KEY"}}}}');
    expect(docs.find((d) => d.kind === "Ingress")!.spec.rules[0].http.paths.map((p: { path: string }) => p.path)).toEqual(["/executors/v1/"]);
  });
});
