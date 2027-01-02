import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { BUILTIN_ROUTES } from "../src/config/index.js";

// Renders the Helm chart with ci/full-values.yaml. Needs helm on PATH (CI installs it); skipped without.
const helm = spawnSync("helm", ["version", "--short"]).status === 0;

function render(...set: string[]): Record<string, any>[] {
  const out = execFileSync("helm", ["template", "t", "deploy/helm/moose", "--namespace", "bots", "-f", "deploy/helm/moose/ci/full-values.yaml", ...set.flatMap((s) => ["--set", s])], {
    encoding: "utf8",
  });
  return parseAllDocuments(out)
    .map((d) => d.toJS() as Record<string, any> | null)
    .filter((d): d is Record<string, any> => !!d);
}

function renderError(...set: string[]): string {
  const r = spawnSync("helm", ["template", "t", "deploy/helm/moose", "-f", "deploy/helm/moose/ci/full-values.yaml", ...set.flatMap((s) => ["--set", s])], { encoding: "utf8" });
  expect(r.status).not.toBe(0);
  return r.stderr;
}

describe.skipIf(!helm)("chart: routines", () => {
  const docs = helm ? render() : [];
  const cronJobs = docs.filter((d) => d.kind === "CronJob");
  const byName = (n: string) => cronJobs.find((c) => c.metadata.name === n)!;

  it("renders one CronJob per routine, named after it, suspended while disabled", () => {
    expect(cronJobs.map((c) => c.metadata.name).sort()).toEqual(["example-daily", "example-triage"]);
    expect(byName("example-daily").spec).toMatchObject({
      schedule: "0 9 * * *",
      timeZone: "Asia/Shanghai",
      suspend: false,
      concurrencyPolicy: "Forbid",
      startingDeadlineSeconds: 600,
      successfulJobsHistoryLimit: 3,
      failedJobsHistoryLimit: 3,
    });
    expect(byName("example-triage").spec.suspend).toBe(true);
  });

  it("labels the CronJob, the Job and the Pod, which the NetworkPolicy lets in", () => {
    const c = byName("example-daily");
    const want = { "app.kubernetes.io/component": "moose-job", "moose.moose.io/routine": "example-daily" };
    expect(c.metadata.labels).toMatchObject(want);
    expect(c.spec.jobTemplate.metadata.labels).toMatchObject(want);
    const pod = c.spec.jobTemplate.spec.template;
    expect(pod.metadata.labels).toMatchObject(want);
    // Not the bot's selector: its Service must never route to these Pods.
    expect(pod.metadata.labels).not.toHaveProperty("app.kubernetes.io/name");
    const np = docs.find((d) => d.kind === "NetworkPolicy")!;
    const peers = np.spec.ingress.flatMap((r: any) => r.from);
    expect(peers).toContainEqual({ podSelector: { matchLabels: { "app.kubernetes.io/component": "moose-job" } } });
  });

  it("gives the Pod only fire, the bot's URL and the job key", () => {
    const job = byName("example-daily").spec.jobTemplate.spec;
    const pod = job.template.spec;
    expect(pod).toMatchObject({ restartPolicy: "Never", serviceAccountName: "moose-job-fire", automountServiceAccountToken: false });
    const [c, ...others] = pod.containers;
    expect(others).toEqual([]);
    expect(c).toMatchObject({ name: "fire", image: "ghcr.io/moose-app/moose:lint", command: ["node", "dist/index.js"], args: ["fire", "example-daily"] });
    expect(c.envFrom).toBeUndefined();
    expect(c.env).toEqual([
      { name: "JOB_NAME", valueFrom: { fieldRef: { fieldPath: "metadata.labels['batch.kubernetes.io/job-name']" } } },
      { name: "MOOSE_URL", value: "http://t-moose.bots:3001" },
      { name: "MOOSE_JOB_KEY", valueFrom: { secretKeyRef: { name: "moose-secrets", key: "MOOSE_JOB_KEY" } } },
    ]);
    expect(c.resources.requests).toEqual({ cpu: "10m", memory: "64Mi" });
    const sa = docs.find((d) => d.kind === "ServiceAccount" && d.metadata.name === "moose-job-fire")!;
    expect(sa.automountServiceAccountToken).toBe(false);
  });

  it("fails the Job on a usage error, ignores disruptions, and outlasts the bot's deadline", () => {
    const job = byName("example-daily").spec.jobTemplate.spec;
    expect(job).toMatchObject({ backoffLimit: 1, activeDeadlineSeconds: 4500 });
    expect(job.podFailurePolicy.rules).toEqual([
      { action: "FailJob", onExitCodes: { containerName: "fire", operator: "In", values: [2] } },
      { action: "Ignore", onPodConditions: [{ type: "DisruptionTarget" }] },
    ]);
  });

  it("keeps AWS credentials out of the executor sidecar", () => {
    const d = docs.find((x) => x.kind === "Deployment")!;
    expect(d.spec.template.metadata.annotations["eks.amazonaws.com/skip-containers"]).toBe("executor");
  });

  it("falls back to moose for a bot name with no ASCII letter or digit", () => {
    const c = render("config.bot.name=机器人").find((d) => d.kind === "CronJob")!;
    expect(c.metadata.labels).toMatchObject({ "app.kubernetes.io/component": "moose-job", "moose.moose.io/routine": c.metadata.name });
    expect(c.spec.jobTemplate.spec.template.spec.serviceAccountName).toBe("moose-job-fire");
  });

  it("names job labels and accounts after the bot", () => {
    const c = render("config.bot.name=ops").find((d) => d.kind === "CronJob")!;
    expect(c.metadata.labels).toMatchObject({ "app.kubernetes.io/component": "ops-job", "ops.moose.io/routine": c.metadata.name });
    expect(c.spec.jobTemplate.spec.template.spec.serviceAccountName).toBe("ops-job-fire");
  });

  it("takes the job key's name from the job caller's keyFromEnv", () => {
    const docs2 = render("config.jobsApi.callers.job.keyFromEnv=ROUTINES_KEY");
    const c = docs2.find((d) => d.kind === "CronJob")!.spec.jobTemplate.spec.template.spec.containers[0];
    expect(c.env.find((e: any) => e.name === "MOOSE_JOB_KEY").valueFrom.secretKeyRef.key).toBe("ROUTINES_KEY");
  });

  it("refuses routines without the internal API, and names a CronJob cannot have", () => {
    expect(renderError("config.jobsApi.enabled=false")).toMatch(/routines need config.jobsApi.enabled/);
    expect(renderError("routines.Bad_Name.trigger.schedule=x")).toMatch(/routines.Bad_Name: a routine name/);
    expect(renderError("routines.daily-.trigger.schedule=x")).toMatch(/routines.daily-: a routine name/);
  });
});

