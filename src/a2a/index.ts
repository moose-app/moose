import type { Logger } from "pino";
import type { AgentAnswer, ExtensionParts, SessionWaker } from "../app/extension.js";
import type { Config } from "../config/index.js";
import type { Poller } from "../db/poll.js";
import type { PeerRoute } from "../peers/contract.js";
import type { SessionLog } from "../sessions/log.js";
import { markdownToMrkdwn } from "../integrations/mrkdwn.js";
import type { Transactor } from "../store/index.js";
import { type A2aAgent, type A2aOutcome, type AskOptions, createAskAgent } from "./ask.js";
import { A2aClient } from "./client.js";
import { type LateAnswer, PgLateTasks, startLateTasks } from "./late.js";

// Other teams' agents that Moose reaches itself, over A2A 1.0 (docs/design/031): built in, but plugged in through what
// an extension has.

const OUTCOMES: readonly (A2aOutcome | "late_answered" | "late_failed")[] = ["completed", "input_required", "failed", "timeout", "canceled", "late", "late_answered", "late_failed"];

/** Between looks for tasks left over from an earlier configuration. */
const IDLE_TICK_MS = 60_000;

const routeNote = (displayName: string) =>
  `Answer the user's request by asking ${displayName} with ask_agent; keep the facts of its answer, say they come from it; if it needs input, ask the user for exactly that; if it fails, say so plainly.`;

/** The post for an answer that came after its run, where no run goes on with it. */
export function lateText(a: LateAnswer): string {
  const zh = a.lang === "zh";
  // Escapes every `<`: nothing of the agent's can mention anyone or pose as a link.
  const said = markdownToMrkdwn(a.text);
  const name = markdownToMrkdwn(a.displayName);
  if (a.state === "timeout") return zh ? `${name} 没有在限定时间内给出答复。` : `${name} did not answer in time.`;
  if (a.state === "failed" || !said) return zh ? `${name} 未能给出答复${said ? `：${said}` : "。"}` : `${name} could not answer${said ? `: ${said}` : "."}`;
  const head =
    a.state === "input_required"
      ? zh
        ? `*${name} 需要更多信息才能回答：*`
        : `*${name} needs more information to answer:*`
      : zh
        ? `*${name} 的答复*（由该团队的 agent 给出，未经核实）：`
        : `*Answer of ${name}* (that team's agent, not verified):`;
  return `${head}\n${said}${filesNote(a)}`;
}

const filesNote = ({ files, lang }: LateAnswer): string =>
  !files ? "" : lang === "zh" ? `\n\n（附带的 ${files} 个文件无法在此显示）` : `\n\n(${files === 1 ? "1 attached file" : `${files} attached files`} cannot be shown here)`;

/** An answer is gone on with. What the agent asks is for a person, and a failure leaves nothing to go on with: both are posted. */
const woken = (a: LateAnswer): string | AgentAnswer => (a.state === "completed" && a.text.trim() ? { from: a.displayName, text: `${a.text}${filesNote(a)}`, post: lateText(a) } : lateText(a));

export function createA2a(o: {
  cfg: Config;
  db?: Transactor;
  sessions?: SessionWaker;
  /** With sessionLog.enabled: nothing is waited for once the thread's content was deleted. */
  sessionLog?: SessionLog | undefined;
  log: Logger;
  /** For tests: how a run waits. */
  clock?: Pick<AskOptions, "now" | "sleep">;
}): ExtensionParts | undefined {
  const agents: A2aAgent[] = Object.entries(o.cfg.a2a.agents).map(([name, cfg]) => {
    const token = o.cfg.secrets.a2aTokens?.[name];
    return { name, cfg, client: new A2aClient({ url: cfg.url, ...(token && { token }) }) };
  });
  const { db, sessions, log } = o;
  if (!agents.length && !(db && sessions)) return undefined;
  const totals = new Map<string, number>();
  const count = (agent: string, outcome: (typeof OUTCOMES)[number]) => void totals.set(`${agent}\0${outcome}`, (totals.get(`${agent}\0${outcome}`) ?? 0) + 1);

  // Also while no agent has late answers: what was promised before that is still to be brought to an end.
  const late = db && sessions ? { db, sessions, tasks: new PgLateTasks(), agents: new Map(agents.map((a) => [a.name, a])), count, log } : undefined;
  let poller: Poller | undefined;

  const routes: PeerRoute[] = agents
    .filter((a) => a.cfg.mode.includes("delegate") && a.cfg.entries.includes("slack"))
    .map(({ name, cfg }) => ({
      name,
      displayName: cfg.displayName,
      description: cfg.description,
      ...(cfg.notFor && { notFor: cfg.notFor }),
      allowedChannels: cfg.allowedChannels,
      allowedDmUsers: cfg.allowedDmUsers,
      note: routeNote(cfg.displayName),
    }));

  return {
    ...(agents.length > 0 && {
      peers: {
        consult: createAskAgent({
          agents,
          botName: o.cfg.bot.name,
          captureContent: o.cfg.telemetry.captureContent,
          count,
          log,
          ...o.clock,
          ...(late && {
            later: (t) =>
              late.db
                .transaction(async (tx) => {
                  if (o.sessionLog && !(await o.sessionLog.asked(tx))) return false;
                  await late.tasks.add(tx, t);
                  return true;
                })
                .catch((err: unknown) => {
                  log.warn({ err: (err as Error).message, agent: t.agent }, "a2a: a late answer could not be waited for");
                  return false;
                }),
          }),
        }),
        routes,
      },
    }),
    metrics: () => [
      "# HELP moose_a2a_tasks_total Questions to agents over A2A ended on this Pod, by agent and outcome; `late` ends once more as late_answered or late_failed.",
      "# TYPE moose_a2a_tasks_total counter",
      ...agents.flatMap((a) => OUTCOMES.map((outcome) => `moose_a2a_tasks_total{agent="${a.name}",outcome="${outcome}"} ${totals.get(`${a.name}\0${outcome}`) ?? 0}`)),
    ],
    ...(late && {
      start: () => void (poller = startLateTasks(late, agents.some((a) => a.cfg.lateAnswers) ? undefined : IDLE_TICK_MS)),
      stop: () => poller?.stop(),
      onWake: async (w) => woken(w.data as unknown as LateAnswer),
    }),
  };
}
