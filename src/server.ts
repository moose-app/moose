import { hostname } from "node:os";
import { webApi } from "@slack/bolt";
import type { Logger } from "pino";
import { createActions, type ActionService, type ActionSlack } from "./actions/index.js";
import { CREATE_TICKET, createTicketType, ticketSettled } from "./actions/create-ticket.js";
import { acceptTicket, ticketRun } from "./actions/ticket-tool.js";
import { createActionQueue } from "./entries/action-queue.js";
import { AGENT_TIMER, AgentDeliveries } from "./agents/deliveries.js";
import { subjectRecords } from "./agents/subjects.js";
import { followIssues, outputIssues, requiresIssues } from "./agents/outputs.js";
import type { Extension } from "./app/extension.js";
import { createA2a } from "./a2a/index.js";
import { bounded, builtIn, checkExtensions, Extensions } from "./app/extensions.js";
import { createWaker, wakeHandler, wakeKind } from "./app/wake.js";
import { S3ArtifactStore } from "./artifacts/index.js";
import { createCodeChanges, JOB_DONE } from "./code-changes/index.js";
import { mergeRequestFlow, openedRequests } from "./code-changes/store.js";
import { createLlm, type LlmClient } from "./llm/client.js";
import { createLlmModels, type LlmModels } from "./llm/models.js";
import { inputBudgetTokens, llmConfigured, type Config } from "./config/index.js";
import { routinePackIssues } from "./config/routines.js";
import { createPortServer, type PortServer, type Route } from "./entries/http.js";
import { createInternalApi } from "./entries/internal.js";
import { loadCases } from "./admission/cases.js";
import { createDecide } from "./admission/decide.js";
import { MemoryAdmissionCache, RedisAdmissionCache } from "./admission/cache.js";
import { AdmissionCommands } from "./admission/commands.js";
import { createAdmission } from "./admission/handler.js";
import { createHistory } from "./admission/history.js";
import { createLiveQueries } from "./mcp/promql.js";
import { AdmissionMetrics } from "./admission/metrics.js";
import { createRouter } from "./admission/route.js";
import { RedisAdmissionState } from "./admission/state.js";
import { CatalogMetrics } from "./catalog/metrics.js";
import { createCatalog } from "./catalog/store.js";
import { Database } from "./db/index.js";
import type { Poller } from "./db/poll.js";
import { createInbox, type InboxWorker } from "./inbox/index.js";
import { createDurableEntries } from "./entries/durable.js";
import { PgReplyOutbox } from "./replies/store.js";
import { createMetrics } from "./entries/metrics.js";
import { IdentityCommands } from "./identity/commands.js";
import { CANCEL_USAGE, createCancel, createCancelButton } from "./sessions/cancel.js";
import { SessionCommands } from "./sessions/commands.js";
import { createFlows } from "./sessions/flow-command.js";
import { Places } from "./sessions/places.js";
import { PgSessions } from "./sessions/pg.js";
import { createSessionLog, jobPlaceOf } from "./app/session-log.js";
import { runRecords } from "./sessions/log.js";
import { renderSessionLogMetrics } from "./sessions/metrics.js";
import { startRetention } from "./sessions/retention.js";
import { startWaking, woke } from "./sessions/waiting.js";
import { createTimerWorker, firedElsewhere, TIMER_EVENT, type TimerHandler } from "./timers/index.js";
import { RUN_TIMER, waitTool } from "./timers/tool.js";
import { PgTimers } from "./timers/store.js";
import { createGithubEntry, GITHUB_EVENT, type GithubEntry } from "./entries/github.js";
import { createGitlabEntry, GITLAB_EVENT, type GitlabEntry } from "./entries/gitlab.js";
import { createO2Entry } from "./entries/o2.js";
import { GithubApi } from "./integrations/github.js";
import { GitlabApi } from "./integrations/gitlab.js";
import { createConnectors } from "./entries/connector-queue.js";
import { createInvestigator } from "./investigate/access.js";
import { createCodeCalls } from "./investigate/calls.js";
import { CALLS_PATH } from "./investigate/protocol.js";
import { githubReplySender } from "./replies/github.js";
import { gitlabReplySender } from "./replies/gitlab.js";
import { jiraReplySender } from "./replies/jira.js";
import { createReplyDelivery } from "./replies/index.js";
import { combineConsults } from "./peers/combine.js";
import type { PeerRoute } from "./peers/contract.js";
import { createConfluence, createOutbox, type SlackApi } from "./outbox/index.js";
import { createRoutines, type Routines } from "./routines/period.js";
import { routineTypes, stepPackIssues } from "./routines/types.js";
import { createClusterReader } from "./cluster-reader/tool.js";
import { jobDoneHandler } from "./job-queue/done.js";
import { PgWorkspaceJobs } from "./job-queue/pg-store.js";
import { createJobQueue } from "./job-queue/queue.js";
import { createSlack } from "./entries/slack.js";
import { boltLogger } from "./entries/socket.js";
import { startMcp, type McpHub } from "./mcp/index.js";
import { commandRecords } from "./review/commands.js";
import { byProject } from "./review/hosts.js";
import { createReview } from "./review/index.js";
import { reviewRecords } from "./review/store.js";
import { Router } from "./router/index.js";
import { buildPeerRoutes, buildRoutes, hasAgentRoutes, type RegistryDeps } from "./router/registry.js";
import { createJobRunner, createRunManager, entryVersions, loadConfiguredSkillPacks, type RunManager } from "./runs/index.js";
import { createSkillExecutor } from "./sandbox/index.js";
import type { Slots } from "./sandbox/slots.js";
import { skillsFor } from "./skills/registry.js";
import type { SkillContext } from "./skills/types.js";
import { setAgentVersions } from "./telemetry/spans.js";
import { createRedis, redisReady, RedisDedupe, RedisSessionLock } from "./state/redis.js";
import type { SlackReader } from "./integrations/slack.js";
import { mayKeep, RuleTickets } from "./rule-tickets/index.js";
import { replayRule } from "./rule-tickets/replay.js";
import { ruleTicketRecords } from "./rule-tickets/store.js";
import { agentEvents, withPrimary } from "./triage/agent-events.js";
import { observers } from "./triage/observer.js";
import { CODE_FREE_SCHEMA, FULL_SCHEMA } from "./triage/output.js";
import { recordKey, TriageService } from "./triage/service.js";
import { PgIncidents } from "./triage/incidents.js";
import { o2Shortener } from "./triage/links.js";
import { eraseTriageRows, PgTriageState, triageRecords } from "./triage/pg-state.js";
import { MemoryTriageState, RedisTriageState } from "./triage/state.js";
import { triageSlack, type TriageWebApi } from "./triage/slack.js";
import { PgInbox } from "./inbox/pg.js";
import { createTasksApi, TASKS_PATH } from "./tasks/api.js";
import { TaskCommands } from "./tasks/commands.js";
import { PgTasks } from "./tasks/store.js";
import { HandoverCommands } from "./handover/commands.js";
import { createIncidentRecords } from "./incident-record/index.js";
import { PgIncidentRecords } from "./incident-record/store.js";
import { HttpJiraClient } from "./integrations/jira.js";
import { HttpOnyxClient, type OnyxClient } from "./integrations/onyx.js";
import { MemoryDraftStore, RedisDraftStore } from "./skills/ticket-create/drafts.js";
import { API_PREFIX } from "./write-controls/api.js";
import { Tickets } from "./tickets/index.js";
import { gateJira, gateOnyx } from "./write-controls/gate.js";
import { routerCommands } from "./write-controls/commands.js";
import { createWriteControls } from "./write-controls/index.js";

