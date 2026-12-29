// GitLab project allowlists: a project's full path, or `group/sub/*` for every project under that group path, at any
// depth. A credential boundary, shared by Moose, the private network connector and the review runner.

/** An exact entry. */
const PROJECT = /^[\w.-]+(\/[\w.-]+)+$/;
/** No `\w` beyond ASCII, so lower-casing a matched path cannot turn one name into another. */
const SEGMENT = /^[\w.-]+$/;

/** A path of names alone: no `..`, no empty or encoded segment. */
const isPath = (path: string, min: number) => {
  const parts = path.split("/");
  return parts.length >= min && parts.every((p) => SEGMENT.test(p) && p !== "." && p !== "..");
};

const groupOf = (entry: string) => (entry.endsWith("/*") ? entry.slice(0, -2) : undefined);

export function isProjectEntry(entry: string): boolean {
  const group = groupOf(entry);
  if (group === undefined) return PROJECT.test(entry);
  // GitLab takes a number for a group id.
  return isPath(group, 1) && !/^\d+$/.test(group);
}

export interface ProjectList {
  /** The entries that name one project. */
  exact: readonly string[];
  /** The groups of the `/*` entries, less those inside another. */
  groups: readonly string[];
  /** Whether a `/*` entry covers this project: never for a number or anything else that is not a plain path. */
  underGroup(project: string): boolean;
  /** Whether a `/*` entry covers everything under this group. */
  coversGroup(group: string): boolean;
  /**
   * The name to use for a project on the list; undefined off it. An exact entry gives its own spelling; under a group,
   * the spelling of `spelled` (other places the config names the project), else the one asked with.
   */
  find(project: string): string | undefined;
}

export function projectList(entries: readonly string[], spelled: readonly string[] = []): ProjectList {
  const exact = entries.filter((e) => groupOf(e) === undefined);
  const all = entries.flatMap((e) => groupOf(e) ?? []);
  const prefixes = all.map((g) => `${g.toLowerCase()}/`);
  const groups = all.filter((g, i) => !prefixes.some((p, j) => j !== i && `${g.toLowerCase()}/`.startsWith(p) && (p !== prefixes[i] || j < i)));
  const byName = (names: readonly string[]) => new Map(names.map((n) => [n.toLowerCase(), n]));
  const listed = byName(exact);
  const known = byName(spelled);
  const within = (path: string) => prefixes.some((p) => path.toLowerCase().startsWith(p));
  const underGroup = (project: string) => isPath(project, 2) && within(project);
  return {
    exact,
    groups,
    underGroup,
    coversGroup: (group) => isPath(group, 1) && within(`${group}/`),
    find: (project) => listed.get(project.toLowerCase()) ?? (underGroup(project) ? (known.get(project.toLowerCase()) ?? project) : undefined),
  };
}

/** The project of a merge request in a group's listing, from its `references.full` (`group/project!5`). */
export function projectOfReference(mr: unknown): string | undefined {
  const full = (mr as { references?: { full?: unknown } } | null)?.references?.full;
  const at = typeof full === "string" ? full.lastIndexOf("!") : -1;
  return at > 0 ? (full as string).slice(0, at) : undefined;
}
