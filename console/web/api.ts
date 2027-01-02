import { useCallback, useEffect, useRef, useState } from "react";

// Reads of the task API through the console's server, as docs/api/tasks.openapi.yaml shapes them.

export const STATES = ["waiting_human", "failed", "running", "queued", "waiting_external", "done", "cancelled"] as const;

export interface Task {
  id: string;
  title: string;
  state: (typeof STATES)[number];
  owner: string | null;
  team: string | null;
  source: string;
  nextStep: { text: string; by: string } | null;
  suggestedNextStep: string | null;
  nextCheckAt: string | null;
  createdAt: string;
  updatedAt: string;
  keys?: string[];
}

export type Item = { at: string } & (
  | { type: "change"; actor: string; action: string; before: unknown; after: unknown }
  | { type: "entry"; kind: string; restricted: boolean; body?: unknown }
  | { type: "job"; id: string; kind: string; state: string; attempts: number; runner: string | null }
  | { type: "event"; source: string; kind: string; state: string; attempts: number }
  | { type: "reply"; platform: string; state: string; url: string | null; reason?: string }
  | { type: "timer"; state: string; dueAt: string }
);

export interface Schedules {
  routines: { name: string; schedule: string; timeZone: string; enabled: boolean; nextRunAt: string | null; owner: string; targets: string[] }[];
  timers: { id: string; dueAt: string; taskId: string | null; title: string | null }[];
}

export interface Runners {
  runners: { name: string; kinds: string[]; online: boolean; lastSeenAt: string | null; running: { jobId: string; kind: string }[] }[];
  queues: { kind: string; queued: number; oldestQueuedAt: string | null }[];
}

export interface Step {
  what: string;
  state: string;
  status: string;
  since: string;
  reason?: string;
  waits?: { for: string; until?: string; people?: string };
  error?: string;
}

export interface Flow {
  id: string | null;
  status: string;
  steps: Step[];
  private: string[];
  noEvent: boolean;
  meets: string[];
}

export interface Flows {
  flows: Flow[];
  more: boolean;
}

/**
 * How often a page reads again: with the request's time, a change shows within 5 s. Each read makes the bot derive
 * every task's state, so no more often than that needs.
 */
const POLL_MS = 4000;
/** Over the server's own limit on the API. */
const TIMEOUT_MS = 6000;

/** `status` is absent when no answer came. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
  /** Asked and turned down: nothing was done, and asking again says the same. */
  get refused(): boolean {
    return this.status !== undefined && this.status >= 400 && this.status < 500;
  }
}

/** What to tell the writer of a note that was not answered with success. Only a refusal says it was not saved. */
export const noteFailure = (err: unknown) =>
  err instanceof ApiError && err.refused ? `Not saved: ${err.message}.` : `The note may or may not have been saved (${(err as Error).message}). Check the record before adding it again.`;

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new ApiError("the console server cannot be reached");
  }
  if (res.status === 401) {
    location.assign(`/auth/login?next=${encodeURIComponent(location.pathname + location.search)}`);
    throw new ApiError("sign in", 401);
  }
  const body = (await res.json().catch(() => undefined)) as { detail?: { message?: string } } | undefined;
  if (!res.ok || !body) throw new ApiError(body?.detail?.message ?? `the console answered ${res.status}`, res.status);
  return body as T;
}

/** The answer of `path`, read again every POLL_MS while the tab is shown; `error` while the last read failed. */
export function usePolled<T>(path: string) {
  const [state, setState] = useState<{ path: string; data?: T; error?: string; refused?: boolean; readAt?: Date }>({ path });
  const reload = useRef<() => void>(() => {});

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let turn = 0;
    const read = async () => {
      clearTimeout(timer);
      const mine = ++turn;
      let next: (old: { path: string; data?: T; readAt?: Date }) => typeof state;
      try {
        const data = await request<T>(path);
        next = () => ({ path, data, readAt: new Date() });
      } catch (err) {
        // The last answer stays, marked as old.
        next = (old) => ({ ...(old.path === path ? old : { path }), error: (err as Error).message, refused: err instanceof ApiError && err.refused });
      }
      if (stopped || mine !== turn) return;
      setState(next);
      if (!document.hidden) timer = setTimeout(read, POLL_MS);
    };
    reload.current = () => void read();
    const shown = () => {
      if (!document.hidden) void read();
    };
    document.addEventListener("visibilitychange", shown);
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [path]);

  const current = state.path === path ? state : { path };
  return { ...current, reload: useCallback(() => reload.current(), []) };
}
