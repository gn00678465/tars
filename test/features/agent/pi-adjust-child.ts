// T13: `tars cost adjust` in another process, holding its IMMEDIATE transaction for 300 ms.
// bun pi-adjust-child.ts <agent.db> <spentUsd> <nowMs>
import { Database } from "bun:sqlite";
import { writeSync } from "node:fs";
import { adjust } from "../../../src/features/agent/ledger.ts";

const [path, usd, now] = process.argv.slice(2);
const db = new Database(path as string);
db.exec("PRAGMA busy_timeout = 5000");
db.transaction(() => {
  adjust(db, "anthropic", Number(usd), "T13", new Date(Number(now)));
  writeSync(1, "locked\n");
  Bun.sleepSync(300);
}).immediate();
db.close();
