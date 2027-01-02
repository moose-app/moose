import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { pathPatternError } from "../guardrails/paths.js";
import { a2aIssues, a2aSchema, a2aTokens } from "./a2a.js";
import { agentsIssues, agentsSchema } from "./agents.js";
import { codeChangesIssues, codeChangesSchema } from "./code-changes.js";
import { connectorsIssues, connectorsSchema } from "./connectors.js";
import { investigateIssues, investigateSchema } from "./investigate.js";
import { reviewIssues, reviewSchema } from "./review.js";
import { actionsIssues, actionsSchema, executorClusters } from "./actions.js";
import { githubSchema } from "./github.js";
import { gitlabSchema, spellingIssues } from "./gitlab.js";
import { handoverSchema } from "./handover.js";
import { incidentRecordSchema } from "./incident-record.js";
import { identitySchema } from "./identity.js";
import { catalogSchema } from "./catalog.js";
import { inboxSchema } from "./inbox.js";
import { sessionLogKey, sessionLogSchema } from "./session-log.js";
import { clusterKeys, clusterReadersSchema } from "./cluster-readers.js";
import { credentialId, inboundCredentials } from "./credentials.js";
import { codingSchema } from "./harness.js";
import { jobQueueSchema, runnerAccess } from "./job-queue.js";
import { tasksApiKeys, tasksApiSchema } from "./tasks.js";
import { ruleTicketsIssues, ruleTicketsSchema } from "./rule-tickets.js";
import { artifactsSchema, outboxSchema, routineIssues, routinesSchema } from "./routines.js";
import { writeControlsIssues, writeControlsSchema } from "./write-controls.js";

export { ROUTINE_NAME, type Routine } from "./routines.js";

export const EFFORTS = ["none", "low", "medium", "high", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
export const CHAINS = ["agent", "job", "gate", "summary"] as const;
export type ChainName = (typeof CHAINS)[number];
/** Where an agent run comes from; budgets and default skill packs are set per source. */
export const RUN_SOURCES = ["o2", "slack", "job", "triage"] as const;
/** `event`: an agent that an event started; it gets what its definition names, so no list of entries has it. */
export type RunSource = (typeof RUN_SOURCES)[number] | "event";
/** Routes the bot ships with (src/router/routes.ts); `routes.<name>` may only add triggers to them. */
export const BUILTIN_ROUTES = [
  "kb-collect",
  "kb-files",
  "kb-ask",
  "triage",
  "triage-followup",
  "triage-group",
  "admission",
  "ticket-create",
  "service-owner",
  "identity",
  "tasks",
  "handover",
  "incident-record",
  "code-change",
  "action",
  "session",
  "flow",
] as const;
/** An O2 org identifier (the `{org}` of its API paths). */
export const O2_ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Callers of the internal API (`jobsApi.callers`); the caller a key belongs to is the run's source. */
export const JOB_CALLERS = ["job"] as const satisfies readonly RunSource[];
export type JobCaller = (typeof JOB_CALLERS)[number];

const effortSchema = z.enum(EFFORTS);

const admissionReason = z.enum(["flapping", "collection_down", "duplicate", "recovered", "known_case", "deferred", "model", "recently_sent"]);
const deferSchema = z.object({
  enabled: z.boolean().default(false),
  sec: z.number().int().positive().default(300),
  p1Sec: z.number().int().positive().default(120),
  maxSec: z.number().int().positive().default(900),
});
const deferSec = z.number().int().positive();

// Per-gateway quirks (pi-ai `compat`), for the whole gateway (llm.compat) or one model (llm.models.<key>.compat).
const compatSchema = z.object({
  // e.g. LiteLLM needs supportsStore: false.
  supportsStore: z.boolean().optional(),
  // With `reasoning: true` pi-ai sends the system prompt as a "developer" message. OpenAI-compatible
  // gateways that don't know that role drop it without an error, so every call silently loses its
  // instructions (and the untrusted-input rules). "system" works everywhere, so it is the default.
  supportsDeveloperRole: z.boolean().optional(),
  supportsReasoningEffort: z.boolean().optional(),
  supportsUsageInStreaming: z.boolean().optional(),
  // How the effort reaches the gateway: "openai" (reasoning_effort), "deepseek" (thinking + reasoning_effort),
  // "qwen", "chat-template", ... (see pi-ai). Unset: reasoning_effort when supportsReasoningEffort is on.
  thinkingFormat: z.enum(["openai", "openrouter", "deepseek", "together", "baseten", "zai", "qwen", "chat-template", "qwen-chat-template", "string-thinking", "ant-ling"]).optional(),
});

const gatewayName = z
  .string()
  .regex(/^[a-z][a-z0-9-]*$/, "lowercase letters, digits and dashes")
  .refine((n) => n !== "default", "default is reserved: the base gateway");
const gatewaySchema = z.object({
  baseUrl: z.string().url(),
  // Env var holding the gateway's key; keys never come from the config file. Only LLM_* names may be referenced.
  apiKeyEnv: z.string().regex(/^LLM_[A-Z0-9_]+$/, "an LLM_ prefixed env var name (LLM_[A-Z0-9_]+)"),
});

const modelSchema = z.object({
  // Model id on the gateway.
  id: z.string().min(1),
  // Only OpenAI-compatible gateways today; the field is here so another API is a config change.
  api: z.literal("openai-completions").default("openai-completions"),
  // Extra gateway in llm.gateways; unset: llm.baseUrl and LLM_API_KEY.
  gateway: z.string().min(1).optional(),
  // USD per 1M tokens (pi-ai's Model.cost unit); default all 0.
  cost: z
    .object({
      input: z.number().nonnegative().default(0),
      output: z.number().nonnegative().default(0),
      cacheRead: z.number().nonnegative().default(0),
      cacheWrite: z.number().nonnegative().default(0),
    })
    .prefault({}),
  // Defaults to llm.reasoning. A chain entry with an effort other than "none" needs a reasoning model.
  reasoning: z.boolean().optional(),
  // Takes image input (OpenAI-style image_url parts). Defaults to llm.vision. Not detected: the operator's claim.
  vision: z.boolean().optional(),
  // Per-model overrides of llm.contextWindow / llm.maxTokens; unset falls back to the global value.
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  // Per-model sampling temperature; null sends none. Unset falls back to llm.temperature.
  temperature: z.number().min(0).max(2).nullable().optional(),
  // Merged over llm.compat.
  compat: compatSchema.optional(),
  // Gateway value per pi-ai thinking level, e.g. { max: max } to allow "max"; null marks a level unsupported.
  thinkingLevelMap: z.partialRecord(z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]), z.string().nullable()).optional(),
  // Extra request fields per effort, merged after llm.extraBody, e.g. { none: { chat_template_kwargs: { enable_thinking: false } } }.
  effortBody: z.partialRecord(effortSchema, z.record(z.string(), z.unknown())).optional(),
});

// effort: reasoning effort of every step; finalEffort: of the last step of a tool-using agent run.
// Unset effort sends no reasoning setting at all, leaving the gateway's default.
const chainEntrySchema = z.object({
  model: z.string().min(1),
  effort: effortSchema.optional(),
  finalEffort: effortSchema.optional(),
});
const chainSchema = z.array(chainEntrySchema).min(1);

// A reference to a chain: one of CHAINS or an extra name in llm.chains.
const chainRef = z.string().min(1);

