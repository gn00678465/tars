import { Database } from "bun:sqlite";
import { constants as C, fstatSync, readdirSync, type BigIntStats } from "node:fs";
import {
  lstat,
  open,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { join, sep } from "node:path";
import { TarsError } from "../../core/exit.ts";

/** A file as the filesystem knows it, whatever name reaches it. */
type FileId = string;

const fileId = (s: BigIntStats): FileId => `${s.dev}:${s.ino}`;

export interface Dir {
  readonly handle: FileHandle;
  readonly shown: string;
  /** The path its entries are opened under. */
  readonly at: string;
  readonly id: FileId;
}

export type Opened =
  | ({ readonly kind: "file" } & Omit<Dir, "at">)
  | ({ readonly kind: "dir" } & Dir)
  | { readonly kind: "missing" }
  | { readonly kind: "refused"; readonly warning: string };

export type Warn = (line: string) => void;

interface Platform {
  /** Added to O_RDONLY for every open below a root. */
  readonly flags: number;
  readonly at: (handle: FileHandle, path: string) => string;
  /** Where the directory is now, for SQLite, which opens by path. */
  readonly where: (dir: Dir) => Promise<string>;
  /** Lists this process's descriptors; Windows has no such list. */
  readonly fds: string | undefined;
}

// <sys/fcntl.h>: refuses a symlink in any component of the path (macOS 11+). Given together
// with O_NOFOLLOW, open fails with EINVAL.
const O_NOFOLLOW_ANY = 0x20000000;

/**
 * Node has no openat. Linux names a held directory /proc/self/fd/<fd>, so a name higher up swapped
 * for a symlink changes nothing. macOS and Windows have no such name: there a directory is named by
 * its real path, and openIn checks afterwards that the path still reaches the directory it holds.
 */
const PLATFORMS: Partial<Record<NodeJS.Platform, Platform>> = {
  linux: {
    // O_NONBLOCK: opening a FIFO swapped in after the lstat would otherwise wait for a writer.
    flags: C.O_NOFOLLOW | C.O_NONBLOCK,
    at: (handle) => `/proc/self/fd/${handle.fd}`,
    where: (dir) => readlink(dir.at),
    fds: "/proc/self/fd",
  },
  darwin: {
    flags: C.O_NONBLOCK | O_NOFOLLOW_ANY,
    at: (_, path) => path,
    where: async (dir) => dir.at,
    fds: "/dev/fd",
  },
  // No O_NOFOLLOW: open follows a symlink or junction, which the lstat before and the identity
  // check after catch.
  win32: { flags: 0, at: (_, path) => path, where: async (dir) => dir.at, fds: undefined },
};

function platform(): Platform {
  const p = PLATFORMS[process.platform];
  if (p === undefined)
    throw new TarsError(`tars export 只支援 Linux、macOS 與 Windows，這台是 ${process.platform}`);
  return p;
}

const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;

/** The root itself may be a symlink, as a dotfiles setup makes it; only what lies below must not. */
export async function openRoot(path: string): Promise<Dir | undefined> {
  const p = platform();
  let handle: FileHandle;
  try {
    handle = await open(path, C.O_RDONLY | (C.O_DIRECTORY ?? 0));
  } catch (err) {
    if (errno(err) === "ENOENT") return undefined;
    throw err;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isDirectory()) throw new TarsError(`${path} 不是目錄，沒有匯出`);
    // O_NOFOLLOW_ANY needs a path with no symlink in it, /tmp and /var on macOS included.
    const at = p.at(handle, await realpath(path));
    // Where /proc is missing every openIn below would find nothing, and the export would be empty.
    if ((await stat(at, { bigint: true }).then(fileId, () => undefined)) !== fileId(info))
      throw new TarsError(`${at} 開不到 ${path}，沒有匯出`);
    return { handle, shown: path, at, id: fileId(info) };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

const refused = (warning: string): Opened => ({ kind: "refused", warning });

/**
 * The one gate every source file goes through. The lstat refuses a symlink or junction; the
 * identity checks after the open refuse one swapped in between, and a parent directory whose path
 * now reaches somewhere else.
 */
export async function openIn(parent: Dir, name: string): Promise<Opened> {
  const p = platform();
  const shown = join(parent.shown, name);
  if (name === "" || name === "." || name === ".." || /[/\\]/.test(name))
    return refused(`${shown} 不是單一個名稱，沒有匯出`);
  const path = join(parent.at, name);
  let seen: BigIntStats;
  try {
    seen = await lstat(path, { bigint: true });
  } catch (err) {
    if (errno(err) === "ENOENT") return { kind: "missing" };
    throw err;
  }
  if (seen.isSymbolicLink()) return refused(`${shown} 是 symlink，沒有匯出`);
  if (!seen.isFile() && !seen.isDirectory()) return refused(`${shown} 不是一般檔案，沒有匯出`);
  let handle: FileHandle;
  try {
    handle = await open(path, C.O_RDONLY | p.flags);
  } catch (err) {
    if (errno(err) === "ENOENT") return { kind: "missing" };
    if (errno(err) === "ELOOP") return refused(`${shown} 在開啟時被換掉，沒有匯出`);
    if (errno(err) === "ENXIO") return refused(`${shown} 不是一般檔案，沒有匯出`);
    throw err;
  }
  const info = await handle.stat({ bigint: true });
  const id = fileId(info);
  if (id !== fileId(seen) || fileId(await stat(parent.at, { bigint: true })) !== parent.id) {
    await handle.close();
    return refused(`${shown} 在開啟時被換掉，沒有匯出`);
  }
  return info.isFile()
    ? { kind: "file", handle, shown, id }
    : { kind: "dir", handle, shown, at: p.at(handle, path), id };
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
  const entries = (await readdir(dir.at, { encoding: "buffer" })).map((bytes) => ({
    bytes,
    name: bytes.toString(),
  }));
  for (const { bytes, name } of entries.toSorted((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    const kind = skipKind(name);
    const shown = join(dir.shown, name);
    const isDir = () =>
      lstat(Buffer.concat([Buffer.from(`${dir.at}${sep}`), bytes])).then(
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
 * SQLite opens the file and its -wal, -shm and -journal by path, past the gate, so every file it
 * opened is checked afterwards against what the gate finds there now: a symlink swapped in after
 * the gate shows up as a file the gate does not reach.
 */
export async function snapshotDb(root: Dir, rel: string, to: string, warn: Warn): Promise<boolean> {
  const slash = rel.lastIndexOf("/");
  const name = rel.slice(slash + 1);
  const dir = await openDirAt(root, rel.slice(0, slash), warn);
  if (dir === undefined) return false;
  try {
    const gated = await gateAll(dir, name, warn);
    if (gated === undefined) return false;
    const p = platform();
    const before = p.fds === undefined ? undefined : { fds: p.fds, files: held(p.fds) };
    const db = new Database(join(await p.where(dir), name), { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      // SQLite's temp files would land outside the directory and fail the check below.
      db.exec("PRAGMA temp_store=MEMORY");
      // VACUUM INTO reads one committed snapshot, WAL included, so tars serve may keep writing.
      db.run("VACUUM INTO ?", [to]);
      // Windows lists no descriptors, so what the gate found before stands in for what SQLite opened.
      const opened =
        before === undefined
          ? [...gated.values()]
          : [...held(before.fds)]
              .filter(([fd, id]) => before.files.get(fd) !== id)
              .map(([, id]) => id);
      const now = await gateAll(dir, name, () => undefined);
      const ours = await Promise.all(
        [to, `${to}-journal`].map((f) => stat(f, { bigint: true }).then(fileId, () => undefined)),
      );
      const allowed = new Set([...(now?.values() ?? []), ...ours]);
      const main = now?.get(name);
      if (main === undefined || !opened.includes(main) || opened.some((id) => !allowed.has(id))) {
        warn(`${join(dir.shown, name)} 在開啟時被換掉，沒有匯出`);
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

/** Each file's identity through the gate; undefined when the database is missing or refused. */
async function gateAll(
  dir: Dir,
  name: string,
  warn: Warn,
): Promise<Map<string, FileId> | undefined> {
  const ids = new Map<string, FileId>();
  for (const file of [name, ...SQLITE_COMPANIONS.map((s) => `${name}${s}`)]) {
    const o = await openIn(dir, file);
    if (o.kind === "missing") {
      if (file === name) return undefined;
      continue;
    }
    if (o.kind === "refused") {
      warn(o.warning);
      if (file !== name) warn(`${join(dir.shown, name)} 因此沒有匯出`);
      return undefined;
    }
    await o.handle.close();
    if (o.kind === "dir") {
      warn(`${o.shown} 是目錄，${join(dir.shown, name)} 沒有匯出`);
      return undefined;
    }
    ids.set(file, o.id);
  }
  return ids;
}

/** The regular files this process holds open, by descriptor. */
function held(fds: string): Map<string, FileId> {
  const files = new Map<string, FileId>();
  for (const fd of readdirSync(fds))
    try {
      const s = fstatSync(Number(fd), { bigint: true });
      if (s.isFile()) files.set(fd, fileId(s));
    } catch {
      // readdirSync lists its own descriptor, already closed by the fstat
    }
  return files;
}
