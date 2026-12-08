import { Database } from "bun:sqlite";
import { constants as C, readdirSync, readlinkSync } from "node:fs";
import { lstat, open, readdir, readlink, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { TarsError } from "../../core/exit.ts";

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

/** The root itself may be a symlink, as a dotfiles setup makes it; only what lies below must not. */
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
 * Node has no openat: /proc/self/fd/<fd> is the directory the descriptor holds, so a name higher
 * up swapped for a symlink changes nothing, and O_NOFOLLOW refuses `name` itself when it is one.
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

export const readAt = async (root: Dir, rel: string, warn: Warn) =>
  readOpened(await openPath(root, rel), warn);

export const readIn = async (dir: Dir, name: string, warn: Warn) =>
  readOpened(await openIn(dir, name), warn);

function skipKind(name: string): "隱藏" | "備份" | undefined {
  if (name.startsWith(".")) return "隱藏";
  if (name.includes(".bak") || /(~|\.orig|\.swp)$/.test(name)) return "備份";
  return undefined;
}

const hasControlChar = (name: string) => [...name].some((c) => c < " " || c === "\x7f");

export const isImportableSegment = (name: string) =>
  name !== "" &&
  name !== ".." &&
  !name.includes("\\") &&
  !hasControlChar(name) &&
  skipKind(name) === undefined;

/**
 * Names are listed as bytes: a string listing turns bytes that are not UTF-8 into U+FFFD, and that
 * name opens nothing. Bun ignores withFileTypes for byte names, so a skipped entry is lstat-ed for
 * its warning.
 */
export async function exportableNames(dir: Dir, warn: Warn): Promise<string[]> {
  const names: string[] = [];
  const entries = (await readdir(proc(dir), { encoding: "buffer" })).map((bytes) => ({
    bytes,
    name: bytes.toString(),
  }));
  for (const { bytes, name } of entries.toSorted((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    const kind = skipKind(name);
    const shown = join(dir.shown, name);
    const isDir = () =>
      lstat(Buffer.concat([Buffer.from(`${proc(dir)}/`), bytes])).then(
        (s) => s.isDirectory(),
        () => false,
      );
    if (!Buffer.from(name).equals(bytes))
      warn(`${shown} 的名稱不是 UTF-8，${(await isDir()) ? "裡面的檔案都" : ""}沒有匯出`);
    else if (kind !== undefined)
      warn(
        (await isDir())
          ? `${shown} 是${kind}目錄，裡面的檔案都沒有匯出`
          : `${shown} 是${kind}檔，沒有匯出`,
      );
    else if (!isImportableSegment(name))
      warn(
        `${shown} 的名稱含反斜線或控制字元，匯入時不接受，${(await isDir()) ? "裡面的檔案都" : ""}沒有匯出`,
      );
    else names.push(name);
  }
  return names;
}

export async function readTree(dir: Dir, warn: Warn): Promise<Map<string, Uint8Array>> {
  const found = new Map<string, Uint8Array>();
  const walk = async (at: Dir, prefix: string): Promise<void> => {
    for (const name of await exportableNames(at, warn)) {
      const o = await openIn(at, name);
      if (o.kind === "dir")
        try {
          await walk(o, `${prefix}${name}/`);
        } finally {
          await o.handle.close();
        }
      else if (o.kind === "missing")
        warn(`${join(at.shown, name)} 列目錄時還在，開啟時已不存在，沒有匯出`);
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
 * SQLite opens the file and its -wal, -shm and -journal by path, past the descriptor gate, so every
 * file it opened is checked afterwards: a symlink swapped in after the gate shows up as a file
 * outside the directory the gate held.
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
      // SQLite's temp files would land outside the directory and fail the check below.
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

function openFds(): Map<string, string> {
  const fds = new Map<string, string>();
  for (const fd of readdirSync("/proc/self/fd"))
    try {
      fds.set(fd, readlinkSync(`/proc/self/fd/${fd}`));
    } catch {
      // readdirSync lists its own descriptor, already closed by the readlink
    }
  return fds;
}