const fileSchema = z
  .object({
    bot: z.object({ name: z.string().min(1).default("moose") }).prefault({}),
    slack: z
      .object({
        // events-http: Slack POSTs events to /slack/events (public HTTPS URL; SLACK_SIGNING_SECRET).
        // socket: outbound WebSocket to Slack, no inbound events (SLACK_APP_TOKEN, scope connections:write).
        mode: z.enum(["events-http", "socket"]).default("events-http"),
        // events-http: the Events server; socket: only /healthz.
        port: z.number().int().default(3000),
        // empty = every public channel the bot is a member of
        allowedChannels: z.array(z.string()).default([]),
        // empty = everyone in the workspace
        allowedUsers: z.array(z.string()).default([]),
        // Record threads from private channels too (bot must be invited; needs groups:read + groups:history).
        // Off by default: KB entries are visible to everyone who can search the KB. DMs are never recorded.
        allowPrivateChannels: z.boolean().default(false),
      })
      .prefault({}),
    skills: z
      .object({
        // Skills to leave out (kb-collect, kb-files, kb-ask), e.g. while one is not good enough yet. They are
        // not registered: the router does not offer them and their buttons stop working. Unknown names fail at startup.
        disabled: z.array(z.string()).default([]),
      })
      .prefault({}),
    // The route registry beyond the built-in routes (BUILTIN_ROUTES; skills.disabled leaves a code skill out). A built-in
    // name takes only more `triggers`; a new name is an agent route: a Slack request answered by an agent run with its
    // `packs`, and only the MCP servers in `mcp` (none by default), for the channels and users it allows. Triggers are
    // regexes matched against the whole request after the mention, case-insensitive, checked before the router's LLM.
    routes: z
      .record(
        z
          .string()
          .regex(/^[a-z][a-z0-9-]*$/, "a route name is lowercase letters, digits and dashes")
          // The router LLM answers "none" for no route.
          .refine((n) => n !== "none", "none is reserved: the router's answer for no route"),
        z.strictObject({
          description: z.string().min(1).optional(),
          packs: z.array(z.string().min(1)).optional(),
          // The model chain of an agent route's runs; unset: agent.
          chain: chainRef.optional(),
          mcp: z.array(z.string().min(1)).default([]),
          triggers: z.array(z.string().min(1)).default([]),
          // Where an agent route may be started, on top of slack.allowedChannels / allowedUsers, by who reads its answer:
          // in a channel anyone in allowedChannels (meant for private channels), in a DM the users in allowedDmUsers.
          // Neither set: open wherever the bot answers. Either set: closed wherever they don't open it.
          allowedChannels: z.array(z.string().min(1)).default([]),
          allowedDmUsers: z.array(z.string().min(1)).default([]),
          // Send every reply of the route as an ephemeral message visible only to the asker (in a channel thread; a DM
          // replies normally). Required when the route lists a server with auth "requester", unless it is DM-only.
          ephemeral: z.boolean().default(false),
          // Hosts whose http(s) links may stay in an answer of a route that lists a server with auth "requester". Any
          // other http(s) URL, and any Slack <url|text> link, is replaced with "[link removed]" before posting.
          linkHosts: z.array(z.string().min(1)).default([]),
          // Its runs may wait, without a process, and go on by themselves: they get the tool `wait`. Needs inbox.slack
          // and sessionLog.runs resume; not for a route with an answer for the asker alone. Switch it on once every Pod
          // has it.
          waits: z.boolean().optional(),
          // The action types the route may propose, and who approves each (docs/actions.md). Only the routes `triage` and
          // `action` among the built-in ones take it; an agent route proposes only what is listed here.
          actions: z
            .record(
              z.string().regex(/^[a-z][a-z0-9_]*$/, "an action type's name"),
              z.strictObject({
                approvers: z
                  .array(z.string().regex(/^[UWS][A-Z0-9]+$/, "a Slack user or user group id"))
                  .min(1)
                  .optional(),
              }),
            )
            .optional(),
        }),
      )
      .default({}),
    // Agents that events start (docs/agents.md). Needs database, inbox.triage and an LLM.
    agents: agentsSchema,
    // ticket-create: a ticket drafted from a Slack thread, created in Jira only when someone clicks Create. Off without
    // baseUrl. Secrets from env: JIRA_API_TOKEN (and JIRA_EMAIL with flavor cloud); use a service account with only
    // browse + create rights in the listed projects.
    jira: z
      .object({
        baseUrl: z.string().url().optional(),
        // cloud: REST v3, Basic email:token, ADF descriptions. datacenter: REST v2, Bearer personal access token.
        flavor: z.enum(["cloud", "datacenter"]).default("cloud"),
        // Projects a ticket may go to: the first is the default; the draft names one of them, never another.
        projects: z
          .array(z.string().regex(/^[A-Z][A-Z0-9_]*$/, "a Jira project key, e.g. OPS"))
          .min(1)
          .default(["SRE"]),
        // Issue type names exactly as Jira spells them.
        issueTypes: z.object({ task: z.string().default("Task"), story: z.string().default("Story"), bug: z.string().default("Bug") }).prefault({}),
        // Category labels the draft must choose one from (label -> when to use it); empty: no label is added.
        // A Jira label has no whitespace: one with a space would be refused at every Create.
        labels: z.record(z.string().regex(/^\S+$/, "a Jira label has no whitespace"), z.string()).default({}),
        // Who may click Create: the person who asked only (default), or anyone in the thread's channel.
        createdBy: z.enum(["requester", "channel"]).default("requester"),
        // Open tickets shown as possible duplicates.
        maxDuplicates: z.number().int().min(0).max(10).default(3),
      })
      .prefault({}),
    onyx: z
      .object({
        baseUrl: z.string().url().optional(),
        ingestionPath: z.string().default("/api/ingestion"),
        searchPath: z.string().default("/api/search"),
        ccPairId: z.number().int().default(1),
        // Sections fetched from Onyx to answer one question.
        maxResults: z.number().int().positive().default(8),
      })
      .prefault({}),
    // Slack files (PDF, Word, Excel, PowerPoint, text, HTML) read into the KB alongside recorded threads.
    attachments: z
      .object({
        enabled: z.boolean().default(true),
        maxFileMb: z.number().positive().default(25),
        // Per request; the rest are listed as skipped.
        maxFiles: z.number().int().positive().default(10),
        // Extracted text kept per file.
        maxTextChars: z.number().int().positive().default(600_000),
        // One LLM call per file writes a catalogue entry (what it is, contents, key facts) stored with its text.
        summarize: z.boolean().default(true),
      })
      .prefault({}),
    // Any OpenAI-compatible endpoint (OpenAI, LiteLLM, vLLM, an internal AI gateway, ...), driven by pi-ai.
    // baseUrl / model / routerModel can also be set with LLM_BASE_URL / LLM_MODEL / LLM_ROUTER_MODEL; the key only via LLM_API_KEY.
    llm: z
      .object({
        baseUrl: z.string().url().default("https://api.openai.com/v1"),
        // Single-model setup: one model for everything. Ignored when `chains` is set.
        model: z.string().min(1).optional(),
        // Optional smaller/faster model (same gateway and key) for intent routing; defaults to `model`.
        routerModel: z.string().min(1).optional(),
        // Extra OpenAI-compatible gateways, referenced by a model's `gateway` (never named "default").
        gateways: z.record(gatewayName, gatewaySchema).default({}),
        // Models on the gateway, by a local key that chains refer to.
        models: z.record(z.string().min(1), modelSchema).default({}),
        // Models per use, tried in order (the next one when a model's breaker is open). Unset: built from
        // `model` / `routerModel` with no effort, which is exactly the single-model behaviour.
        // Any further name is a chain that routes, o2Gateway or triage can point an agent run at.
        chains: z.object({ agent: chainSchema, job: chainSchema, gate: chainSchema, summary: chainSchema }).catchall(chainSchema).optional(),
        failover: z
          .object({
            // Agent runs stream; a request with no first token (text, thinking or tool call) by then is aborted
            // and retried like a gateway error.
            firstTokenTimeoutSec: z.number().positive().default(30),
            // Per model: `failures` within `windowSec` open it; after `cooldownSec` one probe call is let through.
            breaker: z
              .object({
                failures: z.number().int().positive().default(5),
                windowSec: z.number().positive().default(60),
                cooldownSec: z.number().positive().default(120),
              })
              .prefault({}),
          })
          .prefault({}),
        contextWindow: z.number().int().positive().default(128_000),
        maxTokens: z.number().int().positive().default(8192),
        reasoning: z.boolean().default(false),
        // Whether the models (or, with `chains`, the ones without their own `vision`) take image input.
        vision: z.boolean().default(false),
        // A one-shot call's deadline, retries included; agent runs abort a stream that stalls this long.
        timeoutMs: z.number().int().positive().default(60_000),
        maxRetries: z.number().int().min(0).default(2),
        compat: compatSchema.extend({ supportsDeveloperRole: z.boolean().default(false) }).prefault({}),
        // Extra JSON fields added to every chat request, for gateway-specific switches, e.g. turning off
        // thinking on a reasoning model: { chat_template_kwargs: { enable_thinking: false } }.
        extraBody: z.record(z.string(), z.unknown()).prefault({}),
        // Sampling temperature for every call. Some reasoning models only accept their own default; set the
        // gateway's required value here, or drop it with `null`.
        temperature: z.number().min(0).max(2).nullable().default(0),
        // Output budget (tokens) per kind of call. Reasoning models spend it thinking too, so give them room.
        outputTokens: z
          .object({
            router: z.number().int().positive().default(200), // pick a skill: one small JSON object
            admission: z.number().int().positive().default(200), // alert admission: one small JSON object
            notes: z.number().int().positive().default(1500), // working notes for one part of a long thread
            summary: z.number().int().positive().default(3000), // thread summary (the whole KB entry)
            fileSummary: z.number().int().positive().default(1200), // description, contents, key facts of a file
            answer: z.number().int().positive().default(1200), // kb-ask answer
            ticket: z.number().int().positive().default(1500), // ticket-create: one draft (summary, description, labels)
            handover: z.number().int().positive().default(1500), // handover: one note of seven short fields
            incidentRecord: z.number().int().positive().default(3000), // incident record: one draft of five sections
          })
          .prefault({}),
        // Prompt budget for summaries and answers, in tokens. Default: half the context window minus the
        // summary output budget, so it follows the model (see `inputBudgetTokens`).
        summarizeMaxInputTokens: z.number().int().positive().optional(),
        // Rough size of a token in characters, to turn token budgets into character budgets.
        charsPerToken: z.number().positive().default(4),
      })
      .superRefine((llm, ctx) => {
        for (const [key, m] of Object.entries(llm.models)) {
          if (m.gateway !== undefined && !Object.hasOwn(llm.gateways, m.gateway)) {
            ctx.addIssue({
              code: "custom",
              path: ["models", key, "gateway"],
              message: `unknown gateway "${m.gateway}" (not in llm.gateways)`,
            });
          }
        }
        for (const [name, chain] of Object.entries(llm.chains ?? {})) {
          if (!/^[a-z][a-z0-9-]*$/.test(name)) {
            ctx.addIssue({ code: "custom", path: ["chains", name], message: "a chain name is lowercase letters, digits and dashes" });
          }
          chain.forEach((entry, i) => {
            const path = ["chains", name, i, "model"];
            const model = llm.models[entry.model];
            if (!model) return ctx.addIssue({ code: "custom", path, message: `unknown model "${entry.model}" (not in llm.models)` });
            const thinks = [entry.effort, entry.finalEffort].some((e) => e !== undefined && e !== "none");
            if (thinks && !(model.reasoning ?? llm.reasoning)) {
              ctx.addIssue({ code: "custom", path, message: `model "${entry.model}" is not a reasoning model; only effort "none" applies` });
            }
            // Agent runs (agent, job, extra chains) stream through pi-ai, which lowers a level the model does not
            // map; "max" must be mapped.
            const max = [entry.effort, entry.finalEffort].includes("max");
            if (name !== "gate" && name !== "summary" && max && typeof model.thinkingLevelMap?.max !== "string") {
              ctx.addIssue({ code: "custom", path, message: `model "${entry.model}" needs thinkingLevelMap.max for effort "max" in the ${name} chain` });
            }
          });
        }
      })
      .prefault({}),
    // Tool-using agent runs (RunManager): budgets, concurrency and the skill packs each entry starts with.
    agent: z
      .object({
        // Skill packs whose SKILL.md is in the system prompt of every run from that entry (o2, slack, job, triage).
        entries: z.partialRecord(z.enum(RUN_SOURCES), z.array(z.string().min(1))).default({}),
        // Images attached to a question (O2 panel paste; docs/design/012). Off by default: needs a vision model in the
        // O2 assistant's chain (checked at startup). An image over a limit is left out and the model is told, not the run failed.
        images: z
          .object({
            enabled: z.boolean().default(false),
            maxCount: z.number().int().positive().default(4),
            maxBytes: z
              .number()
              .int()
              .positive()
              .default(5 * 1024 * 1024),
            maxTotalBytes: z
              .number()
              .int()
              .positive()
              .default(12 * 1024 * 1024),
          })
          .prefault({}),
        // Tool-calling turns per run; then the model answers with what it has.
        maxSteps: z.number().int().positive().default(30),
        // Wall clock per run, by entry. The last `finalReserveSec` are kept for the final answer.
        wallClockSec: z
          .object({
            slack: z.number().positive().default(360),
            o2: z.number().positive().default(600),
            job: z.number().positive().default(900),
            triage: z.number().positive().default(600),
            // Agents that events start; `agents.<name>.budget` may lower it.
            event: z.number().positive().default(600),
          })
          .prefault({}),
        finalReserveSec: z.number().nonnegative().default(90),
        // Prompt budget of one request; the oldest tool outputs are stubbed out first.
        maxInputTokens: z.number().int().positive().default(100_000),
        concurrency: z
          .object({
            // Runs at once across all entries; more wait in a FIFO queue.
            total: z.number().int().positive().default(4),
            // Runs at once per Pod of agents that events start: they neither wait for nor take one of `total`.
            subscribed: z.number().int().positive().default(2),
            // Per user (or per session when the user is unknown).
            perUserPerHour: z.number().int().positive().default(20),
            // Emails not counted against perUserPerHour (e.g. an eval runner); total still applies.
            exemptUsers: z.array(z.string().trim().toLowerCase().min(1)).default([]),
          })
          .prefault({}),
        // On shutdown, how long running runs may finish; keep below terminationGracePeriodSeconds.
        drainSec: z.number().positive().default(640),
        // One MCP tool output, after redaction; longer output is cut and the model is told to narrow the query.
        toolOutputChars: z.number().int().positive().default(16_000),
        // Enforced by the tool guard on SearchSQL and PrometheusRangeQuery calls, direct or through tools_call.
        queryLimits: z
          .object({
            // A query without a time range gets the last `defaultRangeSec`; one longer than `maxRangeSec` is refused.
            defaultRangeSec: z.number().int().positive().default(3600),
            maxRangeSec: z
              .number()
              .int()
              .positive()
              .default(30 * 86_400),
            // SQL without a LIMIT gets `sqlDefaultLimit`; a LIMIT above `sqlMaxLimit` is refused.
            sqlDefaultLimit: z.number().int().positive().default(100),
            sqlMaxLimit: z.number().int().positive().default(1000),
            // PromQL range queries: points per series at most.
            promMaxPoints: z.number().int().min(2).default(1000),
          })
          .superRefine((q, ctx) => {
            // A default above its limit would make every query that relies on the default fail the check.
            if (q.defaultRangeSec > q.maxRangeSec) ctx.addIssue({ code: "custom", path: ["defaultRangeSec"], message: "must not exceed maxRangeSec" });
            if (q.sqlDefaultLimit > q.sqlMaxLimit) ctx.addIssue({ code: "custom", path: ["sqlDefaultLimit"], message: "must not exceed sqlMaxLimit" });
          })
          .prefault({}),
      })
      .prefault({}),
    // MCP servers (Streamable HTTP) whose allowlisted tools the agent gets, named <server>__<tool>.
    mcp: z
      .object({
        servers: z
          .array(
            z.object({
              // Prefix of the tool names; no underscores, so the first "__" in a tool name ends the server name.
              name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes"),
              url: z.string().url(),
              // Request headers whose values come from env vars, e.g. { Authorization: O2_MCP_AUTH }. Never the value itself.
              headersFromEnv: z.record(z.string().min(1), z.string().min(1)).default({}),
              // Only these tools (names as the server lists them) are offered to the model.
              allowTools: z.array(z.string().min(1)).min(1),
              // O2 tools_call: the inner tool must be listed here; without it every tools_call is refused.
              innerAllow: z.array(z.string().min(1)).optional(),
              // Of those, and of innerAllow's, the ones that only read, or that may run twice: called again when a run goes on
              // after a lost Pod and nobody knows whether the call ran (sessionLog.runs: resume).
              repeatable: z.array(z.string().min(1)).default([]),
              // Per tool, the values a parameter may take, e.g. { alerting_manage_rules: { operation: [list, get] } }.
              // Also applies to the inner tool of a tools_call.
              argAllow: z.record(z.string().min(1), z.record(z.string().min(1), z.array(z.string()).min(1))).default({}),
              // Per tool, the path patterns a parameter must match, e.g. { gateway_get: { path: ["/api/v1/items/", "/api/{kind}/{id}"] } }.
              // Literal segments and {name} placeholders (one path segment each); a trailing / matches anything under it,
              // as long as the value has no traversal, encoded escapes, query or fragment. Also applies to tools_call's inner
              // tool. Defense in depth: the MCP server's own allowlist is the boundary.
              argPatternAllow: z.record(z.string().min(1), z.record(z.string().min(1), z.array(z.string().min(1)).min(1))).default({}),
              // service (default): one shared client for every run, with `headersFromEnv`.
              // requester: per-request signed JWT naming the Slack user who asked; never the shared client or env headers.
              auth: z.enum(["service", "requester"]).default("service"),
              // The JWT aud a requester server expects; default the server's name.
              audience: z.string().min(1).optional(),
            }),
          )
          .default([])
          .superRefine((servers, ctx) => {
            const seen = new Set<string>();
            servers.forEach((s, i) => {
              if (seen.has(s.name)) ctx.addIssue({ code: "custom", path: [i, "name"], message: `duplicate MCP server "${s.name}"` });
              seen.add(s.name);
              if (s.auth === "requester" && Object.keys(s.headersFromEnv).length > 0) {
                ctx.addIssue({ code: "custom", path: [i, "headersFromEnv"], message: `MCP server "${s.name}": auth "requester" cannot also set headersFromEnv` });
              }
              for (const tool of s.repeatable) {
                if (tool === "tools_call")
                  ctx.addIssue({ code: "custom", path: [i, "repeatable"], message: `MCP server "${s.name}": list the tools that tools_call may run again, not tools_call itself` });
                else if (!s.allowTools.includes(tool) && !s.innerAllow?.includes(tool))
                  ctx.addIssue({ code: "custom", path: [i, "repeatable"], message: `MCP server "${s.name}": ${tool} is in neither allowTools nor innerAllow` });
              }
              for (const [tool, params] of Object.entries(s.argPatternAllow)) {
                for (const [param, patterns] of Object.entries(params)) {
                  patterns.forEach((p, j) => {
                    const why = pathPatternError(p);
                    if (why) {
                      ctx.addIssue({ code: "custom", path: [i, "argPatternAllow", tool, param, j], message: `pattern ${JSON.stringify(p)} ${why}` });
                    }
                  });
                }
              }
            });
          }),
        // Signing for servers with auth "requester" (env MCP_REQUESTER_SIGNING_KEY, optionally
        // MCP_REQUESTER_NEXT_SIGNING_KEY: Ed25519 PKCS#8 PEM).
        requester: z
          .object({
            // JWT iss; default bot.name. No other token may carry it.
            issuer: z.string().min(1).optional(),
            // JWT lifetime (exp - iat), seconds; the signer caps it at 60 and the MCP server refuses more.
            tokenTtlSec: z.number().int().min(5).max(60).default(30),
            // Email domains a requester may belong to, e.g. ["example.com"]; compared case-insensitively against the
            // domain of the email in the asker's Slack profile. Required (non-empty) when any server has auth "requester".
            emailDomains: z.array(z.string().min(1)).default([]),
          })
          .prefault({}),
        // Arguments of one call, as JSON.
        maxArgChars: z.number().int().positive().default(16_000),
        connectTimeoutSec: z.number().positive().default(10),
        callTimeoutSec: z.number().positive().default(60),
        // A server that is down is retried in the background, backing off up to this.
        reconnectMaxSec: z.number().positive().default(300),
      })
      .prefault({}),
    // Skill packs (Agent Skills: <pack>/SKILL.md + references/) mounted read-only. Only these files are loaded.
    skillPacks: z
      .object({
        dir: z.string().min(1).optional(),
        // Whole packs: SKILL.md and every file under references/.
        packs: z.array(z.string().min(1)).default([]),
        // Single reference files of other packs, relative to the pack's references/ (e.g. data/x.json).
        refs: z.record(z.string().min(1), z.array(z.string().min(1))).default({}),
        maxFileKb: z.number().positive().default(256),
      })
      .prefault({}),
    // Where skill-pack commands run (§13 of the design). Only packs whose front matter declares `sandbox` may run
    // anything, and only the declared tools, hosts, credentials and limits. Nothing ever runs in this process.
    sandbox: z
      .object({
        // none: every execution is refused. local: the executor sidecar in the Pod (executor/README.md).
        backend: z.enum(["none", "local"]).default("none"),
        // The executor's unix socket, on an emptyDir shared with the sidecar.
        socket: z.string().min(1).default("/run/executor/exec.sock"),
        // Executions in flight at once: the executor's EXECUTOR_MAX_CONCURRENCY (the chart sets it from
        // executor.maxConcurrency). More wait here in arrival order instead of getting the executor's 429 busy.
        maxConcurrency: z.number().int().positive().default(4),
        // Longest wait for a slot; then the call fails as busy without running. The command's own deadline starts
        // only when it is sent.
        queueTimeoutSec: z.number().positive().max(3600).default(30),
        // Read tools (MCP) take `save_as`, and run_skill_command takes `files` (docs/design/034 §6).
        dataFiles: z.boolean().default(false),
      })
      .superRefine((s, ctx) => {
        if (s.dataFiles && s.backend === "none") ctx.addIssue({ code: "custom", path: ["dataFiles"], message: "needs sandbox.backend local" });
      })
      .prefault({}),
    // The OpenObserve AI assistant entry (docs/design/002-o2-gateway-contract.md): O2 forwards each chat turn here and
    // pipes the SSE answer to the panel. Its own port, for in-cluster callers only; the key is O2_AGENT_API_KEY.
    o2Gateway: z
      .object({
        enabled: z.boolean().default(false),
        port: z.number().int().min(1).max(65535).default(3001),
        // O2 org identifier -> MCP server that queries it, e.g. { default: o2, <org id>: o2prod }. Decides the run's
        // default org, and which queries get the panel's "View in Logs" button (only the current org's).
        orgs: z.record(z.string().regex(O2_ORG_ID, "an O2 org identifier"), z.string().min(1)).default({}),
        // Whose identity a run queries O2 with. service: every org's MCP server with its configured (service account)
        // headers. user: the asker's own, from the x-o2-user-token O2 signs for each turn; the run gets only the page
        // org's server, and a turn without a usable token is refused (503 user_auth_unavailable), never served as the
        // service account.
        auth: z.enum(["service", "user"]).default("service"),
        // auth user: a turn whose token has less than this left (after a 30 s margin) is refused, before the stream
        // and again when it leaves the queue; a run that starts in time gets its wall clock cut to the token's life.
        minUserTokenSec: z.number().int().positive().default(120),
        // Request body (the turn's history and page context); larger is refused.
        maxBodyKb: z.number().int().positive().default(4096),
        // Earlier turns kept for the model, newest first; older ones are dropped.
        maxHistoryChars: z.number().int().positive().default(48_000),
        // Runs waiting for a slot (all entries); beyond it a turn is refused with 429 turn_limit instead of queued.
        maxQueued: z.number().int().positive().default(8),
        // The model chain of the assistant's runs; unset: agent.
        chain: chainRef.optional(),
      })
      .prefault({}),
    // The internal API for routines (`POST /internal/v1/runs`, docs/design/003-internal-run-api.md), on the O2
    // entry's port (o2Gateway.port), which it opens even when the O2 entry is off. In-cluster callers only.
    jobsApi: z
      .object({
        enabled: z.boolean().default(false),
        // Who may call, by name: the name is the run's source; the Bearer key comes from the env var named here.
        callers: z.partialRecord(z.enum(JOB_CALLERS), z.object({ keyFromEnv: z.string().min(1) })).default({}),
        // Runs of routines (and, later, their sandbox steps) at once in this process. Apart from
        // agent.concurrency.total, so a routine never takes a slot from an interactive question, nor the other way.
        concurrency: z.number().int().positive().default(1),
      })
      .superRefine((j, ctx) => {
        if (j.enabled && Object.keys(j.callers).length === 0) ctx.addIssue({ code: "custom", path: ["callers"], message: "jobsApi.enabled needs at least one caller" });
      })
      .prefault({}),
    // Alert admission (docs/design/013-alert-admission.md): `POST /internal/v1/admissions` on the jobsApi port, with its own key.
    admission: z
      .object({
        enabled: z.boolean().default(false),
        keyFromEnv: z.string().min(1).default("O2_ADMISSION_KEY"),
        // The decision deadline is min(deadline_ms, maxDeadlineMs) - marginMs.
        marginMs: z.number().int().nonnegative().default(300),
        maxDeadlineMs: z.number().int().positive().default(3000),
        // Requests in flight; beyond it a request is answered admit (reason busy), not queued.
        concurrency: z.number().int().positive().default(32),
        // Slack user ids (U/W) who may run `admission release|off|on|review`; empty: nobody.
        operators: z.array(z.string().regex(/^[UW][A-Z0-9]{2,}$/, "a Slack user id (U…)")).default([]),
        // Groups outside it are admitted (reason out_of_scope); an empty list does not restrict that axis.
        scope: z
          .object({
            orgs: z.array(z.string().regex(O2_ORG_ID, "an O2 org identifier")).default(["default"]),
            folderIds: z.array(z.string().min(1)).default([]),
            alerts: z.array(z.string().min(1)).default([]),
            // Folders never covered, checked before the lists above (e.g. the one holding admission's own meta-alerts).
            excludeFolderIds: z.array(z.string().min(1)).default([]),
          })
          .prefault({}),
        // How long a decision is reused for the same fingerprint (docs/design/013 §3).
        cache: z
          .object({
            suppressTtlSec: z.number().int().positive().max(7200).default(300),
            admitTtlSec: z.number().int().positive().default(60),
          })
          .prefault({}),
        // Evidence about the alert, read before a decision (docs/design/013 §3).
        checks: z
          .object({
            // Firing <-> normal flips of the rule in the last `windowHours`.
            flapping: z.object({ enabled: z.boolean().default(true), windowHours: z.number().int().positive().max(24).default(6), minFlips: z.number().int().positive().default(6) }).prefault({}),
            // A matching alert (`*` globs on the rule name) firing on the same org and cluster.
            collectionDown: z.object({ enabled: z.boolean().default(true), alerts: z.array(z.string().min(1)).default(["*ScrapeTargetDown*", "*MetricsPipelineStale*"]) }).prefault({}),
            // The same firing was already reported by triage; one repeat is still sent every `remindSec`.
            duplicate: z.object({ enabled: z.boolean().default(true), remindSec: z.number().int().positive().default(14400) }).prefault({}),
            // The rule run again at the evaluation time: the group's value is back within the threshold.
            recovered: z.object({ enabled: z.boolean().default(false) }).prefault({}),
            // The group was sent recently and its level is not higher; a new firing is held until `holdSec` old (plus at most one evaluation; not by a slower rule), the same one for `duplicate.remindSec`.
            recentlySent: z.object({ enabled: z.boolean().default(false), retriggerSec: z.number().int().positive().default(7200), holdSec: z.number().int().positive().default(600) }).prefault({}),
            // The trigger-history queries are reused per (org, alert_id) for this long.
            historyCacheSec: z.number().int().positive().default(60),
            queryTimeoutMs: z.number().int().positive().default(800),
          })
          .prefault({}),
        // Known cases: YAML files in this directory (src/admission/cases.ts); empty: none.
        cases: z.object({ dir: z.string().default("") }).prefault({}),
        // One tool-less model call on the `gate` chain when no case or check decided; skipped with less than `minRemainingMs` left.
        // A request with more than `maxGroupsPerRequest` groups skips it; `concurrency` calls at once per Pod, a group without a slot in time skips it.
        // `liveCheck`: read the alert's data first (round 1) and, on "unknown" / "likely_false", the model's follow-up queries (round 2), before judging.
        model: z
          .object({
            enabled: z.boolean().default(false),
            minRemainingMs: z.number().int().positive().default(1500),
            maxGroupsPerRequest: z.number().int().positive().default(20),
            concurrency: z.number().int().positive().default(8),
            liveCheck: z
              .object({
                enabled: z.boolean().default(false),
                queryBudgetMs: z.number().int().positive().default(5000),
                followUpBudgetMs: z.number().int().positive().default(3000),
                followUpMinRemainingMs: z.number().int().positive().default(5000),
              })
              .prefault({}),
          })
          .prefault({}),
        policy: z
          .object({
            suppressReasons: z.array(admissionReason).default(["flapping", "collection_down", "known_case", "duplicate", "deferred", "recovered"]),
            // Whether a "likely false" from the model alone may suppress; off: it only annotates.
            modelOnlySuppress: z.boolean().default(false),
            // Hold a firing back for `sec` (`p1Sec` for priority 1), then let it through with a note; `maxSec` caps overrides.
            defer: deferSchema.prefault({}),
            // Only alerts of these priorities are ever suppressed or held; empty: any priority. P1 also needs `p1.alerts`.
            suppressPriorities: z.array(z.number().int().min(1).max(5)).default([]),
            // Alerts in these folders are annotated, never suppressed or held.
            annotateOnlyFolderIds: z.array(z.string().min(1)).default([]),
            // Priority 1 is suppressed only for these reasons and only for these rules (`*` globs); empty `alerts`: never.
            p1: z.object({ suppressReasons: z.array(admissionReason).default(["known_case", "collection_down"]), alerts: z.array(z.string().min(1)).default([]) }).prefault({}),
            // By rule name: `suppress: false` never suppresses it; `defer` overrides the defaults above.
            rules: z
              .record(
                z.string().min(1),
                z.object({ suppress: z.boolean().optional(), defer: z.object({ enabled: z.boolean(), sec: deferSec, p1Sec: deferSec, maxSec: deferSec }).partial().optional() }),
              )
              .default({}),
            // The share of suppressed decisions in `windowSec` (at least `minSamples`) above which everything is admitted until the window passes.
            tripwire: z
              .object({ windowSec: z.number().int().positive().default(600), maxSuppressRatio: z.number().min(0).max(1).default(0.5), minSamples: z.number().int().positive().default(20) })
              .prefault({}),
            // Distinct groups of one cluster in `windowSec` above `maxPerCluster`: that cluster is not suppressed or deferred.
            storm: z.object({ windowSec: z.number().int().positive().default(300), maxPerCluster: z.number().int().positive().default(30) }).prefault({}),
            // Share of suppress decisions answered annotate instead (source holdout), to measure what suppression would have hidden.
            holdout: z.object({ ratio: z.number().min(0).max(0.05).default(0.02) }).prefault({}),
          })
          .prefault({}),
      })
      .prefault({}),
    // Routines by name (src/config/routines.ts): tasks run on a schedule, each from its own CronJob, and delivered by
    // the Outbox. Every routine is checked in full at startup, enabled or not.
    routines: routinesSchema,
    // Coding tasks (src/config/harness.ts): read by the coding runner, not by the bot.
    coding: codingSchema.optional(),
    // Where routines may deliver (Slack channels, Confluence spaces), and where dry runs go instead.
    outbox: outboxSchema,
    // Where routines keep their period records (lease, run.json, data, bundle, delivery results), under jobs/.
    // Credentials come from the AWS SDK's default chain (IRSA in the cluster), never from this file.
    artifacts: artifactsSchema,
    // Slack event dedupe and the one-run-per-session lock across replicas (docs/design/004-shared-state.md). The URL
    // (rediss:// for TLS, with the password) comes from the env var named here. Unset: both stay in this Pod's memory.
    redis: z.object({ urlFromEnv: z.string().min(1) }).optional(),
    // PostgreSQL for process state (docs/design/019 §1, docs/database.md). The URL comes from the env var named here
    // only. Unset: what needs the database stays off.
    database: z
      .object({
        urlFromEnv: z.string().min(1),
        poolSize: z.number().int().min(1).max(100).default(10),
        queryTimeoutMs: z.number().int().min(100).max(60_000).default(2000),
      })
      .optional(),
    writeControls: writeControlsSchema,
    actions: actionsSchema,
    inbox: inboxSchema,
    sessionLog: sessionLogSchema,
    identity: identitySchema,
    // Other teams' agents that Moose calls itself, over A2A (docs/design/031).
    a2a: a2aSchema,
    // The relay port, which components outside the cluster and extensions' callers dial out to. pullWaitSec stays under
    // the proxy timeout.
    peerRelay: z
      .object({
        port: z.number().int().min(1).max(65535).default(3002),
        pullWaitSec: z.number().int().min(1).max(25).default(20),
      })
      .prefault({}),
    // Clusters whose read-only component dials out to the relay port, for the k8s_read tool (docs/design/020-cluster-reader.md).
    clusterReaders: clusterReadersSchema(RUN_SOURCES),
    jobQueue: jobQueueSchema,
    // Private network connectors that dial out to the relay port (docs/design/027).
    connectors: connectorsSchema,
    // The investigation workspace (docs/design/036): repositories triages may read, pinned by version or by time.
    investigate: investigateSchema.optional(),
    tasksApi: tasksApiSchema,
    handover: handoverSchema,
    incidentRecord: incidentRecordSchema,
    gitlab: gitlabSchema.optional(),
    github: githubSchema.optional(),
    codeChanges: codeChangesSchema.optional(),
    review: reviewSchema.optional(),
    // Alert triage in the alert's Slack thread (docs/design/006-alert-triage.md): O2 posts an alert with message
    // metadata `o2_alert`; the bot answers in its thread, a first look and then the full triage in one reply.
    // Runs are source `triage`: packs from agent.entries.triage, wall clock agent.wallClockSec.triage.
    triage: z
      .object({
        enabled: z.boolean().default(false),
        // Channels whose alert posts are triaged; any other channel's are ignored.
        channels: z.array(z.string().min(1)).default([]),
        // The reply's language (its labels, and the text the model writes): `language`, unless the channel the triage
        // started in has its own in `channelLanguages` (channel id -> language). One triage has one language: threads of
        // the same firing in other channels show the same reply.
        language: z.enum(["en", "zh"]).default("en"),
        channelLanguages: z.record(z.string().min(1), z.enum(["en", "zh"])).prefault({}),
        // Per-channel skill packs (006): a team's site pack only to triage runs of its alert channels (and to routes
        // that name it). Each key is in triage.channels, each pack in skillPacks.packs.
        channelPacks: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)).default({}),
        // The model chain of an automatic triage, by the alert's priority (an incident's full run and updates: its most urgent); unlisted or none: agent.
        chainByPriority: z.record(z.string().regex(/^(0|[1-9]\d*)$/, "a priority is a non-negative integer"), chainRef).prefault({}),
        // The chain of follow-up questions and of a triage a person asked for (over chainByPriority there).
        requestedChain: chainRef.optional(),
        // The O2 platforms whose alerts are triaged, by the base URL their alerts carry (the platform's web URL), each
        // with its orgs: O2 org identifier -> the MCP server that queries it. An alert from another platform, or of an
        // org its platform doesn't list, is ignored: its data isn't reachable. The run gets only that org's server.
        platforms: z
          .array(
            z.object({
              baseUrl: z.url().transform((u) => u.replace(/\/+$/, "")),
              orgs: z.record(z.string().regex(O2_ORG_ID, "an O2 org identifier"), z.string().min(1)),
            }),
          )
          .default([]),
        // Where `@bot triage` queries a thread that doesn't start with an alert, when its first message links to no
        // listed platform: a platform in `platforms` and one of its orgs. Default: the first platform's org, when it has
        // only one (a config's map order isn't kept through Helm, so "the first org" of several names none).
        requestOrg: z.object({ baseUrl: z.url().transform((u) => u.replace(/\/+$/, "")), org: z.string().regex(O2_ORG_ID, "an O2 org identifier") }).optional(),
        // Alerts posted without `o2_alert` metadata (an incoming webhook's, O2's http destinations' through one), read
        // from their text: no rule id, the onset is the first post's time, and posts of one title in `windowMin` are one
        // firing. Only a post that links to a platform in `platforms` counts: that is where it is queried, and posts of
        // other tools (no O2 link) are left alone.
        textAlerts: z
          .object({
            enabled: z.boolean().default(false),
            // Bot ids (B...) whose top-level posts in triage.channels are read; "*" for any bot but this one. People's
            // messages never are.
            bots: z.array(z.union([z.literal("*"), z.string().regex(/^B[A-Z0-9]+$/, "a bot id (B...)")])).default([]),
            windowMin: z.number().int().positive().default(60),
            // How long a post waits for its o2_alert metadata event (they arrive together) before it is read as text.
            graceSec: z.number().nonnegative().default(5),
          })
          .prefault({}),
        // Reason buttons (real issue, expected behaviour, wrong conclusion) with an optional note, in place of 👍/👎; the
        // records then keep what `evalset export` needs to make eval cases (src/evalset/).
        feedback: z.strictObject({ enabled: z.boolean().default(false) }).prefault({}),
        // The first look: a short run, posted as soon as it ends; the full run then replaces it in the same reply.
        firstLook: z
          .object({
            maxSteps: z.number().int().positive().default(10),
            wallClockSec: z.number().positive().default(150),
          })
          .prefault({}),
        // An alert storm: one multi-dimensional O2 alert posts one message per firing group, often dozens within
        // seconds. The first firing of an alert claims a burst for `windowSec`; the alert's later firings in it join
        // the burst instead of starting their own triage, until the burst's full run starts. The first firing's triage
        // waits until no group has joined for `quietSec` (at most `windowSec`), then analyses every group in one run
        // pair; the other groups' threads get a short reply linking to it.
        burst: z
          .object({
            enabled: z.boolean().default(true),
            windowSec: z.number().positive().default(120),
            quietSec: z.number().nonnegative().default(10),
          })
          .prefault({}),
        // Different alerts of one incident answered by one triage (docs/design/006 §3): the first alert's thread gets
        // the conclusion, the others a line pointing to it, with a button that splits them out again. Needs database.
        grouping: z
          .strictObject({
            enabled: z.boolean().default(false),
            // How far an alert's onset may be from the incident's first.
            windowSec: z.number().positive().default(900),
            // Alerts of this O2 priority or more urgent (a lower number) are also announced in the incident's thread.
            urgentPriority: z.number().int().nonnegative().default(2),
            // Runs that bring a finished conclusion up to date as alerts join or leave; past it, only the list changes.
            maxUpdates: z.number().int().nonnegative().default(3),
            // Alerts that group across hosts and namespaces: a `parent` alert and its `children` (name globs) with the
            // same value of the label `on`.
            parents: z.array(z.strictObject({ parent: z.string().min(1), children: z.array(z.string().min(1)).min(1), on: z.string().min(1) })).default([]),
          })
          .prefault({}),
      })
      .prefault({}),
    ruleTickets: ruleTicketsSchema,
    // Who owns which service, for the service-owner skill (docs/design/022-service-catalog.md).
    catalog: catalogSchema,
    // LLM traces over OTLP (OpenObserve, Langfuse, an OTel collector). The exporter is configured with the standard
    // OTEL_EXPORTER_OTLP_* env vars; tracing is off unless an endpoint is set.
    telemetry: z
      .object({
        // Put prompts, replies and tool input/output on spans (redacted), for judging answer quality. Off by default:
        // they carry Slack threads, files and O2 query results, and whoever can read the traces can read them. Or env
        // OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true.
        captureContent: z.boolean().default(false),
      })
      .prefault({}),
    // Settings of the extensions the bot was started with (docs/design/026-extensions.md), by extension name; each checks
    // its own section at startup, and a name that is no extension is refused then. The published image has none.
    extensions: z.record(z.string(), z.unknown()).default({}),
    logLevel: z.string().default("info"),
  })
  .superRefine((cfg, ctx) => {
    const servers = new Set(cfg.mcp.servers.map((s) => s.name));
    const requesterServers = new Set(cfg.mcp.servers.filter((s) => s.auth === "requester").map((s) => s.name));
    const requesterUsed = new Set<string>();
    // One server per org: "current org" is decided by the server a query went through.
    const taken = new Map<string, string>();
    for (const [org, server] of Object.entries(cfg.o2Gateway.orgs)) {
      if (!servers.has(server)) ctx.addIssue({ code: "custom", path: ["o2Gateway", "orgs", org], message: `MCP server "${server}" is not in mcp.servers` });
      else if (requesterServers.has(server)) {
        ctx.addIssue({ code: "custom", path: ["o2Gateway", "orgs", org], message: `MCP server "${server}" has auth "requester": the O2 entry has no Slack requester to sign for` });
      }
      const other = taken.get(server);
      if (other !== undefined) ctx.addIssue({ code: "custom", path: ["o2Gateway", "orgs", org], message: `MCP server "${server}" already queries org ${other}` });
      taken.set(server, org);
    }
    if (cfg.o2Gateway.enabled && cfg.o2Gateway.auth === "user" && Object.keys(cfg.o2Gateway.orgs).length === 0) {
      ctx.addIssue({ code: "custom", path: ["o2Gateway", "auth"], message: 'auth "user" needs o2Gateway.orgs: a run only gets its page org\'s server' });
    }
    for (const [name, r] of Object.entries(cfg.routes)) {
      const at = (...path: (string | number)[]) => ["routes", name, ...path];
      r.triggers.forEach((t, i) => {
        try {
          new RegExp(t, "i");
        } catch (err) {
          ctx.addIssue({ code: "custom", path: at("triggers", i), message: `not a valid regex: ${(err as Error).message}` });
        }
      });
      if ((BUILTIN_ROUTES as readonly string[]).includes(name)) {
        if (
          r.description !== undefined ||
          r.packs !== undefined ||
          r.chain !== undefined ||
          r.mcp.length ||
          r.allowedChannels.length ||
          r.allowedDmUsers.length ||
          r.ephemeral ||
          r.linkHosts.length ||
          r.waits ||
          (r.actions && !["triage", "action"].includes(name))
        ) {
          ctx.addIssue({ code: "custom", path: at(), message: "a built-in route takes only triggers (triage and action also actions)" });
        }
        // Its two commands are told apart by their own patterns.
        if (name === "triage-group" && r.triggers.length) ctx.addIssue({ code: "custom", path: at("triggers"), message: "triage-group takes no triggers" });
        continue;
      }
      if (!r.description) ctx.addIssue({ code: "custom", path: at("description"), message: "an agent route needs a description: the router chooses by it" });
      if (!r.packs?.length) ctx.addIssue({ code: "custom", path: at("packs"), message: "an agent route needs its skill packs" });
      (r.packs ?? []).forEach((p, i) => {
        if (!cfg.skillPacks.packs.includes(p)) ctx.addIssue({ code: "custom", path: at("packs", i), message: `skill pack "${p}" is not in skillPacks.packs` });
      });
      r.mcp.forEach((m, i) => {
        if (!servers.has(m)) ctx.addIssue({ code: "custom", path: at("mcp", i), message: `MCP server "${m}" is not in mcp.servers` });
        else if (requesterServers.has(m)) requesterUsed.add(m);
      });
      // A requester-authenticated server acts as the asker: unless the route is DM-only, everyone in the channel
      // would read the answer, so its replies must be ephemeral.
      if (r.mcp.some((m) => requesterServers.has(m)) && !r.ephemeral && !(r.allowedDmUsers.length > 0 && r.allowedChannels.length === 0)) {
        ctx.addIssue({
          code: "custom",
          path: at("ephemeral"),
          message: `an agent route listing an MCP server with auth "requester" must set ephemeral: true (or be DM-only: allowedDmUsers set and allowedChannels empty)`,
        });
      }
    }
    for (const [name, r] of Object.entries(cfg.routes)) {
      if (!r.waits || (BUILTIN_ROUTES as readonly string[]).includes(name)) continue;
      const add = (message: string) => ctx.addIssue({ code: "custom", path: ["routes", name, "waits"], message });
      if (!cfg.inbox.slack || cfg.sessionLog.runs !== "resume") add("needs inbox.slack and sessionLog.runs: resume: a run that waits goes on from the session log");
      if (r.ephemeral || r.mcp.some((m) => requesterServers.has(m)))
        add('not for a route that answers the asker alone (ephemeral, or an MCP server with auth "requester"): its runs are not in the session log');
    }
    // The router's model picks an agent route, so the channel must decide who approves.
    const proposers = Object.entries(cfg.routes).filter(([name, r]) => r.actions && !(BUILTIN_ROUTES as readonly string[]).includes(name));
    proposers.forEach(([name, r], i) => {
      const at = ["routes", name, "actions"];
      if (r.ephemeral) ctx.addIssue({ code: "custom", path: at, message: "an ephemeral route cannot propose actions: everyone in the thread sees a card" });
      if (!r.allowedChannels.length) ctx.addIssue({ code: "custom", path: at, message: "a route with actions needs allowedChannels: the channel decides who approves" });
      for (const [other, o] of proposers.slice(i + 1)) {
        const type = Object.keys(r.actions!).find((t) => Object.hasOwn(o.actions!, t));
        if (type && o.allowedChannels.some((c) => r.allowedChannels.includes(c))) {
          ctx.addIssue({ code: "custom", path: ["routes", other, "actions", type], message: `route "${name}" proposes ${type} in the same channel: only one route of a channel may` });
        }
      }
    });
    const chains = new Set<string>([...CHAINS, ...Object.keys(cfg.llm.chains ?? {})]);
    const refs: [(string | number)[], string | undefined][] = [
      ...Object.entries(cfg.routes).map(([name, r]): [string[], string | undefined] => [["routes", name, "chain"], r.chain]),
      ...Object.entries(cfg.agents ?? {}).map(([name, a]): [string[], string | undefined] => [["agents", name, "chain"], a.chain]),
      [["o2Gateway", "chain"], cfg.o2Gateway.chain],
      ...Object.entries(cfg.triage.chainByPriority).map(([p, c]): [string[], string] => [["triage", "chainByPriority", p], c]),
      [["triage", "requestedChain"], cfg.triage.requestedChain],
    ];
    for (const [path, chain] of refs) {
      if (chain !== undefined && !chains.has(chain)) ctx.addIssue({ code: "custom", path, message: `unknown chain "${chain}" (not in llm.chains)` });
      // The llm schema's "max" check skips gate and summary; one an agent run points at needs it too.
      if (chain !== "gate" && chain !== "summary") continue;
      for (const e of cfg.llm.chains?.[chain] ?? []) {
        if ([e.effort, e.finalEffort].includes("max") && typeof cfg.llm.models[e.model]?.thinkingLevelMap?.max !== "string") {
          ctx.addIssue({ code: "custom", path, message: `model "${e.model}" needs thinkingLevelMap.max for effort "max" in the ${chain} chain` });
        }
      }
    }
    for (const [name, r] of Object.entries(cfg.routines)) {
      r.mcp.forEach((m, i) => {
        if (requesterServers.has(m)) {
          ctx.addIssue({ code: "custom", path: ["routines", name, "mcp", i], message: `MCP server "${m}" has auth "requester": a routine has no Slack requester to sign for` });
        }
      });
    }
    cfg.mcp.servers.forEach((s, i) => {
      if (s.auth !== "requester") return;
      if (!requesterUsed.has(s.name)) {
        ctx.addIssue({ code: "custom", path: ["mcp", "servers", i, "auth"], message: `auth "requester" needs an agent route that lists "${s.name}" in its mcp` });
      }
    });
    if (requesterServers.size > 0 && cfg.mcp.requester.emailDomains.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["mcp", "requester", "emailDomains"],
        message: 'must list at least one email domain when an MCP server has auth "requester"',
      });
    }
    for (const [entry, packs] of Object.entries(cfg.agent.entries)) {
      (packs ?? []).forEach((p, i) => {
        if (!cfg.skillPacks.packs.includes(p)) {
          ctx.addIssue({ code: "custom", path: ["agent", "entries", entry, i], message: `skill pack "${p}" is not in skillPacks.packs` });
        }
      });
    }
    if (cfg.agent.images.enabled) {
      // Only the O2 assistant takes images.
      const names = cfg.llm.chains?.[cfg.o2Gateway.chain ?? "agent"]?.map((e) => e.model) ?? [];
      const sees = cfg.llm.chains ? names.some((n) => cfg.llm.models[n]?.vision ?? cfg.llm.vision) : cfg.llm.vision;
      if (!sees)
        ctx.addIssue({ code: "custom", path: ["agent", "images", "enabled"], message: "needs a model with vision: true (or llm.vision) in the O2 assistant's chain (o2Gateway.chain, else agent)" });
      if (cfg.agent.images.maxBytes > cfg.agent.images.maxTotalBytes) ctx.addIssue({ code: "custom", path: ["agent", "images", "maxBytes"], message: "must not exceed maxTotalBytes" });
    }
    for (const issue of [
      ...routineIssues(cfg),
      ...writeControlsIssues(cfg),
      ...codeChangesIssues(cfg),
      ...connectorsIssues(cfg),
      ...investigateIssues(cfg),
      ...actionsIssues(cfg),
      ...reviewIssues(cfg),
      ...ruleTicketsIssues(cfg),
      ...spellingIssues(cfg),
    ])
      ctx.addIssue({ code: "custom", ...issue });
    const t = cfg.triage;
    // A run's evidence names its org by the server it queried: one server, one org of one platform.
    const triageServer = new Map<string, string>();
    const baseUrls = new Set<string>();
    t.platforms.forEach((p, i) => {
      if (baseUrls.has(p.baseUrl)) ctx.addIssue({ code: "custom", path: ["triage", "platforms", i, "baseUrl"], message: `platform ${p.baseUrl} is listed twice` });
      baseUrls.add(p.baseUrl);
      if (!Object.keys(p.orgs).length) ctx.addIssue({ code: "custom", path: ["triage", "platforms", i, "orgs"], message: "a platform needs at least one org" });
      for (const [org, server] of Object.entries(p.orgs)) {
        const path = ["triage", "platforms", i, "orgs", org];
        if (!servers.has(server)) ctx.addIssue({ code: "custom", path, message: `MCP server "${server}" is not in mcp.servers` });
        else if (requesterServers.has(server)) {
          ctx.addIssue({ code: "custom", path, message: `MCP server "${server}" has auth "requester": triage has no Slack requester to sign for` });
        }
        const other = triageServer.get(server);
        if (other !== undefined) ctx.addIssue({ code: "custom", path, message: `MCP server "${server}" already queries ${other}` });
        triageServer.set(server, `org ${org} of ${p.baseUrl}`);
      }
    });
    const ro = t.requestOrg;
    if (ro && !t.platforms.some((p) => p.baseUrl === ro.baseUrl && Object.hasOwn(p.orgs, ro.org))) {
      ctx.addIssue({ code: "custom", path: ["triage", "requestOrg"], message: `org ${ro.org} of ${ro.baseUrl} is not in triage.platforms` });
    }
    if (t.enabled && !ro && t.platforms[0] && Object.keys(t.platforms[0].orgs).length > 1) {
      ctx.addIssue({ code: "custom", path: ["triage", "requestOrg"], message: `the first platform (${t.platforms[0].baseUrl}) has several orgs: set triage.requestOrg` });
    }
    // Nothing else keeps labels and notes.
    if (t.enabled && t.feedback.enabled && !cfg.artifacts.s3)
      ctx.addIssue({ code: "custom", path: ["triage", "feedback", "enabled"], message: "needs artifacts.s3.bucket: labels and notes are kept there" });
    if (t.enabled) {
      if (!t.channels.length) ctx.addIssue({ code: "custom", path: ["triage", "channels"], message: "triage.enabled needs at least one channel" });
      if (!t.platforms.length) ctx.addIssue({ code: "custom", path: ["triage", "platforms"], message: "triage.enabled needs at least one O2 platform" });
      if (!cfg.agent.entries.triage?.length) ctx.addIssue({ code: "custom", path: ["agent", "entries", "triage"], message: "triage.enabled needs the triage entry's skill packs" });
      if (!cfg.o2Gateway.enabled && !cfg.jobsApi.enabled)
        ctx.addIssue({ code: "custom", path: ["triage", "enabled"], message: "needs o2Gateway or jobsApi enabled: agent runs start only with one of them" });
    }
    if (t.enabled && t.textAlerts.enabled && !t.textAlerts.bots.length) {
      ctx.addIssue({ code: "custom", path: ["triage", "textAlerts", "bots"], message: 'textAlerts.enabled needs bot ids (or "*")' });
    }
    if (cfg.admission.enabled && !cfg.jobsApi.enabled) ctx.addIssue({ code: "custom", path: ["admission", "enabled"], message: "needs jobsApi.enabled: the endpoint is served by the internal API" });
    if ((cfg.admission.policy.suppressReasons as string[]).includes("model"))
      ctx.addIssue({ code: "custom", path: ["admission", "policy", "suppressReasons"], message: '"model" is not listed here: policy.modelOnlySuppress decides whether the model alone may suppress' });
    if (cfg.admission.marginMs >= cfg.admission.maxDeadlineMs) ctx.addIssue({ code: "custom", path: ["admission", "marginMs"], message: "must be less than admission.maxDeadlineMs" });
    const a = cfg.admission;
    // Round 1 needs minRemainingMs, round 2 followUpMinRemainingMs on top of it: below that the live check never reaches a hit.
    if (a.model.enabled && a.model.liveCheck.enabled && a.maxDeadlineMs - a.marginMs < a.model.liveCheck.followUpMinRemainingMs + a.model.minRemainingMs) {
      ctx.addIssue({
        code: "custom",
        path: ["admission", "model", "liveCheck"],
        message: "needs maxDeadlineMs - marginMs of at least followUpMinRemainingMs + minRemainingMs: raise admission.maxDeadlineMs (the caller's deadline_ms too)",
      });
    }
    if (t.firstLook.maxSteps > cfg.agent.maxSteps) ctx.addIssue({ code: "custom", path: ["triage", "firstLook", "maxSteps"], message: "must not exceed agent.maxSteps" });
    if (t.firstLook.wallClockSec > cfg.agent.wallClockSec.triage) ctx.addIssue({ code: "custom", path: ["triage", "firstLook", "wallClockSec"], message: "must not exceed agent.wallClockSec.triage" });
    if (t.burst.quietSec > t.burst.windowSec) ctx.addIssue({ code: "custom", path: ["triage", "burst", "quietSec"], message: "must not exceed triage.burst.windowSec" });
    for (const ch of Object.keys(t.channelLanguages)) {
      if (!t.channels.includes(ch)) ctx.addIssue({ code: "custom", path: ["triage", "channelLanguages", ch], message: "not one of triage.channels" });
    }
    for (const [ch, packs] of Object.entries(t.channelPacks)) {
      if (!t.channels.includes(ch)) ctx.addIssue({ code: "custom", path: ["triage", "channelPacks", ch], message: "not one of triage.channels" });
      packs.forEach((p, i) => {
        if (!cfg.skillPacks.packs.includes(p)) ctx.addIssue({ code: "custom", path: ["triage", "channelPacks", ch, i], message: `skill pack "${p}" is not in skillPacks.packs` });
      });
    }
    const routeNames = new Set([...BUILTIN_ROUTES, ...Object.keys(cfg.routes)]);
    for (const issue of a2aIssues(cfg, routeNames)) ctx.addIssue({ code: "custom", ...issue });
    const agentRoutes = ["triage", ...Object.keys(cfg.routes).filter((n) => !(BUILTIN_ROUTES as readonly string[]).includes(n))];
    for (const issue of agentsIssues(cfg, routeNames, agentRoutes)) ctx.addIssue({ code: "custom", ...issue });
    const runners = Object.keys(cfg.jobQueue.runners).length > 0;
    // The relay port is open while a component dials out to it: a cluster reader, an action executor, a job runner,
    // a connector, the investigation workspace's executor or an extension's caller.
    const relay =
      Object.keys(cfg.clusterReaders.clusters).length > 0 || runners || Object.keys(executorClusters(cfg.actions)).length > 0 || Object.keys(cfg.connectors).length > 0 || !!cfg.investigate;
    if (cfg.gitlab) {
      if (!cfg.database) ctx.addIssue({ code: "custom", path: ["gitlab"], message: "needs database: events are queued in PostgreSQL" });
      const taken = [cfg.slack.port, cfg.o2Gateway.port, ...(relay ? [cfg.peerRelay.port] : [])];
      if (taken.includes(cfg.gitlab.port)) ctx.addIssue({ code: "custom", path: ["gitlab", "port"], message: `must differ from the other ports (${taken.join(", ")})` });
    }
    if (cfg.github) {
      if (!cfg.database) ctx.addIssue({ code: "custom", path: ["github"], message: "needs database: events are queued in PostgreSQL" });
      const taken = [cfg.slack.port, cfg.o2Gateway.port, ...(cfg.gitlab ? [cfg.gitlab.port] : []), ...(relay ? [cfg.peerRelay.port] : [])];
      if (taken.includes(cfg.github.port)) ctx.addIssue({ code: "custom", path: ["github", "port"], message: `must differ from the other ports (${taken.join(", ")})` });
    }
    for (const entry of ["slack", "triage"] as const) {
      if (cfg.inbox[entry] && !cfg.database) ctx.addIssue({ code: "custom", path: ["inbox", entry], message: "needs database: events are stored in PostgreSQL" });
    }
    if (cfg.sessionLog.enabled && !cfg.database) ctx.addIssue({ code: "custom", path: ["sessionLog", "enabled"], message: "needs database: the log is in PostgreSQL" });
    if (cfg.sessionLog.triage && !cfg.inbox.triage) ctx.addIssue({ code: "custom", path: ["sessionLog", "triage"], message: "needs inbox.triage" });
    if (cfg.triage.grouping.enabled && !cfg.database) ctx.addIssue({ code: "custom", path: ["triage", "grouping"], message: "needs database: incidents are stored in PostgreSQL" });
    if (runners && !cfg.database) ctx.addIssue({ code: "custom", path: ["jobQueue", "runners"], message: "needs database: jobs are queued in PostgreSQL" });
    if (cfg.handover.enabled && !cfg.database) ctx.addIssue({ code: "custom", path: ["handover", "enabled"], message: "needs database: tasks are in PostgreSQL" });
    if (cfg.incidentRecord.enabled) {
      const need = (message: string) => ctx.addIssue({ code: "custom", path: ["incidentRecord"], message });
      const target = cfg.incidentRecord.confluence;
      if (!cfg.database) need("needs database: drafts are in PostgreSQL");
      if (!cfg.onyx.baseUrl) need("needs onyx.baseUrl: a confirmed record is saved there");
      if (!cfg.outbox.confluence || !target) need("needs outbox.confluence and incidentRecord.confluence: a confirmed record becomes a page");
      else if (!cfg.outbox.confluence.allowedSpaces.includes(target.space)) need(`space ${target.space} is not in outbox.confluence.allowedSpaces`);
    }
    if (Object.keys(cfg.tasksApi.callers).length > 0) {
      if (!cfg.database) ctx.addIssue({ code: "custom", path: ["tasksApi", "callers"], message: "needs database: tasks are in PostgreSQL" });
      // It is served on the in-cluster port.
      if (cfg.o2Gateway.port === cfg.slack.port) ctx.addIssue({ code: "custom", path: ["o2Gateway", "port"], message: `must differ from slack.port (${cfg.slack.port})` });
    }
    // The relay port is public and separate from the Slack and O2 entry ports whenever any component dials out to it.
    if (relay) {
      const port = cfg.peerRelay.port;
      if (port === cfg.slack.port) ctx.addIssue({ code: "custom", path: ["peerRelay", "port"], message: `must differ from slack.port (${cfg.slack.port})` });
      if (port === cfg.o2Gateway.port) ctx.addIssue({ code: "custom", path: ["peerRelay", "port"], message: `must differ from o2Gateway.port (${cfg.o2Gateway.port})` });
    }
  });

