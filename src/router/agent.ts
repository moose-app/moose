import type { Logger } from "pino";
import { renderProposal } from "../apis/proposal.js";
import type { ApiStore } from "../apis/store.js";
import { API_PROPOSE, API_READ, API_SEARCH, apiRun, type ApiRun } from "../apis/tools.js";
import { removeQuoted } from "../guardrails/quoted.js";
import type { HistoryTurn, RunInput, RunManager, RunObserver } from "../runs/index.js";
import { toMrkdwn } from "../skills/kb-ask/index.js";
import { answerBlocks } from "./slack-blocks.js";
import type { Notifier, Task } from "../task.js";
import { redact } from "../integrations/redact.js";
import { REQUESTER_REFUSAL, resolveRequesterIdentity, type SlackReader } from "../integrations/slack.js";
import type { Route, RouteContext } from "./routes.js";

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
  /** Users who may start it in a DM, where only the asker reads the answer. */
  allowedDmUsers: string[];
  /** Send every reply as an ephemeral message to the asker (in a channel thread; DMs reply normally). */
  ephemeral: boolean;
  /** Hosts whose links may stay in an answer of a route that lists a requester server; all other links are removed. */
  linkHosts: string[];
  /** The route lists at least one MCP server with `auth: "requester"`. */
  requester: boolean;
  /** The only APIs its runs may use (docs/design/024-api-operations.md); none when empty. */
  apis?: string[];
  /** Who approves the API changes its runs propose; absent: they may propose none. */
  approvers?: string[];
  /** False: text copied from tool results is removed from what the model writes. */
  quoteToolText?: boolean;
}

/** What a run answers when a message it only overheard needs nothing from it. */
export const NO_REPLY = "NO_REPLY";
const LISTEN_NOTE = `Nobody mentioned you: you listen in this channel. When the message needs nothing from you (thanks, small talk, an announcement, people talking to each other), answer with exactly ${NO_REPLY} and nothing is posted.`;
const NO_PROPOSAL_NOTE = "The person asking could not be verified as a member of this workspace with a company account, so you cannot propose changes for them. If they ask for one, say that a colleague has to ask for it.";
/**
 * Their text is not a service's data: a skill pack's own words, an API's description of itself, and code's reasons for
 * a refusal, which the answer should explain. What an API answered is taken from `ApiRun.answers`.
 */
const OWN_TEXT_TOOLS = new Set(["read_skill", "read_skill_ref", API_SEARCH, API_READ, API_PROPOSE]);

/** TLDs common enough that a bare `host.tld` (no path) is a link, not a file name or abbreviation. */
const AUTOLINK_TLDS = new Set(
  "com net org io ai dev app co info biz me cn us uk de jp sg hk tw xyz top site online cloud tech link click".split(" "),
);
/** File extensions Slack does not autolink, even with a `:port`/path/query glued to them (`config.yaml:12`, `values.yaml#L5`). */
const FILE_EXTENSIONS = new Set(
  "yaml yml json ts tsx js jsx mjs cjs md py go rs sh txt log conf cfg ini toml tf tfvars hcl html htm css xml csv sql lock env pem key".split(" "),
);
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
  const bare = (h: string) => h.trim().toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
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

/** Earlier thread messages a run gets as history: the latest, oldest first, within both caps. */
const HISTORY_TURNS = 20;
const HISTORY_CHARS = 8000;

