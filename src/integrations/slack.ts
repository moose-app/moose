/** A file shared in Slack. Contents are fetched on demand with `SlackReader.download`. */
export interface SlackFile {
  id: string;
  name: string;
  mimetype?: string;
  size?: number;
  /** Slack's page for the file; used as the citation link. */
  permalink?: string;
  downloadUrl?: string;
}

export interface SlackMessage {
  ts: string;
  /** Of a reply: its thread's first message. Reading a thread by a reply's ts may give that reply alone. */
  threadTs?: string;
  userId?: string;
  userName: string;
  text: string;
  /** Attachment names only (for the transcript). */
  files: string[];
  /** The same files with what is needed to fetch them. */
  attachments?: SlackFile[];
  bot: boolean;
  /** Message metadata (event type and payload): the router reads a thread's alert and triage replies from it. */
  metadata?: { event_type?: string; event_payload?: unknown };
}

export type ChannelKind =
  | "public"
  | "private" // private channel
  | "dm" // 1:1 or group DM
  | "unknown"; // Slack will not describe it: bot not a member, or scope missing for private channels

export interface ChannelInfo {
  id: string;
  name: string;
  kind: ChannelKind;
  /** People of another company read it, or are invited to (Slack Connect). */
  shared?: boolean;
}

export interface SlackReader {
  /** `truncated`: the thread has more messages than were read. */
  thread(channel: string, threadTs: string): Promise<SlackMessage[] & { truncated?: boolean }>;
  permalink(channel: string, ts: string): Promise<string>;
  channel(channel: string): Promise<ChannelInfo>;
  userName(userId: string): Promise<string>;
  /**
   * The user's account flags and profile email, for acting on the requester's behalf. Optional so readers that
   * only read threads (tests, entries without requester auth) need not implement it; requester routes need it.
   */
  userIdentity?(userId: string): Promise<SlackIdentity>;
  /**
   * The bot's own team and enterprise ids (from `auth.test`), to confirm the asker belongs to the same workspace.
   * Optional: absent or undefined leaves the team/enterprise comparison to the fields on the identity alone.
   */
  botWorkspace?(): Promise<{ teamId?: string; enterpriseId?: string } | undefined>;
  /** Fetch a file's bytes. Throws SlackFileError (message safe to show) when it can't be read or is over `maxBytes`. */
  download(file: SlackFile, maxBytes: number): Promise<Buffer>;
  /** The bot's DM with a user, opened if need be (scope im:write): its channel id. */
  openDm?(user: string): Promise<string>;
}

/** The parts of a Slack profile that decide whether the bot may act for a user. */
export interface SlackIdentity {
  email?: string;
  bot: boolean;
  deleted: boolean;
  /** A single-channel or multi-channel guest. */
  guest: boolean;
  stranger: boolean;
  /** False only when Slack explicitly says the email is unconfirmed; absent when Slack omits the field. */
  emailConfirmed?: boolean;
  /** The user's home team and enterprise (Slack Connect users carry their own). Absent when Slack omits them. */
  teamId?: string;
  enterpriseId?: string;
  /** A Slack app user (`is_app_user`), not a person. */
  appUser?: boolean;
}

/** The bot's workspace, as `auth.test` reports it. */
export interface SlackWorkspace {
  teamId?: string;
  enterpriseId?: string;
}

/** Why a Slack account cannot be the requester for a requester-authenticated MCP server. */
export type RequesterIdentityRefusal =
  | "lookup_unavailable"
  | "lookup_failed"
  | "bot"
  | "deleted"
  | "guest"
  | "stranger"
  | "app_user"
  | "workspace"
  | "email_missing"
  | "email_unconfirmed"
  | "email_invalid"
  | "email_domain";

export type RequesterIdentityResult =
  | { ok: true; userId: string; email: string }
  | { ok: false; reason: RequesterIdentityRefusal };

/** Generic refusal the asker sees; it never names the reason, email or domain. */
export const REQUESTER_REFUSAL = "I couldn't verify your Slack account for this request, so I didn't run it.";

/**
 * Whether the user belongs to the bot's workspace: the enterprise must match when both sides name one (an enterprise
 * install spans teams), otherwise the team must match when both sides name one. Unknown on either side is not a
 * mismatch, so a Slack response that omits the ids is not refused here.
 */
