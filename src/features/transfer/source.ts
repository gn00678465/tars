import { Database } from "bun:sqlite";
import { constants as C, readdirSync, readlinkSync } from "node:fs";
import { open, readdir, readlink, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { TarsError } from "../../core/exit.ts";

/** A directory held open by descriptor; `shown` names it in warnings. */
export interface Dir {
  readonly handle: FileHandle;
  readonly shown: string;
}

export type Opened =
  | { readonly kind: "file" | "dir"; readonly handle: FileHandle; readonly shown: string }
  | { readonly kind: "missing" }
  | { readonly kind: "refused"; readonly warning: string };

export type Warn = (line: string) => void;

const proc = (dir: Dir) => `/proc/self/fd/${dir.handle.fd}`;

const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;

/**
 * The data or config dir itself. It may be a symlink: invariant 1 covers what lies below it.
 * Undefined when it does not exist.
 */
export async function openRoot(path: string): Promise<Dir | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(path, C.O_RDONLY | C.O_DIRECTORY);
  } catch (err) {
    if (errno(err) === "ENOENT") return undefined;
    throw err;
  }
  const dir = { handle, shown: path };
  // Without /proc every openIn below would look like a missing file and the export would be empty.
  if ((await readlink(proc(dir)).catch(() => undefined)) === undefined) {
    await handle.close();
    throw new TarsError("tars export 需要 /proc/self/fd（Linux），這台電腦沒有，沒有匯出");
  }
  return dir;
}

/**
 * Invariant 1's one gate: every source export reads is opened here, one name at a time inside a
 * directory already held. /proc/self/fd/<fd> is the directory the descriptor holds, so a name
 * higher up swapped for a symlink changes nothing, and O_NOFOLLOW refuses `name` itself when it
 * is one. The type comes from the open descriptor, so what is checked is what gets read.
 */
