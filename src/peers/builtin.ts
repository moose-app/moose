import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { ExtensionParts } from "../app/extension.js";
import type { ArtifactStore } from "../artifacts/types.js";
import type { Config } from "../config/index.js";
import { createPeerRelay } from "../entries/peer-relay.js";
import { createPeerConsult } from "./ask-peer.js";
import type { PeerRoute } from "./contract.js";
import { Delegator } from "./delegator.js";
import { createRequesterSigner } from "./jwt.js";
import { PeerMetrics } from "./metrics.js";
import { RedisPeerTaskStore } from "./redis-store.js";
import { MemoryPeerTaskStore } from "./store.js";
import { startPeerSweeper } from "./sweeper.js";
import type { PeerTaskStore } from "./types.js";

// The built-in relay (docs/design/015-peer-agents.md) in the shape of an extension's parts: its route, what it offers
// to runs and the router, its metrics and its sweeper.

/**
 * The prompt note of a peer route (a peer in `delegate` mode): answer the request by consulting that peer with
 * ask_peer, keep and attribute its facts, ask the user for missing input, and say plainly when the peer fails.
 */
export const PEER_ROUTE_NOTE = (displayName: string): string =>
  `Answer the user's request by consulting ${displayName} with ask_peer (pick the skill that fits, fill its params from the request and thread); keep the facts of its answer, say they come from it; if it needs input or a required parameter is missing, ask the user for exactly that; if it fails, say so plainly.`;

/** The peers that are routes: not off, in delegate mode, and offered in Slack, the one entry that routes. */
export const peerRoutesOf = (peers: Config["peers"]): PeerRoute[] =>
  Object.entries(peers)
    .filter(([, p]) => p.state !== "off" && p.mode.includes("delegate") && p.entries.includes("slack"))
    .map(([name, p]) => ({
      name,
      displayName: p.displayName,
      description: p.description,
      notFor: p.notFor,
      allowedChannels: p.allowedChannels,
      allowedDmUsers: p.allowedDmUsers,
      note: PEER_ROUTE_NOTE(p.displayName),
      shadow: p.state === "shadow",
    }));

/** Undefined while every peer is off. */
export function createBuiltinPeers(o: { cfg: Config; redis?: Redis; files?: ArtifactStore; pod: string; log: Logger }): ExtensionParts | undefined {
  const { cfg, pod, log } = o;
  const peers = Object.entries(cfg.peers).filter(([, p]) => p.state !== "off");
  if (!peers.length) return undefined;
  const issuer = cfg.peerRelay.issuer ?? cfg.bot.name;
  const store: PeerTaskStore = o.redis ? new RedisPeerTaskStore(o.redis, log) : new MemoryPeerTaskStore();
  const signer = createRequesterSigner({ issuer, actor: cfg.bot.name, ...cfg.secrets.peerSigning! });
  const metrics = new PeerMetrics();
  let stopping = false;
  const relay = createPeerRelay({
    peers: Object.fromEntries(peers.map(([name, p]) => [name, { keys: cfg.secrets.peerKeys?.[name] ?? [], skills: p.skills }])),
    store,
    ...(o.files && { files: o.files }),
    jwks: () => signer.jwks(),
    issuer,
    pullWaitSec: cfg.peerRelay.pullWaitSec,
    isDraining: () => stopping,
    pod,
    log,
  });
  const delegator = new Delegator({ cfg, store, signer, metrics, captureContent: cfg.telemetry.captureContent, log });
  let sweeper: { stop(): void } | undefined;
  return {
    relayRoutes: { "/peers/v1/": relay.route },
    peers: { consult: createPeerConsult({ delegator, botName: cfg.bot.name }), routes: peerRoutesOf(cfg.peers) },
    metrics: () => metrics.render(),
    start() {
      sweeper = startPeerSweeper({ store, peers: peers.map(([name]) => name), pod, log, metrics });
      log.info({ port: cfg.peerRelay.port, peers: peers.map(([name, p]) => `${name}:${p.state}`) }, "peers may connect");
    },
    // Pulls get 503 from here on; events, heartbeats and files go on until the port closes.
    stop() {
      stopping = true;
      sweeper?.stop();
    },
  };
}
