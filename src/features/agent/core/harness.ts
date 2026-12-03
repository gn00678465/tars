import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { TarsError } from "../../../core/exit.ts";

/** Where Pi's connection comes from; tests replace it to see the order of the calls. */
export interface PiStorageIo {
  openDatabase(path: string, options: { busyTimeoutMs: number }): Promise<PiRawDatabase>;
  openStorage(db: PiRawDatabase, options: { prefix: string }): Promise<SqliteStorage>;
}

export type PiRawDatabase = Awaited<ReturnType<typeof openNodeSqliteDatabase>>;

const NODE_IO: PiStorageIo = {
  openDatabase: openNodeSqliteDatabase,
  openStorage: (db, options) => SqliteStorage.open(db, options),
};

/**
 * Pi's own connection to agent.db, beside tars's. Pi deletes nothing itself, but --delete-archived
 * deletes its rows on tars's connection, and a page freed on this one must not keep old text
 * either: secure_delete is on before the storage writes anything, or nothing opens.
 */
export async function openPiStorage(
  path: string,
  io: PiStorageIo = NODE_IO,
): Promise<SqliteStorage> {
  const raw = await io.openDatabase(path, { busyTimeoutMs: 5000 });
  try {
    await raw.exec("PRAGMA secure_delete=ON");
    const row = await raw.get<{ secure_delete: number }>("PRAGMA secure_delete");
    if (row?.secure_delete !== 1) throw new TarsError("Pi 連線無法開啟 secure_delete");
  } catch (err) {
    await raw.close();
    throw err;
  }
  return io.openStorage(raw, { prefix: "pi_" });
}
