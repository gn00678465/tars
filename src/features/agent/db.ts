import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { TarsError } from "../../core/exit.ts";
import { writeFileAtomic } from "../../core/fs.ts";
import type { TarsPaths } from "../../core/paths.ts";

/** Schema migrations in order; index i takes the database from version i to i + 1. */
export const MIGRATIONS: readonly string[] = [
  `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_total_input_tokens INTEGER NOT NULL DEFAULT 0,
  last_request_at INTEGER,
  last_prefix_key TEXT
);

CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  conv_id TEXT NOT NULL REFERENCES conversations(id),
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  effort TEXT,
  requests INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);

CREATE TABLE items (
  conv_id TEXT NOT NULL REFERENCES conversations(id),
  seq INTEGER NOT NULL,
  turn_id TEXT NOT NULL REFERENCES turns(id),
  step INTEGER NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (conv_id, seq)
);

CREATE TABLE tool_calls (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES turns(id),
  conv_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  provider_call_id TEXT NOT NULL,
  name TEXT NOT NULL,
  input TEXT NOT NULL,
  state TEXT NOT NULL,
  child_pid INTEGER,
  child_start TEXT,
  started_at INTEGER,
  ended_at INTEGER
);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  tool_call_id TEXT NOT NULL UNIQUE REFERENCES tool_calls(id),
  conv_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  fields TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_via TEXT
);

CREATE TABLE usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id TEXT NOT NULL REFERENCES turns(id),
  conv_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  state TEXT NOT NULL,
  reserved_usd REAL NOT NULL,
  max_tokens INTEGER NOT NULL,
  uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  thinking_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL,
  cost_source TEXT NOT NULL,
  price TEXT NOT NULL,
  at INTEGER NOT NULL,
  day TEXT NOT NULL,
  month TEXT NOT NULL,
  UNIQUE (turn_id, step, attempt)
);
CREATE INDEX usage_provider_month ON usage (provider, month);
CREATE INDEX usage_provider_day ON usage (provider, day);

CREATE TABLE adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  at INTEGER NOT NULL,
  month TEXT NOT NULL,
  spent_usd REAL NOT NULL,
  note TEXT
);
`,
  // Version 1 counted a request against an adjustment by its time. To keep every total the same
  // when a clock went back, the watermark is every row there is, and the rows version 1 counted
  // as later are listed as not covered.
  `
ALTER TABLE adjustments ADD COLUMN usage_upto INTEGER NOT NULL DEFAULT 0;
ALTER TABLE adjustments ADD COLUMN usage_pending TEXT NOT NULL DEFAULT '[]';
UPDATE adjustments SET
  usage_upto = COALESCE((SELECT MAX(id) FROM usage), 0),
  usage_pending = (SELECT json_group_array(id) FROM usage
    WHERE usage.provider = adjustments.provider AND usage.at > adjustments.at);
`,
  // An older tars would skip a wiki_index item and send a history its thinking signatures no
  // longer match, so the version alone keeps it out.
  `-- 3: items.kind gains 'wiki_index'. No table changes; the version keeps older binaries out.`,
  `ALTER TABLE conversations ADD COLUMN parent_id TEXT REFERENCES conversations(id);`,
  // A turn.submit sent before its conversation exists has no conv to scope to, so request_id is
  // unique over the whole database. The epoch tells a browser its state is from another database.
  `
ALTER TABLE turns ADD COLUMN request_id TEXT;
CREATE UNIQUE INDEX turns_request_id ON turns (request_id) WHERE request_id IS NOT NULL;
INSERT INTO meta (key, value) VALUES ('epoch', lower(hex(randomblob(16))));
`,
  // A soft archive: the time the owner put a conversation away, NULL while it is in use. No row is
  // rewritten, so every conversation stays active until it is archived.
  `
ALTER TABLE conversations ADD COLUMN archived_at INTEGER;
CREATE INDEX conversations_active ON conversations (updated_at DESC) WHERE archived_at IS NULL;
`,
  // tars chat --delete-archived. content_deleted_at marks a conversation whose content is gone
  // and whose rows stay for the spend and the audit. deletions is the record of each run, written
  // in the run's transaction: conversations by id and counts, no title or text.
  `
ALTER TABLE conversations ADD COLUMN content_deleted_at INTEGER;
CREATE TABLE deletions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  days INTEGER NOT NULL,
  conv_ids TEXT NOT NULL,
  items INTEGER NOT NULL,
  tool_calls INTEGER NOT NULL,
  approvals INTEGER NOT NULL,
  bytes INTEGER NOT NULL
);
`,
  // M5 story 3. auto_basis: an approval the page's Auto mode settled itself, and the owner's
  // approval of the same action it relied on; NULL for every one a person decided. approval_modes
  // is every switch of that mode, the last row the mode now; none is Manual. auto_basis has no
  // REFERENCES: SQLite cannot drop such a column, and only createAuto writes it, from a row it read.
  `
ALTER TABLE approvals ADD COLUMN auto_basis TEXT;
CREATE TABLE approval_modes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('manual', 'auto')),
  via TEXT NOT NULL
);
`,
  // M5 G1: the key a script run gave its service (TARS_IDEMPOTENCY_KEY), and the action it ran
  // (approvals.actionHash), so a later run of the same action after an unknown end reuses the key.
  // key_reuse: 'reused' when the key is an earlier call's, 'refused' once the owner said no to
  // that card, which ends the reuse; NULL for a key of its own. All three NULL for every call
  // before this and for every one that is not a script run. One step of its own: it may be
  // renumbered when another migration lands first.
  `
ALTER TABLE tool_calls ADD COLUMN idempotency_key TEXT;
ALTER TABLE tool_calls ADD COLUMN action_hash TEXT;
ALTER TABLE tool_calls ADD COLUMN key_reuse TEXT CHECK (key_reuse IN ('reused', 'refused'));
CREATE INDEX tool_calls_action ON tool_calls (conv_id, action_hash) WHERE action_hash IS NOT NULL;
`,
];

