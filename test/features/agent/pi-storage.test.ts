import { Database } from "bun:sqlite";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { describe, expect, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { openPiStorage, type PiStorageIo } from "../../../src/features/agent/core/harness.ts";
import {
  openPiChecked,
  PI_SCHEMA_VERSION,
  VERIFIED_PI_VERSION,
} from "../../../src/features/agent/pi-version.ts";
import { agentDb, NOW } from "./db-fixture.ts";

const piBackups = (dir: string) => readdirSync(dir).filter((f) => f.includes(".bak-pi"));

describe("T33 Pi's connection", () => {
  test("T33a openPiStorage's connection has secure_delete on", async () => {
    const { paths, db } = await agentDb();
    db.close();
    let raw: Awaited<ReturnType<PiStorageIo["openDatabase"]>> | undefined;
    const { openNodeSqliteDatabase } =
      await import("@earendil-works/pi-durable/storage/sqlite/node");
    const { SqliteStorage } = await import("@earendil-works/pi-durable/storage/sqlite");
    const storage = await openPiStorage(paths.agentDb, {
      openDatabase: async (p, o) => (raw = await openNodeSqliteDatabase(p, o)),
      openStorage: (d, o) => SqliteStorage.open(d, o),
    });
    expect(await raw?.get("PRAGMA secure_delete")).toEqual({ secure_delete: 1 });
    await storage.close(ctx);
  });

  /** A stand-in connection: exec resolves a tick late or rejects; every call is logged. */
  function fakeIo(exec: "late" | "reject") {
    const calls: string[] = [];
    let secure = 0;
    const raw = {
      exec: (sql: string) => {
        calls.push(`exec ${sql}`);
        if (exec === "reject") return Promise.reject(new Error("exec failed"));
        return new Promise<void>((done) =>
          setTimeout(() => {
            secure = 1;
            calls.push("exec resolved");
            done();
          }, 0),
        );
      },
      get: async () => ({ secure_delete: secure }),
      transaction: async () => undefined,
      close: async () => void calls.push("close"),
    };
    const io = {
      openDatabase: async () => raw,
      openStorage: async () => {
        calls.push("SqliteStorage.open");
        return { close: async () => {} };
      },
    } as unknown as PiStorageIo;
    return { calls, io };
  }

  test("T33b the storage opens only after the PRAGMA resolved; a rejected PRAGMA closes and throws", async () => {
    const late = fakeIo("late");
    await openPiStorage("x", late.io);
    expect(late.calls).toEqual([
      "exec PRAGMA secure_delete=ON",
      "exec resolved",
      "SqliteStorage.open",
    ]);
    const bad = fakeIo("reject");
    await expect(openPiStorage("x", bad.io)).rejects.toThrow("exec failed");
    expect(bad.calls).toEqual(["exec PRAGMA secure_delete=ON", "close"]);
  });
});

describe("T30 Pi's release changes", () => {
  test("T30 tables from another release are copied before Pi opens; a newer schema is refused and Pi stays shut", async () => {
    const { paths, db } = await agentDb();
    // A new database: no Pi tables, so no copy.
    const first = await openPiChecked(db, paths.agentDb, NOW);
    expect(first.backup).toBeUndefined();
    await first.storage.close(ctx);
    expect(db.query("SELECT value FROM meta WHERE key = 'pi_version'").get()).toEqual({
      value: VERIFIED_PI_VERSION,
    });
    // Same release again: no copy.
    const same = await openPiChecked(db, paths.agentDb, NOW);
    expect(same.backup).toBeUndefined();
    await same.storage.close(ctx);
    expect(piBackups(paths.agent)).toEqual([]);
    // Another release opened them last: one owner-only copy first.
    db.run("UPDATE meta SET value = '1.6.1' WHERE key = 'pi_version'");
    const other = await openPiChecked(db, paths.agentDb, NOW);
    await other.storage.close(ctx);
    expect(piBackups(paths.agent)).toEqual([`agent.db.bak-pi1.6.1-20261119T120000Z`]);
    expect(other.backup).toBe(join(paths.agent, "agent.db.bak-pi1.6.1-20261119T120000Z"));
    expect(statSync(other.backup as string).mode & 0o777).toBe(0o600);
    // A schema newer than this tars knows: refused before Pi opens.
    db.run("UPDATE pi_durable_schema SET version = ?", [PI_SCHEMA_VERSION + 1]);
    let opened = false;
    const io = {
      openDatabase: async () => {
        opened = true;
        throw new Error("Pi opened");
      },
      openStorage: async () => {
        throw new Error("Pi opened");
      },
    } as unknown as PiStorageIo;
    await expect(openPiChecked(db, paths.agentDb, NOW, io)).rejects.toThrow(
      "Pi 資料表由較新的 tars 建立，請更新 tars",
    );
    expect(opened).toBe(false);
    db.close();
    const check = new Database(paths.agentDb, { readonly: true });
    expect(check.query("SELECT MAX(version) AS v FROM pi_durable_schema").get()).toEqual({
      v: PI_SCHEMA_VERSION + 1,
    });
    check.close();
  });
});
