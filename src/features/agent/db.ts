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
  // M2: Pi Durable owns the model context; items becomes its projection. Q3: every conversation's
  // content from before is wiped in this same transaction (spend rows stay, so no cap resets), and
  // vacuum_pending marks the file as still holding the wiped cells until finishPendingVacuum runs.
  // A database with no conversation, turn or item has nothing to wipe, so it gets neither record.
  `
ALTER TABLE conversations ADD COLUMN pi_conv_id INTEGER;
CREATE UNIQUE INDEX conversations_pi ON conversations (pi_conv_id) WHERE pi_conv_id IS NOT NULL;
ALTER TABLE conversations ADD COLUMN fork_of TEXT REFERENCES conversations(id);
ALTER TABLE conversations ADD COLUMN fork_entry INTEGER;
ALTER TABLE conversations ADD COLUMN pi_projected INTEGER;
ALTER TABLE conversations ADD COLUMN thinking_key TEXT;
ALTER TABLE turns ADD COLUMN pi_entry_start INTEGER;
ALTER TABLE turns ADD COLUMN pi_task_id INTEGER;
ALTER TABLE turns ADD COLUMN compaction TEXT;
ALTER TABLE items ADD COLUMN pi_entry INTEGER;
ALTER TABLE items ADD COLUMN sub INTEGER;
ALTER TABLE items ADD COLUMN from_conv TEXT;
CREATE UNIQUE INDEX items_pi ON items (conv_id, pi_entry, sub) WHERE pi_entry IS NOT NULL;
ALTER TABLE tool_calls ADD COLUMN pi_task_id INTEGER;
ALTER TABLE approvals ADD COLUMN decided_conn TEXT;
ALTER TABLE approvals ADD COLUMN signaled_at INTEGER;
ALTER TABLE approvals ADD COLUMN signal_result TEXT;
INSERT INTO deletions (at, days, conv_ids, items, tool_calls, approvals, bytes)
SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER), 0,
  (SELECT json_group_array(id) FROM conversations WHERE content_deleted_at IS NULL),
  (SELECT COUNT(*) FROM items),
  (SELECT COUNT(*) FROM tool_calls WHERE conv_id IN
    (SELECT id FROM conversations WHERE content_deleted_at IS NULL)),
  (SELECT COUNT(*) FROM approvals WHERE conv_id IN
    (SELECT id FROM conversations WHERE content_deleted_at IS NULL)),
  (SELECT COALESCE(SUM(length(CAST(body AS BLOB))), 0) FROM items WHERE conv_id IN
    (SELECT id FROM conversations WHERE content_deleted_at IS NULL))
  + (SELECT COALESCE(SUM(length(CAST(input AS BLOB))), 0) FROM tool_calls WHERE conv_id IN
    (SELECT id FROM conversations WHERE content_deleted_at IS NULL))
  + (SELECT COALESCE(SUM(length(CAST(fields AS BLOB))), 0) FROM approvals WHERE conv_id IN
    (SELECT id FROM conversations WHERE content_deleted_at IS NULL))
  + (SELECT COALESCE(SUM(length(CAST(title AS BLOB))), 0) FROM conversations
    WHERE content_deleted_at IS NULL)
WHERE EXISTS (SELECT 1 FROM conversations) OR EXISTS (SELECT 1 FROM items)
  OR EXISTS (SELECT 1 FROM turns);
DELETE FROM items;
UPDATE tool_calls SET input = '{}';
UPDATE approvals SET fields = '{}';
UPDATE conversations SET title = '',
  archived_at = COALESCE(archived_at, content_deleted_at, CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  content_deleted_at = COALESCE(content_deleted_at, CAST(unixepoch('subsec') * 1000 AS INTEGER));
UPDATE meta SET value = lower(hex(randomblob(16))) WHERE key = 'epoch';
INSERT INTO meta (key, value) SELECT 'vacuum_pending', '10'
WHERE EXISTS (SELECT 1 FROM conversations) OR EXISTS (SELECT 1 FROM items)
  OR EXISTS (SELECT 1 FROM turns);
`,
  // M4: the owner's Remote MCP servers. mcp/store.ts is the only reader and writer; the tokens are
  // in the keyring (mcp:<id>), and a sign-in in progress only in McpService's memory.
  `
CREATE TABLE mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  url TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  preset TEXT CHECK (preset IN ('cloudflare-browser-run')),
  status TEXT NOT NULL CHECK (status IN ('needs_auth', 'active')),
  summary TEXT NOT NULL DEFAULT '',
  pinned_tools_sha256 TEXT,
  pinned_tools_json TEXT,
  pinned_at INTEGER,
  auth_epoch INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_error_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (status = 'needs_auth' OR pinned_tools_sha256 IS NOT NULL)
);
`,
  // M5: a transcription (voice.transcribe) is billed with no turn: a new conversation has none
  // yet. SQLite cannot drop NOT NULL in place, so usage is rebuilt with every row and id as it
  // was. The id sequence is carried over: an adjustment's usage_upto covers rows by id, and a
  // reused id would count as covered. openWritable checks the counts, each provider's cost and
  // the foreign keys before committing.
  `
CREATE TABLE usage_v12 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id TEXT REFERENCES turns(id),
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
INSERT INTO usage_v12 (id, turn_id, conv_id, step, attempt, provider, model, state, reserved_usd,
    max_tokens, uncached_input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
    thinking_tokens, cost_usd, cost_source, price, at, day, month)
  SELECT id, turn_id, conv_id, step, attempt, provider, model, state, reserved_usd,
    max_tokens, uncached_input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
    thinking_tokens, cost_usd, cost_source, price, at, day, month FROM usage;
DELETE FROM sqlite_sequence WHERE name = 'usage_v12';
INSERT INTO sqlite_sequence (name, seq) SELECT 'usage_v12', seq FROM sqlite_sequence WHERE name = 'usage';
DROP TABLE usage;
ALTER TABLE usage_v12 RENAME TO usage;
CREATE INDEX usage_provider_month ON usage (provider, month);
CREATE INDEX usage_provider_day ON usage (provider, day);
`,
  // M5: ask_owner's question cards (questions.ts), one row per call as approvals keeps a card's.
  `
CREATE TABLE questions (
  id TEXT PRIMARY KEY,
  tool_call_id TEXT NOT NULL UNIQUE REFERENCES tool_calls(id),
  conv_id TEXT NOT NULL REFERENCES conversations(id),
  body TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','answered','expired','cancelled')),
  answer TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_via TEXT,
  decided_conn TEXT,
  signaled_at INTEGER,
  signal_result TEXT
);
CREATE INDEX questions_conv ON questions(conv_id);
`,
  // M4: the owner's setting for one MCP tool, by name; no row is 'default'. mcp/store.ts is the
  // only writer. A row may name a tool the pin no longer has: it applies again if the tool returns.
  `
CREATE TABLE mcp_tool_policies (
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  policy TEXT NOT NULL CHECK (policy IN ('ask', 'allow')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, tool)
);
`,
  // A call's whole text where items keep less: a data tool's result before tool_result_bytes cut
  // it, and the screen ui_show drew once its @result and @calc were filled in (dashboard_show's
  // before ui_show drew screens).
  `
CREATE TABLE tool_texts (
  tool_call_id TEXT PRIMARY KEY REFERENCES tool_calls(id),
  conv_id TEXT NOT NULL REFERENCES conversations(id),
  kind TEXT NOT NULL CHECK (kind IN ('result', 'drawn')),
  text TEXT NOT NULL
);
CREATE INDEX tool_texts_conv ON tool_texts(conv_id);
`,
];

