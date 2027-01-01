# LLM gateways and traces

Any OpenAI-compatible endpoint works; `llm.baseUrl` and `llm.model` are enough to start.

## LLM gateways and models

One gateway is the default: `llm.baseUrl` (or `LLM_BASE_URL`), key `LLM_API_KEY` (optional if the gateway needs none). Models set in `llm.models` can use an extra OpenAI-compatible gateway, chosen per model:

```yaml
llm:
  baseUrl: https://llm.example.com/v1
  gateways:                        # optional; names: /^[a-z][a-z0-9-]*$/, "default" is reserved
    claude:
      baseUrl: https://claude-gw.example.com/v1   # URL, required
      apiKeyEnv: LLM_CLAUDE_API_KEY              # env var name, required
  models:
    flash: { id: some/model }      # no gateway: llm.baseUrl and LLM_API_KEY, as before
    sonnet:
      id: claude-sonnet
      gateway: claude              # must name a key in llm.gateways
      cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 }   # USD per 1M tokens; default all 0
      contextWindow: 200000        # optional; overrides llm.contextWindow for this model
      maxTokens: 16384             # optional; overrides llm.maxTokens for this model
      temperature: null            # optional; overrides llm.temperature (null sends none)
```

- **Keys only from env.** `apiKeyEnv` names the environment variable holding the gateway's key; the config file never holds a key. Startup fails with the config path when a model's `gateway` is not in `llm.gateways`, or when a gateway some model uses has an empty or missing key env var. An unused gateway needs no key.
- **Cost** is optional per model, USD per 1M tokens (input, output, cacheRead, cacheWrite; default 0). It fills the model's price in the LLM client so usage cost is known to Moose; the trace backends can still price models themselves.
- **Per-model limits:** `contextWindow` and `maxTokens` (positive integers) override `llm.contextWindow` / `llm.maxTokens` for that model; unset falls back to the global values. `temperature` (0..2) overrides `llm.temperature` for that model, and `null` sends no temperature field. One-shot calls and agent runs both use the picked model's values. The prompt budgets (`llm.summarizeMaxInputTokens` / `inputBudgetTokens` and `agent.maxInputTokens`) stay global because they are sized before a chain picks a model.
- **Claude-family models behind these gateways:** with thinking on, they reject a temperature other than 1, so set `temperature: null` on those models. Also, they decide whether to think per conversation, not per turn: switching `effort` from `none` to a thinking effort for the final answer (`finalEffort`) mid tool loop may be ignored, so keep the same effort across the run.
- **Chains and failover are unchanged.** Each gateway is its own provider (default: `gateway`; others: `gateway:<name>`), and each model calls its own gateway's URL and key. A chain step that keeps failing moves to the next model in the chain, even on another gateway. A used-up budget (the gateway answers `budget_exceeded`) moves on at once: an agent run whose first request hits it starts over on the next model, and a one-shot call fails without a retry, so the next call uses the next model. After each breaker cooldown one call tries the model again; a one-shot call that does so fails if the budget is still used up.
- **Kubernetes:** put extra gateway keys in the `moose-secrets` Secret; the chart exposes every key in that Secret to the `moose` container (`envFrom: secretRef`), so no chart value is needed. Name each key with the `LLM_` prefix (`apiKeyEnv` must match `^LLM_[A-Z0-9_]+$`), e.g. `LLM_CLAUDE_API_KEY`. A gateway key can also come from AWS Secrets Manager (`AWS_SECRETS_MANAGER_SECRET_IDS`; JSON keyed by the env var name, e.g. `LLM_CLAUDE_API_KEY`), read at startup like the other secrets.
- **Chains per use:** `llm.chains` takes `agent`, `job`, `gate`, `summary` and any further name (`^[a-z][a-z0-9-]*$`), checked like `agent`. Agent runs can be pointed at a chain: `routes.<name>.chain` (an agent route), `o2Gateway.chain` (the O2 assistant), `triage.chainByPriority` (automatic triage, by the alert's priority; an incident's full run and updates go by its most urgent alert) and `triage.requestedChain` (follow-up questions and `@bot triage`, over the priority there). Unset, or a priority not listed, means `agent`, except that `@bot triage` without `requestedChain` goes by priority. Routines stay on `job`. With `agent.images.enabled`, the O2 assistant's chain needs a vision model. An unknown chain name fails the startup checks.

