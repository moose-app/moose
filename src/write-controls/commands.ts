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

/** undefined: not a stop or resume at all; "unreadable": starts like one and is not. */
export function parseCommand(text: string): Command | "unreadable" | undefined {
  const m = /^\s*(stop|resume)(?![\w-])([\s\S]*)$/i.exec(text);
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

/** The reply to a Slack message, or undefined when it is not a command and goes on to the router. */
export function createCommands(service: WriteControlService, log: Pick<Logger, "error">) {
  return async (text: string, user: string, viaApp: boolean): Promise<string | undefined> => {
    const c = parseCommand(text);
    if (c === undefined) return undefined;
    // Someone's "stop sending these" is for the router; an SRE's mistyped stop must not be taken for one.
    if (c === "unreadable") return service.isSre(user) ? `I did not understand that, so nothing was stopped or resumed. ${USAGE}` : undefined;
    try {
      if (!service.isSre(user)) return "Only the SREs configured in writeControls.sre can stop or resume.";
      if (c.do === "status") return await status(service);
      if (c.do === "stop") {
        const id = await service.stop(user, c);
        return `:octagonal_sign: Stopped *${c.level}* for ${plain(describeScope(c.scope))}. Stop \`${id}\`.`;
      }
      // A post through an app under a person's name may be a program's, an AI agent's included.
      if (viaApp) return "Resume has to be typed by you in Slack, not posted by an app.";
      const r = await service.resume(user, c.stopId, c.reason);
      if (!r.resumed) return `Recorded. Another SRE has to confirm with \`resume ${c.stopId}\`; until then the stop holds.`;
      const left = (await service.state()).stops.length;
      return `:white_check_mark: Resumed.${left ? ` ${left} other stop(s) still active: \`stop status\`.` : ""}`;
    } catch (err) {
      if (err instanceof Refused) return err.message;
      log.error({ err, user, command: c.do }, "write control command failed");
      return `:warning: That failed: I could not use the database. Writes are refused while it cannot be read, but *nothing was recorded*: check \`stop status\` and send the command again.`;
    }
  };
}

export type CommandHandler = ReturnType<typeof createCommands>;
