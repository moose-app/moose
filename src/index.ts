// `node dist/index.js fire <routine> ...` is a routine's CronJob: it only calls the bot's internal API and never
// reads the bot's configuration, so nothing of the bot is loaded for it. `catalog-check <path>` validates a service
// catalog in CI and reads only its files. `cluster-reader` is a cluster's read-only component
// (docs/design/020-cluster-reader.md) and `action-executor` its one writer (docs/actions.md), just as separate, `connector` is a private network's
// way to Moose (docs/design/027), and `migrate` applies the database migrations. Without
// arguments: the bot.
import { pino } from "pino";
import { loadAwsSecretsEnv } from "./config/aws-secrets.js";

// Before the secrets: a CI job has none, and must not fetch any.
if (process.argv[2] === "catalog-check") {
  const { catalogCheckMain } = await import("./catalog/check.js");
  process.exit(catalogCheckMain(process.argv.slice(3)));
}

// Secrets Manager values merge under env vars before either path reads them; mutate process.env so direct readers
// (config, MCP header env, telemetry) all see the same merged values.
const env = await loadAwsSecretsEnv(process.env, {
  onLoaded: (r) => pino({ level: process.env.LOG_LEVEL || "info" }).info(r, "aws secrets manager: loaded"),
});
if (process.argv[2] === "migrate") {
  // The migration account's job (docs/database.md): reads only DATABASE_MIGRATION_URL, not the bot's configuration.
  const { migrateMain } = await import("./db/migrate.js");
  process.exit(await migrateMain(process.argv.slice(3), env, pino({ level: env.LOG_LEVEL || "info" })));
} else if (process.argv[2] === "fire") {
  const { fireMain } = await import("./routines/fire.js");
  process.exit(await fireMain(process.argv.slice(3), env));
} else if (process.argv[2] === "evalset") {
  for (const [key, value] of Object.entries(env)) if (value !== undefined && process.env[key] === undefined) process.env[key] = value;
  const { evalsetMain } = await import("./evalset/cli.js");
  process.exit(await evalsetMain(process.argv.slice(3)));
} else if (process.argv[2] === "action-executor") {
  const { actionExecutorMain } = await import("./action-executor/executor.js");
  process.exit(await actionExecutorMain(process.argv.slice(3), env));
} else if (process.argv[2] === "connector") {
  const { connectorMain } = await import("./connector/connector.js");
  process.exit(await connectorMain(process.argv.slice(3), env));
} else if (process.argv[2] === "cluster-reader") {
  const { clusterReaderMain } = await import("./cluster-reader/reader.js");
  process.exit(await clusterReaderMain(process.argv.slice(3), env));
} else {
  for (const [key, value] of Object.entries(env)) if (value !== undefined && process.env[key] === undefined) process.env[key] = value;
  const { runApp } = await import("./app/index.js");
  await runApp();
}
