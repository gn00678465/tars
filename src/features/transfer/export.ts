import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TarsError } from "../../core/exit.ts";
import { createExclusive } from "../../core/fs.ts";
import type { TarsPaths } from "../../core/paths.ts";
import { acquireLockAt, schemaVersion } from "../agent/db.ts";
import { SLUG } from "../script/metadata.ts";
import { SECRET_TYPES, type SecretType } from "../script/secret.ts";
import { LOCK_FILE } from "../script/supply.ts";
import { TARS_VERSION } from "../serve/command.ts";
import { wikiLockSpec } from "../wiki/db.ts";
import { AGENT_DB, packArchive, WIKI_DB, type ManifestInfo } from "./archive.ts";
import {
  namesIn,
  openDirAt,
  openIn,
  openPath,
  openRoot,
  readAt,
  readIn,
  readTree,
  skipKind,
  snapshotDb,
  type Dir,
  type Warn,
} from "./source.ts";

export interface ExportResult {
  readonly files: number;
  readonly scripts: number;
  readonly warnings: readonly string[];
}

/**
 * Every source is read through source.ts (invariant 1). Holds wiki sync's lock so the pages and
 * wiki.db come from the same point between syncs; tars serve and tars chat may keep running.
 */
export async function exportTo(paths: TarsPaths, out: string, now: Date): Promise<ExportResult> {
  const lock =
    existsSync(paths.wiki) || existsSync(paths.wikiDb)
      ? await acquireLockAt({ ...wikiLockSpec(paths), command: "export" }, now)
      : undefined;
  const warnings: string[] = [];
  const warn: Warn = (line) => void warnings.push(line);
  const files = new Map<string, Uint8Array>();
  const work = await mkdtemp(join(tmpdir(), "tars-export-"));
  const data = await openRoot(paths.data);
  const config = await openRoot(paths.config).catch(async (err: unknown) => {
    await data?.handle.close();
    throw err;
  });
  let scripts = 0;
  let info: Omit<ManifestInfo, "tarsVersion" | "createdAt" | "platform">;
  try {
    const put = (prefix: string, entries: Iterable<[string, Uint8Array]>) => {
      for (const [rel, bytes] of entries) files.set(`${prefix}${rel}`, bytes);
    };
    if (data !== undefined) {
      for (const name of ["SOUL.md", "MEMORY.md"])
        put("data/", single(name, await readAt(data, name, warn)));
      scripts = await exportScripts(data, files, warn);
      put("data/scripts/packages/", await treeAt(data, "scripts/packages", warn));
      put("data/scripts/secrets/", await secretTypes(data, warn));
      put("data/playbooks/", await treeAt(data, "playbooks", warn));
      put("data/wiki/", wikiPages(paths.wiki, await treeAt(data, "wiki", warn), warn));
    }
    if (config !== undefined)
      for (const name of ["config.toml", "models.json"])
        put("config/", single(name, await readAt(config, name, warn)));
    const agent =
      data === undefined ? undefined : await snapshot(data, "agent/agent.db", work, warn);
    const wiki = data === undefined ? undefined : await snapshot(data, "agent/wiki.db", work, warn);
    if (agent !== undefined) files.set(AGENT_DB, agent.bytes);
    if (wiki !== undefined) files.set(WIKI_DB, wiki.bytes);
    info = {
      agentSchemaVersion: agent?.schema ?? null,
      wikiSchemaVersion: wiki?.schema ?? null,
      piVersion: agent?.piVersion ?? null,
      piSchemaVersion: agent?.piSchema ?? null,
    };
  } finally {
    await data?.handle.close();
    await config?.handle.close();
    lock?.release();
    await rm(work, { recursive: true, force: true });
  }
  if (files.size === 0)
    throw new TarsError(`${paths.data} 與 ${paths.config} 都沒有可匯出的資料，沒有寫出 ${out}`);
  const archive = await packArchive(
    {
      tarsVersion: TARS_VERSION,
      createdAt: now.toISOString(),
      platform: `${process.platform}-${process.arch}`,
      ...info,
    },
    files,
  );
  if (!(await createExclusive(out, archive, 0o600))) throw new TarsError(`${out} 已存在，沒有覆寫`);
  return { files: files.size, scripts, warnings };
}

const single = (name: string, bytes: Uint8Array | undefined): [string, Uint8Array][] =>
  bytes === undefined ? [] : [[name, bytes]];

async function treeAt(root: Dir, rel: string, warn: Warn): Promise<Map<string, Uint8Array>> {
  const dir = await openDirAt(root, rel, warn);
  if (dir === undefined) return new Map();
  try {
    return await readTree(dir, warn);
  } finally {
    await dir.handle.close();
  }
}

function wikiPages(
  wikiDir: string,
  tree: Map<string, Uint8Array>,
  warn: Warn,
): Map<string, Uint8Array> {
  for (const rel of tree.keys())
    if (!rel.endsWith(".md")) {
      warn(`${join(wikiDir, rel)} 不是 wiki 頁面（.md），沒有匯出`);
      tree.delete(rel);
    }
  return tree;
}

