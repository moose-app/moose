import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import type { CatalogFile } from "./catalog.js";

/** A catalog's files: `path` itself, or the *.yaml and *.yml files directly in it, by name. Throws when there is none. */
export function readCatalogFiles(path: string): CatalogFile[] {
  try {
    // Read first, not stat then read: the path can change in between.
    return [{ name: basename(path), text: readFileSync(path, "utf8") }];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EISDIR") throw err;
  }
  // A ConfigMap mount swaps its `..data` link to a new directory: read all files from the one it points to now, never
  // some from the old version and some from the new.
  const data = join(path, "..data");
  const dir = existsSync(data) ? realpathSync(data) : path;
  const names = readdirSync(dir)
    .filter((n) => /^[^.].*\.ya?ml$/.test(n))
    .sort();
  if (names.length === 0) throw new Error(`no *.yaml or *.yml file in ${path}`);
  return names.map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
}
