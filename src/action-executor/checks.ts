import { DEPLOYMENT, NAMESPACE, paramsHash, RESTART, type ClaimedAction } from "./protocol.js";

// What the executor refuses whatever Moose says. Its own configuration comes from the cluster's GitOps.

export interface Allowed {
  cluster: string;
  actions: readonly string[];
  namespaces: readonly string[];
  /** Namespaces never touched, besides the built-in ones: the executor's own, the bot's. */
  protectedNamespaces: readonly string[];
}

// Cluster internals, the service mesh, Moose, OpenObserve and the ingress gateways: no allowlist opens them.
const PROTECTED_NAMESPACES = ["kube-system", "kube-public", "kube-node-lease", "istio-system", "envoy-gateway-system"];
const PROTECTED_NAME = /(^|-)(moose|neotags|openobserve)(-|$)|ingress|^(traefik|kong|envoy|apisix|contour|haproxy|istio|linkerd|consul|kuma)(-|$)/;

export const isProtected = (name: string): boolean => PROTECTED_NAMESPACES.includes(name) || PROTECTED_NAME.test(name);

/** Why this claimed action must not run, or nothing. */
export function refusal(a: ClaimedAction, allow: Allowed, now = Date.now()): string | undefined {
  if (a.cluster !== allow.cluster) return `it is for cluster ${a.cluster.slice(0, 100)}, not this one`;
  if (a.type !== RESTART || !allow.actions.includes(a.type)) return "that action is not allowed here";
  if (!NAMESPACE.test(a.namespace) || !DEPLOYMENT.test(a.name)) return "not a namespace and Deployment name";
  if (paramsHash(a) !== a.paramsHash) return "the parameters are not the ones approved";
  if (isProtected(a.namespace) || allow.protectedNamespaces.includes(a.namespace) || isProtected(a.name)) return "that target is protected";
  if (!allow.namespaces.includes(a.namespace)) return "that namespace is not allowed here";
  if (!(Date.parse(a.expiresAt) > now)) return "the approval has expired";
  return undefined;
}