describe.skipIf(!helm)("chart: AWS Secrets Manager", () => {
  it("passes secret ids and region to the moose container and env still overrides", () => {
    const d = render("awsSecretsManager.enabled=true", "awsSecretsManager.secretIds={moose/moose,moose/extra}", "awsSecretsManager.region=us-east-1").find((x) => x.kind === "Deployment")!;
    const c = d.spec.template.spec.containers[0];
    expect(c.env).toContainEqual({ name: "AWS_SECRETS_MANAGER_SECRET_IDS", value: "moose/moose,moose/extra" });
    expect(c.env).toContainEqual({ name: "AWS_SECRETS_MANAGER_REGION", value: "us-east-1" });
    expect(c.envFrom).toEqual([{ secretRef: { name: "moose-secrets" } }]);
  });

  it("omits the Secret mount when existingSecret is empty", () => {
    const d = render("existingSecret=", "routines=null", "awsSecretsManager.enabled=true", "awsSecretsManager.secretIds={moose/moose}").find((x) => x.kind === "Deployment")!;
    expect(d.spec.template.spec.containers[0].envFrom).toBeUndefined();
  });

  it("gives the fire Pod its own secret and role, never the bot's, and fire's own key name", () => {
    const docs = render(
      "existingSecret=",
      "config.jobsApi.callers.job.keyFromEnv=ROUTINES_KEY",
      "awsSecretsManager.enabled=true",
      "awsSecretsManager.secretIds={moose/moose}",
      "awsSecretsManager.region=us-east-1",
      "serviceAccount.annotations.eks\\.amazonaws\\.com/role-arn=arn:aws:iam::1:role/moose",
      "routinesJob.awsSecretsManager.secretIds={moose/moose-job-key}",
      "routinesJob.serviceAccount.annotations.eks\\.amazonaws\\.com/role-arn=arn:aws:iam::1:role/moose-job",
    );
    const c = docs.find((x) => x.kind === "CronJob")!.spec.jobTemplate.spec.template.spec.containers[0];
    expect(c.env.map((e: { name: string }) => e.name)).toEqual(["JOB_NAME", "MOOSE_URL", "AWS_SECRETS_MANAGER_SECRET_IDS", "AWS_SECRETS_MANAGER_REGION"]);
    expect(c.env).toContainEqual({ name: "AWS_SECRETS_MANAGER_SECRET_IDS", value: "moose/moose-job-key" });
    expect(c.env).toContainEqual({ name: "AWS_SECRETS_MANAGER_REGION", value: "us-east-1" });
    const sa = docs.find((d) => d.kind === "ServiceAccount" && d.metadata.name === "moose-job-fire")!;
    expect(sa.metadata.annotations).toEqual({ "eks.amazonaws.com/role-arn": "arn:aws:iam::1:role/moose-job" });
    expect(renderError("existingSecret=", "awsSecretsManager.enabled=true", "awsSecretsManager.secretIds={moose/moose}")).toMatch(/routinesJob\.awsSecretsManager\.secretIds/);
  });

  it("refuses no credential source at all", () => {
    expect(renderError("existingSecret=", "routines=null")).toMatch(/no credential source/);
  });

  it("refuses enabled without secretIds", () => {
    expect(renderError("awsSecretsManager.enabled=true")).toMatch(/awsSecretsManager\.secretIds/);
  });
});