export interface Secrets {
  slackBotToken: string;
  /** Required with slack.mode events-http. */
  slackSigningSecret?: string;
  /** Required with slack.mode socket: the app-level token (xapp-...). */
  slackAppToken?: string;
  onyxApiKey?: string;
  /** The Jira account behind ticket-create: JIRA_API_TOKEN, plus JIRA_EMAIL with jira.flavor cloud. Set with jira.baseUrl. */
  jira?: { email?: string; token: string };
  /** Bearer key for the LLM gateway; optional for gateways that need none. */
  llmApiKey?: string;
  /** Keys of extra LLM gateways (llm.gateways.<name>.apiKeyEnv), by gateway name; never from the config file. */
  gatewayKeys: Record<string, string>;
  /** Shared secret O2 sends as x-o2-agent-key; required when o2Gateway is enabled. */
  o2AgentKey?: string;
  /** Bearer key of each jobsApi caller (from its keyFromEnv); set when jobsApi is enabled. */
  jobKeys?: Partial<Record<JobCaller, string>>;
  /** Bearer key of `POST /internal/v1/admissions` (from admission.keyFromEnv); set when admission is enabled. */
  admissionKey?: string;
  /** Bearer token for each agent called over A2A that wants one (a2a.agents.<name>.tokenFromEnv). */
  a2aTokens?: Record<string, string>;
  /** The write controls' API keys that are set (src/write-controls checks them), so that no other caller gets one. */
  writeControlKeys?: string[];
  /** Bearer keys of each cluster's reader (clusterReaders): current key, then the next one when configured. */
  clusterKeys?: Record<string, string[]>;
  /** Bearer keys of each cluster's action executor (actions.clusters.<name>.executor). */
  executorKeys?: Record<string, string[]>;
  /** Keys and job kinds of each job queue runner (jobQueue.runners). */
  runners?: ReturnType<typeof runnerAccess>;
  /** Each private network connector's keys. */
  connectorKeys?: Record<string, string[]>;
  /** Keys of each investigation workspace executor (investigate). */
  investigateKeys?: Record<string, string[]>;
  /** Keys of the task API's callers (tasksApi.callers). */
  tasksApiKeys?: Record<string, string[]>;
  /** MCP requester JWT signing key as PKCS#8 PEM (and its next rotation), from MCP_REQUESTER_SIGNING_KEY(_NEXT); set when a server has auth "requester". */
  requesterSigning?: { key: string; nextKey?: string };
  /** The Outbox's Confluence account (CONFLUENCE_EMAIL, CONFLUENCE_WRITE_TOKEN, both set); routines' Confluence targets need it. */
  confluence?: { email: string; token: string };
  /** From redis.urlFromEnv; set when redis is configured. */
  redisUrl?: string;
  /** From database.urlFromEnv; set when the database is configured. */
  databaseUrl?: string;
  /** Encrypts runs' messages in the session log (from sessionLog.keyFromEnv); set unless sessionLog.runs is off. */
  sessionLogKey?: string | undefined;
  /** GITLAB_TOKEN and GITLAB_WEBHOOK_SECRET; set when gitlab is configured. With `gitlab.via`: no token. */
  gitlab?: { token?: string; webhookSecret?: string };
  /** GITHUB_APP_PRIVATE_KEY and GITHUB_WEBHOOK_SECRET; set when github is configured. */
  github?: { privateKey: string; webhookSecret: string };
  /** GITLAB_PUBLISH_TOKEN, the account that pushes and opens merge requests; set when codeChanges is configured. With `gitlab.via`: the connector holds it. */
  gitlabPublishToken?: string;
}

