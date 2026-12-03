import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { stat, statfs } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { EXIT, TarsError } from "../../core/exit.ts";
import type { TarsPaths } from "../../core/paths.ts";
import { openWikiDb } from "../wiki/db.ts";
import { everSynced, unsyncedConversations } from "../wiki/sync.ts";
import { confirmArchive, withWriteDb } from "./archive-command.ts";
import type { ChatContext } from "./chat.ts";
import { loadConfig } from "./config.ts";
import { withReadDb } from "./cost-command.ts";
import { MIGRATIONS } from "./db.ts";
import { INSTALLED_PI_VERSION, PI_SCHEMA_VERSION, VERIFIED_PI_VERSION } from "./pi-version.ts";
import * as store from "./store.ts";

const DAY_MS = 86_400_000;
const MIB = 1024 * 1024;

export interface DeleteOptions {
  readonly yes?: boolean;
  readonly dryRun?: boolean;
  /** false is --no-vacuum; anything else rewrites the file after the deletion. */
  readonly vacuum?: boolean;
}

/** What --no-vacuum leaves: secure_delete zeroes only what this run frees. */
const LEFT_IN_FREE_SPACE =
  "沒有重寫檔案（--no-vacuum）：以前留下的舊副本仍可能在檔案的空閒空間裡，之後的寫入會逐漸覆寫；要立刻清除，請不加 --no-vacuum 再執行一次。";

/** Free bytes for this user on the filesystem holding `dir`; a test gives its own. */
export type DiskFree = (dir: string) => Promise<number>;

/** Rewrites the database; a test gives one that fails. */
export type Vacuum = (db: Database) => void;
const vacuumDb: Vacuum = (db) => db.exec("VACUUM");

const diskFree: DiskFree = async (dir) => {
  const s = await statfs(dir);
  return s.bavail * s.bsize;
};

const BLOCKED: Record<store.DeleteBlock, string> = {
  running: "有進行中的回合",
  approval: "有待核准項目",
  child: "有未封存的接續對話",
  wiki: "知識庫還沒同步完；先執行 tars wiki sync",
  wiki_unread: "wiki.db 比這個 tars 新，讀不到知識庫的同步進度；先更新 tars",
  fork: "有從它分叉出來、內容還在的對話；先刪或等那些對話到期",
  pi_live: "還有沒結束的工作；等它結束再刪",
};

/** What deletion cannot reach, said in the preview and again at the end. */
const COPIES_KEPT =
  "寫入時複製的檔案系統（btrfs、APFS）、快照與外部備份可能還留有舊資料，這個指令清不到。";

/** Tests only: the Pi release taken as installed, and hooks into the deletion's transaction. */
export interface DeleteTestDeps {
  readonly piVersion?: string;
  readonly hooks?: store.DeleteHooks;
}

const OFF = [
  "刪除封存對話沒有開啟，什麼都不刪。",
  "要開啟：在 config.toml 的 [chat] 加一行 delete_archived_after_days = <天數>，",
  "封存超過這麼多天的對話會刪掉內容（花費紀錄保留）。先用 --dry-run 預覽。",
];

export const bytesText = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < MIB
      ? `${(n / 1024).toFixed(1)} KB`
      : n < 1024 * MIB
        ? `${(n / MIB).toFixed(1)} MB`
        : `${(n / 1024 / MIB).toFixed(2)} GB`;

/**
 * Which archived conversations the knowledge base holds back: those sync has still to read.
 * Read-only on wiki.db. Without one, or one sync has never filled, there is no knowledge base to
 * wait for (one who never uses it could otherwise delete nothing); one a later tars made cannot
 * be read, so every conversation is held.
 */
function wikiHold(paths: TarsPaths, agent: Database) {
  return (ids: readonly string[]): ReadonlyMap<string, "wiki" | "wiki_unread"> => {
    const wiki = openWikiDb(paths, { readonly: true });
    if (wiki === undefined) return new Map();
    if (wiki === "newer") return new Map(ids.map((id) => [id, "wiki_unread"] as const));
    try {
      if (!everSynced(wiki)) return new Map();
      return new Map([...unsyncedConversations(wiki, agent, ids)].map((id) => [id, "wiki"]));
    } finally {
      wiki.close();
    }
  };
}

