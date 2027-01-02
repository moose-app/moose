import { createHash, randomInt } from "node:crypto";
import { pgTx } from "../db/index.js";
import type { Tx } from "../store/index.js";

// Identities: one person's accounts across platforms, keyed by company email. An account is linked only by an email its
// platform returned, by a one-time code or by an admin; never by a name. A `self` link is a record only: nothing may
// be authorized by it (`source`).

export const PLATFORMS = ["slack", "gitlab", "jira", "o2"] as const;
export type Platform = (typeof PLATFORMS)[number];

export interface Account {
  platform: Platform;
  /** The platform's id of the account, e.g. a Slack user id or `host/username`. */
  account: string;
}

export interface Link extends Account {
  email: string;
  source: "platform" | "self" | "admin";
}

export const CODE_TTL_MS = 10 * 60_000;
export const CODE = /^[A-HJ-NP-Z2-9]{10}$/;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const hash = (code: string) => createHash("sha256").update(code).digest("hex");

export class PgIdentities {
  async find(tx: Tx, a: Account): Promise<Link | undefined> {
    const { rows } = await pgTx(tx).query<Link>("SELECT platform, account, email, source FROM identity_accounts WHERE platform = $1 AND account = $2", [a.platform, a.account]);
    return rows[0];
  }

  async accounts(tx: Tx, email: string): Promise<Link[]> {
    const { rows } = await pgTx(tx).query<Link>("SELECT platform, account, email, source FROM identity_accounts WHERE email = $1 ORDER BY platform, account", [email.toLowerCase()]);
    return rows;
  }

  /** Records an email the platform itself returned, and returns the account's email: an admin's link stands. */
  async recognize(tx: Tx, a: Account, email: string): Promise<string> {
    await this.person(tx, email);
    await pgTx(tx).query(
      `INSERT INTO identity_accounts (platform, account, email, source, linked_by) VALUES ($1, $2, $3, 'platform', 'platform')
       ON CONFLICT (platform, account) DO UPDATE SET email = EXCLUDED.email, source = 'platform', linked_by = 'platform', linked_at = now()
       WHERE identity_accounts.source <> 'admin' AND (identity_accounts.email, identity_accounts.source) <> (EXCLUDED.email, 'platform')`,
      [a.platform, a.account, email.toLowerCase()],
    );
    return (await this.find(tx, a))!.email;
  }

  /** An admin's binding, over whatever was there. */
  async link(tx: Tx, a: Account, email: string, by: string): Promise<void> {
    await this.person(tx, email);
    await pgTx(tx).query(
      `INSERT INTO identity_accounts (platform, account, email, source, linked_by) VALUES ($1, $2, $3, 'admin', $4)
       ON CONFLICT (platform, account) DO UPDATE SET email = EXCLUDED.email, source = 'admin', linked_by = EXCLUDED.linked_by, linked_at = now()`,
      [a.platform, a.account, email.toLowerCase(), by],
    );
  }

  async unlink(tx: Tx, a: Account): Promise<boolean> {
    const { rowCount } = await pgTx(tx).query("DELETE FROM identity_accounts WHERE platform = $1 AND account = $2", [a.platform, a.account]);
    return !!rowCount;
  }

  /** A one-time code naming this unlinked account, replacing its earlier one. */
  async issueCode(tx: Tx, a: Account): Promise<string> {
    const code = Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    await pgTx(tx).query("DELETE FROM identity_link_codes WHERE expires_at <= now()");
    await pgTx(tx).query(
      `INSERT INTO identity_link_codes (code_hash, platform, account, expires_at) VALUES ($1, $2, $3, now() + make_interval(secs => $4))
       ON CONFLICT (platform, account) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at`,
      [hash(code), a.platform, a.account, CODE_TTL_MS / 1000],
    );
    return code;
  }

  /**
   * Self-service binding: whoever is known as `email` sends the code of their other account, which becomes theirs.
   * Undefined for a used, expired or unknown code, or an account linked meanwhile.
   */
  async redeemCode(tx: Tx, code: string, email: string, by: string): Promise<Account | undefined> {
    const { rows } = await pgTx(tx).query<Account>("DELETE FROM identity_link_codes WHERE code_hash = $1 AND expires_at > now() RETURNING platform, account", [hash(code)]);
    const a = rows[0];
    if (!a) return undefined;
    await this.person(tx, email);
    const { rowCount } = await pgTx(tx).query("INSERT INTO identity_accounts (platform, account, email, source, linked_by) VALUES ($1, $2, $3, 'self', $4) ON CONFLICT DO NOTHING", [
      a.platform,
      a.account,
      email.toLowerCase(),
      by,
    ]);
    return rowCount ? a : undefined;
  }

  /** True if there was such a code. */
  async burnCode(tx: Tx, code: string): Promise<boolean> {
    const { rowCount } = await pgTx(tx).query("DELETE FROM identity_link_codes WHERE code_hash = $1", [hash(code)]);
    return !!rowCount;
  }

  private async person(tx: Tx, email: string): Promise<void> {
    await pgTx(tx).query("INSERT INTO identities (email) VALUES ($1) ON CONFLICT DO NOTHING", [email.toLowerCase()]);
  }
}