export type Config = z.infer<typeof fileSchema> & { secrets: Secrets };

function required(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key];
  if (!v) throw new Error(`missing required env var ${key}`);
  return v;
}

function parseJsonEnv(key: string, value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`env var ${key} is not valid JSON`);
  }
}

function webhookSecretFrom(env: NodeJS.ProcessEnv): string {
  const webhookSecret = required(env, "GITLAB_WEBHOOK_SECRET");
  if (webhookSecret.length < 32) throw new Error("gitlab: the secret in GITLAB_WEBHOOK_SECRET must be at least 32 characters");
  return webhookSecret;
}

function gitlabSecrets(env: NodeJS.ProcessEnv): NonNullable<Secrets["gitlab"]> {
  const webhookSecret = webhookSecretFrom(env);
  return { token: required(env, "GITLAB_TOKEN"), webhookSecret };
}

/** The connector holds the tokens: one here would be a way into the private GitLab that its limits do not cover. */
function viaSecrets(env: NodeJS.ProcessEnv): NonNullable<Secrets["gitlab"]> {
  for (const name of ["GITLAB_TOKEN", "GITLAB_PUBLISH_TOKEN"]) {
    if (env[name]) throw new Error(`gitlab.via: ${name} must not be set for Moose; the connector holds GitLab's tokens`);
  }
  return env.GITLAB_WEBHOOK_SECRET ? { webhookSecret: webhookSecretFrom(env) } : {};
}

