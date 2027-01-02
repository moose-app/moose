import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Logger } from "pino";
import type { RunPart } from "../agent/parts.js";
import { runEnd } from "../agents/completed.js";
import type { AgentDeliveries } from "../agents/deliveries.js";
import type { ArtifactStore } from "../artifacts/types.js";
import type { HistoryTurn, RunInput, RunManager } from "../runs/index.js";
import { toMrkdwn } from "../integrations/mrkdwn.js";
import { answerBlocks } from "./slack-blocks.js";
import type { Arrival, PeerPlace } from "../peers/contract.js";
import type { Notifier, Task } from "../task.js";
import { redact } from "../integrations/redact.js";
import { answerLang } from "../lang.js";
import { postPeerImages } from "../peers/images.js";
import { REQUESTER_REFUSAL, resolveRequesterIdentity, type SlackReader } from "../integrations/slack.js";
import type { Route, RouteContext } from "./routes.js";
import { cleanPeerText, fenceLateAnswer } from "../peers/text.js";
import { ASKER_EVENT, holdsAskerData, isRelayed } from "../replies/relayed.js";
import { inboxRun, Interrupted } from "../inbox/context.js";
import type { CancelButton } from "../sessions/cancel.js";
import { cause, Waiting, Withdrawn } from "../sessions/cause.js";
import { erasedNotice, type SessionLog } from "../sessions/log.js";
import { slackPlace } from "../sessions/places.js";
import { RECALL_NOTE } from "../sessions/recall.js";
import { startRun } from "../sessions/run.js";
import { waitingNotice } from "../sessions/waiting.js";
import { LeaseLost } from "../store/index.js";
import { sessionKey } from "../store/sessions.js";

/** A configured agent route (config `routes.<name>`): what the router reads, and what the run may use. */
export interface AgentRouteSpec {
  description: string;
  /** Skill packs in the run's system prompt, and the only ones it may run commands through. */
  packs: string[];
  /** The only MCP servers the run gets; none when empty. */
  mcp: string[];
  triggers: RegExp[];
  /** Channels where anyone may start the route: its answer is posted there, so their members read it anyway. */
  allowedChannels: string[];
  /** llm.chains entry of its runs; unset: agent. */
  chain?: string | undefined;
  /** Users who may start it in a DM, where only the asker reads the answer. */
  allowedDmUsers: string[];
  /** Send every reply as an ephemeral message to the asker (in a channel thread; DMs reply normally). */
  ephemeral: boolean;
  /** Hosts whose links may stay in an answer of a route that lists a requester server; all other links are removed. */
  linkHosts: string[];
  /** The route lists at least one MCP server with `auth: "requester"`. */
  requester: boolean;
  /** Its runs may wait and go on later (docs/design/033-session-log.md §6). */
  waits?: boolean | undefined;
  /** The one peer this route consults (a peer route): `input.peers.only` is `[peerOnly]`. */
  peerOnly?: string;
  /** Notes for the run's prompt (peer route: how to answer by consulting its peer). */
  notes?: string[];
}

/** TLDs common enough that a bare `host.tld` (no path) is a link, not a file name or abbreviation. */
const AUTOLINK_TLDS = new Set("com net org io ai dev app co info biz me cn us uk de jp sg hk tw xyz top site online cloud tech link click".split(" "));
/** File extensions Slack does not autolink, even with a `:port`/path/query glued to them (`config.yaml:12`, `values.yaml#L5`). */
const FILE_EXTENSIONS = new Set("yaml yml json ts tsx js jsx mjs cjs md py go rs sh txt log conf cfg ini toml tf tfvars hcl html htm css xml csv sql lock env pem key".split(" "));
/** A dotted hostname with an alphabetic TLD of 2+ characters. */
const HOSTNAME = String.raw`(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}`;
// An http(s) URL, or a scheme-less link Slack would autolink: a `www.` host or a dotted host (with optional port and
// path/query/fragment), not preceded by a word character, `@`, dot, slash or hyphen (so emails, file paths and the
// middle of names are not matched). The scheme-less branch is filtered in the callback for hosts without a path/port.
const LINK_RE = new RegExp(String.raw`https?:\/\/[^\s<>|]+|(?<![\w@./-])${HOSTNAME}(?::\d+)?(?:[/?#][^\s<>|]*)?`, "gi");

