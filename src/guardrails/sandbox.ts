import path from "node:path";
import type { SandboxSpec, SkillPackIndex } from "../skillpacks/index.js";
import type { Decision } from "./policy.js";
import { isObj } from "./tools.js";

export interface ExecCall {
  pack: string;
  argv: unknown;
  env?: unknown;
  stdin?: unknown;
  files?: unknown;
}

/** `rule`: which check refused, for the audit line; `reason` can quote the caller's values, so it goes to the model only. */
export type ExecDecision = { ok: true; constraints: SandboxSpec } | { ok: false; reason: string; rule: string };

// Env names that would bypass the proxy or the tool check, or shadow a credential placeholder. The executor
// refuses them too; checking here keeps a refusal in the tool guard, where the model gets the reason.
const RESERVED_ENV = new Set(["PATH", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
// The executor's request limits (executor/executor/policy.py).
const MAX_ARGV = 256;
const MAX_ARG_BYTES = 8192;
const MAX_STDIN_BYTES = 1024 * 1024;
export const MAX_FILES_BYTES = 4 * 1024 * 1024;

const deny = (rule: string, reason: string): ExecDecision => ({ ok: false, rule, reason });
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/**
 * Tool guard for command execution (§13 of the design), enforced in code before anything reaches the executor:
 * the pack must be one of `packs` (the run's own skill packs, when the caller is a run), be loaded and declare
 * `sandbox`; `argv[0]` must be one of its `tools`; env and file names must not escape the declaration, and the
 * request must fit the executor's size limits. The constraints sent to the executor are the pack's declaration,
 * never the caller's, so a prompt-injected call cannot widen the network, credentials or limits, nor borrow them
 * from a pack the run was not given.
 */
export function checkExec(index: SkillPackIndex, call: ExecCall, packs?: readonly string[], opts: { pipelineStep?: boolean } = {}): ExecDecision {
  if (packs && !packs.includes(call.pack)) return deny("pack_not_in_run", `skill pack "${call.pack}" is not one of this run's (${packs.join(", ") || "none"})`);
  const pack = index.get(call.pack);
  if (!pack) return deny("unknown_pack", `unknown skill pack "${call.pack}"`);
  // A step pack's commands run only as the pipeline engine's steps, never as a model's choice, even when a
  // configuration mistake puts the pack in a run's packs (S-D23). And the engine runs nothing but step packs.
  if (pack.pipeline && !opts.pipelineStep) return deny("step_pack", `skill pack ${pack.name} holds a routine type's steps; only the pipeline engine runs them`);
  if (!pack.pipeline && opts.pipelineStep) return deny("not_step_pack", `skill pack ${pack.name} declares no pipeline`);
  const spec = pack.sandbox;
  if (!spec) return deny("no_sandbox", `skill pack ${pack.name} declares no sandbox, so it cannot execute anything`);
  if (spec.tools.length === 0) return deny("no_tools", `skill pack ${pack.name} declares no tools in its sandbox`);

  const argv = call.argv;
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > MAX_ARGV || !argv.every((a) => typeof a === "string")) {
    return deny("argv", `argv must be a list of 1 to ${MAX_ARGV} strings`);
  }
  if (argv.some((a) => a.includes("\0") || bytes(a) > MAX_ARG_BYTES)) return deny("argv", `each argument must be at most ${MAX_ARG_BYTES} bytes, without NUL`);
  const tool = argv[0] as string;
  if (!spec.tools.includes(tool)) return deny("tool_not_declared", `${JSON.stringify(tool)} is not a tool of ${pack.name}; it may run ${spec.tools.join(", ")}`);

  if (call.env !== undefined) {
    if (!isObj(call.env)) return deny("env", "env must be an object of strings");
    const credentials = new Set(spec.credentials.map((c) => c.name));
    for (const [k, v] of Object.entries(call.env)) {
      if (typeof v !== "string" || v.includes("\0") || bytes(v) > MAX_ARG_BYTES) return deny("env", `env ${k} must be a string of at most ${MAX_ARG_BYTES} bytes, without NUL`);
      if (!ENV_NAME.test(k)) return deny("env", `env name ${JSON.stringify(k)} is invalid`);
      if (RESERVED_ENV.has(k.toUpperCase()) || k.startsWith("LD_") || credentials.has(k)) return deny("env", `env name ${k} is reserved`);
    }
  }
  if (call.stdin !== undefined) {
    if (typeof call.stdin !== "string" || call.stdin.includes("\0")) return deny("stdin", "stdin must be text without NUL");
    if (bytes(call.stdin) > MAX_STDIN_BYTES) return deny("stdin", `stdin is over ${MAX_STDIN_BYTES} bytes`);
  }
  if (call.files !== undefined) {
    if (!isObj(call.files)) return deny("files", "files must be an object of path to content");
    const seen = new Set<string>();
    let total = 0;
    for (const [f, content] of Object.entries(call.files)) {
      if (typeof content !== "string" || content.includes("\0")) return deny("files", `file ${f} must be text without NUL`);
      total += bytes(content);
      // Like Python's normpath, which the executor uses: no trailing slash.
      const norm = path.posix.normalize(f).replace(/(.)\/+$/, "$1");
      // The executor refuses any normalized path that starts with "..", "..config" included.
      if (!f || f.includes("\\") || path.posix.isAbsolute(f) || norm === "." || norm.startsWith("..")) {
        return deny("files", `file path ${JSON.stringify(f)} must be relative and stay in the work directory`);
      }
      if (seen.has(norm)) return deny("files", `file path ${JSON.stringify(f)} is given twice`);
      seen.add(norm);
    }
    if (total > MAX_FILES_BYTES) return deny("files", `files are over ${MAX_FILES_BYTES} bytes in total`);
    for (const f of seen) {
      for (let dir = path.posix.dirname(f); dir !== "."; dir = path.posix.dirname(dir)) {
        if (seen.has(dir)) return deny("files", `file ${JSON.stringify(dir)} is also used as a directory`);
      }
    }
  }
  return { ok: true, constraints: spec };
}

/** The decision without the constraints, for the runner's `beforeToolCall`. */
export function execDecision(d: ExecDecision): Decision {
  return d.ok ? { ok: true } : { ok: false, reason: d.reason };
}

const bareHost = (h: string) => h.trim().toLowerCase().replace(/\.$/, "");

/** A URL's hostname as the comparison uses it: lowercase, no trailing dot, IPv6 brackets removed. */
const urlHost = (h: string) => bareHost(h).replace(/^\[|\]$/g, "");

/** The host of a `sandbox.net` entry (with or without a port), as the executor matches it: without port or brackets. */
function netHost(entry: string): string {
  const e = bareHost(entry);
  // A bracketed IPv6 literal is `[addr]` or `[addr]:port`.
  if (e.startsWith("[")) {
    const end = e.indexOf("]");
    return end > 0 ? e.slice(1, end) : e;
  }
  // A bare IPv6 literal has more than one colon and no port.
  if (e.split(":").length > 2) return e;
  const colon = e.indexOf(":");
  return colon >= 0 ? e.slice(0, colon) : e;
}

/**
 * The Kubernetes service names that resolve to an in-cluster host: `name.ns.svc.cluster.local`, `name.ns.svc`,
 * `name.ns` and `name`, plus the cluster zone's own variants. A host that is not a k8s service name (an FQDN such as
 * `api.example.com` or an IP) yields only itself.
 */
function k8sAliases(host: string): string[] {
  const labels = host.split(".").filter(Boolean);
  if (labels.length === 0) return [];
  const name = labels[0]!;
  const ns = labels[1];
  const suffix = labels.slice(ns ? 2 : 1).join(".");
  // Short pod-service names: a single label, or `name.ns` (two labels with no FQDN suffix, which also expand to
  // `name.ns.svc` and `name.ns.svc.cluster.local`). `name.svc...` and `name.ns.svc...` resolve and expand to the
  // longer forms; any other suffix is a regular DNS name (example.com) and only matches itself. A two-label public
  // host yields its first label and the longer `.svc` forms as extra aliases; that over-matches, and refusing more
  // configs than needed fails closed.
  const aliases = new Set<string>([host]);
  if (labels.length === 1) return [host];
  if (labels.length === 2 && ns) {
    aliases.add(name);
    aliases.add(`${name}.${ns}.svc`);
    aliases.add(`${name}.${ns}.svc.cluster.local`);
    return [...aliases];
  }
  if (suffix === "svc" || suffix === "svc.cluster.local" || suffix.startsWith("svc.")) {
    aliases.add(name);
    if (ns) {
      aliases.add(`${name}.${ns}`);
      aliases.add(`${name}.${ns}.svc`);
      aliases.add(`${name}.${ns}.svc.cluster.local`);
      if (suffix.startsWith("svc.")) aliases.add(`${name}.${ns}.${suffix}`);
    }
  }
  return [...aliases];
}

/**
 * Skill packs whose `sandbox.net` reaches the host of an MCP server with `auth: "requester"`, or a Kubernetes service
 * alias of its host, with or without a port. The executor sidecar shares the pod's network, so a pack that could
 * reach that host could call the server without a valid JWT; startup refuses with these messages. This is a guard
 * against obvious overlap, not a network boundary: the JWT is the control. Only requester servers matter: a service
 * server is reachable with its own configured headers anyway.
 */
export function requesterSandboxConflicts(servers: readonly { name: string; url: string; auth: string }[], index: SkillPackIndex): string[] {
  const guarded = new Map<string, string>();
  for (const s of servers) {
    if (s.auth !== "requester") continue;
    try {
      const host = urlHost(new URL(s.url).hostname);
      for (const alias of k8sAliases(host)) guarded.set(alias, s.name);
    } catch {
      // An invalid URL fails config validation; nothing to compare here.
    }
  }
  const out: string[] = [];
  if (guarded.size === 0) return out;
  for (const pack of index.list()) {
    for (const entry of pack.sandbox?.net ?? []) {
      const server = guarded.get(netHost(entry));
      if (server) {
        out.push(`skill pack "${pack.name}" lists ${entry} in sandbox.net, the host of MCP server "${server}" with auth "requester"; the sandbox must not reach a requester server`);
      }
    }
  }
  return out;
}