function githubSecrets(env: NodeJS.ProcessEnv): NonNullable<Secrets["github"]> {
  const webhookSecret = required(env, "GITHUB_WEBHOOK_SECRET");
  if (webhookSecret.length < 32) throw new Error("github: the secret in GITHUB_WEBHOOK_SECRET must be at least 32 characters");
  const privateKey = required(env, "GITHUB_APP_PRIVATE_KEY");
  try {
    createPrivateKey(privateKey);
  } catch {
    throw new Error("github: GITHUB_APP_PRIVATE_KEY is not a PEM private key");
  }
  return { privateKey, webhookSecret };
}

/** A second account: the one that comments must not be the one that pushes. */
function publishToken(env: NodeJS.ProcessEnv): string {
  const token = required(env, "GITLAB_PUBLISH_TOKEN");
  if (token === env.GITLAB_TOKEN) throw new Error("codeChanges: GITLAB_PUBLISH_TOKEN must be another account's token than GITLAB_TOKEN");
  return token;
}

/** Is any model configured, through `chains` or the single `model`? */
export function llmConfigured(llm: Config["llm"]): boolean {
  return llm.chains !== undefined || llm.model !== undefined;
}

/**
 * Prompt budget in tokens: the explicit setting, else half the context window minus the summary output.
 * Global by design: skill prompts are sized before a chain picks a model (the summary chain may fail over);
 * per-model contextWindow overrides apply to the model itself (pi-ai clamps each reply to it).
 */
