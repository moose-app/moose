import type { Logger } from "pino";
import { runApp, type Extension } from "../../src/app/index.js";

// The bot as a process with an extension of its own (test/app.test.ts). FAIL: the step that throws.
const step = (log: Logger, what: string) => {
  log.info(`EXT ${what}`);
  if (process.env.FAIL === what) throw new Error(`no ${what}`);
};
const extension: Extension = {
  name: "example",
  setup: ({ log }) => {
    step(log, "setup");
    return { start: () => step(log, "start"), stop: () => step(log, "stop") };
  },
};
await runApp({ extensions: [extension] });