```yaml
llm:
  chains:
    premium: [{ model: sonnet, effort: high }, { model: flash, effort: high }]   # next to the four built-in chains
o2Gateway: { chain: premium }
triage:
  chainByPriority: { "1": premium }
  requestedChain: premium
```

## LLM traces (OpenObserve / Langfuse)

Each request becomes one OpenTelemetry trace, rooted at an `invoke_agent <entry>` span. `gen_ai.agent.name` and `gen_ai.agent.id` are both the entry (`slack`, `o2`, `job`), so entries can be told apart in one stream; the configured bot name is `moose.bot.name`, kept out of the agent id because it is a display name and renaming the bot would split an agent's history. `gen_ai.conversation.id` (and `session.id`, which Langfuse groups by) is the conversation: the Slack channel and thread, or the O2 assistant session. Every chat and tool span repeats `gen_ai.conversation.id`, `gen_ai.agent.name` and `gen_ai.agent.id`: OpenObserve reads each span on its own, so its session list sums tokens over the spans that carry the conversation, and its agent views count a chat or tool span without an agent as an orphan. Every span also carries `gen_ai.agent.version`: the skill packs the entry starts with (`agent.entries`), as `name@metadata.version` sorted by name (e.g. `o2-query-assistant@0.4.0`), or Moose's own version for an entry without packs. Without it OpenObserve would take `service.version` (the image tag), and every deploy would be a new agent version even when the packs did not change. The environment comes from the resource (`deployment.environment.name`, below). Every span carries `gen_ai.operation.name` (`invoke_agent`, `chat`, `execute_tool`), which OpenObserve's LLM views filter on. What follows from a stored event also carries `moose.flow_id`, the same over all its traces ([design 034 §4](design/034-platform-boundaries.md)).

