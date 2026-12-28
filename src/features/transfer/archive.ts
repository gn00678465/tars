import { TarsError } from "../../core/exit.ts";
import { sha256 } from "../../core/hash.ts";
import { isRecord, SLUG } from "../script/metadata.ts";
import { PROVIDERS_FILE } from "../agent/endpoints.ts";
import { isImportableSegment } from "./source.ts";

export const MANIFEST = "manifest.json";
const FORMAT = "tars-export";
const FORMAT_VERSION = 1;

export interface ManifestFile {
  /** data/<path below the data dir> or config/<path below the config dir>. */
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

export interface Manifest {
  readonly format: typeof FORMAT;
  readonly formatVersion: typeof FORMAT_VERSION;
  readonly tarsVersion: string;
  readonly createdAt: string;
  readonly platform: string;
  /** null when the export has no agent.db (wiki.db for the wiki one). */
  readonly agentSchemaVersion: number | null;
  readonly wikiSchemaVersion: number | null;
  readonly piVersion: string | null;
  readonly piSchemaVersion: number | null;
  readonly files: readonly ManifestFile[];
}

export type ManifestInfo = Omit<Manifest, "format" | "formatVersion" | "files">;

const S = SLUG.source.slice(1, -1);
const SEG = "[^/]+";

export const SCRIPT_FILE = new RegExp(
  `^data/scripts/library/(${S})/versions/(${SEG})/(script\\.py|script\\.py\\.lock|approval\\.json)$`,
);
export const SCRIPT_NOTES = new RegExp(`^data/scripts/library/(${S})/NOTES\\.md$`);
export const SECRET_TYPE_FILE = new RegExp(`^data/scripts/secrets/(${S})\\.json$`);
export const AGENT_DB = "data/agent/agent.db";
export const WIKI_DB = "data/agent/wiki.db";
export const CONFIG_TOML = "config/config.toml";
export const PROVIDERS_JSON = `config/${PROVIDERS_FILE}`;

const EXPORT_PATHS: readonly RegExp[] = [
  /^data\/(SOUL|MEMORY)\.md$/,
  SCRIPT_FILE,
  SCRIPT_NOTES,
  /^data\/scripts\/packages\/.+$/,
  SECRET_TYPE_FILE,
  /^data\/playbooks\/.+$/,
  /^data\/wiki\/.+\.md$/,
  /^data\/agent\/(agent|wiki)\.db$/,
  /^config\/(config\.toml|models\.json|providers\.json)$/,
];

export const isExportPath = (path: string) =>
  path.split("/").every(isImportableSegment) && EXPORT_PATHS.some((r) => r.test(path));

const WINDOWS_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;

function windowsRefuses(segment: string): string | undefined {
  if (WINDOWS_DEVICE.test((segment.split(".")[0] ?? "").trimEnd())) return "Windows 保留的裝置名稱";
  if (/[<>:"|?*]/.test(segment)) return 'Windows 不接受名稱裡有 < > : " | ? *';
  if (/[. ]$/.test(segment)) return "Windows 不接受結尾是點或空白的名稱";
  return undefined;
}

/** How each platform's default filesystem compares names: NTFS ignores case, APFS case and NFC/NFD. */
const FOLD: Partial<Record<NodeJS.Platform, (path: string) => string>> = {
  darwin: (path) => path.normalize("NFC").toLowerCase(),
  win32: (path) => path.toLowerCase(),
};

export function unusableOn(platform: NodeJS.Platform, paths: Iterable<string>): string[] {
  const problems: string[] = [];
  const fold = FOLD[platform];
  const namesByFoldedPrefix = new Map<string, Set<string>>();
  for (const path of paths) {
    const segments = path.split("/");
    const refused =
      platform === "win32" ? segments.map(windowsRefuses).find((r) => r !== undefined) : undefined;
    if (refused !== undefined) problems.push(`${path}：${refused}`);
    if (fold === undefined) continue;
    for (let i = 1; i <= segments.length; i++) {
      const prefix = segments.slice(0, i).join("/");
      const key = fold(prefix);
      const names = namesByFoldedPrefix.get(key) ?? new Set<string>();
      names.add(i < segments.length ? `${prefix}/` : prefix);
      namesByFoldedPrefix.set(key, names);
    }
  }
  const collides = (key: string | undefined) =>
    key !== undefined && (namesByFoldedPrefix.get(key)?.size ?? 0) > 1;
  for (const [key, names] of namesByFoldedPrefix) {
    if (!collides(key) || collides(parentOf(key))) continue;
    const [first, ...rest] = [...names].toSorted();
    for (const name of rest) problems.push(`${name}：和 ${first} 在這台電腦上是同一個名稱`);
  }
  return problems.toSorted();
}

const parentOf = (path: string) => {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? undefined : path.slice(0, slash);
};

const byPath = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

export async function packArchive(
  info: ManifestInfo,
  files: ReadonlyMap<string, Uint8Array>,
): Promise<Uint8Array> {
  const manifest: Manifest = {
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    ...info,
    files: [...files]
      .map(([path, data]) => ({ path, sha256: sha256(data), size: data.byteLength }))
      .toSorted(byPath),
  };
  const archive = new Bun.Archive(
    { [MANIFEST]: `${JSON.stringify(manifest, null, 2)}\n`, ...Object.fromEntries(files) },
    { compress: "gzip" },
  );
  return archive.bytes();
}

export interface Unpacked {
  readonly manifest: Manifest;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export function unpackArchive(gz: Uint8Array<ArrayBuffer>): Unpacked {
  let tar: Uint8Array;
  try {
    tar = Bun.gunzipSync(gz);
  } catch {
    throw new TarsError("匯出檔不是完整的 gzip 檔（可能被截斷或損毀），沒有匯入");
  }
  const entries = new Map<string, Uint8Array>();
  for (const { path, data } of tarEntries(tar)) {
    if (entries.has(path)) throw new TarsError(`匯出檔裡 ${path} 出現兩次，沒有匯入`);
    entries.set(path, data);
  }
  const raw = entries.get(MANIFEST);
  if (raw === undefined) throw new TarsError(`匯出檔裡沒有 ${MANIFEST}，沒有匯入`);
  entries.delete(MANIFEST);
  const manifest = parseManifest(raw);
  const problems: string[] = [];
  const listed = new Set<string>();
  for (const f of manifest.files) {
    if (listed.has(f.path)) problems.push(`${f.path}：manifest 列了兩次`);
    listed.add(f.path);
    const data = entries.get(f.path);
    if (!isExportPath(f.path)) problems.push(`${f.path}：不是匯出檔會有的路徑`);
    else if (data === undefined) problems.push(`${f.path}：manifest 有列，匯出檔裡沒有`);
    else if (data.byteLength !== f.size || sha256(data) !== f.sha256)
      problems.push(`${f.path}：sha256 不符`);
  }
  for (const path of entries.keys())
    if (!listed.has(path)) problems.push(`${path}：不在 manifest 裡`);
  if (problems.length > 0)
    throw new TarsError(
      `匯出檔沒有通過檢查，沒有匯入：\n${problems.map((p) => `  ${p}`).join("\n")}`,
    );
  return { manifest, files: entries };
}

function parseManifest(raw: Uint8Array): Manifest {
  let m: unknown;
  try {
    m = JSON.parse(utf8(raw));
  } catch {
    throw new TarsError(`${MANIFEST} 不是 JSON，沒有匯入`);
  }
  if (!isRecord(m) || m.format !== FORMAT)
    throw new TarsError("這不是 tars export 做的檔案，沒有匯入");
  if (m.formatVersion !== FORMAT_VERSION)
    throw new TarsError(
      `匯出檔的格式版本是 ${String(m.formatVersion)}，這個 tars 只讀 ${FORMAT_VERSION}，沒有匯入`,
    );
  const version = (v: unknown) => v === null || (Number.isSafeInteger(v) && Number(v) >= 0);
  const files = m.files;
  if (
    typeof m.tarsVersion !== "string" ||
    typeof m.createdAt !== "string" ||
    typeof m.platform !== "string" ||
    !version(m.agentSchemaVersion) ||
    !version(m.wikiSchemaVersion) ||
    !version(m.piSchemaVersion) ||
    !(m.piVersion === null || typeof m.piVersion === "string") ||
    !Array.isArray(files) ||
    !files.every(
      (f) =>
        isRecord(f) &&
        typeof f.path === "string" &&
        typeof f.sha256 === "string" &&
        Number.isSafeInteger(f.size),
    )
  )
    throw new TarsError(`${MANIFEST} 的欄位不完整，沒有匯入`);
  return m as unknown as Manifest;
}

const BLOCK = 512;
const utf8 = (b: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(b);

function field(header: Uint8Array, from: number, to: number): string {
  const f = header.subarray(from, to);
  const end = f.indexOf(0);
  return utf8(end === -1 ? f : f.subarray(0, end));
}

const isZero = (block: Uint8Array) => block.every((b) => b === 0);

/**
 * Parsed by hand: Bun.Archive's reader drops links and directories without a word, and import must
 * refuse them, not skip them. Bun.Archive writes ustar, with a pax header for a long or non-ASCII
 * name.
 */
export function tarEntries(tar: Uint8Array): { path: string; data: Uint8Array }[] {
  const out: { path: string; data: Uint8Array }[] = [];
  let pax: Record<string, string> = {};
  let off = 0;
  try {
    for (;;) {
      if (off + 2 * BLOCK > tar.length) throw new Error("沒有結束區塊");
      const header = tar.subarray(off, off + BLOCK);
      if (isZero(header)) {
        if (!isZero(tar.subarray(off + BLOCK, off + 2 * BLOCK))) throw new Error("結束區塊不完整");
        if (!isZero(tar.subarray(off + 2 * BLOCK))) throw new Error("結束區塊後還有資料");
        return out;
      }
      const sum = header.reduce((s, b, i) => s + (i >= 148 && i < 156 ? 0x20 : b), 0);
      if (Number.parseInt(field(header, 148, 156).trim(), 8) !== sum)
        throw new Error("標頭檢查碼不符");
      const sizeText = field(header, 124, 136).trim();
      if (!/^[0-7]+$/.test(sizeText)) throw new Error("大小欄位");
      const size = pax.size === undefined ? Number.parseInt(sizeText, 8) : Number(pax.size);
      const start = off + BLOCK;
      if (!Number.isSafeInteger(size) || size < 0 || start + size > tar.length)
        throw new Error("檔案內容被截斷");
      const data = tar.subarray(start, start + size);
      off = start + Math.ceil(size / BLOCK) * BLOCK;
      const type = String.fromCharCode(header[156] ?? 0);
      if (type === "x") {
        pax = paxRecords(data);
        continue;
      }
      // With a pax path, Bun.Archive may cut the header's own name or prefix inside a character.
      const prefix = pax.path === undefined ? field(header, 345, 500) : "";
      const name =
        pax.path ?? (prefix === "" ? field(header, 0, 100) : `${prefix}/${field(header, 0, 100)}`);
      pax = {};
      if (type !== "0" && type !== "\0")
        throw new TarsError(
          `匯出檔裡 ${name} 不是一般檔案（tar 類型 ${JSON.stringify(type)}），沒有匯入`,
        );
      out.push({ path: name, data });
    }
  } catch (err) {
    if (err instanceof TarsError) throw err;
    throw new TarsError(`匯出檔損壞（${(err as Error).message}），沒有匯入`);
  }
}

/** Records of the form "<length> <key>=<value>\n". */
function paxRecords(data: Uint8Array): Record<string, string> {
  const records: Record<string, string> = {};
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space === -1) throw new Error("pax 紀錄");
    const length = Number.parseInt(utf8(data.subarray(at, space)), 10);
    if (!Number.isSafeInteger(length) || length <= space - at || at + length > data.length)
      throw new Error("pax 紀錄");
    const record = new TextDecoder().decode(data.subarray(space + 1, at + length - 1));
    const eq = record.indexOf("=");
    if (eq === -1) throw new Error("pax 紀錄");
    records[record.slice(0, eq)] = record.slice(eq + 1);
    at += length;
  }
  return records;
}
