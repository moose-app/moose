import type { Logger } from "pino";
import type { LlmClient } from "../src/llm/client.js";
import type { Config } from "../src/config/index.js";
import type { AdmissionCommands } from "../src/admission/commands.js";
import type { ArtifactStore } from "../src/artifacts/types.js";
import { Router } from "../src/router/index.js";
import { buildRoutes } from "../src/router/registry.js";
import type { TriageRouteHooks } from "../src/router/routes.js";
import type { RunManager } from "../src/runs/index.js";
import type { CodeSkill, SkillContext } from "../src/skills/types.js";
import type { Notifier } from "../src/task.js";
import type { SlackReader } from "../src/integrations/slack.js";

/** A Router over the registry built from `skills` (and `routes` config), as the server builds it. */
export function routerFor(o: {
  botName: string;
  notifier: Notifier;
  log: Logger;
  skills: CodeSkill[];
  context: () => SkillContext | undefined;
  llm?: LlmClient | undefined;
  slack?: SlackReader;
  routes?: Config["routes"];
  peers?: Config["peers"];
  mcp?: Config["mcp"];
  triage?: () => TriageRouteHooks | undefined;
  admission?: () => AdmissionCommands | undefined;
  triageChannels?: string[];
  commands?: string[];
  runs?: () => RunManager | undefined;
  files?: ArtifactStore;
}): Router {
  const slack = o.slack ?? o.context()?.slack;
  return new Router({
    botName: o.botName,
    notifier: o.notifier,
    log: o.log,
    ...(o.llm && { llm: o.llm }),
    ...(slack && { slack }),
    ...(o.triageChannels && { triageChannels: o.triageChannels }),
    ...(o.commands && { commands: o.commands }),
    routes: buildRoutes({
      cfg: { routes: o.routes ?? {}, ...(o.mcp && { mcp: o.mcp }), ...(o.peers && { peers: o.peers }) },
      skills: o.skills,
      context: o.context,
      notifier: o.notifier,
      log: o.log,
      ...(slack && { slack }),
      ...(o.triage && { triage: o.triage }),
      ...(o.admission && { admission: o.admission }),
      ...(o.runs && { runs: o.runs }),
      ...(o.files && { files: o.files }),
    }),
  });
}
