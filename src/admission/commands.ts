import type { Logger } from "pino";
import { inSpan } from "../telemetry/spans.js";
import type { AdmissionCache } from "./cache.js";
import type { AdmissionMarkers } from "./state.js";

// Slack commands that write the release and off markers (docs/design/013 §8). Operators only; replies are ephemeral.

export type AdmissionCommand = { kind: "release"; id: string } | { kind: "off"; rule: string; sec: number } | { kind: "on"; rule: string };

export const RELEASE_TTL_SEC = 7200;
export const OFF_DEFAULT_SEC = 7200;
export const OFF_MAX_SEC = 86_400;

/** The route's fixed triggers (router `trigger()` allows trailing punctuation); wrong arguments are answered by `run`. */
export const ADMISSION_TRIGGERS = ["admission\\s+(?:release|off|on)\\b.*"];

export const ADMISSION_USAGE = "Usage: `admission release <adm_id>`, `admission off <rule name> [30m|2h]` (at most 24h, default 2h), `admission on <rule name>`.";

const unquote = (s: string) => s.trim().replace(/^[`"'“”]+|[`"'“”]+$/g, "").trim();

/** The command in a request; undefined when it is not one, `error` when it is but cannot be read. */
export function parseAdmissionCommand(text: string): AdmissionCommand | { error: string } | undefined {
  const m = /^\s*admission\s+(release|off|on)(?:\s+(.*?))?[\s.!?]*$/is.exec(text);
  if (!m) return undefined;
  const kind = m[1]!.toLowerCase();
  const arg = m[2] ?? "";
  if (kind === "release") {
    const id = /^`?(adm_[a-z0-9]+)`?$/i.exec(arg.trim())?.[1];
    return id ? { kind: "release", id: id.toLowerCase() } : { error: `That is not a decision id. ${ADMISSION_USAGE}` };
  }
  if (kind === "on") {
    const rule = unquote(arg);
    return rule ? { kind: "on", rule } : { error: ADMISSION_USAGE };
  }
  const d = /^(.*?)\s+(\d+)\s*(m|h)$/i.exec(arg);
  const rule = unquote(d ? d[1]! : arg);
  if (!rule) return { error: ADMISSION_USAGE };
  if (!d) return { kind: "off", rule, sec: OFF_DEFAULT_SEC };
  const sec = Number(d[2]) * (d[3]!.toLowerCase() === "h" ? 3600 : 60);
  if (sec <= 0) return { error: `The duration must be at least 1m. ${ADMISSION_USAGE}` };
  if (sec > OFF_MAX_SEC) return { error: `At most 24h. ${ADMISSION_USAGE}` };
  return { kind: "off", rule, sec };
}

export interface AdmissionCommandsDeps {
  /** Slack user ids and user group ids (`admission.operators`). */
  operators: readonly string[];
  cache: AdmissionCache;
  state: AdmissionMarkers;
  /** Members of a user group; without it a group entry matches nobody. */
  groupMembers?: (groupId: string) => Promise<string[]>;
  log: Pick<Logger, "info" | "warn">;
}

const human = (sec: number) => (sec % 3600 === 0 ? `${sec / 3600}h` : `${Math.round(sec / 60)}m`);

export class AdmissionCommands {
  constructor(private d: AdmissionCommandsDeps) {}

  private async isOperator(user: string): Promise<boolean> {
    const { operators } = this.d;
    if (operators.includes(user)) return true;
    for (const g of operators.filter((o) => o.startsWith("S"))) {
      try {
        if ((await this.d.groupMembers?.(g))?.includes(user)) return true;
      } catch (err) {
        this.d.log.warn({ err: (err as Error).message, group: g }, "admission: user group lookup failed");
      }
    }
    return false;
  }

  /** Runs the command for `user`; the text is the reply for them alone. One log line and one span per call. */
  run(cmd: AdmissionCommand, user: string): Promise<string> {
    const target = cmd.kind === "release" ? cmd.id : cmd.rule;
    return inSpan("admission command", { "neotags.admission.command": cmd.kind, "neotags.admission.target": target, "user.id": user }, async (span) => {
      let result = "ok";
      let text: string;
      try {
        if (!(await this.isOperator(user))) {
          result = "denied";
          text = "You don't have permission to run admission commands.";
        } else [text, result] = await this.exec(cmd);
      } catch (err) {
        result = "error";
        text = "That failed: shared state is unavailable. Nothing was changed for sure; try again.";
        this.d.log.warn({ err: (err as Error).message }, "admission command failed");
      }
      span.setAttribute("neotags.admission.result", result);
      this.d.log.info({ command: cmd.kind, target, user, result }, "admission command");
      return text;
    });
  }

  private async exec(cmd: AdmissionCommand): Promise<[string, string]> {
    const { cache, state } = this.d;
    if (cmd.kind === "release") {
      const fp = await cache.fpOf(cmd.id);
      if (!fp) return [`Decision \`${cmd.id}\` is unknown or expired, so there is nothing to release.`, "unknown"];
      await state.setRelease(fp, RELEASE_TTL_SEC);
      await cache.delete(fp);
      return [`Released \`${cmd.id}\`. The next evaluation (within the rule's frequency) will be sent as usual.`, "ok"];
    }
    if (cmd.kind === "off") {
      await state.setOff(cmd.rule, cmd.sec);
      return [`Suppression of \`${cmd.rule}\` is off for ${human(cmd.sec)}. \`admission on ${cmd.rule}\` turns it back on.`, "ok"];
    }
    await state.clearOff(cmd.rule);
    return [`Suppression of \`${cmd.rule}\` is back on.`, "ok"];
  }
}