/** A wiki.db sync has never filled: it holds nothing back, and what goes now it will never read. */
function wikiNeverSynced(paths: TarsPaths): boolean {
  const wiki = openWikiDb(paths, { readonly: true });
  if (wiki === undefined || wiki === "newer") return false;
  try {
    return !everSynced(wiki);
  } finally {
    wiki.close();
  }
}

const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function previewLines(days: number, p: store.DeletePlan, neverSynced: boolean): string[] {
  const lines: string[] = [];
  if (p.take.length > 0) {
    const bytes = p.take.reduce((n, t) => n + t.bytes, 0);
    lines.push(
      `將刪除 ${p.take.length} 個對話的內容（封存早於 ${days} 天前），約 ${bytesText(bytes)}：`,
      ...p.take.map(
        (t) =>
          `  ${store.shortId(t.conv.id)}  ${t.conv.title}  封存於 ${dateOf(t.conv.archivedAt as number)}` +
          `  訊息 ${t.items}、工具呼叫 ${t.toolCalls}、核准 ${t.approvals}，約 ${bytesText(t.bytes)}`,
      ),
    );
  } else lines.push(`沒有可以刪除的對話（封存早於 ${days} 天前）`);
  if (p.skip.length > 0)
    lines.push(
      `略過 ${p.skip.length} 個：`,
      ...p.skip.map((s) => `  ${store.shortId(s.conv.id)}  ${s.conv.title}（${BLOCKED[s.why]}）`),
    );
  if (p.take.length > 0)
    lines.push(
      "刪除：訊息、工具的輸入、核准的指令與參數、標題。無法復原。",
      "保留：花費紀錄（tars cost 與花費上限不變）、回合、核准與工具呼叫的狀態、雜湊與時間。知識庫已經整理進去的內容不會刪。",
      ...(neverSynced ? ["知識庫從未同步過；這些對話日後同步時進不了知識庫。"] : []),
      COPIES_KEPT,
    );
  return lines;
}

/**
 * Moves the WAL into the file and empties it. With another connection reading, SQLite does not
 * throw: it reports busy and leaves the frames, so the old pages, deleted text and all, stay in
 * the file and the WAL. False then.
 */
function checkpoint(db: Database): boolean {
  const r = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
    busy: number;
    log: number;
    checkpointed: number;
  };
  return r.busy === 0 && r.log === r.checkpointed;
}

const readers = (deletedNow: boolean) =>
  (deletedNow
    ? "warning: 刪除已經提交，但另一個程式正在讀資料庫，被刪的內容還留在 WAL 與資料庫檔裡。"
    : "warning: 另一個程式正在讀資料庫，清理沒有完成：以前刪除的內容可能還留在 WAL 與資料庫檔裡。") +
  "結束其他 tars（tars wiki sync、tars cost、tars chat --list）後，再執行一次 tars chat --delete-archived：" +
  "沒有可刪的也會補做清理。";

/**
 * The upgrade backups beside agent.db (db.ts backupBeforeUpgrade): each a full copy from before an
 * upgrade, so they still hold what this command deletes. Deleting them is a separate choice, the
 * owner's: they are also the way back from a failed upgrade.
 */
function backupLines(paths: TarsPaths): string[] {
  const dir = dirname(paths.agentDb);
  const prefix = `${basename(paths.agentDb)}.bak-`;
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.startsWith(prefix))
        .sort()
    : [];
  if (files.length === 0) return [];
  return [
    `資料目錄裡有 ${files.length} 份升級備份，仍含已刪的內容；這個指令不會刪它們，確認不需要後請自行刪除：`,
    ...files.map((f) => {
      const st = statSync(join(dir, f));
      return `  ${join(dir, f)}  ${bytesText(st.size)}  ${dateOf(st.mtimeMs)}`;
    }),
  ];
}

/** Whether opening agent.db to write will upgrade it, and so first copy all of it to a backup. */
const willUpgrade = (paths: TarsPaths) =>
  withReadDb(paths, (db) => {
    if (db === undefined) return false;
    const row = db.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value: string;
    } | null;
    return Number(row?.value ?? 0) < MIGRATIONS.length;
  });

const UPGRADE_DRY =
  "實際執行時會先升級資料庫，升級前產生一份新的備份（agent.db.bak-v…），內容含全部對話，包括這次要刪的。";
