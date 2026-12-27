import { Catalog } from "./catalog.js";
import { readCatalogFiles } from "./files.js";

// `catalog-check <path>`: validates a service catalog in the CI of the repository that holds it, with the code the bot
// loads it with. It reads nothing but the files: no bot configuration, no secrets, no network.

/** Printed per run; a catalog with loose selectors can have very many. */
const MAX_WARNINGS = 20;

export interface CheckOutput {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Returns the exit code: 0 for a valid catalog (warnings do not change it), 1 for anything else. */
export function catalogCheckMain(args: readonly string[], io: CheckOutput = { out: console.log, err: console.error }): number {
  const [path] = args;
  if (args.length !== 1 || !path || path.startsWith("-")) {
    io.err("usage: catalog-check <file or directory>");
    return 1;
  }
  try {
    const files = readCatalogFiles(path);
    const catalog = Catalog.from(files);
    for (const w of catalog.warnings.slice(0, MAX_WARNINGS)) io.err(`warning: ${w}`);
    if (catalog.warnings.length > MAX_WARNINGS) io.err(`warning: ${catalog.warnings.length - MAX_WARNINGS} more possible conflicts not shown`);
    io.out(`service catalog ok: ${catalog.size} service(s) in ${files.length} file(s)`);
    return 0;
  } catch (err) {
    io.err((err as Error).message);
    return 1;
  }
}