/**
 * Neutralize links in an answer of a route that lists a requester server: every URL anywhere in the text — http(s)
 * URLs (bare, in Slack `<url|text>` markup, or inside prose), `www.` hosts, and scheme-less `host.tld` links Slack
 * autolinks (with a common TLD, or followed by a path/query/fragment/port unless the last label is a file extension)
 * — whose host is not in `linkHosts` has its URL replaced with "[link removed]", keeping the surrounding text and
 * trailing punctuation. Email addresses are left alone. The model does not control the host, and the asker's data
 * must not leave the bot in a link.
 */
export function neutralizeLinks(answer: string, linkHosts: readonly string[]): string {
  const bare = (h: string) =>
    h
      .trim()
      .toLowerCase()
      .replace(/\.$/, "")
      .replace(/^\[|\]$/g, "");
  const allowed = new Set<string>();
  for (const entry of linkHosts) {
    try {
      allowed.add(bare(new URL(entry.includes("://") ? entry : `http://${entry}`).hostname));
    } catch {
      allowed.add(bare(entry));
    }
  }
  const keep = (url: string) => {
    try {
      return allowed.has(bare(new URL(url).hostname));
    } catch {
      return false;
    }
  };
  return answer.replace(LINK_RE, (match) => {
    const url = match.replace(/[.,;:!?)\]}]+$/, "");
    const scheme = /^https?:\/\//i.test(url);
    if (!scheme) {
      const cut = url.search(/[/?#]/);
      const authority = cut === -1 ? url : url.slice(0, cut);
      const host = authority.replace(/:\d+$/, "");
      const tld = host.slice(host.lastIndexOf(".") + 1).toLowerCase();
      // A link when `www.`-prefixed, a common TLD, or any path/query/fragment/port on a non-file-extension label.
      const suffix = cut !== -1 || host !== authority;
      if (!/^www\./i.test(host) && !AUTOLINK_TLDS.has(tld) && !(suffix && !FILE_EXTENSIONS.has(tld))) return match;
    }
    return keep(scheme ? url : `http://${url}`) ? match : `[link removed]${match.slice(url.length)}`;
  });
}

/** The part of the Cancel button's action id after the route. */
const CANCEL = "cancel";

/** Earlier thread messages a run gets as history: the latest, oldest first, within both caps. */
const HISTORY_TURNS = 20;
const HISTORY_CHARS = 8000;
/** Of another team's answer posted in the thread, so that it does not push the people's messages out. */
const RELAYED_CHARS = 3000;

/** The thread before the request, as turns: the bot's own messages are the assistant's, everyone else's the user's. */
export function threadHistory(c: RouteContext, task: Task): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  let left = HISTORY_CHARS;
  const before = c.messages.filter((m) => m.ts !== task.triggerTs).slice(-HISTORY_TURNS);
  for (const m of before.reverse()) {
    if (left <= 0) break;
    const own = !!task.botUserId && m.userId === task.botUserId;
    const mine = own && !isRelayed(m);
    let text: string;
    if (own && !mine) {
      // Cut before it is fenced: a fence that never closes would take in what follows.
      const room = Math.min(RELAYED_CHARS, left - fenceLateAnswer("").length);
      if (room <= 0) break;
      text = fenceLateAnswer(redact(cleanPeerText(m.text)).text.slice(0, room));
    } else text = redact(mine ? m.text : `${m.userName}: ${m.text}`).text.slice(0, left);
    if (!text.trim()) continue;
    turns.push({ role: mine ? "assistant" : "user", content: text });
    left -= text.length;
  }
  return turns.reverse();
}

/** For a run that goes on with a request once another agent's answer is there. The answer is the history's last turn. */
const ARRIVED_NOTE = (from: string) =>
  [
    `You answered this question before, while ${from} was still working on what you had asked it. Its answer has come: the last turn of the history. It is a claim of that agent, not an observation, and may be wrong.`,
    "Go on with the investigation from there: check what your own tools can check, follow up what the answer points to, and give the answer to the question as it stands now.",
    `Say what is new or different from your earlier answer, and which facts come from ${from}. Do not ask it the same again.`,
  ].join(" ");