export function inputBudgetTokens(llm: Config["llm"]): number {
  return llm.summarizeMaxInputTokens ?? Math.max(1000, Math.floor(llm.contextWindow / 2) - llm.outputTokens.summary);
}

/** Each caller's key. Keys must differ from each other and from O2's: the caller a key matches is the run's source. */
function jobKeys(env: NodeJS.ProcessEnv, callers: Config["jobsApi"]["callers"], o2Key: string | undefined): Partial<Record<JobCaller, string>> {
  const keys: Partial<Record<JobCaller, string>> = {};
  const seen = new Set(o2Key ? [o2Key] : []);
  for (const [name, c] of Object.entries(callers) as [JobCaller, { keyFromEnv: string }][]) {
    const key = required(env, c.keyFromEnv);
    if (seen.has(key)) throw new Error(`jobsApi.callers.${name}: the key in ${c.keyFromEnv} is also another caller's (or O2_AGENT_API_KEY); give each its own`);
    seen.add(key);
    keys[name] = key;
  }
  return keys;
}

/** The admission key: its caller is not a job caller (a `source`), so it must not match any other key. */
function admissionKey(env: NodeJS.ProcessEnv, keyFromEnv: string, others: (string | undefined)[]): string {
  const key = required(env, keyFromEnv);
  if (others.includes(key)) throw new Error(`admission: the key in ${keyFromEnv} is also a jobsApi caller's (or O2_AGENT_API_KEY); give each its own`);
  return key;
}