- **Slack tasks:** `invoke_agent slack` (task id, Slack user, `moose.route`) → `intent` (the router's choice: `moose.intent.route`, `kind`, `via` trigger or llm, `matched`, `bound` to a triage, `files`, `invalid_replies`; `moose.intent.skill` and the root's `moose.skill` are the same name, kept for one release) and `route <name>`, each with one `chat <model>` span per gateway call under it.
- **Agent runs** (RunManager; the O2 assistant): `invoke_agent o2` per run, with `moose.run.id`, `user.id` when the asker is known, and on completion `moose.run.state` (done, budget_exhausted, failed, cancelled), `moose.run.reason`, `moose.run.degraded` (answered by the context package instead of the model), steps, tool calls and token totals. Each finished run also logs one `agent run finished` summary line with `inputTokens`, `outputTokens`, `cacheReadTokens` and `cacheWriteTokens` (plus steps, tool calls, model and duration) for volume, cost and outcome dashboards. A failed run is an error span with `error.type` = `model_unavailable`, `model_error`, `deadline` or `error`; a cancelled one keeps an OK status with `error.type` = `cancelled` or `interrupted`. Under it, one `chat <model>` span per gateway request (`moose.llm.phase`: `investigate` with tools, `final` for the tool-less answer at `finalEffort`) and one `execute_tool <tool>` span per tool call (`gen_ai.tool.name`, `gen_ai.tool.call.id`; failed with `error.type` = `tool_denied` when the tool guard refused it, `tool_error` when the tool failed). Run totals are `moose.run.*`, not `gen_ai.usage.*`: backends sum tokens over a trace's spans, and the chat spans already carry them. A run's span is a trace root, whichever request started it, unless the caller sent a sampled `traceparent` (O2): then it is that trace's child, and an unsampled one becomes a span link, so the run is still recorded. The O2 panel gets the trace id with `complete` and sends it back with feedback.
- **Alert triage:** one trace per triage, rooted at `triage` (`moose.triage.record`, the firing, `moose.alert.*`, whether it was requested; on completion each run's state, the verdict, confidence, urgency, revision, `moose.triage.outcome` and the thread count; an event per reply shown). Under it, both runs' `invoke_agent triage` (`moose.run.phase`: `first_look`, `full`) and one `triage.rate` span per 👍/👎 click (`moose.triage.rating`, `user.id`): the buttons carry the triage's traceparent.

Chat spans carry the GenAI attributes both backends read: `gen_ai.request.model`, `gen_ai.usage.input_tokens` / `output_tokens`, `gen_ai.response.finish_reasons`, plus `moose.llm.purpose` (router, notes, summary, fileSummary, answer, ticket, agent), `moose.llm.chain` and `moose.llm.effort` (the `llm.chains` entry that served the call, so failover to the next model is visible), `moose.llm.gateway` (`default` or the `llm.gateways` name) and `moose.llm.attempt` (`moose.llm.widened` marks the repeat with a larger output budget). Chat spans also carry `gen_ai.usage.cache_read.input_tokens` when the reply read cached prompt tokens and `moose.llm.cost_usd` when the model has prices (`llm.models.<key>.cost`). Retries, budget widening and first-token timeouts each get their own span, so every billed call shows up. Latency is the span duration.

Tracing is off unless an OTLP/HTTP endpoint is set with the standard env vars (protobuf; header values URL-encoded, so the space after `Basic` is `%20`):

```sh
# OpenObserve: Data Sources → Custom → Traces → OpenTelemetry shows the URL and the Basic token
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://o2.example.com/api/<org>/v1/traces
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic%20<token>,stream-name=moose"

# Langfuse: Basic auth is base64("<public key>:<secret key>")
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://langfuse.example.com/api/public/otel/v1/traces
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic%20<base64>"

OTEL_SERVICE_NAME=moose   # default; a collector can route on it (e.g. one deployment's traces to their own stream)
OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=prod,service.version=<image tag>   # optional: tells environments and releases apart (OpenObserve: the agent's env)
```

- **Quality.** Prompts and replies are left off spans by default. `telemetry.captureContent: true` (or `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true`) adds them as `gen_ai.input.messages` / `gen_ai.output.messages` (one JSON attribute each, so a long run's prompt stays within the SDK's 128 attributes per span), which OpenObserve shows as a generation's input and output and runs evaluations on; a chat span's reply also has GenAI `parts` in order: the model's reasoning (`reasoning`), its text and its tool calls (`tool_call`), so each thinking round can be judged. Agent runs also get the question and answer on `invoke_agent`, a triage the alert context and the answer shown on `triage`, and each tool call its `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`. Everything recorded, and every error message on a span, goes through the same secret redaction as the knowledge base first (an O2 question, its page context and tool output are not redacted upstream) and each value is capped at 32k characters; a chat span's prompt is capped at 256k in all, the oldest turns after the question replaced by a note. Redaction catches token shapes, not meaning: anyone who can read the traces can read the conversations, so restrict who can read the trace stream.
- **Cost.** Set `llm.models.<key>.cost` (USD per 1M tokens) when you know a model's prices; unset models default to 0. The backend can also price tokens itself: in OpenObserve enable model pricing (`ZO_MODEL_PRICING_ENABLED`), in Langfuse define the model's price. Self-hosted model names need a custom price entry there.
- In Kubernetes, put `OTEL_EXPORTER_OTLP_HEADERS` in `moose-secrets` and the endpoint in `extraEnv`.
- **Export failures never affect requests.** Batches are sent every 5s in the background; network errors, timeouts and HTTP 429/502/503/504 are retried with backoff within the 10s request timeout (`OTEL_EXPORTER_OTLP_TRACES_TIMEOUT`). A batch that still fails is dropped (no disk buffer) and logged as `trace export failed; spans dropped`, at most once a minute with running counts, then `trace export recovered`. Up to 2048 spans queue while the backend is down; more are dropped and logged. For no loss across long outages, point Moose at an OTel Collector with a persistent queue.