/** The thread before the request, as turns: the bot's own messages are the assistant's, everyone else's the user's. */
export function threadHistory(c: RouteContext, task: Task): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  let left = HISTORY_CHARS;
  const before = c.messages.filter((m) => m.ts !== task.triggerTs).slice(-HISTORY_TURNS);
  for (const m of before.reverse()) {
    if (left <= 0) break;
    const mine = !!task.botUserId && m.userId === task.botUserId;
    const text = redact(mine ? m.text : `${m.userName}: ${m.text}`).text.slice(0, left);
    if (!text.trim()) continue;
    turns.push({ role: mine ? "assistant" : "user", content: text });
    left -= text.length;
  }
  return turns.reverse();
}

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
    /** Email domains allowed for requester routes, and for whoever has a change proposed. */
    emailDomains?: readonly string[];
    /** The APIs of `spec.apis`. */
    apis?: Pick<ApiStore, "get"> | undefined;
    /** One tool output. */
    maxToolChars?: number;
    /** A Slack user group's members, for approvers that are groups. */
    groupMembers?: (id: string) => Promise<string[]>;
    /** For a message the bot only overheard: somebody who handles requests there has taken the thread over. */
    quiet?: (task: Task) => Promise<boolean>;
  },
): Route {
  const isApprover = async (user: string): Promise<boolean> => {
    const listed = spec.approvers ?? [];
    if (listed.includes(user)) return true;
    for (const group of listed.filter((id) => id.startsWith("S"))) {
      const members = await deps.groupMembers?.(group).catch((err: unknown) => void deps.log.warn({ err, group, route: name }, "user group not read; its members are not taken for approvers"));
      if (members?.includes(user)) return true;
    }
    return false;
  };

  /**
   * Who a proposed change is for. The one who asked, unless an approver asks in somebody else's thread: then that
   * thread's author. So nobody but an approver can have a key sent to another person.
   */
  const beneficiary = async (task: Task, c: RouteContext): Promise<string> => {
    const root = task.thread && c.messages[0]?.ts === task.thread.ts ? c.messages[0] : undefined;
    return root?.userId && !root.bot && root.userId !== task.actor.id && (await isApprover(task.actor.id)) ? root.userId : task.actor.id;
  };
  return {
    name,
    kind: "agent",
    description: spec.description,
    triggers: spec.triggers,
    // Each list opens one kind of place; setting either closes the other kind unless its own list opens it, so a
    // channel limit never leaves DMs open, nor a DM limit every channel.
    available: (c) => {
      if (!spec.allowedChannels.length && !spec.allowedDmUsers.length) return true;
      return c.dm ? spec.allowedDmUsers.includes(c.user) : spec.allowedChannels.includes(c.channel);
    },
    async run(task, c) {
      // A route marked ephemeral answers in a channel only through postEphemeral; a DM is already visible only to the asker.
      const privateReply = spec.ephemeral && !task.dm;
      const post = (text: string, blocks?: unknown[]): Promise<void> => {
        if (!privateReply) return deps.notifier.reply(task.reply, text, blocks);
        const ephemeral = deps.notifier.ephemeral;
        if (!ephemeral) {
          deps.log.error({ taskId: task.id, route: name }, "ephemeral reply requested, but the notifier has no ephemeral method");
          return Promise.resolve();
        }
        return ephemeral(task.reply, task.actor.id, text, blocks);
      };
      // Nobody waits for an answer to a message the bot only overheard, so none hears of a limit or a failure.
      const say = (text: string): Promise<void> => {
        if (!task.listen) return post(text);
        deps.log.warn({ taskId: task.id, route: name, text }, "agent route: nothing posted for a message it only listened to");
        return Promise.resolve();
      };
      try {
        const runs = deps.runs();
        if (!runs) return await say("That needs agent runs, and they are not started here (no LLM is configured).");
        let requester: { userId: string; email: string } | undefined;
        if (spec.requester) {
          const identity = await resolveRequesterIdentity(deps.slack, task.actor.id, deps.emailDomains ?? []);
          if (!identity.ok) {
            deps.log.info({ taskId: task.id, route: name, actor: task.actor.id, reason: identity.reason }, "requester identity refused");
            return await say(REQUESTER_REFUSAL);
          }
          requester = { userId: identity.userId, email: identity.email };
        }
        // An app may post under a person's name: that is not the person asking.
        const canPropose = !!spec.approvers?.length && !task.dm && !task.viaApp;
        const verified = async (user: string) => (await resolveRequesterIdentity(deps.slack, user, deps.emailDomains ?? [])).ok;
        const proposer = canPropose && (await verified(task.actor.id));
        const forUser = proposer ? await beneficiary(task, c) : task.actor.id;
        const sources: string[] = [];
        // The asker's own words and the thread's may be repeated: their readers have them already.
        const mayShow = [task.text, ...c.messages.map((m) => m.text)];
        const shareable = (text: string): string => (spec.quoteToolText === false ? removeQuoted(text, [...sources, ...(api?.answers ?? [])], mayShow) : text);
        const api: ApiRun | undefined =
          spec.apis?.length && deps.apis
            ? apiRun(deps.apis, {
                apis: spec.apis,
                ...(proposer && { propose: { recipientVerified: forUser === task.actor.id || (await verified(forUser)) } }),
                quoteToolText: spec.quoteToolText !== false,
                shareable,
                maxChars: deps.maxToolChars ?? 16_000,
                log: deps.log,
              })
            : undefined;
        const notes = [...(task.listen ? [LISTEN_NOTE] : []), ...(canPropose && !proposer ? [NO_PROPOSAL_NOTE] : [])];
        const observer: RunObserver = spec.quoteToolText === false ? { toolText: ({ name: tool, text }) => void (OWN_TEXT_TOOLS.has(tool) || sources.push(text)) } : {};
        const history = threadHistory(c, task);
        const anchor = task.thread?.ts ?? task.triggerTs ?? task.id;
        // For traces only; the lookup falls back to the id itself and never fails the run.
        const userLabel = await Promise.resolve(deps.userName?.(task.actor.id)).catch(() => undefined);
        const input: RunInput = {
          source: "slack",
          sessionId: `${task.reply.channel}:${anchor}`,
          user: task.actor.id,
          ...(userLabel && { userLabel }),
          question: redact(task.text).text,
          history,
          packs: spec.packs,
          mcp: requester ? { only: spec.mcp, asRequester: requester } : { only: spec.mcp },
          ...(api && { tools: api.tools }),
          ...(notes.length && { notes }),
        };
        const submitted = runs.submit(input, observer);
        if (!submitted.ok) {
          deps.log.info({ taskId: task.id, route: name, code: submitted.code }, "agent route not run");
          return await say(
            submitted.code === "rate_limited"
              ? `You've reached the limit of questions per hour; try again in about ${Math.ceil(submitted.retryAfterSec / 60)} min.`
              : "I'm restarting; ask again in a minute.",
          );
        }
        if (task.triggerTs && !task.listen) {
          await deps.notifier.react(task.reply, task.triggerTs, "hourglass_flowing_sand").catch((err: unknown) => deps.log.warn({ err, taskId: task.id }, "reaction failed"));
        }
        const r = await submitted.run.result;
        deps.log.info({ taskId: task.id, route: name, run: r.id, state: r.state, steps: r.steps, toolCalls: r.toolCalls }, "agent route answered");
        const proposal = api?.proposal();
        const noReply = !!task.listen && r.answer.trim().replace(/[.`*]/g, "") === NO_REPLY;
        if (task.listen) {
          // A failed run's answer is a list of links written by code: no help to somebody who did not ask for one.
          if (r.state !== "done" || r.degraded) return void deps.log.warn({ taskId: task.id, route: name, run: r.id, state: r.state, reason: r.reason }, "agent route: a listened message got no answer");
          if (!proposal && noReply) return void deps.log.info({ taskId: task.id, route: name, run: r.id }, "agent route: no reply needed");
          if (await deps.quiet?.(task)) return void deps.log.info({ taskId: task.id, route: name, run: r.id }, "agent route: a person has taken the thread over");
        }
        const answer = noReply ? "" : shareable(spec.requester ? neutralizeLinks(r.answer, spec.linkHosts) : r.answer);
        const fallback = toMrkdwn(answer);
        if (!fallback && !proposal) return await say("I couldn't put an answer together.");
        let blocks: unknown[] | undefined;
        try {
          blocks = answerBlocks(answer);
        } catch (err) {
          deps.log.warn({ err, taskId: task.id }, "answer blocks failed; sending text only");
        }
        if (fallback) await post(fallback, blocks);
        if (proposal) {
          const people = { requester: task.actor.id, ...(forUser !== task.actor.id && { onBehalfOf: forUser }), approvers: spec.approvers ?? [] };
          const card = renderProposal(proposal, people, shareable(proposal.note));
          // To the thread like every reply of a route that proposes: such a route is never ephemeral.
          await deps.notifier.reply(task.reply, card.text, card.blocks, { checked: true });
        }
      } catch (err) {
        deps.log.error({ err, taskId: task.id, route: name }, "agent route failed");
        await say("Something went wrong handling that. It has been logged.").catch(() => {});
      }
    },
  };
}
