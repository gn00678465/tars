import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { TarsError } from "../../core/exit.ts";
import type { TarsPaths } from "../../core/paths.ts";
import { PROVIDERS } from "../../core/secrets.ts";
import { parseConfig } from "../agent/config.ts";
import {
  acquireLock,
  acquireLockAt,
  MIGRATIONS,
  schemaVersion,
  type LockHandle,
} from "../agent/db.ts";
import { PI_SCHEMA_VERSION } from "../agent/pi-version.ts";
import { all as allServers, unlinkRow } from "../mcp/store.ts";
import { checkApproval, loadScript, scriptsLayout } from "../script/library.ts";
import { obtainCommand, SECRET_TYPES } from "../script/secret.ts";
import { NEWER_WIKI_DB, WIKI_MIGRATIONS, wikiLockSpec } from "../wiki/db.ts";
import {
  AGENT_DB,
  CONFIG_TOML,
  SCRIPT_FILE,
  SCRIPT_NOTES,
  SECRET_TYPE_FILE,
  unpackArchive,
  WIKI_DB,
  type Manifest,
} from "./archive.ts";

export interface ImportResult {
  readonly manifest: Manifest;
  readonly archivePaths: readonly string[];
  readonly scripts: number;
  /** Scripts whose approval no longer matches: they will not run until approved again. */
  readonly unapproved: readonly { readonly name: string; readonly reason: string }[];
  /** Commands for what the export left behind on the old machine (invariant 10). */
  readonly todo: readonly string[];
}

export async function importFrom(paths: TarsPaths, file: string, now: Date): Promise<ImportResult> {
  const gz = await readFile(file).catch((err: NodeJS.ErrnoException) => {
    throw new TarsError(`讀不到 ${file}（${err.code ?? err.message}）`);
  });
  const { manifest, files } = unpackArchive(gz);
  const versions = scriptVersions(files);
  checkSchemas(files, manifest);

  // Created 0700 before the locks put their files in it (invariant 11).
  await mkdir(paths.agent, { recursive: true, mode: 0o700 });
  const locks: LockHandle[] = [];
  try {
    locks.push(await refusing(acquireLock(paths, now, "import")));
    locks.push(await refusing(acquireLockAt({ ...wikiLockSpec(paths), command: "import" }, now)));
    const taken = await conflicts(paths, files);
    if (taken.length > 0)
      throw new TarsError(
        `這台電腦已經有下列資料，沒有匯入，也沒有覆蓋：\n${taken.map((p) => `  ${p}`).join("\n")}`,
      );
    const placed = await place(paths, files, versions, now);
    return {
      manifest,
      archivePaths: [...files.keys()].toSorted(),
      scripts: versions.size,
      unapproved: placed.unapproved,
      todo: todo(files, placed.servers),
    };
  } finally {
    for (const l of locks.toReversed()) l.release();
  }
}

const refusing = (lock: Promise<LockHandle>) =>
  lock.catch((err: unknown) => {
    if (err instanceof TarsError) throw new TarsError(`${err.message}，沒有匯入`);
    throw err;
  });

const onDisk = (paths: TarsPaths, archivePath: string) => {
  const [root, ...rest] = archivePath.split("/");
  return join(root === "config" ? paths.config : paths.data, ...rest);
};

/** Each script's one version; a NOTES.md or a version without its script is refused. */
function scriptVersions(files: ReadonlyMap<string, Uint8Array>): Map<string, string> {
  const versions = new Map<string, string>();
  for (const path of files.keys()) {
    const [, name = "", version = ""] = SCRIPT_FILE.exec(path) ?? [];
    if (name === "") continue;
    if ((versions.get(name) ?? version) !== version)
      throw new TarsError(`匯出檔裡腳本 ${name} 有不只一個版本，沒有匯入`);
    versions.set(name, version);
  }
  for (const [name, version] of versions)
    if (!files.has(`data/scripts/library/${name}/versions/${version}/script.py`))
      throw new TarsError(`匯出檔裡腳本 ${name} 沒有 script.py，沒有匯入`);
  for (const path of files.keys()) {
    const name = SCRIPT_NOTES.exec(path)?.[1];
    if (name !== undefined && !versions.has(name))
      throw new TarsError(`匯出檔裡有 ${name} 的 NOTES.md，卻沒有這支腳本，沒有匯入`);
  }
  return versions;
}

const hasTable = (db: Database, name: string) =>
  db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;