/** The migrations of agent.db that wipe a table's content (Q3); see openSqlite's clears. */
export const AGENT_CLEARS: Readonly<Record<number, readonly string[]>> = { 10: ["items"] };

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
export function openDb(paths: TarsPaths, opts?: WriteOptions): Promise<Database>;
export function openDb(
  paths: TarsPaths,
  opts: { readonly?: boolean } & Omit<WriteOptions, "readonly"> = {},
): Database | undefined | Promise<Database> {
  if (!opts.readonly)
    return openSqlite(paths.agentDb, MIGRATIONS, {
      backup: true,
      clears: AGENT_CLEARS,
      ...(opts.hooks === undefined ? {} : { hooks: opts.hooks }),
      ...(opts.notice === undefined ? {} : { notice: opts.notice }),
    });
  const db = openSqlite(paths.agentDb, MIGRATIONS, { readonly: true });
  if (db === "newer") throw new TarsError(NEWER);
  return db;
}

export interface WriteOptions {
  readonly readonly?: false;
  /** Tests only: a crash or a failure injected at the cleanup's boundaries. */
  readonly hooks?: OpenHooks;
  /** One line for the owner when an upgrade wiped old content. */
  readonly notice?: (line: string) => void;
}

export interface OpenHooks {
  afterMigrationCommit?(): void;
  beforeVacuumStep?(step: VacuumStep): void;
}