const UPGRADED = "這次開啟時升級了資料庫，升級前產生了一份新的備份，內容含全部對話（見下方清單）。";

/** Where SQLite puts VACUUM's temporary copy (os_unix.c: the first of these that exists). */
const tempDir = (env: ChatContext["env"]) =>
  [env.SQLITE_TMPDIR, env.TMPDIR, "/var/tmp", "/usr/tmp", "/tmp"].find(
    (d): d is string => d !== undefined && d !== "" && existsSync(d),
  ) ?? ".";

interface Room {
  readonly size: number;
  readonly lines: readonly string[];
  /** Why there is not room, or undefined. */
  readonly short?: string;
}

/**
 * Whether VACUUM fits: it writes a copy of the database to the temp directory and the same again
 * to the WAL beside it, so each filesystem needs the database's size, twice when they are one,
 * plus a margin of a tenth (at least 16 MiB).
 */
async function room(ctx: ChatContext, paths: TarsPaths, free: DiskFree): Promise<Room> {
  const size = (await stat(paths.agentDb)).size;
  const margin = Math.max(16 * MIB, Math.ceil(size / 10));
  const db = dirname(paths.agentDb);
  const tmp = tempDir(ctx.env);
  const same = (await stat(db)).dev === (await stat(tmp)).dev;
  const needs = same
    ? [{ dir: db, need: 2 * size + margin }]
    : [
        { dir: db, need: size + margin },
        { dir: tmp, need: size + margin },
      ];
  const lines = [
    `資料庫目前 ${bytesText(size)}。刪除後會重寫整個檔（VACUUM），清掉空閒空間裡的舊副本；期間獨占資料庫，耗時和檔案大小成正比。`,
  ];
  let short: string | undefined;
  for (const { dir, need } of needs) {
    const have = await free(dir);
    lines.push(
      `  ${dir === db ? "資料庫所在" : "暫存目錄"}：需要 ${bytesText(need)}，可用 ${bytesText(have)}`,
    );
    if (have < need && short === undefined)
      short = `重寫資料庫（VACUUM）的空間不夠：${dir === db ? "資料庫所在的磁碟" : `暫存目錄 ${tmp}`} 需要 ${bytesText(need)}，只有 ${bytesText(have)}`;
  }
  return { size, lines, ...(short === undefined ? {} : { short }) };
}

/**
 * tars chat --delete-archived: the content of conversations archived longer than the config's
 * delete_archived_after_days goes; their spend stays. Off without that setting.
 */
