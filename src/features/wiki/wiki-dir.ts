import { randomUUID } from "node:crypto";
import { constants as C } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { TarsError } from "../../core/exit.ts";
import type { TarsPaths } from "../../core/paths.ts";
import { CATEGORIES } from "./page.ts";

/**
 * <data>/wiki or one of its category directories, held open by descriptor and reached without
 * following a symlink, so a name on the path swapped for a symlink after the open changes nothing.
 * `at` gives the path for a name inside it.
 */
export interface WikiDir {
  at(name: string): Promise<string>;
  close(): Promise<void>;
}

// <sys/fcntl.h>: refuses a symlink in any component of the path (macOS 11+).
const O_NOFOLLOW_ANY = 0x20000000;

interface Platform {
  /** Added to every open of a directory or a file in it. */
  readonly noFollow: number;
  wrap(h: FileHandle, path: string): WikiDir;
}

/**
 * Node has no openat. Linux names a held directory /proc/self/fd/<fd>, which the kernel resolves
 * to the directory the descriptor holds. macOS has no such name (/dev/fd/<fd>/<name> is ENOENT):
 * there every name is reached by its real path with O_NOFOLLOW_ANY, and before a path is handed
 * out the directory is opened again the same way and must be the one held, else the call throws.
 */
const PLATFORMS: Partial<Record<NodeJS.Platform, Platform>> = {
  linux: {
    noFollow: C.O_NOFOLLOW,
    wrap: (h) => ({
      at: async (name) => `/proc/self/fd/${h.fd}/${name}`,
      close: () => h.close(),
    }),
  },
  darwin: {
    noFollow: O_NOFOLLOW_ANY,
    wrap: (h, path) => ({
      at: async (name) => {
        await sameDir(h, path);
        return join(path, name);
      },
      close: () => h.close(),
    }),
  },
};

function platform(): Platform {
  const p = PLATFORMS[process.platform];
  if (p === undefined) throw new TarsError(`the wiki is not supported on ${process.platform}`);
  return p;
}

async function sameDir(held: FileHandle, path: string): Promise<void> {
  const again = await openDir(path);
  if (typeof again === "string") throw new Error(`${path} is no longer the wiki directory`);
  try {
    const [a, b] = await Promise.all([held.stat(), again.stat()]);
    if (a.dev !== b.dev || a.ino !== b.ino)
      throw new Error(`${path} is no longer the wiki directory`);
  } finally {
    await again.close();
  }
}

async function openDir(path: string): Promise<FileHandle | "missing" | "unsafe"> {
  try {
    return await open(path, C.O_RDONLY | C.O_DIRECTORY | platform().noFollow);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "missing";
    if (code === "ELOOP" || code === "ENOTDIR") return "unsafe";
    throw err;
  }
}

/** <data>/wiki, or `category` inside it; `create` makes a missing one first. */
export async function openWikiDir(
  paths: TarsPaths,
  category?: string,
  create = false,
): Promise<WikiDir | "missing" | "unsafe"> {
  if (create) await mkdir(paths.wiki, { recursive: true });
  // Only <data>/wiki and the category must not be symlinks, as on Linux, where open follows the
  // names above them; macOS's own /var and /tmp are symlinks, which O_NOFOLLOW_ANY would refuse.
  const parent = await realpath(dirname(paths.wiki)).catch(() => undefined);
  if (parent === undefined) return "missing";
  const wikiPath = join(parent, "wiki");
  const root = await openDir(wikiPath);
  if (typeof root === "string") return root;
  const p = platform();
  if (category === undefined) return p.wrap(root, wikiPath);
  try {
    const inRoot = await p.wrap(root, wikiPath).at(category);
    if (create)
      await mkdir(inRoot).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "EEXIST") throw err;
      });
    const dir = await openDir(inRoot);
    return typeof dir === "string" ? dir : p.wrap(dir, join(wikiPath, category));
  } finally {
    await root.close();
  }
}

/** Runs `use` with the directory open, or says why it could not be opened safely. */
export async function withWikiDir<T>(
  paths: TarsPaths,
  category: string | undefined,
  create: boolean,
  use: (dir: WikiDir) => Promise<T>,
): Promise<{ readonly value: T } | { readonly dir: "missing" | "unsafe" }> {
  const dir = await openWikiDir(paths, category, create);
  if (typeof dir === "string") return { dir };
  try {
    return { value: await use(dir) };
  } finally {
    await dir.close();
  }
}

export const listDir = async (dir: WikiDir) => readdir(await dir.at("."), { withFileTypes: true });

/** The file's text; undefined only when it does not exist. A symlink is an error (ELOOP). */
export async function readIn(dir: WikiDir, name: string): Promise<string | undefined> {
  let h: FileHandle;
  try {
    h = await open(await dir.at(name), C.O_RDONLY | platform().noFollow);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    return await h.readFile("utf8");
  } finally {
    await h.close();
  }
}

/** writeIn's temp files: a name no page or index.md can have, so cleanup touches nothing else. */
const TEMP_PREFIX = ".tars-wiki-tmp-";

/** Written to a temp file in the directory, then renamed over `name` there. */
export async function writeIn(dir: WikiDir, name: string, data: string): Promise<void> {
  const tmp = `${TEMP_PREFIX}${randomUUID()}`;
  try {
    const h = await open(
      await dir.at(tmp),
      C.O_WRONLY | C.O_CREAT | C.O_EXCL | platform().noFollow,
      0o666,
    );
    try {
      await h.writeFile(data);
    } finally {
      await h.close();
    }
    await rename(await dir.at(tmp), await dir.at(name));
  } finally {
    await rm(await dir.at(tmp), { force: true });
  }
}

/**
 * Deletes writeIn temp files older than `maxAgeMs` from <data>/wiki and its categories: a sync
 * killed between creating one and renaming it leaves it behind, holding page text.
 */
export async function removeStaleTemps(paths: TarsPaths, now: Date, maxAgeMs: number) {
  for (const category of [undefined, ...CATEGORIES])
    await withWikiDir(paths, category, false, async (dir) => {
      for (const ent of await listDir(dir)) {
        if (!ent.name.startsWith(TEMP_PREFIX) || !ent.isFile()) continue;
        const info = await lstat(await dir.at(ent.name)).catch(() => undefined);
        if (info !== undefined && now.getTime() - info.mtimeMs > maxAgeMs)
          await rm(await dir.at(ent.name), { force: true });
      }
    });
}