const REQUESTER_SIGNING_KEY_ENV = "MCP_REQUESTER_SIGNING_KEY";
const REQUESTER_NEXT_SIGNING_KEY_ENV = "MCP_REQUESTER_NEXT_SIGNING_KEY";

/** The MCP requester signing key(s): PKCS#8 PEM that must parse as Ed25519. */
function requesterSigning(env: NodeJS.ProcessEnv): { key: string; nextKey?: string } {
  const key = required(env, REQUESTER_SIGNING_KEY_ENV);
  const nextKey = env[REQUESTER_NEXT_SIGNING_KEY_ENV] || undefined;
  const check = (pem: string, envName: string): void => {
    let type: string | undefined;
    try {
      type = createPrivateKey(pem).asymmetricKeyType;
    } catch {
      throw new Error(`mcp.requester: the key in ${envName} is not a valid PKCS#8 PEM private key`);
    }
    if (type !== "ed25519") throw new Error(`mcp.requester: the key in ${envName} is not an Ed25519 key (make one with: openssl genpkey -algorithm ed25519)`);
  };
  check(key, REQUESTER_SIGNING_KEY_ENV);
  if (nextKey !== undefined) check(nextKey, REQUESTER_NEXT_SIGNING_KEY_ENV);
  return { key, ...(nextKey !== undefined && { nextKey }) };
}

