// A worker in a process of its own, for tests that kill or pause one (test/inbox-pg.test.ts). `hang` never ends its
// run; `pause` writes 1.5 s after starting and says whether it could.
import { Database, pgTx } from "../../src/db/index.js";
import { InboxWorker, PgInbox } from "../../src/inbox/index.js";

const [mode, leaseMs] = [process.argv[2], Number(process.argv[3])];
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const say = (s: string) => process.stdout.write(`${s}\n`);
const db = new Database({ url: process.env.DATABASE_URL!, poolSize: 4, queryTimeoutMs: 2000, log: quiet });
const worker = new InboxWorker({ db, inbox: new PgInbox(), holder: mode!, log: quiet, settleMs: 0, concurrency: 1, pollMs: 50, leaseMs });
worker.handle("message", {
  async run(batch) {
    say("started");
    if (mode === "hang") await new Promise(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    const insert = batch.write((tx) => pgTx(tx).query("INSERT INTO effects VALUES ($1)", [mode]));
    say(await insert.then(() => "written", (err: Error) => `refused ${err.name}`));
    return async (tx) => void (await pgTx(tx).query("INSERT INTO effects VALUES ($1)", [`${mode}-commit`]));
  },
});
worker.start();
// Keeps the process up while nothing else does.
setInterval(() => {}, 1000);
