import type { Logger } from "pino";
import type { LlmClient } from "../llm/client.js";
import type { OnyxClient } from "../integrations/onyx.js";
import type { OpsHubReader } from "../integrations/opshub.js";
import type { SlackReader } from "../integrations/slack.js";
import type { RouteContext } from "../router/routes.js";
import type { Notifier, Task } from "../task.js";
import type { TicketDeps } from "./ticket-create/index.js";

/** What opshub-ask needs: the reader, the asker's gateway login, and its config slice (config.opshub). */
export interface OpsHubDeps {
  /** GETs against the allowlisted op table; built in server.ts with the admin gateway client. */
  reader: OpsHubReader;
  /** The asking user's gateway token: signed ticket -> exchange, once per request. */
  gatewayToken(email: string): Promise<string>;
  /** OpsHub web ui for deep links (opshub.webBaseUrl); without it no links are rendered. */
  webBaseUrl?: string;
  /** Profile email suffixes allowed to identify the asker (opshub.emailDomains). */
  emailDomains: string[];
  /** Results per list op (opshub.maxResults). */
  maxResults: number;
  /** Names the OpsHub environment in the ephemeral footer (opshub.label); defaults to "OpsHub". */
  label?: string;
}

export interface SkillContext {
  notifier: Notifier;
  slack: SlackReader;
  llm: LlmClient;
  /** Undefined when Onyx is not configured; skills that need it must say so. */
  onyx?: OnyxClient;
  /** Undefined when Jira is not configured (jira.baseUrl); ticket-create must say so. */
  tickets?: TicketDeps;
  /** Undefined when OpsHub is not configured (opshub.baseUrl); opshub-ask refuses (fail closed) without it. */
  opshub?: OpsHubDeps;
  log: Logger;
  botName: string;
  /** Record threads from private channels (config slack.allowPrivateChannels). DMs are never recorded. */
  allowPrivateChannels: boolean;
  /** Reading files shared in Slack into the KB (config attachments.*). */
  attachments: { enabled: boolean; maxFileBytes: number; maxFiles: number; maxTextChars: number; summarize: boolean };
  /** Sections fetched from Onyx to answer one question (config onyx.maxResults). */
  maxSearchResults: number;
  /** Prompt budget for summarization, in tokens (estimated). */
  maxInputTokens: number;
  /** Characters per token, to turn the token budget into a character budget (llm.charsPerToken). */
  charsPerToken: number;
}

export interface SkillAction {
  /** The part of the Slack action id after `<skill>:`. */
  id: string;
  value: string;
  actor: { id: string };
  channel: string;
}

export interface CodeSkill {
  /** Stable id; also the Slack action-id prefix (`<name>:<action>`). */
  name: string;
  /** One line the router LLM uses to decide when this skill applies. */
  description: string;
  /** Receives questions no other skill claims, instead of the router answering "none" (at most one skill). */
  defaultForQuestions?: boolean;
  /** Whether this skill may be offered or trigger-matched for one request (e.g. opshub-ask's user/channel allowlist). */
  available?(c: RouteContext): boolean;
  run(task: Task, ctx: SkillContext): Promise<void>;
  /** Handle a button click; the returned text replaces the original message, none (undefined) leaves it as it is. */
  onAction?(action: SkillAction, ctx: SkillContext): Promise<string | undefined>;
}
