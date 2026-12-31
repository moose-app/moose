import type { Logger } from "pino";
import type { SlackReader } from "../integrations/slack.js";
import type { Audience } from "./visibility.js";

// Who reads what is written in a place: a Slack channel or DM, a code host's project. Asked of the platform, kept for a
// minute, since a channel may be shared or made private meanwhile. Never fails and never waits long: a place that cannot be read counts as narrow.

const KEEP_MS = 60_000;
const KEEP_FAILED_MS = 30_000;
/** Slack wants its event acked within 3 s, and its client goes on trying for half an hour. */
const WAIT_MS = 1_000;
const MAX_KEPT = 5_000;

/** Named as an audience's `place`: `slack:{team}:{channel}`, `gitlab:{host}:{project}`, `github:{host}:{repo}`. */
export const slackPlace = (team: string, channel: string): string => `slack:${team}:${channel}`;
/** What only a project's members read, whoever sees the project: a place of its own, so that it is never taken for the project's. */
export const membersOf = (project: string): string => `${project}${MEMBERS}`;
const MEMBERS = "#members";

interface Project {
  /** `merge_requests_access_level`: GitLab's, which may keep merge requests to the members of a project all can see. */
  project(path: string): Promise<{ visibility: string; merge_requests_access_level?: string }>;
}

export interface PlacesOptions {
  /** Read on each call: the entry is made after this. */
  slack: () => Pick<SlackReader, "channel" | "botWorkspace"> | undefined;
  gitlab?: Project | undefined;
  github?: Project | undefined;
  log: Pick<Logger, "warn">;
  waitMs?: number;
}

export class Places {
  /** Undefined: the platform did not say. */
  private kept = new Map<string, { audience: Promise<Audience | undefined>; until: number; read?: Audience }>();

  constructor(private o: PlacesOptions) {}

  /** The Slack workspace's id; undefined while Slack does not say. */
  async team(): Promise<string | undefined> {
    return this.soon(
      Promise.resolve(this.o.slack()?.botWorkspace?.())
        .then((w) => w?.teamId)
        .catch(() => undefined),
    );
  }

  /** Who could read what was said there. Unknown: its members alone. */
  async source(place: string): Promise<Audience> {
    return (await this.read(place)) ?? { kind: "place", place };
  }

  /** `source` from what was read in the last minute, for a caller that cannot wait. */
  known(place: string): Audience {
    const kept = this.kept.get(place);
    return (kept && kept.until > Date.now() && kept.read) || { kind: "place", place };
  }

  /** Who will read what is written there. Unknown: it may have outsiders, so only its own content and public one. */
  async destination(place: string): Promise<Audience> {
    return (await this.read(place)) ?? { kind: "place", place, external: true };
  }

  private read(place: string): Promise<Audience | undefined> {
    const now = Date.now();
    const kept = this.kept.get(place);
    if (kept && kept.until > now) return this.soon(kept.audience);
    if (this.kept.size >= MAX_KEPT) this.kept.clear();
    const audience = this.ask(place).catch((err: unknown) => void this.o.log.warn({ err: (err as Error).message, place }, "audience not read; content stays in its place"));
    const entry: { audience: Promise<Audience | undefined>; until: number; read?: Audience } = { audience, until: now + KEEP_MS };
    this.kept.set(place, entry);
    void audience.then((a) => {
      if (a) entry.read = a;
      else entry.until = Date.now() + KEEP_FAILED_MS;
    });
    return this.soon(audience);
  }

  private async ask(place: string): Promise<Audience | undefined> {
    // A code host may come with its port.
    const [, platform, name] = /^(slack|gitlab|github):[^:]+(?::\d+)?:([^:]+)$/.exec(place) ?? [];
    if (!name || name.endsWith(MEMBERS)) return undefined;
    if (platform === "slack") {
      const c = await this.o.slack()?.channel(name);
      if (!c || c.kind === "unknown") return undefined;
      if (c.kind === "public" && !c.shared) return { kind: "org" };
      return { kind: "place", place, ...(c.shared && { external: true }) };
    }
    const api = platform === "gitlab" ? this.o.gitlab : platform === "github" ? this.o.github : undefined;
    if (!api) return undefined;
    const { visibility, merge_requests_access_level: access } = await api.project(name);
    if (platform === "gitlab" && access !== "enabled") return { kind: "place", place };
    return visibility === "public" ? { kind: "public" } : visibility === "internal" ? { kind: "org" } : { kind: "place", place };
  }

  private async soon<T>(p: Promise<T | undefined>): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((r) => (timer = setTimeout(r, this.o.waitMs ?? WAIT_MS, undefined)));
    return Promise.race([p, late]).finally(() => clearTimeout(timer));
  }
}