function sameWorkspace(id: SlackIdentity, workspace?: SlackWorkspace): boolean {
  if (workspace?.enterpriseId && id.enterpriseId && workspace.enterpriseId !== id.enterpriseId) return false;
  if (workspace?.enterpriseId && id.enterpriseId) return true;
  if (workspace?.teamId && id.teamId) return workspace.teamId === id.teamId;
  return true;
}

/** Check a looked-up Slack identity against the requester rules; returns the lowercased email on success. */
export function checkSlackIdentity(
  userId: string,
  id: SlackIdentity,
  emailDomains: readonly string[],
  workspace?: SlackWorkspace,
): RequesterIdentityResult {
  if (id.bot) return { ok: false, reason: "bot" };
  if (id.deleted) return { ok: false, reason: "deleted" };
  if (id.guest) return { ok: false, reason: "guest" };
  if (id.stranger) return { ok: false, reason: "stranger" };
  if (id.appUser) return { ok: false, reason: "app_user" };
  if (!sameWorkspace(id, workspace)) return { ok: false, reason: "workspace" };
  const email = id.email?.trim().toLowerCase();
  if (!email) return { ok: false, reason: "email_missing" };
  if (id.emailConfirmed === false) return { ok: false, reason: "email_unconfirmed" };
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return { ok: false, reason: "email_invalid" };
  const domain = email.slice(at + 1);
  const allowed = emailDomains.map((d) => d.trim().toLowerCase().replace(/^@/, ""));
  if (allowed.length > 0 && !allowed.includes(domain)) return { ok: false, reason: "email_domain" };
  return { ok: true, userId, email };
}

/** Look up who the Slack user is and apply the requester rules. Never throws; failure is a refusal reason only. */
export async function resolveRequesterIdentity(
  slack: Pick<SlackReader, "userIdentity" | "botWorkspace"> | undefined,
  userId: string,
  emailDomains: readonly string[],
): Promise<RequesterIdentityResult> {
  if (!slack?.userIdentity) return { ok: false, reason: "lookup_unavailable" };
  let identity: SlackIdentity;
  let workspace: SlackWorkspace | undefined;
  try {
    identity = await slack.userIdentity(userId);
    workspace = await slack.botWorkspace?.();
  } catch {
    return { ok: false, reason: "lookup_failed" };
  }
  return checkSlackIdentity(userId, identity, emailDomains, workspace);
}

/** A typed request as written: Slack sends `<url|label>` / `<url>` for links and escapes & < >. */
export const slackText = (s: string) =>
  s.replace(/<([^<>|]+)\|([^<>]+)>/g, "$2").replace(/<([^<>|]+)>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

export class SlackFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SlackFileError";
  }
}

interface RawMessage {
  ts?: string;
  thread_ts?: string;
  user?: string;
  bot_id?: string;
  username?: string;
  text?: string;
  subtype?: string;
  files?: RawFile[];
  metadata?: { event_type?: string; event_payload?: unknown };
}

interface RawFile {
  id?: string;
  name?: string;
  title?: string;
  mimetype?: string;
  size?: number;
  mode?: string;
  file_access?: string;
  permalink?: string;
  url_private_download?: string;
  url_private?: string;
}

/** The slice of the Slack Web API we use (structural, so tests can fake it). */
export interface SlackWebApi {
  conversations: {
    open?(a: { users: string }): Promise<{ channel?: { id?: string } }>;
    replies(a: { channel: string; ts: string; cursor?: string; limit?: number; include_all_metadata?: boolean }): Promise<{
      messages?: RawMessage[];
      response_metadata?: { next_cursor?: string };
    }>;
    info(a: { channel: string }): Promise<{
      channel?: { id?: string; name?: string; is_private?: boolean; is_im?: boolean; is_mpim?: boolean; is_ext_shared?: boolean; is_pending_ext_shared?: boolean };
    }>;
  };
  users: {
    info(a: { user: string }): Promise<{
      user?: {
        real_name?: string;
        name?: string;
        profile?: { display_name?: string; email?: string };
        is_bot?: boolean;
        deleted?: boolean;
        is_restricted?: boolean;
        is_ultra_restricted?: boolean;
        is_stranger?: boolean;
        is_email_confirmed?: boolean;
        is_app_user?: boolean;
        team_id?: string;
        enterprise_id?: string;
      };
    }>;
  };
  /** The bot's own workspace; optional so readers that never check identity need not fake it. */
  auth?: { test(a?: Record<string, never>): Promise<{ team_id?: string; enterprise_id?: string }> };
  chat: { getPermalink(a: { channel: string; message_ts: string }): Promise<{ permalink?: string }> };
}

