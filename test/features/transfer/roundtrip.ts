/**
 * `tars export` on one machine and `tars import` on another, run as the CLI with throwaway HOME and
 * XDG dirs. CI runs it on Linux, macOS and Windows, and across them through an uploaded archive:
 *
 *   bun test/features/transfer/roundtrip.ts export <archive> <expected.json>
 *   bun test/features/transfer/roundtrip.ts import <archive> <expected.json>
 */
import { Database } from "bun:sqlite";
import { deepStrictEqual } from "node:assert";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { sha256 } from "../../../src/core/hash.ts";
import { resolvePaths, type Env, type TarsPaths } from "../../../src/core/paths.ts";
import { openDb } from "../../../src/features/agent/db.ts";
import { adjust } from "../../../src/features/agent/ledger.ts";
import { openWikiDb } from "../../../src/features/wiki/db.ts";
import { seedTurn } from "../agent/db-fixture.ts";
import { approveSample, sampleScript } from "../script/sample.ts";

const VERSION = "0123456789abcdef";

/** HOME, XDG and their Windows counterparts, all under one fresh directory. */
function machine(): { env: Env; paths: TarsPaths } {
  const home = mkdtempSync(join(tmpdir(), "tars-roundtrip-"));
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_DATA_HOME: join(home, "xdg-data"),
    XDG_CONFIG_HOME: join(home, "xdg-config"),
  };
  return { env, paths: resolvePaths(env) };
}

const write = (path: string, data: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
};

async function seed(p: TarsPaths): Promise<void> {
  write(
    p.configFile,
    '[providers.anthropic]\nenabled = true\nquota_usd = 50\nperiod = "utc-month"\n',
  );
  write(p.modelsFile, '{"models":[]}\n');
  write(p.soul, "# soul\n");
  write(p.memory, "# memory\n");
  write(join(p.playbooks, "daily.md"), "---\nsummary: daily\n---\n");
  write(join(p.wiki, "people", "王小明.md"), "# 王小明\n");
  const script = join(p.scripts, "library", "bark-push");
  const source = sampleScript({ name: "bark-push" });
  write(join(script, "versions", VERSION, "script.py"), source);
  approveSample(join(script, "versions", VERSION), source, "httpx==0.28.1\n");
  write(join(script, "NOTES.md"), "- 重試一次就好\n");
  symlinkSync(join("versions", VERSION), join(script, "current"), "dir");
  const db = await openDb(p);
  seedTurn(db, { text: "帳本裡記一筆午餐" });
  adjust(db, "anthropic", 12.4, "console 2026-11-19", new Date("2026-11-19T12:00:00Z"));
  db.close();
  (await openWikiDb(p)).close();
}

/** What both machines must agree on: every carried file, the current link, and the rows. */
function summary(p: TarsPaths): unknown {
  const files: Record<string, string> = {};
  for (const [root, prefix] of [
    [p.data, "data"],
    [p.config, "config"],
  ] as const)
    for (const found of readdirSync(root, { recursive: true }) as string[]) {
      const rel = `${prefix}/${found.replaceAll(sep, "/")}`;
      if (rel.startsWith("data/agent/") || rel.includes("/current/")) continue;
      const st = lstatSync(join(root, found));
      if (st.isSymbolicLink())
        files[rel] = `-> ${readlinkSync(join(root, found)).replaceAll(sep, "/")}`;
      else if (st.isFile()) files[rel] = sha256(readFileSync(join(root, found)));
    }
  const db = new Database(p.agentDb, { readonly: true });
  const wiki = new Database(p.wikiDb, { readonly: true });
  try {
    return {
      files,
      conversations: db.query("SELECT id, title FROM conversations ORDER BY id").all(),
      turns: db.query("SELECT rowid, id, conv_id FROM turns ORDER BY rowid").all(),
      ledger: db.query("SELECT provider, at, month, spent_usd, note FROM adjustments").all(),
      wikiTables: wiki.query("SELECT name FROM sqlite_master ORDER BY name").all(),
    };
  } finally {
    db.close();
    wiki.close();
  }
}

function tars(env: Env, ...argv: string[]): void {
  const keep = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "windir", "TEMP", "TMP", "TMPDIR"];
  const proc = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "../../../src/main.ts"), ...argv],
    {
      env: {
        ...Object.fromEntries(keep.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : []))),
        ...env,
      },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  if (proc.exitCode !== 0) throw new Error(`tars ${argv.join(" ")} exited ${proc.exitCode}`);
}

const [mode, archive, expected] = process.argv.slice(2);
if ((mode !== "export" && mode !== "import") || archive === undefined || expected === undefined) {
  console.error("usage: roundtrip.ts export|import <archive> <expected.json>");
  process.exit(2);
}
const m = machine();
if (mode === "export") {
  await seed(m.paths);
  tars(m.env, "export", archive);
  writeFileSync(expected, `${JSON.stringify(summary(m.paths), null, 2)}\n`);
} else {
  tars(m.env, "import", archive);
  deepStrictEqual(summary(m.paths), JSON.parse(readFileSync(expected, "utf8")));
  console.log(`imported ${archive} matches ${expected}`);
}