/** Invariant 7: a newer schema is refused; an older one is left to the usual migration. */
function checkSchemas(files: ReadonlyMap<string, Uint8Array>, manifest: Manifest): void {
  const check = (path: string, recorded: number | null, latest: number, newer: string) => {
    const bytes = files.get(path);
    if (bytes === undefined) return;
    const db = Database.deserialize(bytes, true);
    try {
      const v = schemaVersion(db);
      if (v !== recorded)
        throw new TarsError(`${path} 的 schema 版本是 ${v}，和 manifest 記的不同，沒有匯入`);
      if (v > latest) throw new TarsError(`${newer}，沒有匯入`);
      if (path !== AGENT_DB || !hasTable(db, "pi_durable_schema")) return;
      const pi = (
        db.query("SELECT MAX(version) AS v FROM pi_durable_schema").get() as {
          v: number | null;
        }
      ).v;
      if ((pi ?? 0) > PI_SCHEMA_VERSION)
        throw new TarsError("匯出檔的 Pi 資料表由較新的 tars 建立，請先更新 tars，沒有匯入");
    } finally {
      db.close();
    }
  };
  check(
    AGENT_DB,
    manifest.agentSchemaVersion,
    MIGRATIONS.length,
    `匯出檔的對話資料庫由較新的 tars 建立（這個 tars 是版本 ${MIGRATIONS.length}），請先更新 tars`,
  );
  check(WIKI_DB, manifest.wikiSchemaVersion, WIKI_MIGRATIONS.length, NEWER_WIKI_DB);
}

/**
 * Every place import would write that already holds something (invariant 6): the file itself, a
 * script's whole directory, a database's journal files, and any parent that is not a directory.
 */
async function conflicts(paths: TarsPaths, files: ReadonlyMap<string, Uint8Array>) {
  const targets = new Set<string>();
  for (const path of files.keys()) {
    const script = (SCRIPT_FILE.exec(path) ?? SCRIPT_NOTES.exec(path))?.[1];
    const target =
      script === undefined ? onDisk(paths, path) : join(paths.scripts, "library", script);
    targets.add(target);
    if (path === AGENT_DB || path === WIKI_DB)
      for (const s of ["-wal", "-shm", "-journal"]) targets.add(`${target}${s}`);
  }
  const taken = new Set<string>();
  const exists = async (p: string) => (await lstat(p).catch(() => undefined)) !== undefined;
  for (const t of targets) {
    if (await exists(t)) taken.add(t);
    const root = t.startsWith(`${paths.config}/`) ? paths.config : paths.data;
    for (let dir = dirname(t); dir.length > root.length; dir = dirname(dir)) {
      const info = await lstat(dir).catch(() => undefined);
      if (info !== undefined && !info.isDirectory()) taken.add(dir);
    }
  }
  return [...taken].toSorted();
}

interface Staging {
  readonly root: string;
  readonly dir: string;
}

/**
 * Everything is written under a staging directory in each root first; only a complete staging is
 * moved in, without replacing anything, and a failure while moving takes back what moved.
 */
async function place(
  paths: TarsPaths,
  files: ReadonlyMap<string, Uint8Array>,
  versions: ReadonlyMap<string, string>,
  now: Date,
): Promise<{ unapproved: ImportResult["unapproved"]; servers: string[] }> {
  const stagings: Staging[] = [];
  const moved: string[] = [];
  try {
    for (const [root, prefix] of [
      [paths.data, "data/"],
      [paths.config, "config/"],
    ] as const) {
      const mine = [...files].filter(([p]) => p.startsWith(prefix));
      if (mine.length === 0) continue;
      await mkdir(root, { recursive: true, mode: 0o700 });
      const dir = join(root, `.tars-import-${randomUUID()}`);
      await mkdir(dir, { mode: 0o700 });
      stagings.push({ root, dir });
      for (const [p, bytes] of mine) {
        const to = join(dir, p.slice(prefix.length));
        await mkdir(dirname(to), { recursive: true, mode: 0o700 });
        // wx: two names one filesystem folds together (macOS ignores case) fail here.
        await writeFile(to, bytes, { mode: 0o600, flag: "wx" }).catch(
          (err: NodeJS.ErrnoException) => {
            if (err.code !== "EEXIST") throw err;
            throw new TarsError(`${p} 和匯出檔裡另一個檔名在這台電腦上是同一個檔，沒有匯入`);
          },
        );
      }
    }
    const data = stagings.find((s) => s.root === paths.data)?.dir;
    const servers =
      data !== undefined && files.has(AGENT_DB)
        ? signOutMcp(join(data, "agent", "agent.db"), now)
        : [];
    if (data !== undefined) await chmodIfThere(join(data, "agent", "agent.db"));
    const unapproved = data === undefined ? [] : await linkCurrent(data, paths.data, versions);
    for (const s of stagings) await moveIn(s.dir, s.root, moved);
    return { unapproved, servers };
  } catch (err) {
    for (const path of moved.toReversed()) await rm(path, { recursive: true, force: true });
    if (err instanceof TarsError) throw err;
    throw new TarsError(`匯入失敗，已還原，這台電腦的資料沒有改變：${(err as Error).message}`);
  } finally {
    for (const s of stagings) await rm(s.dir, { recursive: true, force: true });
  }
}

