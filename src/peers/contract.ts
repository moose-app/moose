import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { RunPart } from "../agent/parts.js";

// How agent runs, the router and triage see other teams' agents, however those are reached (docs/design/031): directly
// over A2A (src/a2a/) or through an extension. Nothing here knows a transport.

export type ImageMime = "image/png" | "image/jpeg";

/** An image an agent attached to its answer, ready to be posted in the Slack thread. */
export interface PeerImage {
  /** ArtifactStore key of the stored bytes. */
  key: string;
  name: string;
  mimeType: ImageMime;
  peer: string;
  displayName: string;
}

/** A Slack thread, where an answer that comes after the run is still wanted. Whoever waits for the answer keeps it as it is. */
export interface PeerThread {
  channel: string;
  threadTs: string;
  /** The request the run answers, for Moose to go on with it; absent: the answer can only be posted. */
  asked?: AskedInThread;
}

export interface AskedInThread {
  /** The route that took it. */
  route: string;
  user: string;
  /** The message's ts: its text is read from Slack again, not kept. */
  ts: string;
  dm?: true;
  botUserId?: string;
}

/** Another agent's answer to go on with. */
export interface Arrival {
  thread: PeerThread & { asked: AskedInThread };
  /** Who gives it, as people know it: reviewed text, not the agent's. */
  from: string;
  /** What it says. */
  text: string;
  /** Posted instead when Moose cannot go on. */
  post: string;
}

/** Where a run answers from: which source, and the Slack channel/DM user or O2 user it answers. */
export interface PeerPlace {
  source: "slack" | "o2" | "triage";
  /** Slack channel id (slack, triage); absent for a DM and O2. */
  channel?: string;
  dm?: boolean;
  /** Slack user id (slack) or O2 user (o2). */
  user?: string;
  lang: "en" | "zh";
  /** Set when everyone who may read the run's answer may read this thread: a private reply has none. */
  thread?: PeerThread;
}

/** Evidence of a triage run: another agent's answer gets a number to be cited by, with trust `agent`. */
export interface PeerLedger {
  /** The evidence id; undefined when the ledger is full. */
  addPeer(e: {
    peer: string;
    displayName: string;
    skill: string;
    taskId: string;
    question: string;
    params?: Record<string, unknown>;
    output: string;
    durationMs: number;
  }): string | undefined;
}

export interface PeerRunRequest {
  place: PeerPlace;
  ledger?: PeerLedger;
  /** Offer only these agents (a peer route's run); absent: all that are allowed in the place. */
  only?: readonly string[];
  /** The thread or session of the run, for an extension that keeps an agent's conversation across runs; A2A starts a new one in each run (031). */
  contextKey?: string;
  traceparent?: string;
  /** Whether the entry can post the images an agent attaches ("post", the default) or not ("none"). */
  images?: "post" | "none";
}

/** What one run gets. */
export interface RunConsult {
  /** Prompt notes: how to use the tools, and a blind-spot line for each agent that could not be reached. */
  notes: string[];
  /** The agents offered; empty when every allowed one was unreachable. */
  peers: string[];
  /** Images of the answers accepted in this run, in order. */
  images(): PeerImage[];
  /**
   * The run's tools, built again if it restarts on another model or goes on after a lost Pod; absent when no agent is
   * offered. Then `earlier` has the calls made before: count them, and give back the images of their answers.
   */
  tools?: (run: RunPart) => AgentTool<any>[];
}

export interface PeerConsult {
  /** Undefined when no agent is allowed in the place. Called once per run, before the model. */
  forRun(o: PeerRunRequest): Promise<RunConsult | undefined>;
}

/** An agent that is also a route of the router: a run with only that agent's tool. */
export interface PeerRoute {
  /** Unique among all routes; the name `PeerRunRequest.only` gets. */
  name: string;
  displayName: string;
  /** Reviewed text for the router's prompt; never the agent's own. */
  description: string;
  notFor?: string;
  allowedChannels: string[];
  allowedDmUsers: string[];
  /** Prompt note of the route's runs: answer by asking this agent. */
  note: string;
  /** Picks are counted, then routed again without it. */
  shadow?: boolean;
  /** Asked for each request; absent: always. Its places are checked besides. */
  available?: () => boolean;
}

/** One way of reaching agents. */
export interface PeerSource {
  consult: PeerConsult;
  routes?: readonly PeerRoute[];
}
