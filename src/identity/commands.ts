import type { Logger } from "pino";
import { resolveRequesterIdentity, type SlackReader } from "../integrations/slack.js";
import type { Transactor } from "../store/index.js";
import { DatabaseUnavailable } from "../db/tx.js";
import { CODE, CODE_TTL_MS, PgIdentities, PLATFORMS, type Account, type Platform } from "./store.js";

// Slack `identity whoami|link|unlink`: self-service and admin binding. Code only, never the model.

export const IDENTITY_TRIGGERS = ["identity\\s+(?:whoami|link|unlink)(?:\\s+\\S+){0,3}"];

/** Whatever follows it: a one-time code may. */
export const LINK_COMMAND = /^\s*identity\s+link\b/i;

export type IdentityCommand =
  | { kind: "whoami" }
  /** Without an account: ask for a code. */
  | { kind: "link" }
  | { kind: "redeem"; code: string }
  | { kind: "admin-link"; account: Account; email: string }
  | { kind: "unlink"; account: Account };

export type SlackIdentityReader = Pick<SlackReader, "userIdentity" | "botWorkspace">;

export interface IdentityOptions {
  db: Transactor;
  cfg: { admins: readonly string[]; emailDomains: readonly string[] };
  log: Pick<Logger, "info" | "error">;
  store?: PgIdentities;
}

export const USAGE =
  "`identity whoami`, `identity link` (get a code), `identity link <code>`, `identity unlink <@user>` or `identity unlink <platform> <account>`. Admins: `identity link <@user> <email>`, `identity link <platform> <account> <email>`.";

const EMAIL = /^[^\s@<>|]{1,128}@[^\s@<>|]{1,128}\.[^\s@<>|]{2,}$/;
const MENTION = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/;
/** A typed user id, long and with a digit so that a name such as `wang` or `ulrich` is not one. */
const SLACK_ID = /^[UW](?=[A-Z]*\d)[A-Z0-9]{8,}$/i;

/** Every word shaped like a link code, however the message is put together. */
const codesIn = (text: string) =>
  text
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((w) => CODE.test(w));

/** Slack's `<mailto:a|a>` and `<http://x|x>` back to what was typed; mentions stay. */
const typed = (word: string) => word.replace(/^<(?!@)(?:[^|>]*\|)?([^>]*)>$/, "$1");

/** The account at the start of the words, and what follows it. */
function accountOf(words: string[]): { account: Account; rest: string[] } | undefined {
  const [first, second, ...rest] = words;
  const user = first && MENTION.exec(first)?.[1];
  if (user) return { account: { platform: "slack", account: user }, rest: words.slice(1) };
  const platform = first?.toLowerCase() as Platform;
  if (!second || !PLATFORMS.includes(platform)) return undefined;
  if (platform !== "slack") return { account: { platform, account: second }, rest };
  // A name or a typo would be stored and never match anyone.
  const id = MENTION.exec(second)?.[1] ?? (SLACK_ID.test(second) ? second.toUpperCase() : undefined);
  return id ? { account: { platform, account: id }, rest } : undefined;
}

export function parseIdentityCommand(text: string): IdentityCommand | undefined {
  const [head, verb, ...words] = text
    .trim()
    .replace(/[\s.!?]+$/, "")
    .split(/\s+/)
    .map(typed);
  if (head?.toLowerCase() !== "identity") return undefined;
  switch (verb?.toLowerCase()) {
    case "whoami":
      return words.length ? undefined : { kind: "whoami" };
    case "link": {
      if (!words.length) return { kind: "link" };
      const code = words[0]!.toUpperCase();
      if (words.length === 1 && CODE.test(code)) return { kind: "redeem", code };
      const a = accountOf(words);
      const email = a?.rest.length === 1 ? a.rest[0]!.toLowerCase() : undefined;
      return a && email && EMAIL.test(email) ? { kind: "admin-link", account: a.account, email } : undefined;
    }
    case "unlink": {
      const a = accountOf(words);
      return a && !a.rest.length ? { kind: "unlink", account: a.account } : undefined;
    }
    default:
      return undefined;
  }
}

const show = (a: Account) => (a.platform === "slack" ? `slack <@${a.account}>` : `${a.platform} \`${a.account}\``);

/**
 * What the sender may act on. Only an email Slack verifies now, or an admin's binding where Slack has none, is
 * `trusted`. `unbound` may carry a link that is only a record (made by a code, or older than Slack's silence).
 */
export type Standing =
  | { is: "trusted"; email: string }
  | { is: "unbound"; recorded?: string }
  /** Slack's answer rules the account out: guest, external, deactivated, app, other domain. */
  | { is: "refused" }
  /** Slack could not be asked. */
  | { is: "unavailable" };

const REFUSED = "This Slack account can't be bound: only an active member with a confirmed company email, or with no email at all, can use identity commands.";
const UNAVAILABLE = "I couldn't ask Slack about your account; try again shortly.";
const SEND_BY_DM = "Send codes to me in a direct message only. I cancelled that one: run `identity link` from the account again for a new code.";

export class IdentityCommands {
  private store: PgIdentities;

  constructor(private o: IdentityOptions) {
    this.store = o.store ?? new PgIdentities();
  }