// Kubernetes sends SIGTERM then waits terminationGracePeriodSeconds (default 30s) before SIGKILL.
const DRAIN_TIMEOUT_MS = 20_000;
// A start that failed gives back what it opened within this, then reports why it failed.
const RELEASE_TIMEOUT_MS = 15_000;
// How long a `createApp` caller's stop waits for the background passes under way.
const PASS_TIMEOUT_MS = 5_000;

/** Stops everything once, however often it is called; resolves to the process's exit code. */
export type Shutdown = (sig: string, exitCode?: number, cause?: unknown) => Promise<number>;

export interface ServerOptions {
  cfg: Config;
  log: Logger;
  extensions?: readonly Extension[];
  /** Called before anything listens, with what stops the server, so that a signal during startup drains too. */
  onStoppable?: (shutdown: Shutdown) => void;
  /** Called when a shutdown, whatever started it, is done. Not after a failed start, which `startServer` throws. */
  onStopped?: (exitCode: number) => void | Promise<void>;
}

/** The bot, started. Throws when it cannot start, after giving back what it had opened. */
export async function startServer(o: ServerOptions): Promise<Shutdown> {
  const opened: (() => unknown)[] = [];
  try {
    return await start(o, opened);
  } catch (err) {
    // Most of what is awaited here holds no handle of its own: without this one the process could end before the error
    // is reported.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((r) => (timer = setTimeout(r, RELEASE_TIMEOUT_MS)));
    const release = async () => {
      for (const close of opened.reverse()) {
        try {
          await close();
        } catch (e) {
          o.log.warn({ err: e }, "failed to clean up after a failed start");
        }
      }
    };
    await Promise.race([release(), late]);
    clearTimeout(timer);
    throw err;
  }
}