/** Keys of the relay for other teams' agents, which versions 0.1 and 0.2 had. zod would drop them without a word. */
function refuseRelayForAgents(raw: { peers?: unknown; peerRelay?: unknown }): void {
  const set = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && Object.keys(v).length > 0;
  const left = [
    ...(set(raw.peers) ? ["peers"] : []),
    ...(set(raw.peerRelay) ? ["issuer", "signingKeyFromEnv", "nextSigningKeyFromEnv", "maxQueued"].filter((k) => k in (raw.peerRelay as object)).map((k) => `peerRelay.${k}`) : []),
  ];
  if (!left.length) return;
  throw new Error(
    `${left.join(", ")}: this version has no relay for other teams' agents. Remove ${left.length > 1 ? "these keys" : "this key"}; use a2a.agents for an agent the bot can reach itself, or an extension that serves /peers/v1/ (docs/deployment.md, "Upgrading from 0.2")`,
  );
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, read: (path: string) => string = (p) => readFileSync(p, "utf8")): Config {
  // Ignoring an old name would drop the config file, allowlists included.
  for (const name of ["CONFIG", "DISABLED_SKILLS"]) {
    if (env[`NEOTAGS_${name}`] !== undefined) throw new Error(`NEOTAGS_${name} is now MOOSE_${name}: rename it`);
  }
  const path = env.MOOSE_CONFIG;
  const raw = path ? (parse(read(path)) ?? {}) : {};
  const llmEnv = {
    ...(env.LLM_BASE_URL && { baseUrl: env.LLM_BASE_URL }),
    ...(env.LLM_MODEL && { model: env.LLM_MODEL }),
    ...(env.LLM_ROUTER_MODEL && { routerModel: env.LLM_ROUTER_MODEL }),
    // Numbers arrive as strings; a bad value becomes NaN and fails validation with the field name.
    ...(env.LLM_CONTEXT_WINDOW && { contextWindow: Number(env.LLM_CONTEXT_WINDOW) }),
    ...(env.LLM_MAX_TOKENS && { maxTokens: Number(env.LLM_MAX_TOKENS) }),
    ...(env.LLM_EXTRA_BODY && { extraBody: parseJsonEnv("LLM_EXTRA_BODY", env.LLM_EXTRA_BODY) }),
  };
  // Comma-separated; set but empty means "none disabled" and overrides the file.
  const skillsEnv =
    env.MOOSE_DISABLED_SKILLS !== undefined
      ? {
          disabled: env.MOOSE_DISABLED_SKILLS.split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        }
      : {};
  const capture = env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT;
  const telemetryEnv = capture !== undefined ? { captureContent: capture.trim().toLowerCase() === "true" } : {};
  refuseRelayForAgents(raw);
  const file = fileSchema.parse({
    ...raw,
    llm: { ...raw.llm, ...llmEnv },
    skills: { ...raw.skills, ...skillsEnv },
    telemetry: { ...raw.telemetry, ...telemetryEnv },
  });
  // Only gateways a model of llm.chains uses need a key; a gateway no chain model reaches (including in the
  // single-model setup, which ignores llm.models) may have none.
  const gatewayKeys: Record<string, string> = {};
  for (const [name, gw] of Object.entries(file.llm.gateways)) {
    const usedBy = file.llm.chains ? Object.entries(file.llm.models).find(([, m]) => m.gateway === name)?.[0] : undefined;
    const key = env[gw.apiKeyEnv];
    if (key) {
      gatewayKeys[name] = key;
    } else if (usedBy !== undefined) {
      throw new Error(`llm.gateways.${name}.apiKeyEnv: missing or empty env var ${gw.apiKeyEnv} (used by llm.models.${usedBy}.gateway)`);
    }
  }
  const o2AgentKey = file.o2Gateway.enabled ? required(env, "O2_AGENT_API_KEY") : undefined;
  const jobKeyMap = file.jobsApi.enabled ? jobKeys(env, file.jobsApi.callers, o2AgentKey) : undefined;
  const admissionKeyValue = file.admission.enabled ? admissionKey(env, file.admission.keyFromEnv, [o2AgentKey, ...Object.values(jobKeyMap ?? {})]) : undefined;
  const clusterKeyMap = clusterKeys(env, file.clusterReaders.clusters, [o2AgentKey, ...Object.values(jobKeyMap ?? {}), admissionKeyValue]);
  const executorKeyMap = clusterKeys(
    env,
    executorClusters(file.actions),
    [o2AgentKey, ...Object.values(jobKeyMap ?? {}), admissionKeyValue, ...Object.values(clusterKeyMap).flat()],
    "actions.clusters",
  );
  const connectorKeyMap = clusterKeys(
    env,
    file.connectors,
    [o2AgentKey, ...Object.values(jobKeyMap ?? {}), admissionKeyValue, ...Object.values(clusterKeyMap).flat(), ...Object.values(executorKeyMap).flat()],
    "connectors",
  );
  const investigateKeyMap = clusterKeys(
    env,
    file.investigate ? { workspace: { keyFromEnv: file.investigate.keyFromEnv, ...(file.investigate.nextKeyFromEnv && { nextKeyFromEnv: file.investigate.nextKeyFromEnv }) } } : {},
    [o2AgentKey, ...Object.values(jobKeyMap ?? {}), admissionKeyValue, ...Object.values(clusterKeyMap).flat(), ...Object.values(executorKeyMap).flat(), ...Object.values(connectorKeyMap).flat()],
    "investigate",
  );
  const requesterSigningKeys = file.mcp.servers.some((s) => s.auth === "requester") ? requesterSigning(env) : undefined;
  // Not required: without them the bot still starts (Slack, O2), and Confluence targets fail with an owner notice.
  const confluence = env.CONFLUENCE_EMAIL && env.CONFLUENCE_WRITE_TOKEN ? { email: env.CONFLUENCE_EMAIL, token: env.CONFLUENCE_WRITE_TOKEN } : undefined;
  const secrets: Secrets = {
    slackBotToken: required(env, "SLACK_BOT_TOKEN"),
    slackSigningSecret: file.slack.mode === "events-http" ? required(env, "SLACK_SIGNING_SECRET") : env.SLACK_SIGNING_SECRET || undefined,
    slackAppToken: file.slack.mode === "socket" ? required(env, "SLACK_APP_TOKEN") : undefined,
    onyxApiKey: env.ONYX_API_KEY,
    ...(file.jira.baseUrl && { jira: { ...(file.jira.flavor === "cloud" && { email: required(env, "JIRA_EMAIL") }), token: required(env, "JIRA_API_TOKEN") } }),
    llmApiKey: env.LLM_API_KEY || undefined,
    gatewayKeys,
    o2AgentKey,
    jobKeys: jobKeyMap,
    admissionKey: admissionKeyValue,
    a2aTokens: a2aTokens(env, file.a2a),
    writeControlKeys: Object.values(file.writeControls.apiKeys).flatMap((k) => env[k.keyFromEnv] || []),
    clusterKeys: clusterKeyMap,
    executorKeys: executorKeyMap,
    runners: runnerAccess(env, file.jobQueue.runners, [
      o2AgentKey,
      ...Object.values(jobKeyMap ?? {}),
      admissionKeyValue,
      ...Object.values(clusterKeyMap).flat(),
      ...Object.values(executorKeyMap).flat(),
      ...Object.values(connectorKeyMap).flat(),
      ...Object.values(investigateKeyMap).flat(),
    ]),
    connectorKeys: connectorKeyMap,
    investigateKeys: investigateKeyMap,
    tasksApiKeys: tasksApiKeys(env, file.tasksApi.callers, [
      o2AgentKey,
      ...Object.values(jobKeyMap ?? {}),
      admissionKeyValue,
      ...Object.values(clusterKeyMap).flat(),
      ...Object.values(executorKeyMap).flat(),
      ...Object.values(connectorKeyMap).flat(),
      ...Object.values(investigateKeyMap).flat(),
      ...Object.values(file.jobQueue.runners).flatMap((r) => [env[r.keyFromEnv], r.nextKeyFromEnv ? env[r.nextKeyFromEnv] : undefined]),
    ]),
    requesterSigning: requesterSigningKeys,
    ...(confluence && { confluence }),
    ...(file.redis && { redisUrl: required(env, file.redis.urlFromEnv) }),
    ...(file.database && { databaseUrl: required(env, file.database.urlFromEnv) }),
    sessionLogKey: sessionLogKey(env, file.sessionLog),
    ...(file.gitlab && { gitlab: file.gitlab.via === undefined ? gitlabSecrets(env) : viaSecrets(env) }),
    ...(file.github && { github: githubSecrets(env) }),
    ...(file.codeChanges && file.gitlab?.via === undefined && { gitlabPublishToken: publishToken(env) }),
  };
  const inbound = inboundCredentials(secrets);
  for (const [name, token] of Object.entries(secrets.a2aTokens ?? {})) {
    // It goes to another team, who could then come in as that caller.
    if (inbound.has(token)) throw new Error(`a2a.agents.${name}: the token in ${file.a2a.agents[name]!.tokenFromEnv} is also a key of a caller of this bot; give it its own`);
  }
  const { sessionLogKey: logKey } = secrets;
  // Whoever presents that other key could read what a backup of the database holds.
  if (logKey && (inbound.has(credentialId(logKey)) || Object.values(secrets.a2aTokens ?? {}).includes(logKey))) {
    throw new Error(`sessionLog.runs: the key in ${file.sessionLog.keyFromEnv} is also another credential; give it its own`);
  }
  return { ...file, secrets };
}
