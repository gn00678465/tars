import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  Harness,
  type Extension,
  type HarnessSettings,
  type Report,
} from "@earendil-works/pi-durable";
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
  const storage = await io.openStorage(raw, { prefix: "pi_" });
  transactionsOf.set(storage, trackTransactions(raw));
  return storage;
}

interface PiTransactions {
  open(): number;
  idle(): Promise<void>;
}

const transactionsOf = new WeakMap<SqliteStorage, PiTransactions>();

/**
 * Pi's write transactions span awaits on this same thread. A synchronous IMMEDIATE transaction on
 * tars's connection while one is open waits out busy_timeout inside SQLite, and Pi cannot reach
 * its COMMIT until it gives up. Count them so tars can start its own between them.
 */
function trackTransactions(raw: PiRawDatabase): PiTransactions {
  let open = 0;
  let idle = Promise.withResolvers<void>();
  idle.resolve();
  const inner = raw.transaction.bind(raw);
  raw.transaction = <T>(callback: Parameters<typeof inner<T>>[0]): Promise<T> => {
    if (open++ === 0) idle = Promise.withResolvers<void>();
    return inner(callback).finally(() => {
      if (--open === 0) idle.resolve();
    });
  };
  return { open: () => open, idle: () => idle.promise };
}

/**
 * Runs `write` (tars's synchronous transaction) when no Pi transaction is open, in the same
 * microtask as the check. For writes that may run between a Pi transaction's awaits: those that
 * come from outside Pi's own flow, such as a decision or an abort.
 */
export async function whenPiQuiet<T>(storage: SqliteStorage, write: () => T): Promise<T> {
  const t = transactionsOf.get(storage);
  while (t !== undefined && t.open() > 0) await t.idle();
  return write();
}

/** What tars's [limits] set in Pi: the latest turn's, since Pi reads settings per call. */
export interface PiLimits {
  readonly cacheTtl: "5m" | "1h";
  readonly keepRecentTokens: number;
  readonly autoCompact: boolean;
  /**
   * By "provider/modelId": Pi's window less the compaction line, so Pi compacts above
   * effectiveWindow × context_compact_ratio.
   */
  readonly reserveTokens: Readonly<Record<string, number>>;
}

/**
 * Contract 5: tars retries and one tool runs at a time. Pi compacts automatically before any
 * request past the line, and once after the provider says the context overflowed; tars only
 * keeps the books (contract 12).
 */
export function tarsSettings(l: PiLimits): HarnessSettings {
  return {
    retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
    stream: { maxRetries: 0, cacheRetention: l.cacheTtl === "1h" ? "long" : "short" },
    compaction: {
      enabled: l.autoCompact,
      keepRecentTokens: l.keepRecentTokens,
      backgroundTokens: 0,
      modelOverrides: Object.fromEntries(
        Object.entries(l.reserveTokens).map(([key, reserveTokens]) => [key, { reserveTokens }]),
      ),
    },
    toolExecution: "sequential",
  };
}

export interface TarsHarnessDeps {
  readonly storage: SqliteStorage;
  now(): Date;
  setTimer(ms: number, fire: () => void): () => void;
}

/**
 * Pi on tars's storage, its clock and timers tars's own. Scheduling starts paused; start() aborts
 * what a dead process left before anything runs.
 */
export async function openTarsHarness(
  deps: TarsHarnessDeps,
  h: {
    readonly models: Models;
    /** Installed in order: tars's first, as its tools come first and its hooks wrap every tool. */
    readonly extensions: readonly Extension[];
    limits(): PiLimits;
    onReport(report: Report): void;
  },
): Promise<Harness> {
  const registry = createRegistry();
  for (const e of h.extensions) registry.install(e);
  return Harness.open(
    deps.storage,
    {
      models: h.models,
      registry,
      settings: () => tarsSettings(h.limits()),
      now: () => deps.now().getTime(),
      // Background timers only free idle memory; declining them keeps a test's clock in charge.
      setTimer: (callback, delayMs, options) =>
        options?.background === true ? undefined : deps.setTimer(delayMs, callback),
      onReport: h.onReport,
    },
    BACKGROUND_CONTEXT,
  );
}
