import type { Logger } from "pino";
import { resolveRequesterIdentity, type SlackReader } from "../integrations/slack.js";
import type { Transactor } from "../store/index.js";
import { DatabaseUnavailable } from "../db/tx.js";
import { CODE, CODE_TTL_MS, PgIdentities, PLATFORMS, type Account, type Platform } from "./store.js";

// Slack `identity whoami|link|unlink`: self-service and admin binding. Code only, never the model.

export const IDENTITY_TRIGGERS = ["identity\\s+(?:whoami|link|unlink)(?:\\s+\\S+){0,3}"];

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

/** Slack's `<mailto:a|a>` and `<http://x|x>` back to what was typed; mentions stay. */
const typed = (word: string) => word.replace(/^<(?!@)(?:[^|>]*\|)?([^>]*)>$/, "$1");

/** The account at the start of the words, and what follows it. */
function accountOf(words: string[]): { account: Account; rest: string[] } | undefined {
  const [first, second, ...rest] = words;
  const user = first && MENTION.exec(first)?.[1];
  if (user) return { account: { platform: "slack", account: user }, rest: words.slice(1) };
  const platform = first?.toLowerCase();
  if (!second || !PLATFORMS.includes(platform as Platform)) return undefined;
  return { account: { platform: platform as Platform, account: MENTION.exec(second)?.[1] ?? second }, rest };
}

export function parseIdentityCommand(text: string): IdentityCommand | undefined {
  const [head, verb, ...words] = text.trim().replace(/[\s.!?]+$/, "").split(/\s+/).map(typed);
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

export class IdentityCommands {
  private store: PgIdentities;

  constructor(private o: IdentityOptions) {
    this.store = o.store ?? new PgIdentities();
  }

  /** The reply, for the sender's eyes only. */
  async run(cmd: IdentityCommand | undefined, user: string, slack: SlackIdentityReader | undefined): Promise<string> {
    if (!cmd) return `I didn't understand that. ${USAGE}`;
    try {
      return await this.apply(cmd, user, slack);
    } catch (err) {
      if (!(err instanceof DatabaseUnavailable)) throw err;
      this.o.log.error({ err: err.message }, "identity command failed");
      return "I can't reach the database right now; try again shortly.";
    }
  }

  /** The sender's email: what Slack returns for them now, else an earlier link. */
  async emailOf(user: string, slack: SlackIdentityReader | undefined): Promise<string | undefined> {
    const account: Account = { platform: "slack", account: user };
    const found = await resolveRequesterIdentity(slack, user, this.o.cfg.emailDomains);
    const email = await this.o.db.transaction(async (tx) =>
      found.ok ? this.store.recognize(tx, account, found.email) : (await this.store.find(tx, account))?.email,
    );
    this.o.log.info({ event: "identity_resolved", platform: "slack", user, via: found.ok ? "platform" : email ? "link" : "none", ...(!found.ok && { reason: found.reason }) }, "identity resolved");
    return email;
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

    const email = await this.emailOf(user, slack);
    if (cmd.kind === "unlink") {
      const done = await db.transaction(async (tx) => {
        const link = await this.store.find(tx, cmd.account);
        // Not the admin: only a binding to one's own email, and no hint about anyone else's.
        if (!admin && (!email || link?.email !== email)) return false;
        return this.store.unlink(tx, cmd.account);
      });
      if (done) log.info({ by: user, ...cmd.account }, "identity unlinked");
      return done ? `Unlinked ${show(cmd.account)}.` : `${show(cmd.account)} is not linked to you${admin ? " or anyone" : ""}.`;
    }
    if (cmd.kind === "redeem") {
      if (!email) return this.howToBind(user);
      const account = await db.transaction((tx) => this.store.redeemCode(tx, cmd.code, email, `slack:${user}`));
      if (!account) return "That code is wrong, used or expired. Run `identity link` from the account again for a new one.";
      log.info({ by: user, ...account }, "identity linked by code");
      return `Linked ${show(account)} to \`${email}\`. If that account isn't yours, run \`identity unlink ${account.platform} ${account.platform === "slack" ? `<@${account.account}>` : account.account}\`.`;
    }
    if (email) {
      const accounts = await db.transaction((tx) => this.store.accounts(tx, email));
      return `You are \`${email}\`: ${accounts.map(show).join(", ")}.\nTo add another account, run \`identity link\` there and send me \`identity link <code>\` here.`;
    }
    if (cmd.kind === "whoami") return this.howToBind(user);
    const code = await db.transaction((tx) => this.store.issueCode(tx, me));
    return `Your code is \`${code}\`, valid for ${CODE_TTL_MS / 60_000} minutes. From an account I already recognize as you, send \`identity link ${code}\`. Never send a code someone else gave you.\n${this.howToBind(user)}`;
  }

  /** What an unrecognized user is told. */
  howToBind(user: string): string {
    return (
      "I couldn't get your company email, and I don't guess it from your name. To bind this account: send `identity link` for a code and use it from another account of yours that I recognize, " +
      `or ask an identity admin to send \`identity link <@${user}> <your company email>\`.`
    );
  }
}