const MAX_MESSAGES = 1000;

export interface SlackDownloadSettings {
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Files that can actually be fetched: not deleted ("tombstone"), not hidden by the plan limit, not external links. */
function toFile(f: RawFile): SlackFile | undefined {
  if (!f.id || f.mode === "tombstone" || f.mode === "hidden_by_limit" || f.mode === "external" || f.file_access === "access_denied") {
    return undefined;
  }
  return {
    id: f.id,
    name: f.name || f.title || f.id,
    mimetype: f.mimetype,
    size: f.size,
    permalink: f.permalink,
    downloadUrl: f.url_private_download ?? f.url_private,
  };
}

export function createSlackReader(api: SlackWebApi, dl?: SlackDownloadSettings): SlackReader {
  const names = new Map<string, Promise<string>>();
  let workspace: Promise<SlackWorkspace | undefined> | undefined;
  // Fetched once and cached; a failed lookup clears the cache so a transient failure recovers, while the request
  // that saw it still refuses (fails closed).
  const botWorkspace = (): Promise<SlackWorkspace | undefined> => {
    if (workspace) return workspace;
    if (!api.auth) return Promise.resolve(undefined);
    const p = api.auth.test().then(
      (r) => ({
        ...(r.team_id !== undefined && { teamId: r.team_id }),
        ...(r.enterprise_id !== undefined && { enterpriseId: r.enterprise_id }),
      }),
      (err) => {
        if (workspace === p) workspace = undefined;
        throw err;
      },
    );
    workspace = p;
    return p;
  };

  const userIdentity = async (id: string): Promise<SlackIdentity> => {
    const u = (await api.users.info({ user: id })).user;
    if (!u) throw new Error(`Slack returned no profile for user ${id}`);
    return {
      ...(u.profile?.email !== undefined && { email: u.profile.email }),
      bot: Boolean(u.is_bot),
      deleted: Boolean(u.deleted),
      guest: Boolean(u.is_restricted || u.is_ultra_restricted),
      stranger: Boolean(u.is_stranger),
      ...(u.is_email_confirmed !== undefined && { emailConfirmed: u.is_email_confirmed }),
      ...(u.is_app_user !== undefined && { appUser: u.is_app_user }),
      ...(u.team_id !== undefined && { teamId: u.team_id }),
      ...(u.enterprise_id !== undefined && { enterpriseId: u.enterprise_id }),
    };
  };
  const userName = (id: string): Promise<string> => {
    let p = names.get(id);
    if (!p) {
      p = api.users
        .info({ user: id })
        .then((r) => r.user?.profile?.display_name || r.user?.real_name || r.user?.name || id)
        .catch(() => {
          names.delete(id); // a failed lookup must not fail the whole recording, nor stick
          return id;
        });
      names.set(id, p);
    }
    return p;
  };

  /** Turn Slack markup into plain text: user/channel mentions, links, entities. */
  async function clean(text: string): Promise<string> {
    const ids = [...new Set([...text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]!))];
    const resolved = new Map(await Promise.all(ids.map(async (id) => [id, await userName(id)] as const)));
    return text
      .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id: string) => `@${resolved.get(id) ?? id}`)
      .replace(/<#[A-Z0-9]+\|([^>]+)>/g, "#$1")
      .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
      .replace(/<(https?:[^>|]+)\|([^>]+)>/g, "$2 ($1)")
      .replace(/<(https?:[^>]+)>/g, "$1")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  }

  return {
    userName,
    userIdentity,

    async thread(channel, threadTs) {
      const raw: RawMessage[] = [];
      let cursor: string | undefined;
      do {
        const r = await api.conversations.replies({ channel, ts: threadTs, cursor, limit: 200, include_all_metadata: true });
        raw.push(...(r.messages ?? []));
        cursor = r.response_metadata?.next_cursor || undefined;
      } while (cursor && raw.length < MAX_MESSAGES);

      const out: SlackMessage[] = [];
      for (const m of raw.slice(0, MAX_MESSAGES)) {
        if (!m.ts || m.subtype === "channel_join" || m.subtype === "channel_leave") continue;
        out.push({
          ts: m.ts,
          ...(m.thread_ts && m.thread_ts !== m.ts && { threadTs: m.thread_ts }),
          userId: m.user,
          userName: m.user ? await userName(m.user) : (m.username ?? "bot"),
          text: await clean(m.text ?? ""),
          files: (m.files ?? []).map((f) => f.name || f.title || "file"),
          attachments: (m.files ?? []).map(toFile).filter((f): f is SlackFile => Boolean(f)),
          bot: Boolean(m.bot_id),
          ...(m.metadata && { metadata: m.metadata }),
        });
      }
      return Object.assign(out, (cursor || raw.length > MAX_MESSAGES) && { truncated: true });
    },

    async download(file, maxBytes) {
      if (!dl) throw new SlackFileError("file download is not configured");
      const tooLarge = () => new SlackFileError(`the file is too large (the limit is ${+(maxBytes / 1048576).toFixed(2)} MB)`);
      if (file.size !== undefined && file.size > maxBytes) throw tooLarge();
      let url: URL;
      try {
        url = new URL(file.downloadUrl ?? "");
      } catch {
        throw new SlackFileError("Slack gave no download link for it");
      }
      // The bot token is sent along, so only ever to Slack's file host over https.
      if (url.protocol !== "https:" || !/(^|\.)slack\.com$/.test(url.hostname)) {
        throw new SlackFileError("unexpected download host");
      }
      let res: Response;
      try {
        res = await (dl.fetchImpl ?? fetch)(url, {
          headers: { authorization: `Bearer ${dl.token}` },
          redirect: "manual", // a redirect would carry (or drop) the token somewhere we did not vet
          signal: AbortSignal.timeout(dl.timeoutMs ?? 60_000),
        });
      } catch (err) {
        throw new SlackFileError(`download failed: ${(err as Error).message}`);
      }
      // Without files:read Slack answers with a login page instead of the bytes.
      if (res.status >= 300 || (/text\/html/i.test(res.headers.get("content-type") ?? "") && !/html?$/i.test(file.name))) {
        throw new SlackFileError("Slack refused the download (is the files:read scope granted?)");
      }
      const declared = Number(res.headers.get("content-length"));
      if (declared > maxBytes) throw tooLarge();
      const chunks: Uint8Array[] = [];
      let got = 0;
      for await (const chunk of res.body ?? []) {
        got += chunk.length;
        if (got > maxBytes) throw tooLarge();
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    },

    async permalink(channel, ts) {
      const r = await api.chat.getPermalink({ channel, message_ts: ts });
      if (!r.permalink) throw new Error("Slack returned no permalink");
      return r.permalink;
    },

    async channel(channel) {
      try {
        const c = (await api.conversations.info({ channel })).channel;
        const kind: ChannelKind = !c
          ? "unknown"
          : c.is_im || c.is_mpim
            ? "dm"
            : c.is_private
              ? "private"
              : "public";
        return { id: c?.id ?? channel, name: c?.name ?? channel, kind, ...((c?.is_ext_shared || c?.is_pending_ext_shared) && { shared: true }) };
      } catch (err) {
        // Describing a private channel, DM or group DM needs groups:read / im:read / mpim:read, and a
        // channel the bot is not in is "not found". Report "unknown" so the skill can answer helpfully. A
        // missing channels:read on a public channel is a real configuration error and still throws.
        const d = (err as { data?: { error?: string; needed?: string } }).data;
        const privateScope = /^(groups|im|mpim):/.test(d?.needed ?? "");
        if ((d?.error === "missing_scope" && privateScope) || d?.error === "channel_not_found") {
          return { id: channel, name: channel, kind: "unknown" };
        }
        throw err;
      }
    },
    botWorkspace,
    async openDm(user) {
      const id = (await api.conversations.open!({ users: user })).channel?.id;
      if (!id) throw new Error("conversations.open gave no channel");
      return id;
    },
  };
}