export async function openIn(parent: Dir, name: string): Promise<Opened> {
  const shown = join(parent.shown, name);
  if (name === "" || name === "." || name === ".." || name.includes("/"))
    return { kind: "refused", warning: `${shown} 不是單一個名稱，沒有匯出` };
  let handle: FileHandle;
  try {
    // O_NONBLOCK: opening a FIFO for reading would otherwise wait for a writer.
    handle = await open(`${proc(parent)}/${name}`, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  } catch (err) {
    if (errno(err) === "ENOENT") return { kind: "missing" };
    if (errno(err) === "ELOOP")
      return { kind: "refused", warning: `${shown} 是 symlink，沒有匯出` };
    if (errno(err) === "ENXIO")
      return { kind: "refused", warning: `${shown} 不是一般檔案，沒有匯出` };
    throw err;
  }
  const info = await handle.stat();
  if (info.isFile()) return { kind: "file", handle, shown };
  if (info.isDirectory()) return { kind: "dir", handle, shown };
  await handle.close();
  return { kind: "refused", warning: `${shown} 不是一般檔案，沒有匯出` };
}

/** `rel` below `root`, each name through openIn; the directories passed on the way are closed. */
export async function openPath(root: Dir, rel: string): Promise<Opened> {
  let at: Dir = root;
  let opened: Opened = { kind: "dir", ...root };
  try {
    for (const [i, name] of rel.split("/").entries()) {
      opened = await openIn(at, name);
      if (at !== root) await at.handle.close();
      if (opened.kind !== "dir") {
        const last = i === rel.split("/").length - 1;
        if (opened.kind === "file" && !last) {
          await opened.handle.close();
          return { kind: "refused", warning: `${opened.shown} 不是目錄，沒有匯出` };
        }
        return opened;
      }
      at = opened;
    }
    return opened;
  } catch (err) {
    if (at !== root) await at.handle.close();
    throw err;
  }
}

/** A directory below root; undefined when missing or refused (with a warning). */
export async function openDirAt(root: Dir, rel: string, warn: Warn): Promise<Dir | undefined> {
  const o = await openPath(root, rel);
  if (o.kind === "dir") return o;
  if (o.kind === "file") {
    await o.handle.close();
    warn(`${o.shown} 不是目錄，沒有匯出`);
  } else if (o.kind === "refused") warn(o.warning);
  return undefined;
}

async function readOpened(o: Opened, warn: Warn): Promise<Uint8Array | undefined> {
  if (o.kind === "missing") return undefined;
  if (o.kind === "refused") {
    warn(o.warning);
    return undefined;
  }
  try {
    if (o.kind === "dir") {
      warn(`${o.shown} 是目錄，不是檔案，沒有匯出`);
      return undefined;
    }
    return await o.handle.readFile();
  } finally {
    await o.handle.close();
  }
}

/** The regular file `rel` below root; undefined when missing or refused (with a warning). */
export const readAt = async (root: Dir, rel: string, warn: Warn) =>
  readOpened(await openPath(root, rel), warn);

export const readIn = async (dir: Dir, name: string, warn: Warn) =>
  readOpened(await openIn(dir, name), warn);

/** Invariant 2: hidden files and editor or upgrade backups never leave. */
export function skipKind(name: string): "隱藏" | "備份" | undefined {
  if (name.startsWith(".")) return "隱藏";
  if (name.includes(".bak") || /(~|\.orig|\.swp)$/.test(name)) return "備份";
  return undefined;
}

/**
 * The names in a directory held open, sorted, with hidden and backup entries left out and each
 * named once in a warning (a directory's contents are not listed again).
 */
export async function namesIn(dir: Dir, warn: Warn): Promise<string[]> {
  const names: string[] = [];
  const entries = await readdir(proc(dir), { withFileTypes: true });
  for (const e of entries.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const kind = skipKind(e.name);
    const shown = join(dir.shown, e.name);
    if (kind === undefined) names.push(e.name);
    else if (e.isDirectory()) warn(`${shown} 是${kind}目錄，裡面的檔案都沒有匯出`);
    else warn(`${shown} 是${kind}檔，沒有匯出`);
  }
  return names;
}

/** Every regular file below the directory, by its path relative to it. */
export async function readTree(dir: Dir, warn: Warn): Promise<Map<string, Uint8Array>> {
  const found = new Map<string, Uint8Array>();
  const walk = async (at: Dir, prefix: string): Promise<void> => {
    for (const name of await namesIn(at, warn)) {
      const o = await openIn(at, name);
      if (o.kind === "dir")
        try {
          await walk(o, `${prefix}${name}/`);
        } finally {
          await o.handle.close();
        }
      else {
        const data = await readOpened(o, warn);
        if (data !== undefined) found.set(`${prefix}${name}`, data);
      }
    }
  };
  await walk(dir, "");
  return found;
}

const SQLITE_COMPANIONS = ["-wal", "-shm", "-journal"];

/**
 * A consistent copy of the SQLite file `rel` below root, written to `to`; false when there is none
 * or it was refused (with a warning). The file and its -wal, -shm and -journal pass the gate first.
 * SQLite then opens them by path, so every file it opened is checked afterwards by descriptor: a
 * symlink swapped in between shows up as a file outside the directory the gate held.
 */
export async function snapshotDb(root: Dir, rel: string, to: string, warn: Warn): Promise<boolean> {
  const slash = rel.lastIndexOf("/");
  const name = rel.slice(slash + 1);
  const dir = await openDirAt(root, rel.slice(0, slash), warn);
  if (dir === undefined) return false;
  try {
    for (const file of [name, ...SQLITE_COMPANIONS.map((s) => `${name}${s}`)]) {
      const o = await openIn(dir, file);
      if (o.kind === "missing") {
        if (file === name) return false;
        continue;
      }
      if (o.kind === "refused") {
        warn(o.warning);
        if (file !== name) warn(`${join(dir.shown, name)} 因此沒有匯出`);
        return false;
      }
      await o.handle.close();
      if (o.kind === "dir") {
        warn(`${o.shown} 是目錄，${join(dir.shown, name)} 沒有匯出`);
        return false;
      }
    }
    const real = await readlink(proc(dir));
    const allowed = new Set([
      ...[name, ...SQLITE_COMPANIONS.map((s) => `${name}${s}`)].map((f) => join(real, f)),
      to,
      `${to}-journal`,
    ]);
    const before = new Set(openFds().keys());
    const db = new Database(join(real, name), { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      // Temp files would show up below as files outside the directory.
      db.exec("PRAGMA temp_store=MEMORY");
      // VACUUM INTO reads one committed snapshot, WAL included, so tars serve may keep writing.
      db.run("VACUUM INTO ?", [to]);
      const opened = [...openFds()].filter(([fd]) => !before.has(fd)).map(([, target]) => target);
      const stray = opened.filter((t) => t.startsWith("/") && !allowed.has(t));
      if (stray.length > 0 || !opened.includes(join(real, name))) {
        warn(
          `${join(dir.shown, name)} 在開啟時被換掉${stray.length > 0 ? `（讀到 ${stray.join("、")}）` : ""}，沒有匯出`,
        );
        await rm(to, { force: true });
        return false;
      }
    } finally {
      db.close();
    }
    return true;
  } finally {
    await dir.handle.close();
  }
}

/** This process's descriptors and what each one names; one closed while listing is left out. */
function openFds(): Map<string, string> {
  const fds = new Map<string, string>();
  for (const fd of readdirSync("/proc/self/fd"))
    try {
      fds.set(fd, readlinkSync(`/proc/self/fd/${fd}`));
    } catch {
      // closed between the listing and the readlink
    }
  return fds;
}
