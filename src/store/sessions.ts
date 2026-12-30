import type { Tx } from "./index.js";

// Sessions and their keys (docs/design/019 §2): one durable investigation or conversation, found by the key of any
// thread, alert or merge request that belongs to it.

/** 019 §2's key formats. */
export const sessionKey = {
  slack: (team: string, channel: string, threadTs: string) => `slack:${team}:${channel}:${threadTs}`,
  alert: (org: string, firingKey: string) => `alert:${org}:${firingKey}`,
  o2: (org: string, user: string, panelSession: string) => `o2:${org}:${user}:${panelSession}`,
  routine: (name: string, period: string) => `routine:${name}:${period}`,
  gitlabMr: (host: string, project: string, iid: number) => `gitlab:${host}:${project}:mr:${iid}`,
  githubPr: (host: string, repo: string, number: number) => `github:${host}:${repo}:pr:${number}`,
};

export class KeyTaken extends Error {
  constructor(key: string) {
    super(`session key belongs to another session: ${key}`);
    this.name = "KeyTaken";
  }
}

export interface Sessions {
  /** The key's session, created with that key if there is none; concurrent calls get one session. */
  resolve(tx: Tx, key: string): Promise<{ sessionId: string; created: boolean }>;
  find(tx: Tx, key: string): Promise<string | undefined>;
  /** Adds a key to a session; nothing changes if it is there already, KeyTaken if it is another's. Unknown session: an error. */
  bind(tx: Tx, sessionId: string, key: string): Promise<void>;
  /** Removes a key from that session; nothing changes if it is not there. */
  unbind(tx: Tx, sessionId: string, key: string): Promise<void>;
  keys(tx: Tx, sessionId: string): Promise<string[]>;
}
