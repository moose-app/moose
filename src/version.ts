import { existsSync, readFileSync } from "node:fs";

// One level up from src/ and dist/, two from the runner's build (dist-runner/src/).
const file = ["../package.json", "../../package.json"].map((p) => new URL(p, import.meta.url)).find((u) => existsSync(u))!;

/** neotags' own version, from package.json. */
export const PACKAGE_VERSION: string = (JSON.parse(readFileSync(file, "utf8")) as { version: string }).version;