export interface LockInfo {
  readonly pid: number;
  readonly startedAt: number;
  readonly command: string;
}

export interface LockHandle {
  release(): void;
}

export interface LockSpec {
  readonly file: string;
  readonly infoFile: string;
  /** The refusal, from what the info file says about the holder (undefined: unreadable). */
  busy(holder: LockInfo | undefined): string;
  readonly command: string;
}

export const heldSince = (info: LockInfo) =>
  `（pid ${info.pid}，${new Date(info.startedAt).toISOString()} 開始）`;

/**
 * The single-writer lock on agent.db, for tars chat, tars serve and the archive and delete
 * commands: an exclusive lock on lock.db, held by a connection that stays open. cost adjust
 * takes none (openDbAsIs). The OS drops it when the process ends,
 * kill -9 included. The refusal names the holder's command, since more than one takes it.
 */
export const acquireLock = (paths: TarsPaths, now: Date, command = "chat"): Promise<LockHandle> =>
  acquireLockAt(
    {
      file: paths.agentLock,
      infoFile: paths.agentLockInfo,
      busy: (holder) =>
        holder === undefined
          ? "對話資料庫正由另一個 tars 行程使用"
          : `對話資料庫正由 tars ${holder.command} 使用${heldSince(holder)}`,
      command,
    },
    now,
  );

/**
 * Who holds a lock goes in the info file beside it, since an exclusively locked database cannot
 * be read by anyone else; the info file may be a dead holder's, so it only feeds the message.
 */
export async function acquireLockAt(spec: LockSpec, now: Date): Promise<LockHandle> {
  await mkdir(dirname(spec.file), { recursive: true });
  const db = new Database(spec.file, { create: true });
  try {
    db.exec("PRAGMA busy_timeout=0");
    db.exec("PRAGMA journal_mode=DELETE");
    db.exec("PRAGMA locking_mode=EXCLUSIVE");
    db.exec("BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS h(x); COMMIT;");
  } catch (err) {
    db.close();
    if (!isBusy(err)) throw err;
    throw new TarsError(spec.busy(await readLockInfoAt(spec.infoFile)));
  }
  await writeFileAtomic(
    spec.infoFile,
    `${JSON.stringify({ pid: process.pid, startedAt: now.getTime(), command: spec.command })}\n`,
  );
  return { release: () => db.close() };
}

export const isBusy = (err: unknown) =>
  (err as { code?: string }).code?.startsWith("SQLITE_BUSY") === true ||
  /database is locked/.test((err as Error).message);

export const readLockInfo = (paths: TarsPaths) => readLockInfoAt(paths.agentLockInfo);

