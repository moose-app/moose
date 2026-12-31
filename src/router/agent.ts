import type { Logger } from "pino";
import type { ArtifactStore } from "../artifacts/types.js";
import type { HistoryTurn, RunInput, RunManager } from "../runs/index.js";
import { toMrkdwn } from "../skills/kb-ask/index.js";
import { answerBlocks } from "./slack-blocks.js";
import type { PeerPlace } from "../peers/contract.js";
import type { Notifier, Task } from "../task.js";
import { redact } from "../integrations/redact.js";
import { answerLang } from "../lang.js";
import { postPeerImages } from "../peers/images.js";
import { REQUESTER_REFUSAL, resolveRequesterIdentity, type SlackReader } from "../integrations/slack.js";
import type { Route, RouteContext } from "./routes.js";
import { cleanPeerText, fencePeerAnswer } from "../peers/text.js";
import { isRelayed } from "../replies/relayed.js";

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
  /** The one peer this route consults (a peer route): `input.peers.only` is `[peerOnly]`. */
  peerOnly?: string;
  /** Notes for the run's prompt (peer route: how to answer by consulting its peer). */
  notes?: string[];
}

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
      const fence = (body: string) => fencePeerAnswer("another team's agent", "late", body);
      const room = Math.min(RELAYED_CHARS, left - fence("").length);
      if (room <= 0) break;
      text = fence(redact(cleanPeerText(m.text)).text.slice(0, room));
    } else text = redact(mine ? m.text : `${m.userName}: ${m.text}`).text.slice(0, left);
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
    /** Email domains allowed for requester routes. */
    emailDomains?: readonly string[];
    /** The artifact store holding peer images; absent means images cannot be posted. */
    files?: ArtifactStore;
  },
): Route {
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
      const say = (text: string, blocks?: unknown[]): Promise<void> => {
        if (!privateReply) return deps.notifier.reply(task.reply, text, blocks);
        const ephemeral = deps.notifier.ephemeral;
        if (!ephemeral) {
          deps.log.error({ taskId: task.id, route: name }, "ephemeral reply requested, but the notifier has no ephemeral method");
          return Promise.resolve();
        }
        return ephemeral(task.reply, task.actor.id, text, blocks);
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
        const anchor = task.thread?.ts ?? task.triggerTs ?? task.id;
        const sessionId = `${task.reply.channel}:${anchor}`;
        // For traces only; the lookup falls back to the id itself and never fails the run.
        const userLabel = await Promise.resolve(deps.userName?.(task.actor.id)).catch(() => undefined);
        // Peers: every agent route is offered ask_peer except a requester route, whose run holds data fetched as the
        // asker and must not send it to another team's agent. The thread's session keeps one peer context across runs.
        const threadTs = task.reply.threadTs ?? task.triggerTs;
        const peerPlace: PeerPlace = {
          source: "slack",
          ...(task.dm ? { dm: true } : { channel: task.reply.channel }),
          user: task.actor.id,
          lang: answerLang(task.text),
          // Everyone who may read the answer may read the thread; a private or requester reply gets none.
          ...(!privateReply && !spec.requester && threadTs && { thread: { channel: task.reply.channel, threadTs } }),
        };
        const input: RunInput = {
          source: "slack",
          sessionId,
          user: task.actor.id,
          ...(userLabel && { userLabel }),
          question: redact(task.text).text,
          history: threadHistory(c, task),
          ...(spec.notes?.length && { notes: spec.notes }),
          ...(!spec.requester && { peers: { place: peerPlace, contextKey: sessionId, images: privateReply ? "none" : "post", ...(spec.peerOnly && { only: [spec.peerOnly] }) } }),
          packs: spec.packs,
          ...(spec.chain && { chain: spec.chain }),
          mcp: requester ? { only: spec.mcp, asRequester: requester } : { only: spec.mcp },
        };
        const submitted = runs.submit(input);
        if (!submitted.ok) {
          deps.log.info({ taskId: task.id, route: name, code: submitted.code }, "agent route not run");
          return await say(
            submitted.code === "rate_limited"
              ? `You've reached the limit of questions per hour; try again in about ${Math.ceil(submitted.retryAfterSec / 60)} min.`
              : "I'm restarting; ask again in a minute.",
          );
        }
        if (task.triggerTs) {
          await deps.notifier.react(task.reply, task.triggerTs, "hourglass_flowing_sand").catch((err: unknown) => deps.log.warn({ err, taskId: task.id }, "reaction failed"));
        }
        const r = await submitted.run.result;
        deps.log.info({ taskId: task.id, route: name, run: r.id, state: r.state, steps: r.steps, toolCalls: r.toolCalls, peerCalls: r.peerCalls ?? 0 }, "agent route answered");
        const peerImages = r.peerImages ?? [];
        // Slack cannot attach files to an ephemeral message; ask_peer already told the model its images cannot be shown here.
        const answer = spec.requester ? neutralizeLinks(r.answer, spec.linkHosts) : r.answer;
        const fallback = toMrkdwn(answer);
        if (!fallback) return await say("I couldn't put an answer together.");
        let blocks: unknown[] | undefined;
        try {
          blocks = answerBlocks(answer);
        } catch (err) {
          deps.log.warn({ err, taskId: task.id }, "answer blocks failed; sending text only");
        }
        await say(fallback, blocks);
        if (!privateReply && peerImages.length) {
          const target = { ...task.reply, threadTs: task.reply.threadTs ?? task.triggerTs };
          await postPeerImages({ images: peerImages, files: deps.files, notifier: deps.notifier, target, log: deps.log });
        }
      } catch (err) {
        deps.log.error({ err, taskId: task.id, route: name }, "agent route failed");
        await say("Something went wrong handling that. It has been logged.").catch(() => {});
      }
    },
  };
}
