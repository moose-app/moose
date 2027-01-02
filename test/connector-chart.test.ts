import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { connectorSchema } from "../src/connector/connector.js";

// Renders the charts. Needs helm on PATH (CI installs it); skipped without.
const helm = spawnSync("helm", ["version", "--short"]).status === 0;

const template = (args: string[]) =>
  parseAllDocuments(execFileSync("helm", ["template", "t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))
    .map((d) => d.toJS() as Record<string, any> | null)
    .filter((d): d is Record<string, any> => !!d);

describe.skipIf(!helm)("connector chart, rendered", () => {
  const render = (...set: string[]) => template(["deploy/helm/connector", "-f", "deploy/helm/connector/ci/full-values.yaml", ...set.flatMap((s) => ["--set-json", s])]);
  const kind = (docs: Record<string, any>[], k: string) => docs.find((d) => d.kind === k);

  it("runs a hardened Pod with no Kubernetes access and a config the connector accepts", () => {
    const docs = render();
    expect(docs.map((d) => d.kind).sort()).toEqual(["ConfigMap", "Deployment", "Ingress", "NetworkPolicy", "Service"]);
    const pod = kind(docs, "Deployment")!.spec.template.spec;
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.serviceAccountName).toBeUndefined();
    expect(pod.securityContext).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } });
    expect(pod.containers).toHaveLength(1);
    expect(pod.containers[0]).toMatchObject({
      command: ["node", "dist/index.js"],
      args: ["connector"],
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
    });
    expect(pod.containers[0].env.map((e: { name: string }) => e.name)).toEqual([
      "MOOSE_CONNECTOR_CONFIG",
      "MOOSE_CONNECTOR_KEY",
      "GITLAB_TOKEN",
      "GITLAB_PUBLISH_TOKEN",
      "GITLAB_WEBHOOK_SECRET",
      "NODE_EXTRA_CA_CERTS",
      "LOG_LEVEL",
    ]);
    expect(connectorSchema.parse(parse(kind(docs, "ConfigMap")!.data["connector.yaml"])).gitlab).toMatchObject({
      projects: ["group/app"],
      allow: ["read", "comment", "publish"],
      branchPrefix: "moose/",
      webhook: { port: 3003 },
    });
    expect(kind(docs, "Ingress")!.spec.rules[0].http.paths.map((p: { path: string }) => p.path)).toEqual(["/gitlab/webhook"]);
  });

  it("asks for the publishing account's token with publish alone, and then for the prefix", () => {
    const env = kind(render('config.gitlab.allow=["read","comment"]', "config.gitlab.branchPrefix=null"), "Deployment")!.spec.template.spec.containers[0].env;
    expect(env.map((e: { name: string }) => e.name)).not.toContain("GITLAB_PUBLISH_TOKEN");
    expect(() => render("config.gitlab.branchPrefix=null")).toThrow("branchPrefix is required with publish");
  });

  it("lets only the listed sources reach the webhook port", () => {
    const np = kind(render(), "NetworkPolicy")!.spec;
    expect(np.policyTypes).toEqual(["Ingress", "Egress"]);
    expect(np.ingress).toEqual([{ from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress" } } }], ports: [{ port: 3003, protocol: "TCP" }] }]);
    expect(np.egress[1]).toEqual({ to: [{ ipBlock: { cidr: "0.0.0.0/0", except: ["169.254.0.0/16"] } }], ports: [{ port: 443, protocol: "TCP" }] });
    expect(() => render("networkPolicy.webhookFrom=[]")).toThrow("at least one peer");
    for (const list of ["dns", "egressCidrs", "egressPorts"]) expect(() => render(`networkPolicy.${list}=[]`), list).toThrow("at least one entry");
  });

  it("accepts no connection when it polls only", () => {
    const docs = render("config.gitlab.webhook=null");
    expect(docs.map((d) => d.kind).sort()).toEqual(["ConfigMap", "Deployment", "NetworkPolicy"]);
    expect(kind(docs, "NetworkPolicy")!.spec.ingress).toBeUndefined();
    expect(kind(docs, "Deployment")!.spec.template.spec.containers[0].ports).toBeUndefined();
  });

  it("opens the bot's relay port and routes /connectors/v1/, with no webhook ingress required behind a connector", () => {
    const bot = (...set: string[]) =>
      template([
        "deploy/helm/moose",
        ...[
          "image.repository=r",
          "image.tag=t",
          "existingSecret=s",
          "peerRelay.ingress.enabled=true",
          "networkPolicy.enabled=true",
          "networkPolicy.slack[0].ipBlock.cidr=10.0.0.0/8",
          "networkPolicy.peerRelay[0].ipBlock.cidr=10.0.0.0/8",
          ...set,
        ].flatMap((s) => ["--set", s]),
      ]);
    const docs = bot("config.connectors.site1.keyFromEnv=KEY", "config.gitlab.baseUrl=https://gitlab.example.com", "config.gitlab.via=site1", "config.database.urlFromEnv=DATABASE_URL");
    const relay = docs.find((d) => d.kind === "Ingress" && d.metadata.name.endsWith("-relay"))!;
    expect(relay.spec.rules[0].http.paths.map((p: { path: string }) => p.path)).toEqual(["/connectors/v1/"]);
    const policy = docs.find((d) => d.kind === "NetworkPolicy" && d.spec.ingress)!;
    expect(policy.spec.ingress.flatMap((i: { ports: { port: number }[] }) => i.ports.map((p) => p.port))).not.toContain(3003);
    expect(() => bot("config.gitlab.baseUrl=https://gitlab.example.com")).toThrow("networkPolicy.gitlab");
  });
});