const chmodIfThere = (path: string) =>
  chmod(path, 0o600).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });

/**
 * Invariant 9: each MCP server's token stays in the old machine's keyring, so each is signed out
 * as `tars mcp unlink` does; its per-tool settings stay. Returns the servers' names.
 */
function signOutMcp(file: string, now: Date): string[] {
  const db = new Database(file);
  try {
    if (!hasTable(db, "mcp_servers")) return [];
    const servers = allServers(db);
    for (const s of servers) unlinkRow(db, s.id, now.getTime());
    return servers.map((s) => s.name);
  } finally {
    db.close();
  }
}

/** Invariant 8: `current` made again in the staging copy, then checked as tars script run would. */
async function linkCurrent(
  staging: string,
  dataDir: string,
  versions: ReadonlyMap<string, string>,
): Promise<{ name: string; reason: string }[]> {
  const layout = scriptsLayout(join(staging, "scripts"));
  const unapproved: { name: string; reason: string }[] = [];
  for (const [name, version] of versions) {
    await symlink(join("versions", version), join(layout.library, name, "current"));
    let reason: string | undefined;
    try {
      const script = await loadScript(layout, name);
      const approval = await checkApproval(script.versionDir, script.source);
      if (typeof approval === "string") reason = approval;
    } catch (err) {
      if (!(err instanceof TarsError)) throw err;
      reason = err.message;
    }
    if (reason !== undefined)
      unapproved.push({ name, reason: reason.replaceAll(staging, dataDir) });
  }
  return unapproved;
}

/** A file is linked, not renamed, so one that appeared since the conflict check is never replaced. */
async function moveIn(from: string, to: string, moved: string[]): Promise<void> {
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    const there = await lstat(dst).catch(() => undefined);
    if (there === undefined) {
      if (entry.isDirectory()) await rename(src, dst);
      else await link(src, dst);
      moved.push(dst);
    } else if (entry.isDirectory() && there.isDirectory()) await moveIn(src, dst, moved);
    else throw new TarsError(`${dst} 已經存在，沒有匯入`);
  }
}

const text = (bytes: Uint8Array | undefined) =>
  bytes === undefined ? undefined : new TextDecoder().decode(bytes);

/** Invariant 10: the keys and sign-ins that stayed in the old machine's keyring. */
function todo(files: ReadonlyMap<string, Uint8Array>, servers: readonly string[]): string[] {
  const lines: string[] = [];
  const toml = text(files.get(CONFIG_TOML));
  let link = false;
  if (toml !== undefined)
    try {
      const { config } = parseConfig(Bun.TOML.parse(toml));
      for (const p of PROVIDERS)
        if (config.providers[p]?.enabled === true) lines.push(`tars llm key set ${p}`);
      link = config.link !== undefined;
    } catch (err) {
      lines.push(`config.toml 讀不了（${(err as Error).message}），自行確認要設哪些 tars llm key`);
    }
  for (const [path, bytes] of files) {
    const kind = SECRET_TYPE_FILE.exec(path)?.[1];
    if (kind === undefined) continue;
    let type: unknown;
    try {
      type = (JSON.parse(text(bytes) ?? "") as { type?: unknown } | null)?.type;
    } catch {
      type = undefined;
    }
    lines.push(
      obtainCommand(
        kind,
        SECRET_TYPES.find((t) => t === type),
      ),
    );
  }
  for (const name of servers)
    lines.push(
      `tars mcp sign-in ${name}（原本用 --client-id 加入的，client 也留在舊電腦的 keyring：先 tars mcp remove ${name}，再重新 add）`,
    );
  if (link) lines.push("tars link setup --cert <憑證檔> --key <私鑰檔>");
  return lines;
}