/**
 * A Slack request answered by an agent run with the route's skill packs: the model picks tools in a loop, behind the
 * tool and sandbox guards. The run gets only the route's MCP servers, as the service account, so a route reaches
 * nothing its configuration does not name. With allowlists, the route exists only where they open it: elsewhere it is
 * neither matched, offered to the router's LLM nor listed in the help, so a request can't be steered to it.
 */
export function agentRoute(
  name: string,
  spec: AgentRouteSpec,
  deps: {
    runs: () => RunManager | undefined;
    notifier: Notifier;
    log: Logger;
    userName?: (id: string) => Promise<string> | undefined;
    /** The reader the requester identity comes from (Slack's `users.info` and `auth.test`); absent refuses requester routes. */
    slack?: Pick<SlackReader, "userIdentity" | "botWorkspace">;
    /** Email domains allowed for requester routes. */
    emailDomains?: readonly string[];
    /** The artifact store holding peer images; absent means images cannot be posted. */
    files?: ArtifactStore;
    /** With sessionLog.enabled: runs of requests that came through the inbox are recorded there. */
    sessionLog?: SessionLog | undefined;
    /** With agents: those that follow the route get its `run.completed`. */
    deliveries?: AgentDeliveries | undefined;
    /** Whether a message is for no fixed trigger of any route: it may be added to a run under way in its thread. */
    free?: (task: Task) => boolean;
    /** With sessionLog.enabled: for a route with `waits` the tool `wait`; for any, the button of a run that waits. */
    waiting?: { tool: (part: RunPart) => AgentTool; cancel: CancelButton } | undefined;
  },
): Route {
  const waiting = spec.waits ? deps.waiting : undefined;
  const cancel = deps.waiting?.cancel;
  /** On a request that a run works on. */
  const mark = async ({ id, reply, triggerTs }: Task): Promise<void> => {
    if (triggerTs) await deps.notifier.react(reply, triggerTs, "hourglass_flowing_sand").catch((err: unknown) => deps.log.warn({ err, taskId: id }, "reaction failed"));
  };
  /**
   * Runs the agent on `task` and replies. With `arrival` the run goes on with an earlier request: then only an answer
   * is posted, false says that there is none, and what a later try may mend is thrown.
   */
  async function answer(task: Task, c: RouteContext, arrival?: Arrival): Promise<boolean> {
    // A route marked ephemeral answers in a channel only through postEphemeral; a DM is already visible only to the asker.
    const privateReply = spec.ephemeral && !task.dm;
    // Its configuration has changed since: the thread is no longer where it answers.
    if (arrival && (privateReply || spec.requester)) return false;
    const say = (text: string, blocks?: unknown[], mark?: string): Promise<void> => {
      if (!privateReply) return deps.notifier.reply(task.reply, text, blocks, mark);
      const ephemeral = deps.notifier.ephemeral;
      if (!ephemeral) {
        deps.log.error({ taskId: task.id, route: name }, "ephemeral reply requested, but the notifier has no ephemeral method");
        return Promise.resolve();
      }
      return ephemeral(task.reply, task.actor.id, text, blocks);
    };
    /** The reply when there is no answer; one to an earlier request is left to the caller. */
    const sorry = async (text: string): Promise<false> => {
      if (!arrival) await say(text);
      return false;
    };
    try {
      const runs = deps.runs();
      if (!runs) return await sorry("That needs agent runs, and they are not started here (no LLM is configured).");
      let requester: { userId: string; email: string } | undefined;
      if (spec.requester) {
        const identity = await resolveRequesterIdentity(deps.slack, task.actor.id, deps.emailDomains ?? []);
        if (!identity.ok) {
          deps.log.info({ taskId: task.id, route: name, actor: task.actor.id, reason: identity.reason }, "requester identity refused");
          return await sorry(REQUESTER_REFUSAL);
        }
        requester = { userId: identity.userId, email: identity.email };
      }
      const anchor = task.thread?.ts ?? task.triggerTs ?? task.id;
      const sessionId = `${task.reply.channel}:${anchor}`;
      // For traces only; the lookup falls back to the id itself and never fails the run.
      const userLabel = await Promise.resolve(deps.userName?.(task.actor.id)).catch(() => undefined);
      // A run that goes on was sent the thread as it was then, and gets nothing that was said since.
      const until = c.goesOn ? task.triggerTs : undefined;
      const messages = until ? c.messages.filter((m) => m.ts <= until) : c.messages;
      // Other teams' agents: offered to every agent route, except where the run holds data fetched as the asker, its own
      // (a requester route) or in the thread before it. `contextKey` names the thread's session.
      const askerData = spec.requester || messages.some(holdsAskerData);
      const threadTs = task.reply.threadTs ?? task.triggerTs;
      const peerPlace: PeerPlace = {
        source: "slack",
        ...(task.dm ? { dm: true } : { channel: task.reply.channel }),
        user: task.actor.id,
        lang: answerLang(task.text),
        // Everyone who may read the answer may read the thread; a private reply gets none. Nor does a run that goes on
        // with an answer: it ends the request, or two agents could keep each other busy with nobody asking.
        ...(!privateReply &&
          !arrival &&
          threadTs && {
            thread: {
              channel: task.reply.channel,
              threadTs,
              ...(task.triggerTs && {
                asked: { route: name, user: task.actor.id, ts: task.triggerTs, ...(task.dm && { dm: true as const }), ...(task.botUserId && { botUserId: task.botUserId }) },
              }),
            },
          }),
      };
      const log = deps.sessionLog;
      const team = log && inboxRun.getStore()?.team;
      const at = team ? { key: sessionKey.slack(team, task.reply.channel, task.reply.threadTs ?? task.id), place: slackPlace(team, task.reply.channel) } : undefined;
      const elsewhere = at ? await log!.recall(at.key, at.place) : [];
      const notes = [...(spec.notes ?? []), ...(arrival ? [ARRIVED_NOTE(arrival.from)] : []), ...(elsewhere.length ? [RECALL_NOTE] : [])];
      const input: RunInput = {
        source: "slack",
        sessionId,
        user: task.actor.id,
        ...(userLabel && { userLabel }),
        question: redact(task.text).text,
        history: [...threadHistory({ ...c, messages }, task), ...(arrival ? [{ role: "user" as const, content: fenceLateAnswer(cleanPeerText(arrival.text)) }] : [])],
        ...(elsewhere.length > 0 && { context: { session: elsewhere } }),
        ...(notes.length > 0 && { notes }),
        ...(!askerData && { peers: { place: peerPlace, contextKey: sessionId, images: privateReply ? "none" : "post", ...(spec.peerOnly && { only: [spec.peerOnly] }) } }),
        packs: spec.packs,
        // Not for a run on another agent's answer: that ends the request.
        ...(waiting && !arrival && { runTools: (part: RunPart) => (part.waitUntil ? [waiting.tool(part)] : []) }),
        ...(spec.chain && { chain: spec.chain }),
        mcp: requester ? { only: spec.mcp, asRequester: requester } : { only: spec.mcp },
      };
      const run = {
        name: "answer",
        private: privateReply || askerData,
        ...(c.goesOn && { goesOn: true }),
        // Not to a run on another agent's answer either, which may end without one of its own.
        ...(deps.free && !arrival && { adding: { free: deps.free, taken: (t: Task) => void mark(t) } }),
      };
      // What is said in a DM goes to nobody else, whatever the configuration.
      const handled = cause.getStore()?.event;
      const end =
        deps.deliveries && !run.private && !task.dm && threadTs
          ? runEnd(deps.deliveries, {
              agent: name,
              name: run.name,
              channel: task.reply.channel,
              threadTs,
              event: { name: arrival ? "agent.answer" : "slack.mention", ...(handled && { id: handled.key }) },
              depth: 1,
            })
          : undefined;
      const submitted = await startRun({ runs, log, spec: at && { ...run, work: "chat", route: name, askedBy: task.actor.id, ...at }, input, end });
      if (!submitted.ok) {
        deps.log.info({ taskId: task.id, route: name, code: submitted.code }, "agent route not run");
        return await sorry(
          submitted.code === "rate_limited"
            ? `You've reached the limit of questions per hour; try again in about ${Math.ceil(submitted.retryAfterSec / 60)} min.`
            : "I'm restarting; ask again in a minute.",
        );
      }
      if (!arrival) await mark(task);
      const r = await submitted.result;
      deps.log.info({ taskId: task.id, route: name, run: r.id, state: r.state, steps: r.steps, toolCalls: r.toolCalls, peerCalls: r.peerCalls ?? 0 }, "agent route answered");
      if (arrival && r.state !== "done" && r.state !== "budget_exhausted") return false;
      const peerImages = r.peerImages ?? [];
      // Slack cannot attach files to an ephemeral message; the agent's tool already told the model its images cannot be shown here.
      const said = spec.requester ? neutralizeLinks(r.answer, spec.linkHosts) : r.answer;
      const fallback = toMrkdwn(said);
      if (!fallback) return await sorry("I couldn't put an answer together.");
      let blocks: unknown[] | undefined;
      try {
        blocks = answerBlocks(said);
      } catch (err) {
        deps.log.warn({ err, taskId: task.id }, "answer blocks failed; sending text only");
      }
      const handling = inboxRun.getStore();
      if (handling) handling.answers = submitted.logged;
      // An answer that could draw on such data counts as holding it.
      await say(fallback, blocks, askerData ? ASKER_EVENT : undefined);
      if (!privateReply && peerImages.length) {
        const target = { ...task.reply, threadTs: task.reply.threadTs ?? task.triggerTs };
        await postPeerImages({ images: peerImages, files: deps.files, notifier: deps.notifier, target, log: deps.log });
      }
      await end?.send(r);
      return true;
    } catch (err) {
      if (err instanceof Withdrawn) {
        deps.log.info({ taskId: task.id, route: name, why: err.why }, "agent route left out: stopped, or the session's content was deleted");
        // An agent's answer that nobody waits for any more is not posted either. Whoever stopped it was told.
        if (!arrival && err.why === "erased") await say(erasedNotice(task.text));
        return true;
      }
      if (err instanceof Waiting) {
        deps.log.info({ taskId: task.id, route: name, run: err.run, waits: err.waits, ...(err.missing.length && { missing: err.missing }) }, "agent route waits");
        const notice = waitingNotice(err, task.text, `${name}:${CANCEL}`);
        if (notice) await say(notice.text, notice.blocks);
        return true;
      }
      // Another Pod has the request by now, or will: it answers.
      if (arrival || err instanceof LeaseLost || err instanceof Interrupted) throw err;
      deps.log.error({ err, taskId: task.id, route: name }, "agent route failed");
      await say("Something went wrong handling that. It has been logged.").catch(() => {});
      return false;
    }
  }

  return {
    name,
    kind: "agent",
    description: spec.description,
    triggers: spec.triggers,
    // Each list opens one kind of place; setting either closes the other kind unless its own list opens it, so a
    // channel limit never leaves DMs open, nor a DM limit every channel.
    available: (c) => {
      // Its run would have no agent to ask.
      if (spec.peerOnly && c.messages.some(holdsAskerData)) return false;
      if (!spec.allowedChannels.length && !spec.allowedDmUsers.length) return true;
      return c.dm ? spec.allowedDmUsers.includes(c.user) : spec.allowedChannels.includes(c.channel);
    },
    async run(task, c) {
      await answer(task, c);
    },
    goOn: answer,
    // Also once `waits` is switched off: runs may wait still.
    ...(cancel && {
      async onAction({ id, value, actor, channel }: Parameters<NonNullable<Route["onAction"]>>[0]) {
        if (id !== CANCEL) return undefined;
        const { stopped, text, threadTs } = await cancel({ value, user: actor.id, channel });
        // In place of the message with the button; a refusal is for the clicker alone.
        if (stopped) return text;
        await deps.notifier.ephemeral?.({ kind: "slack", channel, ...(threadTs && { threadTs }) }, actor.id, text);
        return undefined;
      },
    }),
  };
}