async function readLockInfoAt(file: string): Promise<LockInfo | undefined> {
  try {
    const info = JSON.parse(await readFile(file, "utf8")) as LockInfo;
    return typeof info.pid === "number" &&
      typeof info.startedAt === "number" &&
      typeof info.command === "string"
      ? info
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Opens agent.db. The writer (tars chat, cost adjust) creates it and applies pending migrations
 * in one transaction. A reader never migrates; it gets undefined when there is nothing to read.
 */
export function openDb(paths: TarsPaths, opts: { readonly: true }): Database | undefined;
export function openDb(paths: TarsPaths, opts?: { readonly?: false }): Promise<Database>;
export function openDb(
  paths: TarsPaths,
  opts: { readonly?: boolean } = {},
): Database | undefined | Promise<Database> {
  if (!opts.readonly) return openSqlite(paths.agentDb, MIGRATIONS, { backup: true });
  const db = openSqlite(paths.agentDb, MIGRATIONS, { readonly: true });
  if (db === "newer") throw new TarsError(NEWER);
  return db;
}

const NEWER = "這個資料庫由較新的 tars 建立，請更新 tars";

/**
 * agent.db for a writer that holds no lock (cost adjust): beside a running tars chat or serve,
 * an upgrade would change the tables under a process that checked them only at its start. So a
 * database of another version is refused, never migrated; a missing one is created, which no
 * running tars can be using.
 */
export async function openDbAsIs(paths: TarsPaths): Promise<Database> {
  if (!existsSync(paths.agentDb)) return openDb(paths);
  const db = new Database(paths.agentDb);
  db.exec("PRAGMA foreign_keys=ON");
  db.exec("PRAGMA busy_timeout=5000");
  const version = schemaVersion(db);
  if (version !== MIGRATIONS.length) {
    db.close();
    throw new TarsError(versionText(version));
  }
  return db;
}

/** Why openDbAsIs would refuse, read without writing; undefined when it would open. */
export function asIsProblem(paths: TarsPaths): string | undefined {
  if (!existsSync(paths.agentDb)) return undefined;
  const db = new Database(paths.agentDb, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    const version = schemaVersion(db);
    return version === MIGRATIONS.length ? undefined : versionText(version);
  } finally {
    db.close();
  }
}

const versionText = (version: number) =>
  version > MIGRATIONS.length
    ? NEWER
    : `對話資料庫是舊的格式（版本 ${version}，這個 tars 是 ${MIGRATIONS.length}）。tars cost adjust 不升級資料庫：先執行一次 tars chat 或 tars serve，再調整`;

/**
 * One SQLite file with its own migrations. A reader gets undefined when there is nothing to read
 * and "newer" when a later tars made it; an older version stays as it is until a writer migrates
 * it, so readers of the tables that changed check which version they see.
 */
export function openSqlite(
  file: string,
  migrations: readonly string[],
  opts: { readonly: true },
): Database | undefined | "newer";
export function openSqlite(
  file: string,
  migrations: readonly string[],
  opts?: { readonly?: false; backup?: boolean },
): Promise<Database>;
export function openSqlite(
  file: string,
  migrations: readonly string[],
  opts: { readonly?: boolean; backup?: boolean } = {},
): Database | undefined | "newer" | Promise<Database> {
  if (!opts.readonly) return openWritable(file, migrations, opts.backup === true);
  if (!existsSync(file)) return undefined;
  const db = new Database(file, { readonly: true });
  db.exec("PRAGMA busy_timeout=5000");
  const version = schemaVersion(db);
  if (version === 0 || version > migrations.length) {
    db.close();
    return version === 0 ? undefined : "newer";
  }
  db.exec("PRAGMA query_only=ON");
  return db;
}

/** Tables whose rows an upgrade must not lose or change; all exist since version 1. */
const COUNTED = ["conversations", "turns", "items", "usage", "approvals"] as const;

const countRows = (db: Database) => ({
  ...Object.fromEntries(
    COUNTED.map((t) => [t, (db.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n]),
  ),
  cost: (db.query("SELECT COALESCE(SUM(cost_usd), 0) AS n FROM usage").get() as { n: number }).n,
});

/**
 * A consistent copy of a database about to be upgraded, beside it: VACUUM INTO reads a WAL
 * database as one snapshot. Owner-only like the database, since it holds the same conversations.
 */
async function backupBeforeUpgrade(db: Database, file: string, from: number): Promise<string> {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const backup = `${file}.bak-v${from}-${stamp}`;
  try {
    db.run("VACUUM INTO ?", [backup]);
    await chmod(backup, 0o600);
  } catch (err) {
    db.close();
    throw new TarsError(`升級前備份資料庫失敗，資料庫沒有動：${(err as Error).message}`);
  }
  return backup;
}

async function openWritable(
  file: string,
  migrations: readonly string[],
  backup: boolean,
): Promise<Database> {
  await mkdir(dirname(file), { recursive: true });
  const db = new Database(file, { create: true });
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec("PRAGMA busy_timeout=5000");
  // Checked outside the transaction: closing inside it would leave nothing to roll back.
  if (schemaVersion(db) > migrations.length) {
    db.close();
    throw new TarsError(NEWER);
  }
  const from = schemaVersion(db);
  if (backup && from > 0 && from < migrations.length) await backupBeforeUpgrade(db, file, from);
  db.transaction(() => {
    const version = schemaVersion(db);
    const before = backup && version > 0 ? countRows(db) : undefined;
    // bun:sqlite refuses a script with no statement; a version bump alone is such a script.
    for (const sql of migrations.slice(version))
      if (sql.replace(/--.*$/gm, "").trim() !== "") db.exec(sql);
    // An upgrade only adds; counts that moved mean it did something else, so it is rolled back.
    if (before !== undefined && JSON.stringify(countRows(db)) !== JSON.stringify(before))
      throw new TarsError("資料庫升級前後的筆數不同，升級已取消");
    db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)", [
      String(migrations.length),
    ]);
  }).immediate();
  return db;
}

function schemaVersion(db: Database): number {
  const meta = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  if (meta === null) return 0;
  const row = db.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
    value: string;
  } | null;
  return row === null ? 0 : Number(row.value);
}