describe.skipIf(!helm)("chart: other teams' agents", () => {
  it("gives a deployment whose only agent route is another team's agent the time to drain", () => {
    const grace = (...sets: string[]) => {
      const spec = render("peerRelay.extensionPaths=null", "config.routes=null", "config.o2Gateway.enabled=false", "config.jobsApi.enabled=false", "routines=null", ...sets).find(
        (d) => d.kind === "Deployment",
      )!.spec.template.spec;
      return spec.terminationGracePeriodSeconds as number;
    };
    const none = grace("config.a2a.agents.storage.mode[0]=consult");
    expect(grace("config.a2a.agents.storage.mode[0]=delegate")).toBeGreaterThan(none);
    expect(grace("config.agents.a.reply=none")).toBeGreaterThan(none);
    // The chart cannot see whether an extension's agents are routes.
    expect(
      render("config.routes=null", "config.o2Gateway.enabled=false", "config.jobsApi.enabled=false", "routines=null").find((d) => d.kind === "Deployment")!.spec.template.spec
        .terminationGracePeriodSeconds,
    ).toBeGreaterThan(none);
    expect(grace("config.a2a.agents.storage.mode[0]=delegate", "config.a2a.agents.storage.entries[0]=o2")).toBe(none);
  });

  it("refuses a path of the bot's own for an extension, and lists each once", () => {
    for (const p of ["/runners/v1/", "/ext/v2/"]) expect(renderError(`peerRelay.extensionPaths[0]=${p}`)).toMatch(/is the bot's own/);
  });
});

describe.skipIf(!helm)("chart: the relay port", () => {
  it("refuses the configuration of the relay that 0.2 had, and says where to read on", () => {
    expect(renderError("config.peers.net.state=off")).toMatch(/config\.peers: this version has no relay for other teams' agents.*Upgrading from 0\.2/);
    for (const key of ["issuer=x", "signingKeyFromEnv=K", "nextSigningKeyFromEnv=K", "maxQueued=5"])
      expect(renderError(`config.peerRelay.${key}`), key).toContain(`config.peerRelay.${key.split("=")[0]}: this version has no relay`);
  });

  const paths = (docs: Record<string, any>[]) => docs.find((d) => d.kind === "Ingress" && d.metadata.name.endsWith("-relay"))?.spec.rules[0].http.paths.map((p: any) => p.path) ?? [];

  it("opens the relay port for an extension path alone", () => {
    const docs = render("peerRelay.extensionPaths[0]=/example/v1/");
    expect(docs.find((d) => d.kind === "Service" && d.metadata.name.endsWith("-relay"))!.spec.ports).toEqual([{ name: "relay", port: 80, targetPort: "relay" }]);
    expect(docs.find((d) => d.kind === "Deployment")!.spec.template.spec.containers[0].ports).toContainEqual({ name: "relay", containerPort: 3002 });
    expect(docs.find((d) => d.kind === "NetworkPolicy")!.spec.ingress).toContainEqual({
      from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress" } } }],
      ports: [{ port: 3002, protocol: "TCP" }],
    });
    expect(paths(docs)).toEqual(["/example/v1/"]);
  });

  it("adds extension paths beside the runners' path", () => {
    const runner = "config.jobQueue.runners.example-review";
    const docs = render("peerRelay.extensionPaths[0]=/example/v1/", `${runner}.keyFromEnv=EXAMPLE_RUNNER_KEY`, `${runner}.kinds[0]=review`);
    expect(paths(docs)).toEqual(["/runners/v1/", "/example/v1/"]);
  });

  const workspace = [
    "config.investigate.keyFromEnv=WORKSPACE_KEY",
    "config.investigate.repos.payment-api.description=Payments API",
    "config.investigate.repos.payment-api.link=https://gitlab.example.com/payments/payment-api",
    "config.investigate.repos.payment-api.channels[0]=C0000000A",
    "config.investigate.repos.payment-api.at=alert",
  ];

  it("opens the relay port for an investigation workspace alone, at its own path", () => {
    const docs = render("peerRelay.extensionPaths=null", ...workspace);
    expect(docs.find((d) => d.kind === "Service" && d.metadata.name.endsWith("-relay"))!.spec.ports).toEqual([{ name: "relay", port: 80, targetPort: "relay" }]);
    expect(docs.find((d) => d.kind === "Deployment")!.spec.template.spec.containers[0].ports).toContainEqual({ name: "relay", containerPort: 3002 });
    expect(docs.find((d) => d.kind === "NetworkPolicy")!.spec.ingress).toContainEqual({
      from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress" } } }],
      ports: [{ port: 3002, protocol: "TCP" }],
    });
    expect(paths(docs)).toEqual(["/runners/v1/calls/"]);
  });

  it("puts the workspace's path beside the runners' path, and leaves runners alone without it", () => {
    const runner = "config.jobQueue.runners.example-review";
    const runs = [`${runner}.keyFromEnv=EXAMPLE_RUNNER_KEY`, `${runner}.kinds[0]=review`];
    expect(paths(render("peerRelay.extensionPaths=null", ...runs))).toEqual(["/runners/v1/"]);
    expect(paths(render("peerRelay.extensionPaths=null", ...runs, ...workspace))).toEqual(["/runners/v1/", "/runners/v1/calls/"]);
  });

  it("lists a path once", () => {
    expect(paths(render("peerRelay.extensionPaths[0]=/peers/v1/", "peerRelay.extensionPaths[1]=/peers/v1/"))).toEqual(["/peers/v1/"]);
  });

  it("refuses an extension path that is not /<name>/v<n>/", () => {
    for (const bad of ["/Example/v1/", "/example/v1", "example/v1/", "/example/1/", "/example/v1/x"]) {
      expect(renderError(`peerRelay.extensionPaths[0]=${bad}`), bad).toMatch(/peerRelay\.extensionPaths entry .* must match/);
    }
  });

  it("needs a NetworkPolicy peer and a free port like the relay's other users", () => {
    expect(renderError("peerRelay.extensionPaths[0]=/example/v1/", "networkPolicy.peerRelay=null")).toMatch(/networkPolicy\.peerRelay needs at least one peer/);
    expect(renderError("peerRelay.extensionPaths[0]=/example/v1/", "config.peerRelay.port=3000")).toMatch(/must differ from config\.slack\.port/);
  });
});

describe.skipIf(!helm)("chart: NetworkPolicy", () => {
  it("asks for a Slack-port peer in the words of the Slack mode", () => {
    expect(renderError("networkPolicy.slack=null")).toMatch(/networkPolicy\.slack needs at least one peer \(the ingress controller/);
    const socket = renderError("networkPolicy.slack=null", "config.slack.mode=socket");
    expect(socket).toMatch(/networkPolicy\.slack needs at least one peer: with config\.slack\.mode socket/);
  });
});

describe.skipIf(!helm)("chart: github", () => {
  it("refuses its Ingress without config.github", () => {
    expect(renderError("githubIngress.enabled=true", "githubIngress.host=hooks.example.com")).toMatch(/githubIngress\.enabled needs config\.github/);
  });

  const on = ["config.github.appId=1", "config.github.installationId=2", "config.github.repos[0]=owner/repo", "networkPolicy.github[0].ipBlock.cidr=10.0.0.0/8"];

  it("adds nothing without config.github", () => {
    expect(JSON.stringify(render())).not.toContain('"name":"github"');
  });

  it("exposes the webhook's path alone, to named peers", () => {
    const docs = render(...on, "githubIngress.enabled=true", "githubIngress.host=hooks.example.com");
    expect(docs.find((d) => d.kind === "Service" && d.metadata.name.endsWith("-github"))!.spec.ports).toEqual([{ name: "github", port: 3004, targetPort: "github" }]);
    expect(docs.find((d) => d.kind === "Deployment")!.spec.template.spec.containers[0].ports).toContainEqual({ name: "github", containerPort: 3004 });
    const rules = docs.find((d) => d.kind === "Ingress" && d.metadata.name.endsWith("-github"))!.spec.rules;
    expect(rules[0].http.paths.map((p: any) => p.path)).toEqual(["/github/webhook"]);
    expect(renderError(...on.slice(0, 3))).toMatch(/networkPolicy\.github needs at least one peer/);
  });
});

describe.skipIf(!helm)("chart: gitlab", () => {
  it("refuses its Ingress without config.gitlab", () => {
    expect(renderError("gitlabIngress.enabled=true", "gitlabIngress.host=hooks.example.com")).toMatch(/gitlabIngress\.enabled needs config\.gitlab/);
  });

  const on = ["config.gitlab.baseUrl=https://gitlab.example.com", "config.gitlab.projects[0]=group/project", "networkPolicy.gitlab[0].ipBlock.cidr=10.0.0.0/8"];

  it("renders nothing of it unless configured", () => {
    expect(JSON.stringify(render())).not.toContain("gitlab");
  });

  it("opens its own port, and publicly only the webhook path", () => {
    const docs = render(...on, "gitlabIngress.enabled=true", "gitlabIngress.host=hooks.example.com");
    expect(docs.find((d) => d.kind === "Service" && d.metadata.name.endsWith("-gitlab"))!.spec.ports).toEqual([{ name: "gitlab", port: 3003, targetPort: "gitlab" }]);
    expect(docs.find((d) => d.kind === "Deployment")!.spec.template.spec.containers[0].ports).toContainEqual({ name: "gitlab", containerPort: 3003 });
    const rules = docs.find((d) => d.kind === "Ingress" && d.metadata.name.endsWith("-gitlab"))!.spec.rules;
    expect(rules[0].http.paths.map((p: any) => p.path)).toEqual(["/gitlab/webhook"]);
    expect(docs.find((d) => d.kind === "NetworkPolicy")!.spec.ingress).toContainEqual({ from: [{ ipBlock: { cidr: "10.0.0.0/8" } }], ports: [{ port: 3003, protocol: "TCP" }] });
  });

  it("needs a NetworkPolicy peer", () => {
    expect(renderError(...on.slice(0, 2))).toMatch(/networkPolicy\.gitlab needs at least one peer/);
  });
});

describe.skipIf(!helm)("chart: job runners", () => {
  it("opens the relay to them, with only their path added", () => {
    const paths = (docs: Record<string, any>[]) => docs.find((d) => d.kind === "Ingress" && d.metadata.name.endsWith("-relay"))!.spec.rules[0].http.paths.map((p: any) => p.path);
    expect(paths(render())).toEqual(["/example/v1/"]);
    const runner = "config.jobQueue.runners.example-review";
    const docs = render("peerRelay.extensionPaths=null", `${runner}.keyFromEnv=EXAMPLE_RUNNER_KEY`, `${runner}.kinds[0]=review`);
    expect(paths(docs)).toEqual(["/runners/v1/"]);
    expect(docs.some((d) => d.kind === "Service" && d.metadata.name.endsWith("-relay"))).toBe(true);
  });
});

describe.skipIf(!helm)("chart: service catalog", () => {
  it("mounts the ConfigMap as a directory and points the config at it", () => {
    const docs = render("config.catalog.reloadSec=60");
    const pod = docs.find((d) => d.kind === "Deployment")!.spec.template.spec;
    expect(pod.volumes).toContainEqual({ name: "catalog", configMap: { name: "moose-catalog" } });
    expect(pod.containers[0].volumeMounts).toContainEqual({ name: "catalog", mountPath: "/etc/moose/catalog", readOnly: true });
    const config = docs.find((d) => d.kind === "ConfigMap")!.data["moose.yaml"];
    expect(parseAllDocuments(config)[0]!.toJS().catalog).toEqual({ path: "/etc/moose/catalog", reloadSec: 60 });
  });

  it("mounts nothing without one, and refuses a path that nothing is mounted at", () => {
    const pod = render("catalog.configMap=").find((d) => d.kind === "Deployment")!.spec.template.spec;
    expect(pod.volumes.map((v: { name: string }) => v.name)).not.toContain("catalog");
    expect(renderError("catalog.configMap=", "config.catalog.path=/x")).toMatch(/catalog\.configMap is not/);
  });
});

describe.skipIf(!helm)("chart: replicas", () => {
  const two = ["replicaCount=2", "config.redis.urlFromEnv=REDIS_URL"];
  const metricsPeer = "networkPolicy.metrics[0].namespaceSelector.matchLabels.team=metrics";
  const portRules = (docs: Record<string, any>[]) => docs.find((d) => d.kind === "NetworkPolicy")!.spec.ingress.filter((r: any) => r.ports[0].port === 3001);

  it("renders no PodDisruptionBudget by default, and one selecting the bot's Pods when enabled", () => {
    expect(render().some((d) => d.kind === "PodDisruptionBudget")).toBe(false);
    const pdb = render(...two, "podDisruptionBudget.enabled=true").find((d) => d.kind === "PodDisruptionBudget")!;
    expect(pdb.apiVersion).toBe("policy/v1");
    expect(pdb.spec).toEqual({ minAvailable: 1, selector: { matchLabels: { "app.kubernetes.io/name": "moose", "app.kubernetes.io/instance": "t" } } });
  });

  it("refuses more than one replica without Redis", () => {
    expect(renderError("replicaCount=2")).toMatch(/replicaCount > 1 needs config.redis/);
    expect(render(...two).find((d) => d.kind === "Deployment")!.spec.replicas).toBe(2);
  });

  it("refuses a PodDisruptionBudget that would block every eviction", () => {
    expect(renderError("podDisruptionBudget.enabled=true")).toMatch(/minAvailable \(1\) must be below replicaCount \(1\)/);
    expect(renderError(...two, "podDisruptionBudget.enabled=true", "podDisruptionBudget.minAvailable=2")).toMatch(/must be below replicaCount/);
    // A quoted "1" from a values file: --set would pass the quotes through.
    const quoted = spawnSync(
      "helm",
      ["template", "t", "deploy/helm/moose", "-f", "deploy/helm/moose/ci/full-values.yaml", "--set", "podDisruptionBudget.enabled=true", "--set-string", "podDisruptionBudget.minAvailable=1"],
      { encoding: "utf8" },
    );
    expect(quoted.stderr).toMatch(/minAvailable \(1\) must be below/);
    expect(renderError(...two, "podDisruptionBudget.enabled=true", "podDisruptionBudget.minAvailable=100%")).toMatch(/minAvailable \(100%\) must be below/);
  });

  it("takes a percentage below 100% as is", () => {
    const pdb = render(...two, "podDisruptionBudget.enabled=true", "podDisruptionBudget.minAvailable=50%").find((d) => d.kind === "PodDisruptionBudget")!;
    expect(pdb.spec.minAvailable).toBe("50%");
  });

  it("lets /metrics scrapers reach the agent port only when listed", () => {
    expect(portRules(render())).toHaveLength(2); // O2 entry, internal API
    const rules = portRules(render(metricsPeer));
    expect(rules).toHaveLength(3);
    expect(rules[2].from).toEqual([{ namespaceSelector: { matchLabels: { team: "metrics" } } }]);
  });
});

describe.skipIf(!helm)("chart: database", () => {
  it("migrates in a hook Job with its own Secret, which the bot never gets", () => {
    const docs = render();
    const job = docs.find((d) => d.kind === "Job")!;
    expect(job.metadata.annotations["helm.sh/hook"]).toBe("pre-install,pre-upgrade");
    const container = job.spec.template.spec.containers[0];
    expect(container.args).toEqual(["node", "example/index.js", "migrate"]);
    expect(container.env).toEqual([{ name: "DATABASE_MIGRATION_URL", valueFrom: { secretKeyRef: { name: "moose-db-migration", key: "DATABASE_MIGRATION_URL" } } }]);
    expect(container).not.toHaveProperty("envFrom");
    expect(job.spec.template.metadata.labels).not.toHaveProperty("app.kubernetes.io/name");
    expect(JSON.stringify(docs.find((d) => d.kind === "Deployment"))).not.toContain("moose-db-migration");
  });

  it("mounts a database CA into the bot and the Job", () => {
    const docs = render("databaseCA.configMap=db-ca");
    for (const kind of ["Deployment", "Job"]) {
      const pod = docs.find((d) => d.kind === kind)!.spec.template.spec;
      expect(pod.volumes).toContainEqual({ name: "database-ca", configMap: { name: "db-ca" } });
      expect(pod.containers[0].volumeMounts).toContainEqual({ name: "database-ca", mountPath: "/etc/moose/database-ca", readOnly: true });
    }
    expect(JSON.stringify(render())).not.toContain("database-ca");
  });

  it("renders with values from a release that had no database keys", () => {
    expect(render("databaseMigration=null", "databaseCA=null").filter((d) => d.kind === "Job")).toEqual([]);
  });

  it("runs the bot's own migrate command unless databaseMigration.args says otherwise", () => {
    // null drops the key, as in an upgrade with --reuse-values from before it.
    const job = render("databaseMigration.args=null").find((d) => d.kind === "Job")!;
    expect(job.spec.template.spec.containers[0].args).toEqual(["node", "dist/index.js", "migrate"]);
  });

  it("runs the bot's migrate command with the chart's own values", () => {
    const set = ["image.repository=r", "image.tag=t", "existingSecret=s", "databaseMigration.enabled=true", "databaseMigration.existingSecret=m"];
    const out = execFileSync("helm", ["template", "t", "deploy/helm/moose", ...set.flatMap((s) => ["--set", s])], { encoding: "utf8" });
    const job = parseAllDocuments(out)
      .map((d) => d.toJS() as Record<string, any> | null)
      .find((d) => d?.kind === "Job")!;
    expect(job.spec.template.spec.containers[0].args).toEqual(["node", "dist/index.js", "migrate"]);
  });

  it("renders no Job by default, and needs the Secret when enabled", () => {
    expect(render("databaseMigration.enabled=false").filter((d) => d.kind === "Job")).toEqual([]);
    expect(renderError("databaseMigration.existingSecret=")).toContain("DATABASE_MIGRATION_URL");
  });
});

describe.skipIf(!helm)("chart: extra volumes", () => {
  const volume = { name: "extra-files", configMap: { name: "moose-extra-files" } };
  const mount = { name: "extra-files", mountPath: "/etc/extra-files", readOnly: true };

  it("adds them to the Pod and the moose container only", () => {
    const docs = render();
    const pod = docs.find((d) => d.kind === "Deployment")!.spec.template.spec;
    expect(pod.volumes).toContainEqual(volume);
    expect(pod.containers.find((c: any) => c.name === "moose").volumeMounts).toContainEqual(mount);
    const others = [...pod.containers.filter((c: any) => c.name !== "moose"), ...pod.initContainers, ...docs.filter((d) => d.kind === "Job" || d.kind === "CronJob")];
    expect(JSON.stringify(others)).not.toContain("extra-files");
  });

  it("renders with values from a release that had no such keys", () => {
    const docs = render("extraVolumes=null", "extraVolumeMounts=null");
    expect(JSON.stringify(docs)).not.toContain("extra-files");
  });
});

describe.skipIf(!helm)("chart: task API", () => {
  // The chart's own values: no agent runs, so the port is the task API's alone.
  const base = ["image.repository=r", "image.tag=t", "config.database.urlFromEnv=DATABASE_URL", "config.tasksApi.callers.console.keyFromEnv=K"];
  const restricted = ["networkPolicy.enabled=true", "networkPolicy.slack[0].podSelector.matchLabels.app=ingress"];
  const peer = "networkPolicy.tasksApi[0].podSelector.matchLabels.app=console";
  const template = (...set: string[]) => spawnSync("helm", ["template", "t", "deploy/helm/moose", ...[...base, ...set].flatMap((s) => ["--set", s])], { encoding: "utf8" });
  const docs = (...set: string[]) => {
    const r = template(...set);
    expect(r.stderr).toBe("");
    return parseAllDocuments(r.stdout)
      .map((d) => d.toJS() as Record<string, any> | null)
      .filter((d): d is Record<string, any> => !!d);
  };
  const grace = (all: Record<string, any>[]) => all.find((d) => d.kind === "Deployment")!.spec.template.spec.terminationGracePeriodSeconds;

  it("fails without a peer, which would admit every source", () => {
    expect(template(...restricted).stderr).toContain("networkPolicy.tasksApi needs at least one peer");
  });

  it("renders the port, the Service entry and the ingress rule for its peer", () => {
    const all = docs(...restricted, peer);
    expect(all.find((d) => d.kind === "Service")!.spec.ports).toContainEqual({ name: "o2", port: 3001, targetPort: "o2" });
    expect(all.find((d) => d.kind === "NetworkPolicy")!.spec.ingress).toContainEqual({ from: [{ podSelector: { matchLabels: { app: "console" } } }], ports: [{ port: 3001, protocol: "TCP" }] });
  });

  it("does not count as agent runs: a short grace period stands", () => {
    expect(grace(docs("terminationGracePeriodSeconds=60"))).toBe(60);
  });

  it("takes a built-in route's triggers as no agent route", () => {
    for (const name of BUILTIN_ROUTES.filter((n) => n !== "triage-group")) expect(grace(docs(`config.routes.${name}.triggers[0]=x`, "terminationGracePeriodSeconds=60")), name).toBe(60);
  });
});
