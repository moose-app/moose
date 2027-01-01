import type { Logger } from "pino";
import { describeScope, type Scope, type StopLevel } from "../store/write-controls.js";
import { plain, Refused, type WriteControlService } from "./service.js";

// `stop` and `resume` in Slack: read by this grammar and answered by code, before routing and any model.

export type Command =
  | { do: "stop"; level: StopLevel; scope: Scope; reason: string }
  | { do: "resume"; stopId: string; reason: string }
  | { do: "status" };

export const USAGE =
  "Usage: `stop [actions|writes] [cluster=<name>] [service=<name>] [action=<type>] [reason=<text>]`, `stop status`, `resume <stop id> reason=<text>`.";

const SCOPE_KEYS = { cluster: "cluster", service: "service", action: "actionType" } as const;

/**
 * Slack's `<url>` and `<url|label>` as typed: an auto-linked domain or address is its label; any other link keeps its
 * URL, which a reason may need.
 */
const unlinked = (text: string): string =>
  text.replace(/<((?:https?|mailto|tel):[^|>]*)(?:\|([^>]*))?>/g, (_, url: string, label?: string) => {
    const to = url.replace(/^(mailto|tel):/, "");
    if (label === undefined) return to;
    return label === to || label === to.replace(/^https?:\/\//, "").replace(/\/$/, "") ? label : `${label} (${to})`;
  });

/** undefined: not a stop or resume at all; "unreadable": starts like one and is not. */
export function parseCommand(text: string): Command | "unreadable" | undefined {
  const m = /^\s*(stop|resume)(?![\w-])([\s\S]*)$/i.exec(unlinked(text));
  if (!m) return undefined;
  const verb = m[1]!.toLowerCase();
  // The reason is the rest of the message; before it, words and `key=value`.
  const at = /(^|\s)reason=/i.exec(m[2]!);
  const head = (at ? m[2]!.slice(0, at.index) : m[2]!).replace(/[\s.!]+$/, "");
  const reason = at ? m[2]!.slice(at.index + at[0].length).trim() : "";
  // Ids are shown as code; a pasted one may keep its backticks.
  const words = head.replace(/`/g, " ").split(/\s+/).filter(Boolean);
  if (verb === "resume") {
    if (!words.length && !reason) return { do: "status" };
    return words.length === 1 && /^[0-9a-f-]{36}$/i.test(words[0]!) ? { do: "resume", stopId: words[0]!.toLowerCase(), reason } : "unreadable";
  }
  if (words.length === 1 && words[0]!.toLowerCase() === "status" && !reason) return { do: "status" };
  let level: StopLevel = "actions";
  const first = words[0]?.toLowerCase();
  if (first === "actions" || first === "writes") {
    level = first;
    words.shift();
  }
  const scope: Scope = {};
  for (const w of words) {
    const kv = /^(cluster|service|action)=([\w./:-]+)$/i.exec(w);
    const key = kv && SCOPE_KEYS[kv[1]!.toLowerCase() as keyof typeof SCOPE_KEYS];
    if (!key || scope[key] !== undefined) return "unreadable";
    scope[key] = kv[2]!;
  }
  return { do: "stop", level, scope, reason: reason || "no reason given" };
}

/** What the router lists, since these are answered before it; nothing where no command is. */
export const routerCommands = (controls: { service: Pick<WriteControlService, "configured"> } | undefined): string[] =>
  controls?.service.configured ? [`Stop or resume the bot's writes (SREs only). ${USAGE}`] : [];

export async function status(service: WriteControlService): Promise<string> {
  const { stops, freezes } = await service.state();
  return [
    stops.length ? "*Active stops*" : "No active stop.",
    ...stops.map(
      (s) =>
        `• \`${s.id}\` ${s.level}, ${plain(describeScope(s.scope))}, by <@${s.actor}> at ${s.at.toISOString()}: ${plain(s.reason)}${s.resumeRequest ? ` (resume asked by <@${s.resumeRequest.actor}>)` : ""}`,
    ),
    ...(freezes.length ? ["*Change freezes*"] : []),
    ...freezes.map((f) => `• ${plain(f.name)}: ${f.start.toISOString()} to ${f.end.toISOString()}, ${plain(describeScope(f.scope))}`),
  ].join("\n");
}

/**
 * The reply to a Slack message, or undefined when it is not a command and goes on as any other message. `allowed`: the
 * allowlists let this user and channel reach the bot; an SRE needs no such leave.
 */
export function createCommands(service: WriteControlService, log: Pick<Logger, "error">) {
  return async (text: string, user: string, viaApp: boolean, allowed = true): Promise<string | undefined> => {
    const c = parseCommand(text);
    if (c === undefined || !service.configured) return undefined;
    // Someone's "stop sending these" is for the router; an SRE's mistyped stop must not be taken for one. Whom the
    // allowlists deny gets their quiet answer, not one that names the config.
    if (!service.isSre(user)) return allowed && c !== "unreadable" ? "Only the SREs configured in writeControls.sre can stop or resume." : undefined;
    if (c === "unreadable") return `I did not understand that, so nothing was stopped or resumed. ${USAGE}`;
    try {
      if (c.do === "status") return await status(service);
      if (c.do === "stop") {
        const id = await service.stop(user, c);
        const warning = service.warning(c);
        const done = `:octagonal_sign: ${warning ? "Recorded a stop of" : "Stopped"} *${c.level}* for ${plain(describeScope(c.scope))}. Stop \`${id}\`.`;
        const note = service.note(c);
        return [done, warning && `:warning: ${warning}`, note && `:information_source: ${note}`].filter(Boolean).join("\n");
      }
      // A post through an app under a person's name may be a program's, an AI agent's included.
      if (viaApp) return "Resume has to be typed by you in Slack, not posted by an app.";
      const r = await service.resume(user, c.stopId, c.reason);
      if (!r.resumed) return `Recorded. Another SRE has to confirm within an hour with \`resume ${c.stopId}\`; until then the stop holds.`;
    } catch (err) {
      if (err instanceof Refused) return err.message;
      log.error({ err, user, command: c.do }, "write control command failed");
      // A failed commit may have happened or not: claim neither.
      if (c.do === "status") return ":warning: I could not read the write controls from the database. Writes are refused while they cannot be read.";
      const doubt = c.do === "stop" ? "Do not assume writes are stopped" : "Do not assume the stop still holds, or that it has ended";
      return `:warning: That failed, and *I cannot tell whether it was recorded*. ${doubt}: check \`stop status\` before sending it again.`;
    }
    // Resumed, whatever happens next.
    try {
      const left = (await service.state()).stops.length;
      return `:white_check_mark: Resumed.${left ? ` ${left} other stop(s) still active: \`stop status\`.` : ""}`;
    } catch (err) {
      log.error({ err, user }, "could not list stops after a resume");
      return ":white_check_mark: Resumed. I could not check for other active stops: `stop status`.";
    }
  };
}

export type CommandHandler = ReturnType<typeof createCommands>;