export type VacuumStep = "checkpoint1" | "vacuum" | "checkpoint2" | "clear";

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
  opts?: { readonly?: false } & WritableOptions,
): Promise<Database>;
export function openSqlite(
  file: string,
  migrations: readonly string[],
  opts: { readonly?: boolean } & WritableOptions = {},
): Database | undefined | "newer" | Promise<Database> {
  if (!opts.readonly) return openWritable(file, migrations, opts);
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

export interface WritableOptions {
  readonly backup?: boolean;
  /**
   * Migrations (by the version they reach) that wipe these tables' content: the upgrade's row
   * count skips them, and every writable open finishes the cleanup a crash left pending.
   */
  readonly clears?: Readonly<Record<number, readonly string[]>>;
  readonly hooks?: OpenHooks;
  readonly notice?: (line: string) => void;
}

/** Tables whose rows an upgrade must not lose or change; one not made yet counts as empty. */
const COUNTED = ["conversations", "turns", "items", "usage", "approvals", "questions"] as const;

const countRows = (db: Database, skip: ReadonlySet<string>) => ({
  ...Object.fromEntries(
    COUNTED.filter((t) => !skip.has(t)).map((t) => [
      t,
      db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) === null
        ? 0
        : (db.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n,
    ]),
  ),
  cost: (db.query("SELECT COALESCE(SUM(cost_usd), 0) AS n FROM usage").get() as { n: number }).n,
  byProvider: db
    .query(
      "SELECT provider, COUNT(*) AS n, SUM(cost_usd) AS cost FROM usage GROUP BY provider ORDER BY provider",
    )
    .all(),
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

interface BrokenRef {
  readonly table: string;
  readonly rowid: number | null;
  readonly parent: string;
  readonly fkid: number;
}
const brokenRefs = (db: Database) => db.query("PRAGMA foreign_key_check").all() as BrokenRef[];
const refKey = (r: BrokenRef) => JSON.stringify([r.table, r.rowid, r.parent, r.fkid]);

async function openWritable(
  file: string,
  migrations: readonly string[],
  opts: WritableOptions,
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
  const clears = opts.clears ?? {};
  const crossed = Object.entries(clears)
    .filter(([v]) => from > 0 && Number(v) > from && Number(v) <= migrations.length)
    .flatMap(([, tables]) => tables);
  let backup: string | undefined;
  if (opts.backup === true && from > 0 && from < migrations.length)
    backup = await backupBeforeUpgrade(db, file, from);
  // Zeros over the cells the wipe frees, so the old text is not left in the file's free pages.
  if (crossed.length > 0) db.exec("PRAGMA secure_delete=ON");
  db.transaction(() => {
    const version = schemaVersion(db);
    const skip = new Set(crossed);
    const before = opts.backup === true && version > 0 ? countRows(db, skip) : undefined;
    // Only an upgrade of agent.db (backup) that runs a migration: wiki.db and a steady open keep
    // what they had, broken references included.
    const fkBefore =
      before === undefined || version >= migrations.length
        ? undefined
        : new Set(brokenRefs(db).map(refKey));
    // bun:sqlite refuses a script with no statement; a version bump alone is such a script.
    for (const sql of migrations.slice(version))
      if (sql.replace(/--.*$/gm, "").trim() !== "") db.exec(sql);
    // An upgrade only adds; counts that moved mean it did something else, so it is rolled back.
    if (before !== undefined && JSON.stringify(countRows(db, skip)) !== JSON.stringify(before))
      throw new TarsError("資料庫升級前後的筆數不同，升級已取消");
    // The rebuilt usage (version 12) must point only at turns that exist; elsewhere only a broken
    // reference the upgrade made counts, so one an old version left behind does not block it.
    if (
      fkBefore !== undefined &&
      brokenRefs(db).some((r) => r.table === "usage" || !fkBefore.has(refKey(r)))
    )
      throw new TarsError("資料庫升級後有失效的參照，升級已取消");
    db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)", [
      String(migrations.length),
    ]);
  }).immediate();
  opts.hooks?.afterMigrationCommit?.();
  if (opts.clears !== undefined) finishPendingVacuum(db, opts.hooks);
  if (crossed.length > 0 && backup !== undefined)
    opts.notice?.(`已升級對話資料庫：舊對話的內容已清除，花費紀錄保留。備份在 ${backup}`);
  return db;
}

/**
 * The wiped content is gone from the tables once the migration commits, but its bytes stay in the
 * WAL and in pages VACUUM has not rebuilt. meta.vacuum_pending is committed with the wipe, so a
 * crash at any point here leaves it, and the next writable open redoes every step: none of them
 * changes content. Until it is gone the connection is not handed out.
 */
function finishPendingVacuum(db: Database, hooks: OpenHooks | undefined): void {
  if (db.query("SELECT 1 FROM meta WHERE key = 'vacuum_pending'").get() === null) return;
  const step = (name: VacuumStep, run: () => void) => {
    hooks?.beforeVacuumStep?.(name);
    run();
  };
  // A reader holding an older snapshot makes the checkpoint report busy instead of throwing.
  const checkpoint = () => {
    const r = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number; log: number };
    if (r.busy !== 0 || r.log !== 0)
      throw new Error(`checkpoint 沒有完成（busy ${r.busy}，log ${r.log}）`);
  };
  try {
    db.exec("PRAGMA secure_delete=ON");
    step("checkpoint1", checkpoint);
    step("vacuum", () => db.exec("VACUUM"));
    step("checkpoint2", checkpoint);
    step("clear", () =>
      db.transaction(() => db.run("DELETE FROM meta WHERE key = 'vacuum_pending'"))(),
    );
  } catch (err) {
    db.close();
    throw new TarsError(
      `升級後清除舊內容的殘留失敗（${(err as Error).message}），資料庫沒有開啟。關掉其他正在使用 agent.db 的 tars 行程後再執行一次`,
    );
  }
}

export function schemaVersion(db: Database): number {
  const meta = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  if (meta === null) return 0;
  const row = db.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
    value: string;
  } | null;
  return row === null ? 0 : Number(row.value);
}
