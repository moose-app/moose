import { fileURLToPath } from "node:url";
import { createApp, listen, type Log } from "./app.js";
import { loadConfig } from "./config.js";

const line = (level: string) => (obj: object, msg: string) => process.stdout.write(`${JSON.stringify({ level, time: new Date().toISOString(), ...obj, msg })}\n`);
const log: Log = { info: line("info"), warn: line("warn") };

const cfg = loadConfig(process.env);
const server = createApp(cfg, fileURLToPath(new URL("../web/", import.meta.url)), log);
listen(server, cfg, () => log.info({ port: cfg.port, notes: cfg.notes, signIn: !cfg.portForward }, "console started"));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