/**
 * Each library script's current version and its NOTES.md. `current` is the one symlink export
 * accepts: it is read, not followed, and must name versions/<id> of the same script, which is then
 * opened through the gate like any other directory.
 */
async function exportScripts(
  data: Dir,
  files: Map<string, Uint8Array>,
  warn: Warn,
): Promise<number> {
  const library = await openDirAt(data, "scripts/library", warn);
  if (library === undefined) return 0;
  let count = 0;
  try {
    for (const name of await namesIn(library, warn)) {
      if (!SLUG.test(name)) {
        warn(`${join(library.shown, name)} 不是腳本名稱，沒有匯出`);
        continue;
      }
      const script = await openIn(library, name);
      if (script.kind !== "dir") {
        if (script.kind === "refused") warn(script.warning);
        else if (script.kind === "file") {
          await script.handle.close();
          warn(`${script.shown} 不是目錄，沒有匯出`);
        }
        continue;
      }
      try {
        if (await exportScript(script, name, files, warn)) count++;
      } finally {
        await script.handle.close();
      }
    }
  } finally {
    await library.handle.close();
  }
  return count;
}

async function exportScript(
  script: Dir,
  name: string,
  files: Map<string, Uint8Array>,
  warn: Warn,
): Promise<boolean> {
  const current = join(script.shown, "current");
  const target = await readlink(`/proc/self/fd/${script.handle.fd}/current`).catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "EINVAL") return undefined;
      throw err;
    },
  );
  const version = /^versions\/([^/]+)$/.exec(target ?? "")?.[1];
  if (version === undefined || version === ".." || skipKind(version) !== undefined) {
    warn(
      target === undefined
        ? `${current} 不存在或不是連結，腳本 ${name} 沒有匯出`
        : `${current} 指向 ${target}，不在同一支腳本的 versions/ 之下，腳本 ${name} 沒有匯出`,
    );
    return false;
  }
  const versionDir = await openPath(script, `versions/${version}`);
  if (versionDir.kind !== "dir") {
    if (versionDir.kind === "refused") warn(versionDir.warning);
    if (versionDir.kind === "file") await versionDir.handle.close();
    warn(`${current} 指向的版本打不開，腳本 ${name} 沒有匯出`);
    return false;
  }
  const picked = new Map<string, Uint8Array>();
  try {
    for (const file of ["script.py", LOCK_FILE, "approval.json"]) {
      const bytes = await readIn(versionDir, file, warn);
      if (bytes !== undefined) picked.set(`versions/${version}/${file}`, bytes);
    }
  } finally {
    await versionDir.handle.close();
  }
  if (!picked.has(`versions/${version}/script.py`)) {
    warn(`${join(script.shown, "versions", version, "script.py")} 讀不到，腳本 ${name} 沒有匯出`);
    return false;
  }
  const notes = await readIn(script, "NOTES.md", warn);
  if (notes !== undefined) picked.set("NOTES.md", notes);
  for (const [rel, bytes] of picked) files.set(`data/scripts/library/${name}/${rel}`, bytes);
  return true;
}

/** Rewritten from the parsed type, so nothing but {"type"} of a type file can leave. */
async function secretTypes(data: Dir, warn: Warn): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  for (const [rel, bytes] of await treeAt(data, "scripts/secrets", warn)) {
    const shown = join(data.shown, "scripts", "secrets", rel);
    const kind = rel.endsWith(".json") ? rel.slice(0, -".json".length) : "";
    if (!SLUG.test(kind)) {
      warn(`${shown} 不是秘密類型檔，沒有匯出`);
      continue;
    }
    const type = parseType(bytes);
    if (type === undefined) warn(`${shown} 讀不出秘密類型，沒有匯出`);
    else out.set(rel, new TextEncoder().encode(`${JSON.stringify({ type })}\n`));
  }
  return out;
}

function parseType(bytes: Uint8Array): SecretType | undefined {
  try {
    const type = (JSON.parse(new TextDecoder().decode(bytes)) as { type?: unknown } | null)?.type;
    return SECRET_TYPES.find((t) => t === type);
  } catch {
    return undefined;
  }
}

interface Snapshot {
  readonly bytes: Uint8Array;
  readonly schema: number;
  readonly piVersion: string | null;
  readonly piSchema: number | null;
}

async function snapshot(
  data: Dir,
  rel: string,
  work: string,
  warn: Warn,
): Promise<Snapshot | undefined> {
  const to = join(work, rel.replaceAll("/", "-"));
  if (!(await snapshotDb(data, rel, to, warn))) return undefined;
  const copy = new Database(to, { readonly: true });
  try {
    const has = (table: string) =>
      copy.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
      null;
    const pi = has("meta")
      ? (copy.query("SELECT value FROM meta WHERE key = 'pi_version'").get() as {
          value: string;
        } | null)
      : null;
    const piSchema = has("pi_durable_schema")
      ? (
          copy.query("SELECT MAX(version) AS v FROM pi_durable_schema").get() as {
            v: number | null;
          }
        ).v
      : null;
    return {
      bytes: await readFile(to),
      schema: schemaVersion(copy),
      piVersion: pi?.value ?? null,
      piSchema,
    };
  } finally {
    copy.close();
  }
}
