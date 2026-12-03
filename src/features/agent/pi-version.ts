import type { Database } from "bun:sqlite";
import { chmod } from "node:fs/promises";
import piPackage from "@earendil-works/pi-durable/package.json" with { type: "json" };
import type { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { TarsError } from "../../core/exit.ts";
import { openPiStorage, type PiStorageIo } from "./core/harness.ts";

/** The Pi Durable release tars was checked against; --delete-archived refuses any other. */
export const VERIFIED_PI_VERSION = "1.7.0";
/** pi_durable_schema.version that release writes. */
export const PI_SCHEMA_VERSION = 2;

const hasPiTables = (db: Database) =>
  db
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pi_durable_schema'")
    .get() !== null;

const stamp = (now: Date) =>
  now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");

/**
 * Run on tars's connection before Pi opens agent.db. Pi migrates its own tables when it opens,
 * so a release other than the one these tables were last opened with gets a copy first; a schema
 * newer than this tars knows is refused. Returns the copy's path when one was made.
 */
export async function preparePiOpen(
  db: Database,
  file: string,
  now: Date,
): Promise<string | undefined> {
  if (!hasPiTables(db)) return undefined;
  const schema = db.query("SELECT MAX(version) AS v FROM pi_durable_schema").get() as {
    v: number | null;
  };
  if ((schema.v ?? 0) > PI_SCHEMA_VERSION)
    throw new TarsError("Pi 資料表由較新的 tars 建立，請更新 tars");
  const was = db.query("SELECT value FROM meta WHERE key = 'pi_version'").get() as {
    value: string;
  } | null;
  if (was?.value === VERIFIED_PI_VERSION) return undefined;
  const backup = `${file}.bak-pi${was?.value ?? "none"}-${stamp(now)}`;
  try {
    db.run("VACUUM INTO ?", [backup]);
    await chmod(backup, 0o600);
  } catch (err) {
    throw new TarsError(`開啟 Pi 資料表前備份失敗，沒有開啟：${(err as Error).message}`);
  }
  return backup;
}

/** After Pi opened: the release its tables are now at. */
export const recordPiVersion = (db: Database) =>
  db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('pi_version', ?)", [
    VERIFIED_PI_VERSION,
  ]);

/**
 * Pi's storage on agent.db, opened only after the version check above; the lock and tars's own
 * migration come first (contract 9's order).
 */
export async function openPiChecked(
  db: Database,
  file: string,
  now: Date,
  io?: PiStorageIo,
): Promise<{ storage: SqliteStorage; backup: string | undefined }> {
  const backup = await preparePiOpen(db, file, now);
  const storage = await openPiStorage(file, io);
  recordPiVersion(db);
  return { storage, backup };
}

/** The release bundled into this tars, read from the package itself at build time. */
export const INSTALLED_PI_VERSION: string = piPackage.version;
