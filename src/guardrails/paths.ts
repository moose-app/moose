// Path patterns for `mcp.servers[].argPatternAllow`: a tool guard check before a call reaches an MCP server whose
// own allowlist is authoritative. A pattern is an absolute path of literal segments and `{name}` placeholders (each
// matches one segment); a trailing `/` matches any safe path under that directory.

const SEGMENT = /^[A-Za-z0-9._-]+$/;
const PLACEHOLDER = /^\{[A-Za-z][A-Za-z0-9_]*\}$/;

/** Why `pattern` is not a valid `argPatternAllow` pattern; undefined when it is. */
export function pathPatternError(pattern: string): string | undefined {
  if (!pattern.startsWith("/") || pattern.startsWith("//")) return "must be an absolute path starting with one /";
  if (/[?#\\\s%]/.test(pattern) || pattern.includes("..")) return "must not contain ?, #, \\, %, whitespace or ..";
  if (pattern === "/") return undefined;
  const body = pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
  for (const seg of body.slice(1).split("/")) {
    if (!SEGMENT.test(seg) && !PLACEHOLDER.test(seg)) {
      return `segment ${JSON.stringify(seg)} must be literal path characters or a {name} placeholder`;
    }
  }
  return undefined;
}

/**
 * A path argument with no traversal or dot segments, no percent-encoding (so a server that decodes differently can
 * never read a segment as `..` or a separator), and no query, fragment, backslash: an allowlisted path stays a path.
 */
function safePathValue(value: string): boolean {
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("//")) return false;
  if (/[?#\\%\s\u0000-\u001f\u007f]/.test(value)) return false;
  return !value.split("/").some((s) => s === "." || s === "..");
}

/** Does the path `value` match `pattern`? Unsafe paths and invalid patterns never match. */
export function matchesPathPattern(value: string, pattern: string): boolean {
  if (pathPatternError(pattern) !== undefined || !safePathValue(value)) return false;
  if (pattern === "/") return true;
  const dir = pattern.endsWith("/");
  const ps = pattern.slice(1, dir ? -1 : undefined).split("/");
  const vs = value.split("/").slice(1);
  if (dir ? vs.length <= ps.length : vs.length !== ps.length) return false;
  return ps.every((p, i) => (PLACEHOLDER.test(p) ? vs[i]!.length > 0 : p === vs[i]));
}