  /** The reply, for the sender's eyes only. `dm`: the command came in a direct message. */
  async run(text: string, user: string, slack: SlackIdentityReader | undefined, dm: boolean): Promise<string> {
    const cmd = parseIdentityCommand(text);
    try {
      // A code a channel has seen could be redeemed by anyone there, whatever else the message says.
      let cancelled = false;
      if (!dm) {
        for (const code of codesIn(text)) cancelled = (await this.o.db.transaction((tx) => this.store.burnCode(tx, code))) || cancelled;
        if (cmd?.kind === "redeem" || (cancelled && !cmd)) return SEND_BY_DM;
      }
      if (!cmd) return `I didn't understand that. ${USAGE}`;
      return await this.apply(cmd, user, slack);
    } catch (err) {
      if (!(err instanceof DatabaseUnavailable)) throw err;
      this.o.log.error({ err: err.message }, "identity command failed");
      return "I can't reach the database right now; try again shortly.";
    }
  }

  async standingOf(user: string, slack: SlackIdentityReader | undefined): Promise<Standing> {
    const account: Account = { platform: "slack", account: user };
    const found = await resolveRequesterIdentity(slack, user, this.o.cfg.emailDomains);
    let standing: Standing;
    if (found.ok) {
      standing = { is: "trusted", email: await this.o.db.transaction((tx) => this.store.recognize(tx, account, found.email)) };
    } else if (found.reason === "email_missing") {
      const link = await this.o.db.transaction((tx) => this.store.find(tx, account));
      standing = link?.source === "admin" ? { is: "trusted", email: link.email } : { is: "unbound", ...(link && { recorded: link.email }) };
    } else {
      standing = { is: found.reason === "lookup_failed" || found.reason === "lookup_unavailable" ? "unavailable" : "refused" };
    }
    const via = found.ok ? "platform" : standing.is === "trusted" ? "link" : "none";
    this.o.log.info({ event: "identity_resolved", platform: "slack", user, via, ...(!found.ok && { reason: found.reason }) }, "identity resolved");
    return standing;
  }

  private async apply(cmd: IdentityCommand, user: string, slack: SlackIdentityReader | undefined): Promise<string> {
    const { db, cfg, log } = this.o;
    const admin = cfg.admins.includes(user);
    const me: Account = { platform: "slack", account: user };

    if (cmd.kind === "admin-link") {
      if (!admin) return "Only an identity admin can bind an account to an email.";
      const domain = cmd.email.slice(cmd.email.lastIndexOf("@") + 1);
      if (cfg.emailDomains.length && !cfg.emailDomains.some((d) => d.toLowerCase().replace(/^@/, "") === domain)) return "That is not a company email address.";
      await db.transaction((tx) => this.store.link(tx, cmd.account, cmd.email, `slack:${user}`));
      log.info({ by: user, ...cmd.account }, "identity linked by admin");
      return `Linked ${show(cmd.account)} to \`${cmd.email}\`.`;
    }

    const standing = await this.standingOf(user, slack);
    const email = standing.is === "trusted" ? standing.email : undefined;
    if (cmd.kind === "unlink") {
      // Without Slack's answer the owner is unknown, not someone else.
      if (!admin && standing.is === "unavailable") return UNAVAILABLE;
      const done = await db.transaction(async (tx) => {
        const link = await this.store.find(tx, cmd.account);
        // Not the admin: only a binding to one's own email, and no hint about anyone else's.
        if (!admin && (!email || link?.email !== email)) return false;
        return this.store.unlink(tx, cmd.account);
      });
      if (done) log.info({ by: user, ...cmd.account }, "identity unlinked");
      return done ? `Unlinked ${show(cmd.account)}.` : `${show(cmd.account)} is not linked to you${admin ? " or anyone" : ""}.`;
    }
    if (standing.is === "refused") return REFUSED;
    if (standing.is === "unavailable") return UNAVAILABLE;
    if (standing.is === "unbound" && standing.recorded) {
      return `This account is recorded as \`${standing.recorded}\`. Slack gives no email for it, so it gets no new code and can't list, link or unlink accounts: to change that, ask an identity admin to send \`identity link slack ${user} <your company email>\`.`;
    }
    if (cmd.kind === "redeem") {
      if (!email) return this.howToBind(user);
      const account = await db.transaction((tx) => this.store.redeemCode(tx, cmd.code, email, `slack:${user}`));
      if (!account) return "That code is wrong, used or expired. Run `identity link` from the account again for a new one.";
      log.info({ by: user, ...account }, "identity linked by code");
      return `Linked ${show(account)} to \`${email}\`. If that account isn't yours, run \`identity unlink ${account.platform} ${account.account}\`.`;
    }
    if (email) {
      const accounts = await db.transaction((tx) => this.store.accounts(tx, email));
      return `You are \`${email}\`: ${accounts.map(show).join(", ")}.\nTo add another account, run \`identity link\` there and send me \`identity link <code>\` here, in a direct message.`;
    }
    if (cmd.kind === "whoami") return this.howToBind(user);
    const code = await db.transaction((tx) => this.store.issueCode(tx, me));
    return `Your code is \`${code}\`, valid for ${CODE_TTL_MS / 60_000} minutes. From an account I already recognize as you, send me \`identity link ${code}\` in a direct message. Never send a code someone else gave you.\n${this.howToBind(user)}`;
  }

  /** What an unrecognized user is told. */
  howToBind(user: string): string {
    return (
      "I couldn't get your company email, and I don't guess it from your name. To record this account: send `identity link` for a code and use it from another account of yours that I recognize. " +
      `To also manage your accounts from here, ask an identity admin to send \`identity link slack ${user} <your company email>\`.`
    );
  }
}