/** Wires and starts everything. `opened`: what gives back what is open so far, should the rest fail. */
async function start(o: ServerOptions, opened: (() => unknown)[]): Promise<Shutdown> {
  const { cfg, log } = o;
  const checkedExtensions = await checkExtensions(o.extensions ?? [], cfg.extensions);

  // Optional integrations: the bot still starts without them and tells users what is missing.
  let llm: LlmClient | undefined;
  let routerLlm: LlmClient | undefined;
  let llmModels: LlmModels | undefined;
  if (llmConfigured(cfg.llm)) {
    const g = createLlmModels(cfg, {
      onBreakerChange: (model, state, cause) =>
        state === "closed"
          ? log.info({ model, breaker: state }, "llm model available again")
          : log.warn({ model, breaker: state }, cause === "budget" ? "llm model budget exceeded" : "llm model circuit breaker"),
    });
    llmModels = g;
    llm = createLlm(cfg, { llmModels: g });
    routerLlm = createLlm(cfg, { role: "router", llmModels: g });
    const chains = Object.fromEntries(g.policy.names().map((c) => [c, g.policy.steps(c).map((s) => (s.effort ? `${s.model.id}@${s.effort}` : s.model.id))]));
    log.info({ chains }, "llm configured");
    if (cfg.llm.chains && (cfg.llm.model || cfg.llm.routerModel)) {
      log.warn("llm.model / llm.routerModel (or LLM_MODEL / LLM_ROUTER_MODEL) are ignored because llm.chains is set");
    }
    if (!cfg.llm.chains && Object.keys(cfg.llm.models).length > 0) log.warn("llm.models is ignored without llm.chains");
  } else log.warn("no LLM configured (llm.model or llm.chains); requests cannot be routed until it is");
  // The endpoint is set up with the agent runs, which need the LLM; without one it would never listen.
  if (cfg.admission.enabled && !llmModels) throw new Error("admission.enabled needs an LLM (llm.model or llm.chains)");
  const agentNames = Object.keys(cfg.agents ?? {});
  if (agentNames.length && !llmModels) throw new Error("agents needs an LLM (llm.model or llm.chains)");

  let onyx: OnyxClient | undefined;
  if (cfg.onyx.baseUrl) {
    onyx = new HttpOnyxClient({
      baseUrl: cfg.onyx.baseUrl,
      ingestionPath: cfg.onyx.ingestionPath,
      searchPath: cfg.onyx.searchPath,
      ccPairId: cfg.onyx.ccPairId,
      apiKey: cfg.secrets.onyxApiKey,
    });
  } else log.warn("onyx.baseUrl is not set; knowledge collection is disabled");

  // Shared across replicas when configured; otherwise dedupe and session locks stay in this Pod.
  const pod = process.env.POD_NAME || hostname();
  const redis = cfg.secrets.redisUrl ? createRedis(cfg.secrets.redisUrl, cfg.bot.name, log) : undefined;
  if (redis) {
    opened.push(() => redis.disconnect());
    await redisReady(redis);
  }
  const sessionLock = redis && new RedisSessionLock(redis, log);
  // The artifact store for images of other teams' agents: one instance shared by extensions, agent routes and triage.
  const artifactFiles = cfg.artifacts.s3?.bucket ? new S3ArtifactStore({ bucket: cfg.artifacts.s3.bucket }) : undefined;

  // Process state (docs/design/019 §1). Not awaited: startup, admission and the O2 panel do not wait for it.
  const database = cfg.database && new Database({ url: cfg.secrets.databaseUrl!, poolSize: cfg.database.poolSize, queryTimeoutMs: cfg.database.queryTimeoutMs, log });
  void database?.start();
  if (database) opened.push(() => database.close());
  // Service catalog (docs/design/022-service-catalog.md): an invalid one stops startup here, except with admission, which
  // must keep answering without it (docs/design/013 §11).
  const catalog = createCatalog(cfg.catalog, log, cfg.admission.enabled);
  opened.push(() => catalog?.stop());
  // Stops and change freezes (docs/write-controls.md): with a database, every write below asks first.
  const writeControls = createWriteControls({
    cfg,
    db: database,
    post: (channel, text) => slackEntry.notifier.reply({ kind: "slack", channel }, text),
    log,
    catalog,
    withdrawn: async () => sessionLog?.noLongerAsked(),
  });
  if (writeControls && onyx) onyx = gateOnyx(onyx, writeControls.gate);
  /** The kinds of inbox event that this process handles, for all of its workers. */
  const known = new Set<string>();
  const inbox = database && createInbox({ db: database, cfg: cfg.inbox, holder: pod, known, log });
  const identity = database && new IdentityCommands({ db: database, cfg: cfg.identity, log });
  const retention = database && [
    startRetention(database, log),
    startRetention(database, log, new PgIncidentRecords()),
    startRetention(database, log, reviewRecords),
    startRetention(database, log, commandRecords),
    startRetention(database, log, ruleTicketRecords),
    startRetention(database, log, runRecords),
    startRetention(database, log, triageRecords),
    startRetention(database, log, subjectRecords),
  ];
  opened.push(() => retention?.forEach((r) => r.stop()));
  // Private network connectors (docs/design/027): a GitLab behind one is called through it, with its token.
  const connectors =
    Object.keys(cfg.connectors).length > 0
      ? createConnectors({
          keys: cfg.secrets.connectorKeys!,
          redis,
          // The entry is made below; the port listens after that.
          ...(cfg.gitlab?.via !== undefined && { webhook: { connector: cfg.gitlab.via, store: (ref) => gitlab!.relayed(ref) } }),
          pollWaitSec: cfg.peerRelay.pullWaitSec,
          isDraining: () => shuttingDown,
          log,
        })
      : undefined;
  opened.push(() => {
    connectors?.stop();
    connectors?.close();
  });
  // The investigation workspace (docs/design/036): read-only code calls from alert triages.
  const codeCalls = createCodeCalls({ cfg, redis, isDraining: () => shuttingDown, log });
  opened.push(() => codeCalls?.stop());
  // Config validation has made sure GitLab comes with the database.
  const gitlabApi =
    cfg.gitlab &&
    new GitlabApi({
      baseUrl: cfg.gitlab.baseUrl,
      token: cfg.secrets.gitlab!.token ?? "",
      ...(cfg.gitlab.via !== undefined && { fetch: connectors!.fetchVia(cfg.gitlab.via, cfg.gitlab.baseUrl) }),
    });
  const jiraClient =
    cfg.jira.baseUrl && cfg.secrets.jira
      ? new HttpJiraClient({ baseUrl: cfg.jira.baseUrl, flavor: cfg.jira.flavor, ...(cfg.secrets.jira.email && { email: cfg.secrets.jira.email }), token: cfg.secrets.jira.token })
      : undefined;
  const jira = jiraClient && writeControls ? gateJira(jiraClient, writeControls.gate) : jiraClient;
  const githubApi = cfg.github && new GithubApi({ ...cfg.github, privateKey: cfg.secrets.github!.privateKey });
  const replies =
    database &&
    createReplyDelivery({
      db: database,
      slackToken: cfg.secrets.slackBotToken,
      holder: pod,
      log,
      sessions: new PgSessions(),
      senders: {
        ...(gitlabApi && { gitlab: gitlabReplySender(gitlabApi, cfg.gitlab!.baseUrl) }),
        ...(githubApi && { github: githubReplySender(githubApi, cfg.github!.webUrl) }),
        ...(jira && { jira: jiraReplySender(jira) }),
      },
    });
  opened.push(() => replies?.stop(0));
  // Agents that may propose a ticket; config validation has made sure of the database and Jira.
  const ticketAgents = Object.fromEntries(Object.entries(cfg.agents ?? {}).flatMap(([name, a]) => (a.actions?.create_ticket ? [[name, a.actions.create_ticket]] : [])));
  const filing = Object.keys(ticketAgents).length > 0;
  // Made below, before anything here is due.
  let actions: ActionService | undefined;
  // Jira issues created once (docs/design/032 §4), for `create_ticket`. Without an agent that files, its rows are left alone.
  const issues = database && jira && new Tickets({ db: database, jira, log, settled: filing ? { [CREATE_TICKET]: ticketSettled(() => actions!) } : {} });
  // What happens in a session (docs/design/033-session-log.md): written by whatever it is given to below.
  const sessionLog = createSessionLog({ cfg, db: database, key: cfg.secrets.sessionLogKey, slack: () => slackReader, gitlab: gitlabApi, github: githubApi, log, onErase: eraseTriageRows });
  let gitlab: GitlabEntry | undefined;
  let gitlabPort: PortServer | undefined;
  let gitlabReconciler: Poller | undefined;
  let github: GithubEntry | undefined;
  let githubPort: PortServer | undefined;
  let githubReconciler: Poller | undefined;
  // Started once the handlers are registered; declared here for a shutdown that arrives first.
  let timers: Poller | undefined;
  /** What due timers do, by purpose. */
  const timerHandlers: Record<string, TimerHandler> = {};

  // Agents that events start (docs/agents.md): handed out by the entry, run by a worker of their own.
  const proposing = filing && { agents: ticketAgents, platforms: cfg.triage.platforms, log };
  const deliveries: AgentDeliveries | undefined =
    database &&
    new AgentDeliveries({
      cfg,
      db: database,
      inbox: inbox!.inbox,
      runs: () => runs,
      notifier: () => slackEntry.notifier,
      slack: () => slackReader,
      sessions: new PgSessions(),
      sessionLog,
      team: () => workspace(),
      current: withPrimary,
      ...(proposing && { actions: (run) => ticketRun(() => actions, proposing, run) }),
      log,
    });
  if (deliveries) timerHandlers[AGENT_TIMER] = deliveries.delayed;
  timerHandlers[RUN_TIMER] = (tx, t) => woke(tx, { kind: "timer", id: t.id });
  /** Has runs that could not go on after a wait look again. */
  let waking: Poller | undefined;
  let agentWorker: InboxWorker | undefined;
  let agentSweep: Poller | undefined;

  // Slack mentions, DMs and alerts through the inbox (inbox.slack, inbox.triage); with the database, stored events are
  // run even with both off.
  const durable =
    database &&
    createDurableEntries({
      db: database,
      inbox: inbox!.inbox,
      outbox: new PgReplyOutbox(),
      sessions: new PgSessions(),
      wake: () => replies!.wake(),
      holder: pod,
      known,
      switches: cfg.inbox,
      triage: () => triage,
      sessionLog,
      ...(agentNames.length && { agents: { deliveries: deliveries!, triage: cfg.triage } }),
      log,
    });
  const forgeMetrics = () => ({
    render: () => [...(gitlab?.render() ?? []), ...(github?.render() ?? []), ...(review?.render() ?? []), ...(connectors?.render() ?? []), ...(codeCalls?.render() ?? [])],
  });
  const hasForgeMetrics = gitlab || github || connectors || codeCalls;
  const inboxMetrics = { render: () => [...inbox!.worker.render([...(durable ? [durable.worker] : []), ...(agentWorker ? [agentWorker] : [])]), ...(agentNames.length ? deliveries!.render() : [])] };

  // The task center: the Slack command, and the API the console and other callers read.
  const tasks = database && new PgTasks({ jobs: new PgWorkspaceJobs(sessionLog), timers: new PgTimers(), inbox: new PgInbox() });
  const taskCommands = database && new TaskCommands({ db: database, tasks: tasks!, log, emailDomains: cfg.identity.emailDomains });

  const sessionCommands =
    database &&
    new SessionCommands({
      db: database,
      tasks: tasks!,
      cfg,
      sessionLog,
      onErase: eraseTriageRows,
      log,
    });

  // Where a flow stands (docs/design/034 §4): `flow` in Slack, and the count of those that are stuck.
  const flows =
    database &&
    createFlows({
      db: database,
      places: sessionLog?.places ?? new Places({ slack: () => slackReader, gitlab: gitlabApi, github: githubApi, log }),
      jobPlace: jobPlaceOf(cfg),
      opened: openedRequests,
      approvers: (a) => actions?.awaits(a) ?? "nobody: actions are off",
      cfg,
      log,
    });
  opened.push(() => flows?.stop());

  // One spelling per project for those only a `group/*` covers: records and session keys are by path.
  const gitlabSpelled = [...(cfg.gitlab?.projects ?? []), ...Object.values(cfg.codeChanges?.repos ?? {}).map((r) => r.project), ...(cfg.review?.projects ?? [])];

  // Change code on request (docs/code-changes.md). Config validation has made sure of the database, GitLab and SREs.
  const codeChanges =
    cfg.codeChanges &&
    createCodeChanges({
      cfg: cfg.codeChanges,
      botName: cfg.bot.name,
      sre: cfg.writeControls.sre,
      gitlabUrl: cfg.gitlab!.baseUrl,
      api: new GitlabApi({
        baseUrl: cfg.gitlab!.baseUrl,
        token: cfg.secrets.gitlabPublishToken ?? "",
        ...(cfg.gitlab!.via !== undefined && { fetch: connectors!.fetchVia(cfg.gitlab!.via, cfg.gitlab!.baseUrl, "publish") }),
      }),
      commentBot: () => gitlabApi!.me(),
      db: database!,
      jobs: new PgWorkspaceJobs(sessionLog),
      sessions: new PgSessions(),
      outbox: new PgReplyOutbox(),
      mayWrite: writeControls!.mayClaim,
      sessionLog,
      log,
    });
  let pipelineWatch: Poller | undefined;
  let reviewWatch: Poller | undefined;
  const handover =
    cfg.handover.enabled && database
      ? new HandoverCommands({
          db: database,
          tasks: tasks!,
          outbox: new PgReplyOutbox(),
          wake: () => replies!.wake(),
          ...(llm && { llm }),
          memory: async (messages, botUserId) => triage?.threadMemory(messages, botUserId),
          allowedUsers: cfg.slack.allowedUsers,
          emailDomains: cfg.identity.emailDomains,
          log,
        })
      : undefined;
  let reminders: Poller | undefined;
  const incidentRecords = createIncidentRecords({
    cfg,
    db: database,
    llm,
    onyx: () => onyx,
    gate: writeControls?.gate,
    memory: async (messages, botUserId) => triage?.threadMemory(messages, botUserId),
    log,
  });

  // Cards are posted once, within the minute a card is claimed for: no retries, no waiting out a rate limit.
  const cardPoster = new webApi.WebClient(cfg.secrets.slackBotToken, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 10_000 }) as unknown as ActionSlack;
  const groupReader = new webApi.WebClient(cfg.secrets.slackBotToken, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 2_500 }) as unknown as ActionSlack;
  const restarts = createActions({
    cfg,
    db: database,
    writeControls,
    catalog,
    ...(filing && {
      types: [createTicketType({ db: database!, tickets: issues!, jira: jira!, outbox: new PgReplyOutbox(), agents: ticketAgents, accept: acceptTicket(deliveries!, cfg.triage.platforms) })],
      agents: Object.fromEntries(Object.entries(ticketAgents).map(([name, s]) => [name, { actions: { [CREATE_TICKET]: { mode: s.mode, approvers: s.approvers } } }])),
    }),
    slack: () => slackEntry.app.client as unknown as ActionSlack,
    poster: () => cardPoster,
    groups: () => groupReader,
    sessionLog,
    log,
    verify: { reader: () => clusterReader, hub: () => mcp },
  });
  actions = restarts?.service;
  const ticketCreation = issues?.start();
  opened.push(() => ticketCreation?.stop());
  let followUps: Poller | undefined;
  const skills = skillsFor(cfg, !!catalog);
  log.info({ skills: skills.map((s) => s.name), disabled: cfg.skills.disabled }, "skills registered");

  // Merge request review (docs/code-review.md). Config validation has made sure of the database, GitLab and a runner.
  const review =
    cfg.review && cfg.review.mode !== "off"
      ? createReview({
          cfg: cfg.review,
          ...(cfg.gitlab && { gitlabUrl: cfg.gitlab.baseUrl }),
          ...(cfg.github && { github: cfg.github }),
          api: byProject({ gitlab: gitlabApi, github: githubApi, githubRepos: cfg.github?.repos ?? [] }),
          spelled: gitlabSpelled,
          db: database!,
          jobs: new PgWorkspaceJobs(sessionLog),
          sessions: new PgSessions(),
          outbox: new PgReplyOutbox(),
          mayWrite: writeControls!.mayClaim,
          recordFlow: mergeRequestFlow,
          ...(catalog && { catalog }),
          ...(jira && { jira }),
          log,
        })
      : undefined;

  // Alert triage (docs/design/006-alert-triage.md): started with the agent runs below, when triage.enabled. Read by the
  // Slack entry on each alert event.
  let triage: TriageService | undefined;
  // What the triages say of their alerts' rules (docs/design/032), started with triage when ruleTickets is on.
  let ruleTickets: RuleTickets | undefined;
  let ruleReplays: Poller | undefined;
  let slackReader: SlackReader | undefined;
  // Slack `admission release|off|on|review`: set with the admission endpoint below.
  let admissionCommands: AdmissionCommands | undefined;
  // Agent runs (the O2 entry, routines' internal API and agent routes): started below; routes read it on each request.
  let runs: RunManager | undefined;
  const tickets: SkillContext["tickets"] = jira && {
    jira,
    drafts: redis ? new RedisDraftStore(redis, log) : new MemoryDraftStore(),
    projects: cfg.jira.projects,
    issueTypes: cfg.jira.issueTypes,
    labels: cfg.jira.labels,
    createdBy: cfg.jira.createdBy,
    maxDuplicates: cfg.jira.maxDuplicates,
  };
  // Set below, as the entry is made: the routes of other teams' agents are known only once extensions are set up.
  let addPeerRoutes!: (peers: readonly PeerRoute[]) => void;
  let workspace!: () => Promise<string | undefined>;
  const slackEntry = createSlack(
    cfg,
    log,
    ({ notifier, slack }) => {
      slackReader = slack;
      const deps: RegistryDeps = {
        cfg,
        skills,
        notifier,
        triage: () => triage,
        admission: () => admissionCommands,
        identity: () => identity,
        tasks: () => taskCommands,
        codeChanges: () => codeChanges,
        ...(handover && { handover: () => ({ run: (t) => handover.run(t, slack) }) }),
        ...(sessionCommands && { session: () => ({ run: (t) => sessionCommands.run(t, slack) }) }),
        ...(flows && { flow: () => ({ run: (t) => flows.run(t, slack) }) }),
        ...(incidentRecords && { incidentRecord: () => ({ run: (t) => incidentRecords.run(t, slack) }) }),
        actions: () => actions,
        runs: () => runs,
        slack,
        log,
        sessionLog,
        ...(agentNames.length && { deliveries }),
        ...(sessionLog && database && { waiting: { tool: (part) => waitTool({ db: database, timers: new PgTimers() }, part), cancel: createCancelButton({ db: database, sessionLog, cfg, log }) } }),
        ...(artifactFiles && { files: artifactFiles }),
        context: () =>
          llm && {
            notifier,
            slack,
            llm,
            onyx,
            tickets,
            catalog,
            log,
            botName: cfg.bot.name,
            allowPrivateChannels: cfg.slack.allowPrivateChannels,
            attachments: {
              enabled: cfg.attachments.enabled,
              maxFileBytes: Math.floor(cfg.attachments.maxFileMb * 1024 * 1024),
              maxFiles: cfg.attachments.maxFiles,
              maxTextChars: cfg.attachments.maxTextChars,
              summarize: cfg.attachments.summarize,
            },
            maxSearchResults: cfg.onyx.maxResults,
            maxInputTokens: inputBudgetTokens(cfg.llm),
            charsPerToken: cfg.llm.charsPerToken,
          },
      };
      const routes = buildRoutes(deps);
      addPeerRoutes = (peers) => void routes.push(...buildPeerRoutes(deps, peers, routes));
      workspace = async () => (await slack.botWorkspace?.())?.teamId;
      return new Router({
        botName: cfg.bot.name,
        notifier,
        llm: routerLlm,
        slack,
        commands: [...routerCommands(writeControls), ...(sessionLog ? [CANCEL_USAGE] : [])],
        triageChannels: cfg.triage.enabled ? cfg.triage.channels : [],
        log,
        routes,
      });
    },
    redis && new RedisDedupe(redis, pod, log),
    () => triage,
    writeControls?.command,
    durable,
    sessionLog && createCancel({ db: database!, sessionLog, cfg, log }),
  );
  if (actions?.takesReactions) slackEntry.takeReactions();
  // Agent runs: MCP tools, the sandbox and the skill packs behind the run manager. The O2 entry and routines' internal
  // API share the in-cluster port (o2Gateway.port), routed by path.
  let mcp: McpHub | undefined;
  let port: PortServer | undefined;
  let routines: Routines | undefined;

  // What runs outside dials out to: cluster readers, action executors, job runners, connectors, and the relay routes of
  // what is plugged in below. It works without agent runs.
  let relayPort: PortServer | undefined;
  let jobQueue: ReturnType<typeof createJobQueue> | undefined;

  // Config validation has made sure callers come with the database.
  const tasksApi = Object.keys(cfg.tasksApi.callers).length > 0 ? createTasksApi({ keys: cfg.secrets.tasksApiKeys!, cfg, db: database!, tasks: tasks!, flows: flows!, log }) : undefined;
  // The in-cluster port's APIs that need no agent run.
  const apiRoutes: Record<string, Route> = {
    ...(writeControls?.api && { [API_PREFIX]: writeControls.api }),
    ...(tasksApi && { [TASKS_PATH]: tasksApi.route }),
  };

  // Other teams' agents over A2A (docs/design/031) are plugged in as an extension is.
  const a2a = createA2a({ cfg, ...(inbox && { db: database!, sessions: createWaker({ extension: "a2a", inbox: inbox.inbox }) }), sessionLog, log });
  const extensions = new Extensions([...checkedExtensions, ...(a2a ? [builtIn("a2a", a2a)] : [])], {
    log,
    bot: {
      name: cfg.bot.name,
      pod,
      pullWaitSec: cfg.peerRelay.pullWaitSec,
      captureContent: cfg.telemetry.captureContent,
      ...(cfg.mcp.servers.some((m) => m.auth === "requester") && { requesterIssuer: cfg.mcp.requester.issuer ?? cfg.bot.name }),
    },
    secrets: cfg.secrets,
    ...(inbox && { db: database!, inbox: inbox.inbox }),
    ...(redis && { redis }),
    ...(artifactFiles && { files: artifactFiles }),
  });
  let shuttingDown = false;
  let stopping: Promise<number> | undefined;
  const shutdown: Shutdown = (sig, exitCode = 0, cause) => {
    if (stopping) return stopping;
    log.info({ sig, ...(cause !== undefined && { err: cause }) }, "shutting down");
    return (stopping = stopAll(exitCode).then(async (code) => {
      await o.onStopped?.(code);
      return code;
    }));
  };
  /** `maxDrainMs`: 0 after a failed start, which waits for nothing. */
  async function stopAll(exitCode: number, maxDrainMs = Infinity): Promise<number> {
    shuttingDown = true;
    const within = (ms: number) => Math.min(ms, maxDrainMs);
    let code = exitCode;
    // First, and beside everything below: from here on no extension's relay route hands out more work. The database is still open.
    const extensionsStopped = extensions.stop();
    // No further claim. An action the bot runs is done once: one cut short is left unknown, so it is waited for below.
    const actionsStopped = actions && bounded(actions.stop(), within(DRAIN_TIMEOUT_MS));
    // No further tick. A process that exits does not wait for the one under way: the next Pod's covers what it leaves,
    // and a check cut short is taken up again once its claim runs out. `createApp`'s caller lives on, so there they are
    // waited for below, before what they use is closed.
    const passes: (Promise<unknown> | undefined)[] = [followUps?.stop(), actions?.swept];
    jobQueue?.stop();
    connectors?.stop();
    codeCalls?.stop();
    passes.push(...(retention ?? []).map((r) => r.stop()));
    catalog?.stop();
    port?.drain();
    tasksApi?.stop();
    relayPort?.drain();
    gitlabPort?.drain();
    githubPort?.drain();
    passes.push(
      githubReconciler?.stop(),
      reminders?.stop(),
      gitlabReconciler?.stop(),
      pipelineWatch?.stop(),
      reviewWatch?.stop(),
      ruleReplays?.stop(),
      agentSweep?.stop(),
      waking?.stop(),
      flows?.stop(),
    );
    try {
      await slackEntry.stop(); // stop accepting new events
    } catch (err) {
      // After a failed start Slack may never have started, which is no news.
      if (maxDrainMs > 0) log.error({ err }, "failed to stop cleanly");
      code = 1;
    }
    // Slack tasks are short, except an agent route's, which waits for its run and posts the answer: with agent routes they
    // get agent.drainSec too, which the pod's grace period must cover.
    // Routine periods are interrupted at once, not failed: their lease is released and the fire command submits the
    // period again, to a Pod that is not going away.
    const drainBy = Date.now() + within(cfg.agent.drainSec * 1000);
    const [tasksDone, runsDone, periodsDone, triagesDone, inboxDone, repliesDone, eventsDone, agentsDone, , ticketsDone, actionsDone, extensionsDone, passesDone] = await Promise.all([
      slackEntry.drain(within(hasAgentRoutes(cfg, extensions.peerRoutes) ? cfg.agent.drainSec * 1000 : DRAIN_TIMEOUT_MS)),
      runs?.drain(within(cfg.agent.drainSec * 1000)) ?? true,
      routines?.drain(within(DRAIN_TIMEOUT_MS)) ?? true,
      triage?.drain(within(cfg.agent.drainSec * 1000)) ?? true,
      inbox?.worker.drain(within(DRAIN_TIMEOUT_MS)) ?? true,
      // Stops claiming at once: what the runs still write, another Pod delivers.
      replies?.stop(within(DRAIN_TIMEOUT_MS)) ?? true,
      // Stored events' runs are triages and agent routes: they get as long as those.
      durable?.worker.drain(within(runs ? cfg.agent.drainSec * 1000 : DRAIN_TIMEOUT_MS)) ?? true,
      agentWorker?.drain(within(cfg.agent.drainSec * 1000)) ?? true,
      timers?.stop(),
      // Longer than a pass: a call to Jira cut short leaves a ticket nobody knows of, to be searched for.
      ticketCreation ? bounded(ticketCreation.stop(), within(DRAIN_TIMEOUT_MS)) : undefined,
      actionsStopped,
      extensionsStopped,
      o.onStopped ? undefined : bounded(Promise.all(passes), within(PASS_TIMEOUT_MS)),
    ]);
    // What those left in the background.
    await (deliveries && bounded(deliveries.settled(), drainBy - Date.now()));
    deliveries?.unfinished();
    if (passesDone === "timeout") log.warn("background passes still running after the drain timeout");
    if (!tasksDone) {
      log.warn("timed out waiting for in-flight tasks");
      code = 1;
    }
    if (!periodsDone) {
      log.warn("routine periods still going after the drain timeout");
      code = 1;
    }
    if (!runsDone) {
      log.warn("agent runs still going after agent.drainSec were aborted");
      code = 1;
    }
    if (!inboxDone || !eventsDone || !agentsDone) {
      log.warn("inbox runs still going after the drain timeout were handed back");
      code = 1;
    }
    if (!triagesDone) {
      log.warn("alert triages still going after agent.drainSec");
      code = 1;
    }
    if (!repliesDone) {
      log.warn("replies still being delivered after the drain timeout");
      code = 1;
    }
    if (ticketsDone === "timeout") {
      log.warn("a ticket still being created after the drain timeout; it will be searched for");
      code = 1;
    }
    if (actionsDone === "timeout") {
      log.warn("an action still running after the drain timeout; it ends as unknown, for a person to resolve");
      code = 1;
    }
    if (!extensionsDone) code = 1;
    await port?.close();
    await relayPort?.close();
    await gitlabPort?.close();
    await githubPort?.close();
    await sessionLock?.releaseAll();
    connectors?.close();
    redis?.disconnect();
    await database?.close().catch((err: unknown) => log.warn({ err }, "failed to close the database pool"));
    await mcp?.close().catch((err: unknown) => log.warn({ err }, "failed to close MCP clients"));
    return code;
  }
  // It closes all of the above too. A start that fails while a signal's shutdown is under way ends the process at once.
  opened.length = 0;
  opened.push(() => (stopping ? !o.onStopped && stopping : (stopping = stopAll(1, 0))));
  o.onStoppable?.(shutdown);

  await extensions.setup();
  Object.assign(apiRoutes, extensions.routes);
  // Before Slack starts: nothing has been routed yet.
  addPeerRoutes(extensions.peerRoutes);
  const portOwner = Object.entries({ "slack.port": cfg.slack.port, "o2Gateway.port": cfg.o2Gateway.port, "gitlab.port": cfg.gitlab?.port, "github.port": cfg.github?.port }).find(
    ([, p]) => p === cfg.peerRelay.port,
  )?.[0];
  // Config validation sees the bot's own users of the relay port, not an extension's.
  if (portOwner && Object.keys(extensions.relayRoutes).length > 0)
    throw new Error(`peerRelay.port (${cfg.peerRelay.port}) must differ from ${portOwner}: ${Object.keys(extensions.relayRoutes).join(", ")} is served on it`);
  // Before a port listens or the bot takes work: a start that is slow or fails has taken nothing on.
  await extensions.start();
  // A signal came while they were set up or started: open nothing more.
  if (stopping) return shutdown;

  // The GitLab entry: its own port, so that exposing the webhook exposes nothing else.
  if (cfg.gitlab) {
    gitlab = createGitlabEntry({
      cfg: cfg.gitlab,
      spelled: gitlabSpelled,
      secret: cfg.secrets.gitlab!.webhookSecret,
      api: gitlabApi!,
      db: database!,
      inbox: inbox!.inbox,
      sessions: new PgSessions(),
      outbox: new PgReplyOutbox(),
      recordFlow: mergeRequestFlow,
      sessionLog,
      log,
      ...(codeChanges && { fix: codeChanges.fix }),
      ...(review && { review }),
    });
    inbox!.worker.handle(GITLAB_EVENT, gitlab.handler);
  }
  // The GitHub entry, likewise on its own port.
  if (cfg.github) {
    github = createGithubEntry({
      cfg: cfg.github,
      secret: cfg.secrets.github!.webhookSecret,
      api: githubApi!,
      db: database!,
      inbox: inbox!.inbox,
      sessions: new PgSessions(),
      outbox: new PgReplyOutbox(),
      sessionLog,
      log,
      ...(review && { review }),
    });
    inbox!.worker.handle(GITHUB_EVENT, github.handler);
  }
  if (codeChanges || review) {
    const byKind = { ...(codeChanges && { code: codeChanges.handler }), ...(review && { review: review.handler, command: review.commandHandler }) };
    inbox!.worker.handle(JOB_DONE, jobDoneHandler({ db: database!, jobs: new PgWorkspaceJobs(sessionLog), byKind, log }));
  }

  // Clusters' read-only components (docs/design/020-cluster-reader.md) dial out to the relay port.
  const clusterReader = createClusterReader({ cfg, redis, isDraining: () => shuttingDown, log });
  const clusterRoutes: Record<string, Route> = clusterReader ? { "/clusters/v1/": clusterReader.route } : {};

  // The job queue's runners (docs/design/019 §2) dial out to that port too.
  const runnerNames = Object.keys(cfg.jobQueue.runners);
  // Config validation has made sure runners come with the database.
  if (runnerNames.length > 0) {
    jobQueue = createJobQueue({
      runners: cfg.secrets.runners!,
      db: database!,
      jobs: new PgWorkspaceJobs(sessionLog),
      inbox: inbox!.inbox,
      mayClaim: writeControls!.mayClaim,
      isDraining: () => shuttingDown,
      sessionLog,
      log,
    });
  }
  const jobRoutes: Record<string, Route> = jobQueue ? { "/runners/v1/": jobQueue.route } : {};
  // The clusters' action executors (docs/actions.md) too.
  const executorKeys = cfg.secrets.executorKeys ?? {};
  const actionQueue = actions && Object.keys(executorKeys).length > 0 ? createActionQueue({ keys: executorKeys, actions, isDraining: () => shuttingDown, log }) : undefined;
  const executorRoutes: Record<string, Route> = actionQueue ? { "/executors/v1/": actionQueue.route } : {};
  const connectorRoutes: Record<string, Route> = connectors ? { "/connectors/v1/": connectors.route } : {};
  const codeCallRoutes: Record<string, Route> = codeCalls ? { [`${CALLS_PATH}/`]: codeCalls.route } : {};
  const dialInRoutes = { ...clusterRoutes, ...jobRoutes, ...executorRoutes, ...connectorRoutes, ...codeCallRoutes, ...extensions.relayRoutes };
  if (Object.keys(dialInRoutes).length > 0) {
    // While the bot stops, each route says itself what it still takes: results of work under way go on until close.
    relayPort = createPortServer({ routes: dialInRoutes, log, name: "relay", drainAnswers503: false });
    await relayPort.listen(cfg.peerRelay.port);
    log.info({ port: cfg.peerRelay.port, paths: Object.keys(dialInRoutes) }, "relay listening");
  }
  for (const { name, onWake } of extensions.wakes) {
    inbox!.worker.handle(wakeKind(name), wakeHandler({ extension: name, onWake, outbox: new PgReplyOutbox(), sessions: new PgSessions(), team: workspace, goOn: durable!.storeArrival, sessionLog }));
  }
  const peerConsult = combineConsults(extensions.consults, log);
  if (jobQueue) {
    jobQueue.start();
    log.info({ port: cfg.peerRelay.port, runners: runnerNames }, "job runners may connect");
  }
  if (actionQueue) log.info({ port: cfg.peerRelay.port, clusters: Object.keys(executorKeys) }, "action executors may connect");
  if (connectors) log.info({ port: cfg.peerRelay.port, connectors: Object.keys(cfg.connectors), via: cfg.gitlab?.via }, "connectors may connect");
  if (codeCalls) log.info({ port: cfg.peerRelay.port, repos: Object.keys(cfg.investigate!.repos) }, "the investigation workspace's executor may connect");
  if (clusterReader) log.info({ port: cfg.peerRelay.port, clusters: Object.keys(cfg.clusterReaders.clusters), entries: cfg.clusterReaders.entries }, "cluster readers may connect");

  if (cfg.o2Gateway.enabled || cfg.jobsApi.enabled || hasAgentRoutes(cfg, extensions.peerRoutes) || agentNames.length > 0) {
    if (!llmModels) {
      log.error("o2Gateway, jobsApi or an agent route is configured but no LLM is; agent runs are not started");
    } else {
      const index = await loadConfiguredSkillPacks(cfg, log);
      const packIssues = [...routinePackIssues(cfg.routines, (p) => index.get(p)?.sandbox !== undefined), ...stepPackIssues(cfg, index)];
      if (packIssues.length) throw new Error(`invalid routines: ${packIssues.join("; ")}`);
      const agents = cfg.agents ?? {};
      const inChannels = extensions.peerRoutes.filter((r) => r.allowedChannels.length || !r.allowedDmUsers.length).map((r) => r.name);
      const whereIssues = [
        ...followIssues(agents, ["triage", ...Object.keys(cfg.routes), ...agentNames, ...Object.keys(cfg.a2a.agents)], inChannels),
        // An answer that source code may have shaped is told without its texts: a `where` on one would never match.
        ...outputIssues(agents, (agent) => (agent !== "triage" ? undefined : cfg.investigate ? CODE_FREE_SCHEMA : FULL_SCHEMA)),
        ...requiresIssues(agents, (p) => index.get(p)),
      ];
      if (whereIssues.length) throw new Error(`invalid agents: ${whereIssues.join("; ")}`);
      const versions = entryVersions(cfg, index);
      setAgentVersions(versions);
      log.info({ versions }, "agent versions");
      mcp = await startMcp(cfg, log);
      const executor = createSkillExecutor(cfg, index, log);
      runs = createRunManager(cfg, {
        llmModels,
        index,
        log,
        mcp,
        executor,
        ...(clusterReader && { tools: clusterReader.tools, guard: clusterReader.guard }),
        ...(sessionLock && { sessionLock }),
        ...(peerConsult && { peers: peerConsult }),
      });
      if (agentNames.length) agentWorker = deliveries!.worker(index, durable!.handler, pod, { known });
      const routes: Record<string, Route> = { ...apiRoutes };
      let jobSlots: Slots | undefined;
      let admissionMetrics: AdmissionMetrics | undefined;
      let admission: { key: string; handle: ReturnType<typeof createAdmission> } | undefined;
      if (cfg.o2Gateway.enabled)
        routes["/o2_agent/"] = createO2Entry({
          cfg: cfg.o2Gateway,
          key: cfg.secrets.o2AgentKey!,
          runs,
          log,
          ...(cfg.agent.images.enabled && { images: { limits: cfg.agent.images, sees: (chain: string) => llmModels.policy.sees(chain) } }),
        }).route;
      // Triage's and admission's view of the firings: the duplicate check reads what triage has reported.
      const shared = cfg.triage.enabled ? (redis ? new RedisTriageState(redis, log) : new MemoryTriageState()) : undefined;
      // Config validation has made sure of the database.
      const triageState = shared && cfg.sessionLog.triage ? new PgTriageState(database!, shared, log) : shared;
      if (cfg.jobsApi.enabled) {
        const g = llmModels;
        const r = runs;
        const jobs = createJobRunner({ cfg, runs, log, modelAvailable: () => g.policy.steps("job").some((s) => s.breaker.state !== "open") });
        jobSlots = jobs.slots;
        // The period records' store; config validation has made sure there is one when there are routines.
        const bucket = cfg.artifacts.s3?.bucket;
        if (bucket && Object.keys(cfg.routines).length > 0) {
          const toConfluence = Object.entries(cfg.routines)
            .filter(([, r]) => r.delivery.confluence)
            .map(([n]) => n);
          if (toConfluence.length && !cfg.secrets.confluence)
            log.warn({ routines: toConfluence }, "CONFLUENCE_EMAIL or CONFLUENCE_WRITE_TOKEN is not set: these routines' Confluence targets will fail");
          const outbox = createOutbox({
            cfg,
            // Its own client: a bounded retry, since a post retried after Slack got it shows up twice.
            slack: new webApi.WebClient(cfg.secrets.slackBotToken, { retryConfig: { retries: 2 }, timeout: 30_000, logger: boltLogger(log) }) as unknown as SlackApi,
            ...(cfg.outbox.confluence && cfg.secrets.confluence && { confluence: createConfluence({ baseUrl: cfg.outbox.confluence.baseUrl, ...cfg.secrets.confluence }, writeControls?.gate) }),
            log,
          });
          routines = createRoutines({
            outbox,
            cfg,
            store: new S3ArtifactStore({ bucket }),
            // The engine's steps take the same jobsApi.concurrency slots as runJob, one step or run at a time.
            jobs,
            executor,
            types: routineTypes(index),
            holder: pod,
            log,
            isDraining: () => r.isDraining,
          });
        }
        if (cfg.admission.enabled) {
          const m = (admissionMetrics = new AdmissionMetrics());
          const cache = redis ? new RedisAdmissionCache(redis, log) : new MemoryAdmissionCache();
          const state = new RedisAdmissionState(redis, log);
          const decide = createDecide({
            cfg: cfg.admission,
            history: createHistory({
              hub: mcp,
              serverFor: (org) => cfg.o2Gateway.orgs[org],
              cacheSec: cfg.admission.checks.historyCacheSec,
              timeoutMs: cfg.admission.checks.queryTimeoutMs,
              captureContent: cfg.telemetry.captureContent,
              log,
            }),
            state,
            ...(cfg.admission.cases.dir && { cases: loadCases(cfg.admission.cases.dir) }),
            ...(triageState && { triage: triageState }),
            ...(cfg.admission.model.enabled && llm && { llm }),
            outputTokens: cfg.llm.outputTokens.admission,
            ...((cfg.admission.model.liveCheck.enabled || cfg.admission.checks.recovered.enabled) && {
              live: createLiveQueries({ hub: mcp, serverFor: (org) => cfg.o2Gateway.orgs[org], captureContent: cfg.telemetry.captureContent, log }),
            }),
            onTripwire: () => m.tripwireOpened(),
            log,
          });
          admission = {
            key: cfg.secrets.admissionKey!,
            handle: createAdmission({ cfg: cfg.admission, metrics: m, log, decide, pod, cache, ...(redis && { redis }), ...(catalog && { route: createRouter({ catalog, log }) }) }),
          };
          admissionCommands = new AdmissionCommands({
            operators: cfg.admission.operators,
            cache,
            state,
            log,
          });
        }
        routes["/internal/"] = createInternalApi({ keys: cfg.secrets.jobKeys ?? {}, jobs, log, ...(routines && { routines }), ...(admission && { admission }) }).route;
      }
      if (cfg.triage.enabled) {
        const bucket = cfg.artifacts.s3?.bucket;
        if (!bucket) log.warn("triage: artifacts.s3 is not set; run records and ratings are only logged");
        // Config validation has made sure of the database.
        if (cfg.ruleTickets.mode !== "off" && database) {
          const hub = mcp;
          ruleTickets = new RuleTickets({
            cfg,
            db: database,
            replay: (f) => replayRule({ hub, captureContent: cfg.telemetry.captureContent }, f),
            allowed: (channel) => mayKeep(cfg, slackReader!, channel),
            idOf: (e) => recordKey(e),
            log,
          });
          log.info({ mode: cfg.ruleTickets.mode, project: cfg.ruleTickets.project, channels: cfg.ruleTickets.channels }, "rule tickets enabled: nothing is filed, results are recorded only");
        }
        const told = [...(ruleTickets ? [ruleTickets] : []), ...(agentNames.length ? [agentEvents(deliveries!)] : [])];
        triage = new TriageService({
          cfg,
          runs,
          slack: ((direct) => durable?.triageSlack(direct) ?? direct)(triageSlack(slackEntry.app.client as unknown as TriageWebApi)),
          state: triageState!,
          ...(bucket && { store: new S3ArtifactStore({ bucket }) }),
          ...(artifactFiles && { files: artifactFiles }),
          ...(versions.triage && { version: versions.triage }),
          captureContent: cfg.telemetry.captureContent,
          shorten: o2Shortener(cfg.mcp.servers, process.env),
          ...(clusterReader && { clusters: clusterReader }),
          ...(codeCalls && { code: createInvestigator({ cfg: cfg.investigate!, calls: codeCalls, hub: mcp, captureContent: cfg.telemetry.captureContent, maxChars: cfg.agent.toolOutputChars, log }) }),
          ...(cfg.triage.grouping.enabled && database && { incidents: new PgIncidents(database, new PgSessions()) }),
          // Only counts in the catalog's metrics, as admission's routing does.
          ...(catalog && {
            serviceOf: (e) => {
              const { lookup } = catalog.route({ ...e.groupLabels, alertname: e.alertName });
              return lookup.matched ? lookup.service.name : undefined;
            },
          }),
          ...(actions && Object.keys(cfg.actions.clusters).length > 0 && { proposals: actions }),
          ...(told.length && { observer: observers(told) }),
          sessionLog,
          log,
        });
        log.info({ channels: cfg.triage.channels, platforms: cfg.triage.platforms }, "triage enabled");
      }
      const metrics = createMetrics({
        runs,
        capacity: cfg.agent.concurrency.total,
        ...(jobSlots && { jobSlots }),
        ...(admissionMetrics && { admission: admissionMetrics }),
        ...(cfg.catalog.path && { catalog: catalog?.metrics ?? new CatalogMetrics(true) }),
        ...(database && { database }),
        // Two workers, one set of series: counters summed.
        ...(inbox && { inbox: inboxMetrics }),
        ...(flows && { flows }),
        ...(hasForgeMetrics && { forge: forgeMetrics() }),
        ...(cfg.sessionLog.runs !== "off" && { sessionLog: { render: renderSessionLogMetrics } }),
        ...(ruleTickets && { ruleTickets }),
        ...(actions && { actions }),
        extensions,
        draining: () => shuttingDown,
      });
      port = createPortServer({ routes, log, name: "agent api", metrics });
      await port.listen(cfg.o2Gateway.port);
      log.info({ port: cfg.o2Gateway.port, o2: cfg.o2Gateway.enabled, jobsApi: cfg.jobsApi.enabled, orgs: cfg.o2Gateway.orgs, routines: Object.keys(cfg.routines) }, "agent api listening");
    }
  }

  // Without agent runs the port has these APIs alone: stopping writes and reading tasks need no model.
  if (!port && Object.keys(apiRoutes).length > 0) {
    const metrics = createMetrics({
      ...(actions && { actions }),
      ...(database && { database }),
      ...(inbox && { inbox: inboxMetrics }),
      ...(flows && { flows }),
      ...(hasForgeMetrics && { forge: forgeMetrics() }),
      extensions,
      draining: () => shuttingDown,
    });
    port = createPortServer({ routes: apiRoutes, log, name: "api", metrics });
    await port.listen(cfg.o2Gateway.port);
    log.info({ port: cfg.o2Gateway.port, paths: Object.keys(apiRoutes) }, "api listening");
  }
  if (tasksApi) log.info({ port: cfg.o2Gateway.port, callers: Object.keys(cfg.tasksApi.callers) }, "task api enabled");
  if (gitlab) {
    // With `gitlab.via` and no webhook secret, comments arrive through the connector alone.
    if (cfg.secrets.gitlab!.webhookSecret) {
      gitlabPort = createPortServer({ routes: { "/gitlab/": gitlab.route }, log, name: "gitlab webhook" });
      await gitlabPort.listen(cfg.gitlab!.port);
    }
    gitlabReconciler = gitlab.startReconciling();
    log.info({ ...(gitlabPort && { port: cfg.gitlab!.port }), ...(cfg.gitlab!.via !== undefined && { via: cfg.gitlab!.via }), projects: cfg.gitlab!.projects }, "gitlab entry listening");
  }
  if (github) {
    githubPort = createPortServer({ routes: { "/github/": github.route }, log, name: "github webhook" });
    await githubPort.listen(cfg.github!.port);
    githubReconciler = github.startReconciling();
    log.info({ port: cfg.github!.port, repos: cfg.github!.repos }, "github entry listening");
  }
  inbox?.worker.handle(TIMER_EVENT, firedElsewhere(timerHandlers, log));
  // After the handlers are registered.
  inbox?.worker.start();
  pipelineWatch = codeChanges?.startWatching();
  reviewWatch = review?.startWatching();
  ruleReplays = ruleTickets?.start();
  durable?.worker.start();
  agentSweep = deliveries?.start();
  if (cfg.sessionLog.runs === "resume" && database) {
    waking = startWaking(database, log);
  }
  agentWorker?.start();
  actions?.start();
  followUps = restarts?.followUps?.start();
  timers = inbox && createTimerWorker({ db: database!, timers: new PgTimers(), handlers: timerHandlers, log });
  reminders = handover?.startReminders();
  await slackEntry.start((err) => void shutdown("slack-token-refused", 1, err));
  log.info({ port: cfg.slack.port, bot: cfg.bot.name, mode: cfg.slack.mode }, "moose started");
  return shutdown;
}
