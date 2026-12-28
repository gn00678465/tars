import { Database } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { TarsError } from "../../core/exit.ts";
import { sibling } from "../../core/fs.ts";
import type { TarsPaths } from "../../core/paths.ts";
import { createSerial } from "../mcp/serial.ts";
import { isBusy } from "./db.ts";

const LOCK_WAIT_MS = 10_000;

// Waiting for SQLite's lock blocks the event loop, so two requests of one tars serve would hold
// each other up until the timeout: in this process they line up here first.
const serial = createSerial();

/**
 * Runs one read-modify-write of models.json, providers.json or a provider's key with every other
 * tars process kept out. The lock is a SQLite exclusive transaction on a hidden sibling of
 * models.json, which the OS releases if the process dies. Not reentrant.
 */
export function withSettingsLock<T>(paths: TarsPaths, run: () => Promise<T>): Promise<T> {
  return serial(paths.modelsFile, async () => {
    await mkdir(dirname(paths.modelsFile), { recursive: true });
    const lock = new Database(sibling(paths.modelsFile, "lock"), { create: true });
    try {
      lock.exec(`PRAGMA busy_timeout=${LOCK_WAIT_MS}`);
      lock.exec("PRAGMA journal_mode=DELETE");
      try {
        lock.exec("BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS h(x);");
      } catch (err) {
        if (!isBusy(err)) throw err;
        throw new TarsError("另一個 tars 正在修改模型或供應商的設定；稍後再試");
      }
      return await run();
    } finally {
      lock.close();
    }
  });
}
