import { spawnSync, execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { allowed, chartDocs, chartRules, type Rule } from "./cluster-reader-fakes.js";

// The reader's RBAC, read from the chart's template (no helm needed): the whole list, so that anything added fails here.
const ALLOWED: Record<string, string[]> = {
  "/pods": ["get", "list"],
  "/events": ["get", "list"],
  "/pods/log": ["get"],
  "/nodes": ["get", "list"],
  "apps/deployments": ["get", "list"],
  "apps/statefulsets": ["get", "list"],
  "apps/daemonsets": ["get", "list"],
};

function expectOnlyAllowed(rules: Rule[]) {
  const got: Record<string, string[]> = {};
  for (const r of rules) {
    expect(Object.keys(r).sort()).toEqual(["apiGroups", "resources", "verbs"]);
    for (const g of r.apiGroups) for (const res of r.resources) got[`${g}/${res}`] = [...(got[`${g}/${res}`] ?? []), ...r.verbs];
  }
  expect(got).toEqual(ALLOWED);
}

describe("cluster-reader chart RBAC", () => {
  it("grants exactly the reads the queries need", () => {
    const docs = chartDocs("clusterroles.yaml");
    expect(docs.map((d) => d.kind)).toEqual(["ClusterRole", "ClusterRole"]);
    for (const d of docs) expect(d).not.toHaveProperty("aggregationRule");
    expectOnlyAllowed(chartRules());
    // Only the nodes role is cluster-wide when namespaces are listed.
    expect(docs[1]!.rules).toEqual([{ apiGroups: [""], resources: ["nodes"], verbs: ["get", "list"] }]);
  });

  it("denies Secrets, ConfigMaps, exec, port-forward and every write", () => {
    const rules = chartRules();
    const pod = "/api/v1/namespaces/payments/pods/api-0";
    expect(allowed(rules, "GET", pod)).toBe(true);
    expect(allowed(rules, "GET", `${pod}/log`)).toBe(true);
    for (const path of [
      "/api/v1/secrets",
      "/api/v1/namespaces/payments/secrets",
      "/api/v1/namespaces/payments/secrets/db",
      "/api/v1/namespaces/payments/configmaps/app",
      `${pod}/exec`,
      `${pod}/portforward`,
      `${pod}/attach`,
      "/api/v1/namespaces/payments/serviceaccounts/default/token",
    ]) {
      for (const method of ["GET", "POST"]) expect(allowed(rules, method, path), `${method} ${path}`).toBe(false);
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const path of [pod, "/apis/apps/v1/namespaces/payments/deployments/api", "/api/v1/nodes/n1", "/api/v1/namespaces/payments/events/e"])
        expect(allowed(rules, method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("has no other role in the chart, and binds only its own", () => {
    const files = readdirSync("deploy/helm/cluster-reader/templates").filter((f) => f.endsWith(".yaml"));
    expect(files.sort()).toEqual(["bindings.yaml", "clusterroles.yaml", "deployment.yaml", "networkpolicy.yaml"]);
    const kinds = chartDocs("bindings.yaml").map((d) => d.kind);
    expect(kinds).toEqual(["ServiceAccount", "ClusterRoleBinding", "RoleBinding", "ClusterRoleBinding"]);
  });
});

// Renders the chart. Needs helm on PATH (CI installs it); skipped without.
const helm = spawnSync("helm", ["version", "--short"]).status === 0;

describe.skipIf(!helm)("cluster-reader chart, rendered", () => {
  const render = (...set: string[]) =>
    parseAllDocuments(
      execFileSync("helm", ["template", "t", "deploy/helm/cluster-reader", "--namespace", "ops", "-f", "deploy/helm/cluster-reader/ci/full-values.yaml", ...set.flatMap((s) => ["--set-json", s])], {
        encoding: "utf8",
      }),
    )
      .map((d) => d.toJS() as Record<string, any> | null)
      .filter((d): d is Record<string, any> => !!d);
  const bindings = (docs: Record<string, any>[]) => docs.filter((d) => /Binding$/.test(d.kind)).map((d) => [d.kind, d.metadata.namespace, d.roleRef.name]);

  it("binds the namespaced reads only in the listed namespaces", () => {
    const docs = render();
    expectOnlyAllowed(docs.filter((d) => d.kind === "ClusterRole").flatMap((d) => d.rules));
    expect(bindings(docs)).toEqual(
      expect.arrayContaining([
        ["ClusterRoleBinding", undefined, "ops-t-cluster-reader-nodes"],
        ["RoleBinding", "payments", "ops-t-cluster-reader"],
        ["RoleBinding", "checkout", "ops-t-cluster-reader"],
      ]),
    );
    expect(bindings(docs)).toHaveLength(3);
    expect(bindings(render("namespaces=[]"))).toHaveLength(2);
  });

  it("runs a hardened Pod that nothing can connect to", () => {
    const docs = render();
    const d = docs.find((x) => x.kind === "Deployment")!.spec.template.spec;
    expect(d.securityContext).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } });
    expect(d.containers).toHaveLength(1);
    const c = d.containers[0];
    expect(c).toMatchObject({
      command: ["node", "dist/index.js"],
      args: ["cluster-reader"],
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
    });
    expect(c.ports).toBeUndefined();
    expect(c.env).toEqual([
      { name: "MOOSE_URL", value: "https://relay.example.com" },
      { name: "MOOSE_CLUSTER_KEY", valueFrom: { secretKeyRef: { name: "cluster-reader", key: "MOOSE_CLUSTER_KEY" } } },
      { name: "CLUSTER_READER_NAMESPACES", value: "payments,checkout" },
    ]);
    const np = docs.find((x) => x.kind === "NetworkPolicy")!.spec;
    expect(np.policyTypes).toEqual(["Ingress", "Egress"]);
    expect(np.ingress).toBeUndefined();
    expect(np.egress[1].to).toEqual([{ ipBlock: { cidr: "0.0.0.0/0", except: ["169.254.0.0/16"] } }]);
  });

  it("refuses an empty list that would allow every destination", () => {
    for (const list of ["dns", "egressCidrs", "egressPorts"]) expect(() => render(`networkPolicy.${list}=[]`), list).toThrow("at least one entry");
  });

  it("opens the bot's relay port and routes /clusters/v1/ with a cluster configured and no peer", () => {
    const bot = (...set: string[]) =>
      parseAllDocuments(
        execFileSync("helm", ["template", "t", "deploy/helm/moose", "--set", "image.repository=r,image.tag=t,existingSecret=s,peerRelay.ingress.enabled=true", ...set.flatMap((s) => ["--set", s])], {
          encoding: "utf8",
        }),
      )
        .map((d) => d.toJS() as Record<string, any> | null)
        .filter((d) => d?.metadata?.name?.endsWith("-relay")) as Record<string, any>[];
    expect(bot()).toEqual([]);
    const docs = bot("config.clusterReaders.clusters.cluster-a.keyFromEnv=CLUSTER_A_KEY");
    expect(docs.map((d) => d.kind).sort()).toEqual(["Ingress", "Service"]);
    expect(docs.find((d) => d.kind === "Ingress")!.spec.rules[0].http.paths.map((p: { path: string }) => p.path)).toEqual(["/clusters/v1/"]);
  });
});