export async function deleteCommand(
  o: DeleteOptions,
  ctx: ChatContext,
  paths: TarsPaths,
  free: DiskFree = diskFree,
  vacuum: Vacuum = vacuumDb,
  test: DeleteTestDeps = {},
): Promise<number> {
  const { config } = await loadConfig(paths);
  const days = config.chat.delete_archived_after_days;
  if (days === undefined) {
    OFF.forEach((l) => ctx.io.out(l));
    return EXIT.ok;
  }
  const cutoff = ctx.now().getTime() - days * DAY_MS;
  const check = {
    installed: test.piVersion ?? INSTALLED_PI_VERSION,
    verified: VERIFIED_PI_VERSION,
    schemaVersion: PI_SCHEMA_VERSION,
  };
  const plan = (db: Database) => (only?: ReadonlySet<string>) =>
    store.planDeletion(db, cutoff, wikiHold(paths, db), check, only);

  const upgrade = willUpgrade(paths);
  const neverSynced = wikiNeverSynced(paths);
  // A preview only reads: it works while tars serve runs.
  if (o.dryRun === true) {
    [
      ...withReadDb(paths, (db) =>
        previewLines(days, db === undefined ? { take: [], skip: [] } : plan(db)(), neverSynced),
      ),
      ...(upgrade ? [UPGRADE_DRY] : []),
      ...backupLines(paths),
    ].forEach((l) => ctx.io.out(l));
    if (o.vacuum !== false && existsSync(paths.agentDb)) {
      const r = await room(ctx, paths, free);
      r.lines.forEach((l) => ctx.io.out(l));
      if (r.short !== undefined) ctx.io.out(r.short);
    } else if (existsSync(paths.agentDb)) ctx.io.out(LEFT_IN_FREE_SPACE);
    return EXIT.ok;
  }

  // The lock comes before the question, so a refusal does not wait for a yes.
  return withWriteDb(ctx, paths, "--delete-archived", async (db) => {
    const p = plan(db)();
    const lines = [
      ...previewLines(days, p, neverSynced),
      ...(upgrade ? [UPGRADED] : []),
      ...backupLines(paths),
    ];
    let deletedNow = false;
    // Checked before anything is deleted, so a run that cannot vacuum deletes nothing either.
    const r = o.vacuum === false ? undefined : await room(ctx, paths, free);
    if (r?.short !== undefined) {
      lines.forEach((l) => ctx.io.out(l));
      r.lines.forEach((l) => ctx.io.out(l));
      throw new TarsError(
        `${r.short}。什麼都沒有刪；騰出空間再執行（加 --no-vacuum 可以不重寫，但舊內容會留在檔案的空閒空間）`,
      );
    }
    if (p.take.length > 0) {
      if (o.yes === true) lines.forEach((l) => ctx.io.out(l));
      else if (!(await confirmArchive(ctx, lines))) throw new TarsError("沒有確認，什麼都沒有刪");
      const confirmed = new Set(p.take.map((t) => t.conv.id));
      const done = store.deleteArchivedContent(
        db,
        plan(db),
        ctx.now().getTime(),
        days,
        confirmed,
        test.hooks,
      );
      deletedNow = done.take.length > 0;
      ctx.io.out(deletedNow ? `刪除了 ${done.take.length} 個對話的內容` : "這次沒有刪任何對話");
      const dropped = p.take.filter((t) => !done.take.some((d) => d.conv.id === t.conv.id));
      if (dropped.length > 0)
        [
          `確認之後有 ${dropped.length} 個變成不能刪（回合開始、待核准或有了接續對話），這次沒有刪：`,
          ...dropped.map((t) => `  ${store.shortId(t.conv.id)}  ${t.conv.title}`),
        ].forEach((l) => ctx.io.out(l));
      if (done.late.length > 0)
        [
          `確認之後有 ${done.late.length} 個變成可以刪，這次沒有刪（沒有確認過）；下次執行會列出：`,
          ...done.late.map((t) => `  ${store.shortId(t.conv.id)}  ${t.conv.title}`),
        ].forEach((l) => ctx.io.out(l));
    } else lines.forEach((l) => ctx.io.out(l));
    // The finish runs on every run, with or without anything to delete: a run after a busy one
    // completes what it left. So a run with nothing to delete still rewrites the whole file, and
    // asks nothing first. Before this runs on a schedule, decide how often and whether it must
    // ask: each run holds the database alone for a rewrite in proportion to its size.
    if (!checkpoint(db)) {
      ctx.io.err(readers(deletedNow));
      return EXIT.failure;
    }
    if (r === undefined) {
      ctx.io.out(LEFT_IN_FREE_SPACE);
      backupLines(paths).forEach((l) => ctx.io.out(l));
      if (deletedNow) ctx.io.out(COPIES_KEPT);
      return EXIT.ok;
    }
    ctx.io.out("VACUUM：重寫資料庫…");
    try {
      // VACUUM may renumber the rowids of a table without an INTEGER PRIMARY KEY; turns is one,
      // and the knowledge base's scan cursor is a turns rowid. Renumbering gives the same values
      // only while no turns row is ever deleted (none is): a feature that deletes turns breaks it.
      vacuum(db);
    } catch (err) {
      throw new TarsError(
        `VACUUM 失敗：${(err as Error).message}。` +
          (deletedNow ? "刪除已經提交，但" : "") +
          "檔案沒有重寫：以前刪除的內容仍可能留在檔案的空閒空間裡。" +
          "排除原因後（關掉其他讀資料庫的 tars、確認暫存目錄可寫）再執行一次 tars chat --delete-archived，沒有可刪的也會重寫",
      );
    }
    if (!checkpoint(db)) {
      ctx.io.err(readers(deletedNow));
      return EXIT.failure;
    }
    const after = (await stat(paths.agentDb)).size;
    ctx.io.out(`資料庫 ${bytesText(r.size)} → ${bytesText(after)}`);
    backupLines(paths).forEach((l) => ctx.io.out(l));
    if (deletedNow) ctx.io.out(COPIES_KEPT);
    return EXIT.ok;
  });
}
