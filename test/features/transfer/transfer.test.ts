import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { sha256 } from "../../../src/core/hash.ts";
import { resolvePaths, type Env, type TarsPaths } from "../../../src/core/paths.ts";
import type { SecretStore } from "../../../src/core/secrets.ts";
import { acquireLock, acquireLockAt, MIGRATIONS, openDb } from "../../../src/features/agent/db.ts";
import { readApproved } from "../../../src/features/script/supply.ts";
import { TARS_VERSION } from "../../../src/features/serve/command.ts";
import {
  isExportPath,
  MANIFEST,
  packArchive,
  tarEntries,
  unusableOn,
} from "../../../src/features/transfer/archive.ts";
import {
  exportableNames,
  openIn,
  openRoot,
  readIn,
  readTree,
  type Dir,
} from "../../../src/features/transfer/source.ts";
import { openWikiDb, wikiLockSpec } from "../../../src/features/wiki/db.ts";
import { run } from "../../../src/main.ts";
import { tempHome, testDeps, type TestDeps } from "../../helpers.ts";
import { seedTurn } from "../agent/db-fixture.ts";
import { approveSample, installSample, sampleScript } from "../script/sample.ts";

const WINDOWS = process.platform === "win32";
const LINUX = process.platform === "linux";

const linkDir = (target: string, path: string) =>
  symlinkSync(target, path, WINDOWS ? "junction" : "dir");

const noKeyring: SecretStore = {
  get: () => Promise.reject(new Error("keyring read")),
  set: () => Promise.reject(new Error("keyring write")),
  delete: () => Promise.reject(new Error("keyring delete")),
};

interface Machine {
  readonly env: Env;
  readonly paths: TarsPaths;
}

function machine(): Machine {
  const home = tempHome();
  const env = {
    HOME: home,
    XDG_DATA_HOME: join(home, "xdg-data"),
    XDG_CONFIG_HOME: join(home, "xdg-config"),
  };
  return { env, paths: resolvePaths(env) };
}

async function tars(m: Machine, ...argv: string[]): Promise<{ code: number; d: TestDeps }> {
  const d = testDeps({ env: m.env, secrets: noKeyring });
  return { code: await run(argv, d), d };
}

const write = (path: string, data: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
};

const PROVIDERS_JSON = '{"version":1,"providers":{"openai":{"enabled":true}}}\n';
const CONFIG = `[providers.anthropic]
enabled = true
quota_usd = 50
period = "utc-month"
stop_ratio = 0.95
warn_ratio = 0.8
daily_cap_usd = 5

[providers.gemini]
enabled = false
quota_usd = 50
period = "utc-month"
stop_ratio = 0.95
warn_ratio = 0.8
daily_cap_usd = 5

[link]
url = "wss://<RELAY_HOST>/connect"
`;

const SECRET_VALUE = "this value stays in the keyring";
const OUTSIDE = "outside the data dir";
const V = "0123456789abcdef";

async function sourceMachine(): Promise<Machine & { turnRowids: unknown[] }> {
  const m = machine();
  const p = m.paths;
  write(p.soul, "# soul\n");
  write(p.memory, "# memory\n");
  write(p.configFile, CONFIG);
  write(p.modelsFile, '{"models":[]}\n');
  write(join(p.config, "providers.json"), PROVIDERS_JSON);

  const ok = sampleScript({ name: "bark-push" });
  const dir = installSample(p.scripts, "bark-push", ok);
  approveSample(join(dir, "versions", V), ok, "httpx==0.28.1\n");
  write(join(dir, "versions", V, ".venv", "bin", "python"), "venv");
  write(join(dir, "versions", "old0000000000000", "script.py"), "old version");
  write(join(dir, "runs.jsonl"), "{}\n");
  write(join(dir, "NOTES.md"), "- 2026-11-01 Bark 伺服器偶爾回 502，重試一次就好\n");
  for (const name of ["httpx", "anyio"]) write(join(p.scripts, "packages", name), "");
  const edited = installSample(p.scripts, "edited", sampleScript({ name: "edited" }));
  approveSample(join(edited, "versions", V), sampleScript({ name: "other" }));
  write(join(p.scripts, "secrets", "bark.json"), `{"type":"static","value":"${SECRET_VALUE}"}\n`);
  write(join(p.scripts, "secrets", "gmail.json"), '{"type":"google-oauth"}\n');
  write(join(p.scripts, "pending", "x", "script.py"), "pending");
  write(join(p.scripts, "staging", "y", "script.py"), "staging");
  write(join(p.scripts, "searches.jsonl"), "{}\n");

  write(join(p.playbooks, "daily.md"), "---\nsummary: daily\n---\n");
  write(join(p.playbooks, "notes", "extra.md"), "nested\n");
  write(join(p.wiki, "index.md"), "# index\n");
  write(join(p.wiki, "people", "王小明.md"), "# 王小明\n");
  write(join(p.skills, "x", "SKILL.md"), "skill");
  write(join(p.workspace, "out", "file.txt"), "out");
  write(join(p.harness, "h"), "harness");

  const db = await openDb(p);
  const a = seedTurn(db);
  seedTurn(db, { convId: a.convId });
  db.run(
    `INSERT INTO mcp_servers (id, name, url, status, pinned_tools_sha256, pinned_tools_json,
       pinned_at, created_at, updated_at) VALUES ('s1', 'search', 'https://mcp.example/mcp',
       'active', 'abc', '[]', 1, 1, 1)`,
  );
  db.run(
    "INSERT INTO mcp_tool_policies (server_id, tool, policy, updated_at) VALUES ('s1', 'find', 'allow', 1)",
  );
  const turnRowids = db.query("SELECT rowid, id FROM turns ORDER BY rowid").all();
  db.close();
  (await openWikiDb(p)).close();
  return { ...m, turnRowids };
}

function outside(): { file: string; dir: string; db: string } {
  const root = tempHome();
  write(join(root, "file.md"), OUTSIDE);
  write(join(root, "dir", "page.md"), OUTSIDE);
  const db = join(root, "other.db");
  const o = new Database(db, { create: true });
  o.run("CREATE TABLE t (x)");
  o.run("INSERT INTO t VALUES (?)", [OUTSIDE]);
  o.close();
  return { file: join(root, "file.md"), dir: join(root, "dir"), db };
}

function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(root)) return out;
  for (const found of readdirSync(root, { recursive: true }) as string[]) {
    const rel = found.replaceAll(sep, "/");
    if (rel.includes("/current/")) continue;
    const path = join(root, found);
    const st = lstatSync(path);
    if (st.isSymbolicLink()) out[rel] = `-> ${readlinkSync(path).replaceAll(sep, "/")}`;
    else if (st.isFile()) out[rel] = sha256(readFileSync(path));
  }
  return out;
}

function unfollowedTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const st = lstatSync(path);
      if (st.isSymbolicLink()) out[`${rel}${name}`] = `-> ${readlinkSync(path)}`;
      else if (st.isDirectory()) {
        out[`${rel}${name}/`] = "dir";
        walk(path, `${rel}${name}/`);
      } else out[`${rel}${name}`] = sha256(readFileSync(path));
    }
  };
  if (existsSync(root)) walk(root, "");
  return out;
}

async function expectRefusedLeavingHomeAsItWas(dst: Machine, file: string): Promise<TestDeps> {
  const home = String(dst.env.HOME);
  const before = unfollowedTree(home);
  const { code, d } = await tars(dst, "import", file);
  expect(code).toBe(1);
  expect(unfollowedTree(home)).toEqual(before);
  return d;
}

async function exportOf(src: Machine): Promise<{ out: string; d: TestDeps }> {
  const out = join(tempHome(), "tars.tar.gz");
  const { code, d } = await tars(src, "export", out);
  expect(d.io.stderr.filter((l) => !l.startsWith("warning: "))).toEqual([]);
  expect(code).toBe(0);
  return { out, d };
}

const archived = (out: string) =>
  new Map(tarEntries(Bun.gunzipSync(readFileSync(out))).map((e) => [e.path, e.data] as const));

const names = (out: string) => [...archived(out).keys()].filter((n) => n !== MANIFEST).toSorted();

const warnings = (d: TestDeps) =>
  d.io.stderr.filter((l) => l.startsWith("warning: ")).map((l) => l.slice("warning: ".length));

describe("tars export → tars import", () => {
  test("carries the data and settings over and lists what the new machine still needs", async () => {
    const src = await sourceMachine();
    const { out, d: ed } = await exportOf(src);
    expect(warnings(ed)).toEqual([]);
    if (!WINDOWS) expect(statSync(out).mode & 0o777).toBe(0o600);

    const dst = machine();
    const { code, d } = await tars(dst, "import", out);
    expect(d.io.stderr).toEqual([]);
    expect(code).toBe(0);
    const p = dst.paths;

    const carried = [
      "SOUL.md",
      "MEMORY.md",
      `scripts/library/bark-push/versions/${V}/script.py`,
      `scripts/library/bark-push/versions/${V}/script.py.lock`,
      `scripts/library/bark-push/versions/${V}/approval.json`,
      "scripts/library/bark-push/NOTES.md",
      `scripts/library/edited/versions/${V}/script.py`,
      `scripts/library/edited/versions/${V}/script.py.lock`,
      `scripts/library/edited/versions/${V}/approval.json`,
      "scripts/packages/anyio",
      "scripts/packages/httpx",
      "playbooks/daily.md",
      "playbooks/notes/extra.md",
      "wiki/index.md",
      "wiki/people/王小明.md",
    ];
    const srcTree = tree(src.paths.data);
    const dstTree = tree(p.data);
    for (const f of carried) expect([f, dstTree[f]]).toEqual([f, srcTree[f]]);
    expect(
      Object.keys(dstTree)
        .filter((f) => !carried.includes(f) && !/^agent\/(wiki-)?lock\.(db|json)$/.test(f))
        .toSorted(),
    ).toEqual([
      "agent/agent.db",
      "agent/wiki.db",
      "scripts/library/bark-push/current",
      "scripts/library/edited/current",
      "scripts/secrets/bark.json",
      "scripts/secrets/gmail.json",
    ]);
    expect(dstTree["scripts/library/bark-push/current"]).toBe(`-> versions/${V}`);
    expect(readFileSync(join(p.scripts, "secrets", "bark.json"), "utf8")).toBe(
      '{"type":"static"}\n',
    );
    expect(readFileSync(p.configFile, "utf8")).toBe(CONFIG);
    expect(readFileSync(p.modelsFile, "utf8")).toBe('{"models":[]}\n');
    expect(readFileSync(join(p.config, "providers.json"), "utf8")).toBe(PROVIDERS_JSON);
    expect([...(await readApproved(p.scripts))].map(String).toSorted()).toEqual(["anyio", "httpx"]);

    if (!WINDOWS) {
      for (const f of [p.configFile, p.modelsFile, p.agentDb, p.wikiDb, p.soul])
        expect([f, statSync(f).mode & 0o777]).toEqual([f, 0o600]);
      for (const dir of [p.data, p.config, p.scripts, p.playbooks, join(p.wiki, "people")])
        expect([dir, statSync(dir).mode & 0o777]).toEqual([dir, 0o700]);
    }
    expect(readdirSync(p.data).filter((f) => f.startsWith("."))).toEqual([]);

    const db = new Database(p.agentDb, { readonly: true });
    expect(db.query("SELECT rowid, id FROM turns ORDER BY rowid").all()).toEqual(src.turnRowids);
    expect(db.query("SELECT name, status, auth_epoch FROM mcp_servers").all()).toEqual([
      { name: "search", status: "needs_auth", auth_epoch: 1 },
    ]);
    expect(db.query("SELECT server_id, tool, policy FROM mcp_tool_policies").all()).toEqual([
      { server_id: "s1", tool: "find", policy: "allow" },
    ]);
    db.close();

    expect(d.io.stdout).toContain("  - edited：script.py changed after approval");
    expect(d.io.stdout.join("\n")).not.toContain("bark-push：");
    expect(d.io.stdout.filter((l) => l.startsWith("  - tars"))).toEqual([
      "  - tars llm key set anthropic",
      "  - tars llm key set openai",
      "  - tars secret set bark",
      "  - tars secret login gmail",
      "  - tars mcp sign-in search（原本用 --client-id 加入的，client 也留在舊電腦的 keyring：先 tars mcp remove search，再重新 add）",
      "  - tars link setup --cert <憑證檔> --key <私鑰檔>",
    ]);
  });

  test("the archive holds no secret value, none of what stays behind, and a full manifest", async () => {
    const src = await sourceMachine();
    const { out } = await exportOf(src);
    const tar = Bun.gunzipSync(readFileSync(out));
    expect(Buffer.from(tar).includes(SECRET_VALUE)).toBe(false);
    expect(
      names(out).filter((n) =>
        /venv|runs\.jsonl|pending|staging|searches|skills|workspace|harness|old0|lock\.(db|json)/.test(
          n,
        ),
      ),
    ).toEqual([]);
    const files = archived(out);
    const manifest = JSON.parse(new TextDecoder().decode(files.get(MANIFEST)));
    expect(manifest).toMatchObject({
      format: "tars-export",
      formatVersion: 1,
      tarsVersion: TARS_VERSION,
      createdAt: "2026-11-19T12:00:00.000Z",
      platform: `${process.platform}-${process.arch}`,
      agentSchemaVersion: MIGRATIONS.length,
      wikiSchemaVersion: 1,
    });
    expect(manifest.files.map((f: { path: string }) => f.path)).toEqual(names(out));
    for (const f of manifest.files as { path: string; sha256: string; size: number }[]) {
      const data = files.get(f.path) ?? new Uint8Array();
      expect([f.path, f.sha256, f.size]).toEqual([f.path, sha256(data), data.byteLength]);
    }
  });

  test("help says what goes as it is and where the secrets stay", async () => {
    const { d } = await tars(machine(), "export", "--help");
    const help = d.io.stdout.join("\n");
    expect(help).toContain("config.toml, your\nconversations and MEMORY.md go as they are");
    expect(help).toContain("the keyring holds their only copy");
  });
});

describe("export reads only regular files below the data and config dirs", () => {
  const expectNothingOutside = (out: string) => {
    for (const [path, data] of archived(out))
      expect([path, Buffer.from(data).includes(OUTSIDE)]).toEqual([path, false]);
  };

  test("a single file that is a symlink", async () => {
    const src = await sourceMachine();
    const o = outside();
    for (const f of [src.paths.soul, src.paths.configFile]) {
      rmSync(f);
      symlinkSync(o.file, f);
    }
    const { out, d } = await exportOf(src);
    expect(names(out)).not.toContain("data/SOUL.md");
    expect(names(out)).not.toContain("config/config.toml");
    expect(warnings(d)).toEqual([
      `${src.paths.soul} 是 symlink，沒有匯出`,
      `${src.paths.configFile} 是 symlink，沒有匯出`,
    ]);
    expectNothingOutside(out);
  });

  test("a tree's root, a directory in the middle, and a file inside", async () => {
    const src = await sourceMachine();
    const o = outside();
    const p = src.paths;
    rmSync(p.playbooks, { recursive: true });
    linkDir(o.dir, p.playbooks);
    symlinkSync(o.dir, join(p.wiki, "linked"), "dir");
    symlinkSync(o.file, join(p.wiki, "people", "link.md"));
    const { out, d } = await exportOf(src);
    expect(names(out).filter((n) => /^data\/(playbooks|wiki)\//.test(n))).toEqual([
      "data/wiki/index.md",
      "data/wiki/people/王小明.md",
    ]);
    expect(warnings(d)).toEqual([
      `${p.playbooks} 是 symlink，沒有匯出`,
      `${join(p.wiki, "linked")} 是 symlink，沒有匯出`,
      `${join(p.wiki, "people", "link.md")} 是 symlink，沒有匯出`,
    ]);
    expectNothingOutside(out);
  });

  test("a directory above the sources, scripts/, takes the library, packages and secrets out", async () => {
    const src = await sourceMachine();
    const real = join(tempHome(), "scripts");
    renameSync(src.paths.scripts, real);
    linkDir(real, src.paths.scripts);
    const { out, d } = await exportOf(src);
    expect(names(out).filter((n) => n.startsWith("data/scripts/"))).toEqual([]);
    expect(warnings(d)).toEqual(Array(3).fill(`${src.paths.scripts} 是 symlink，沒有匯出`));
  });

  test("a secret type file that is a symlink", async () => {
    const src = await sourceMachine();
    const o = outside();
    write(o.file, '{"type":"google-oauth","value":"outside the data dir"}');
    const bark = join(src.paths.scripts, "secrets", "bark.json");
    rmSync(bark);
    symlinkSync(o.file, bark);
    const { out, d } = await exportOf(src);
    expect(names(out).filter((n) => n.includes("/secrets/"))).toEqual([
      "data/scripts/secrets/gmail.json",
    ]);
    expect(warnings(d)).toEqual([`${bark} 是 symlink，沒有匯出`]);
  });

  test("a script's files, NOTES.md, versions/ and a current outside versions/", async () => {
    const src = await sourceMachine();
    const o = outside();
    const lib = join(src.paths.scripts, "library");
    const bark = join(lib, "bark-push");
    rmSync(join(bark, "NOTES.md"));
    symlinkSync(o.file, join(bark, "NOTES.md"));
    const edited = join(lib, "edited");
    renameSync(join(edited, "versions"), join(tempHome(), "versions"));
    linkDir(join(dirname(o.dir), "versions"), join(edited, "versions"));
    installSample(src.paths.scripts, "escape");
    rmSync(join(lib, "escape", "current"));
    const escape = join("..", "bark-push", "versions", V);
    symlinkSync(escape, join(lib, "escape", "current"), "dir");
    const lockLink = installSample(src.paths.scripts, "lock-link");
    symlinkSync(o.file, join(lockLink, "versions", V, "script.py.lock"));
    const { out, d } = await exportOf(src);
    expect(names(out).filter((n) => n.includes("/library/"))).toEqual([
      `data/scripts/library/bark-push/versions/${V}/approval.json`,
      `data/scripts/library/bark-push/versions/${V}/script.py`,
      `data/scripts/library/bark-push/versions/${V}/script.py.lock`,
      `data/scripts/library/lock-link/versions/${V}/script.py`,
    ]);
    expect(warnings(d)).toEqual([
      `${join(bark, "NOTES.md")} 是 symlink，沒有匯出`,
      `${join(edited, "versions")} 是 symlink，沒有匯出`,
      `${join(edited, "current")} 指向的版本打不開，腳本 edited 沒有匯出`,
      `${join(lib, "escape", "current")} 指向 ${escape}，不是同一支腳本 versions/ 之下可匯出的版本，腳本 escape 沒有匯出`,
      `${join(lockLink, "versions", V, "script.py.lock")} 是 symlink，沒有匯出`,
    ]);
    expectNothingOutside(out);
  });

  test("a database, the directory holding it, and its -wal", async () => {
    const o = outside();
    for (const [link, warning] of [
      ["db", (p: TarsPaths) => [`${p.agentDb} 是 symlink，沒有匯出`]],
      ["dir", (p: TarsPaths) => Array(2).fill(`${p.agent} 是 symlink，沒有匯出`)],
      [
        "wal",
        (p: TarsPaths) => [`${p.agentDb}-wal 是 symlink，沒有匯出`, `${p.agentDb} 因此沒有匯出`],
      ],
    ] as const) {
      const src = await sourceMachine();
      const p = src.paths;
      if (link === "db") {
        rmSync(p.agentDb);
        symlinkSync(o.db, p.agentDb);
      } else if (link === "dir") {
        const real = join(tempHome(), "agent");
        renameSync(p.agent, real);
        linkDir(real, p.agent);
      } else {
        // macOS's own SQLite leaves an empty -wal behind when it closes.
        rmSync(`${p.agentDb}-wal`, { force: true });
        symlinkSync(join(dirname(o.db), "other.db-wal"), `${p.agentDb}-wal`);
      }
      const { out, d } = await exportOf(src);
      expect([link, names(out).includes("data/agent/agent.db")]).toEqual([link, false]);
      expect([link, names(out).includes("data/agent/wiki.db")]).toEqual([link, link !== "dir"]);
      expect([link, warnings(d)]).toEqual([link, warning(p)]);
      expectNothingOutside(out);
    }
  });

  test("a directory swapped for a symlink after the gate opened it is never read through the link", async () => {
    const root = tempHome();
    write(join(root, "a", "f.md"), "inside");
    const o = outside();
    const data = (await openRoot(root)) as Dir;
    const a = await openIn(data, "a");
    expect(a.kind).toBe("dir");
    renameSync(join(root, "a"), join(root, "moved"));
    linkDir(o.dir, join(root, "a"));
    write(join(o.dir, "f.md"), OUTSIDE);
    const seen: string[] = [];
    const text = await readIn(a as Dir, "f.md", (l) => void seen.push(l));
    if (LINUX) {
      expect(new TextDecoder().decode(text)).toBe("inside");
      expect(seen).toEqual([]);
    } else {
      expect(text).toBeUndefined();
      expect(seen).toEqual([`${join(root, "a", "f.md")} 在開啟時被換掉，沒有匯出`]);
    }
    await (a as Dir).handle.close();
    await data.handle.close();
  });

  test("a directory reached by a path that now leads elsewhere is listed under no name", async () => {
    const root = tempHome();
    write(join(root, "inside", "kept.md"), "inside");
    write(join(root, "outside", ".private-name"), OUTSIDE);
    const data = (await openRoot(root)) as Dir;
    const dir = (await openIn(data, "inside")) as Dir;
    renameSync(join(root, "inside"), join(root, "moved"));
    linkDir(join(root, "outside"), join(root, "inside"));
    const namedByPathAsOnMacAndWindows = { ...dir, entryBase: join(realpathSync(root), "inside") };
    const seen: string[] = [];
    try {
      expect(await exportableNames(namedByPathAsOnMacAndWindows, (l) => void seen.push(l))).toEqual(
        [],
      );
      expect([
        ...(await readTree(namedByPathAsOnMacAndWindows, (l) => void seen.push(l))).keys(),
      ]).toEqual([]);
    } finally {
      await dir.handle.close();
      await data.handle.close();
    }
    expect(seen).toEqual(
      Array(2).fill(`${join(root, "inside")} 在開啟後被換掉，裡面的檔案都沒有匯出`),
    );
  });

  test("a whole export never lists or reads a directory swapped for a link after it was opened", async () => {
    const src = await sourceMachine();
    const p = src.paths;
    const away = join(tempHome(), "away");
    write(join(away, ".private-name.md"), OUTSIDE);
    write(join(away, "secret.md"), OUTSIDE);
    write(join(away, "deeper", "more.md"), OUTSIDE);
    const playbooks = statSync(p.playbooks, { bigint: true }).ino;
    const readdir = fsp.readdir;
    let swapped = false;
    const spy = spyOn(fsp, "readdir").mockImplementation(((path: string, options: never) => {
      if (!swapped && statSync(path, { bigint: true }).ino === playbooks) {
        swapped = true;
        renameSync(p.playbooks, join(p.data, "playbooks-moved"));
        linkDir(away, p.playbooks);
      }
      return readdir(path, options);
    }) as unknown as typeof fsp.readdir);
    let exported: Awaited<ReturnType<typeof exportOf>>;
    try {
      exported = await exportOf(src);
    } finally {
      spy.mockRestore();
    }
    const { out, d } = exported;
    expect(swapped).toBe(true);
    const inPlaybooks = names(out).filter((n) => n.startsWith("data/playbooks/"));
    if (LINUX) {
      expect(inPlaybooks).toEqual(["data/playbooks/daily.md", "data/playbooks/notes/extra.md"]);
      expect(warnings(d)).toEqual([]);
    } else {
      expect(inPlaybooks).toEqual([]);
      expect(warnings(d)).toEqual([`${p.playbooks} 在開啟後被換掉，裡面的檔案都沒有匯出`]);
    }
    expectNothingOutside(out);
  });

  test("an error other than a swap, while checking a directory is still the one held, is not called a swap", async () => {
    const root = tempHome();
    write(join(root, "inside", "kept.md"), "inside");
    const data = (await openRoot(root)) as Dir;
    const dir = (await openIn(data, "inside")) as Dir;
    const stat = fsp.stat;
    const spy = spyOn(fsp, "stat").mockImplementation(((path: string, options: never) =>
      path === dir.entryBase
        ? Promise.reject(Object.assign(new Error("i/o error"), { code: "EIO" }))
        : stat(path, options)) as unknown as typeof fsp.stat);
    const seen: string[] = [];
    try {
      await expect(exportableNames(dir, (l) => void seen.push(l))).rejects.toMatchObject({
        code: "EIO",
      });
      await expect(openIn(dir, "kept.md")).rejects.toMatchObject({ code: "EIO" });
    } finally {
      spy.mockRestore();
      await dir.handle.close();
      await data.handle.close();
    }
    expect(seen).toEqual([]);
  });

  test.skipIf(WINDOWS)("a FIFO is named and skipped, not waited on", async () => {
    const src = await sourceMachine();
    const fifo = join(src.paths.playbooks, "pipe.md");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    const { out, d } = await exportOf(src);
    expect(names(out)).not.toContain("data/playbooks/pipe.md");
    expect(warnings(d)).toEqual([`${fifo} 不是一般檔案，沒有匯出`]);
  });

  test("a name listed and then gone before it is opened is named", async () => {
    const dir = tempHome();
    write(join(dir, ".hidden.md"), "");
    write(join(dir, "kept.md"), "kept\n");
    write(join(dir, "gone.md"), "gone\n");
    const root = (await openRoot(dir)) as Dir;
    const seen: string[] = [];
    try {
      const found = await readTree(root, (line) => {
        seen.push(line);
        rmSync(join(dir, "gone.md"), { force: true });
      });
      expect([...found.keys()]).toEqual(["kept.md"]);
    } finally {
      await root.handle.close();
    }
    expect(seen).toEqual([
      `${join(dir, ".hidden.md")} 是隱藏檔，沒有匯出`,
      `${join(dir, "gone.md")} 列目錄時還在，開啟時已不存在，沒有匯出`,
    ]);
  });
});

describe("export leaves hidden files and backups behind, each named", () => {
  test("in playbooks, wiki, packages and secrets", async () => {
    const src = await sourceMachine();
    const { playbooks, wiki, scripts } = src.paths;
    for (const f of [
      "daily.md.bak",
      "daily.md.bak.1",
      ".draft.md",
      "notes/extra.md~",
      "notes/extra.md.orig",
      "notes/.extra.md.swp",
      "notes/extra.md.swp",
      "old.bak/daily.md",
      ".hidden/a.md",
    ])
      write(join(playbooks, f), "left behind\n");
    write(join(wiki, ".obsidian", "app.json"), "{}");
    write(join(wiki, "people", "photo.png"), "png");
    write(join(scripts, "packages", ".DS_Store"), "");
    write(join(scripts, "secrets", "bark.json.bak"), "{}");
    const { out, d } = await exportOf(src);
    expect(names(out).filter((n) => /^data\/(playbooks|wiki)\//.test(n))).toEqual([
      "data/playbooks/daily.md",
      "data/playbooks/notes/extra.md",
      "data/wiki/index.md",
      "data/wiki/people/王小明.md",
    ]);
    expect(warnings(d).toSorted()).toEqual(
      [
        `${join(scripts, "packages", ".DS_Store")} 是隱藏檔，沒有匯出`,
        `${join(scripts, "secrets", "bark.json.bak")} 是備份檔，沒有匯出`,
        `${join(playbooks, ".draft.md")} 是隱藏檔，沒有匯出`,
        `${join(playbooks, ".hidden")} 是隱藏目錄，裡面的檔案都沒有匯出`,
        `${join(playbooks, "daily.md.bak")} 是備份檔，沒有匯出`,
        `${join(playbooks, "daily.md.bak.1")} 是備份檔，沒有匯出`,
        `${join(playbooks, "notes", ".extra.md.swp")} 是隱藏檔，沒有匯出`,
        `${join(playbooks, "notes", "extra.md.orig")} 是備份檔，沒有匯出`,
        `${join(playbooks, "notes", "extra.md.swp")} 是備份檔，沒有匯出`,
        `${join(playbooks, "notes", "extra.md~")} 是備份檔，沒有匯出`,
        `${join(playbooks, "old.bak")} 是備份目錄，裡面的檔案都沒有匯出`,
        `${join(wiki, ".obsidian")} 是隱藏目錄，裡面的檔案都沒有匯出`,
        `${join(wiki, "people", "photo.png")} 不是 wiki 頁面（.md），沒有匯出`,
      ].toSorted(),
    );
  });

  test.skipIf(WINDOWS)("a name import would refuse, so the rest still imports", async () => {
    const src = await sourceMachine();
    const { playbooks } = src.paths;
    write(join(playbooks, "a\\b.md"), "left behind\n");
    write(join(playbooks, "x\\y", "c.md"), "left behind\n");
    const { out, d } = await exportOf(src);
    expect(names(out).filter((n) => n.startsWith("data/playbooks/"))).toEqual([
      "data/playbooks/daily.md",
      "data/playbooks/notes/extra.md",
    ]);
    expect(warnings(d)).toEqual([
      `${join(playbooks, "a\\b.md")} 的名稱含反斜線或控制字元，匯入時不接受，沒有匯出`,
      `${join(playbooks, "x\\y")} 的名稱含反斜線或控制字元，匯入時不接受，裡面的檔案都沒有匯出`,
    ]);
    const dst = machine();
    const { code, d: id } = await tars(dst, "import", out);
    expect(id.io.stderr).toEqual([]);
    expect(code).toBe(0);
    expect(readFileSync(join(dst.paths.playbooks, "daily.md"), "utf8")).toBe(
      readFileSync(join(playbooks, "daily.md"), "utf8"),
    );
  });
});

describe("export writes only paths import accepts", () => {
  const importsInto = async (out: string) => {
    const dst = machine();
    const { code, d } = await tars(dst, "import", out);
    expect(d.io.stderr).toEqual([]);
    expect(code).toBe(0);
    return dst;
  };

  test.skipIf(WINDOWS)("a newline in a name, in playbooks, wiki and packages", async () => {
    const src = await sourceMachine();
    const { playbooks, wiki, scripts } = src.paths;
    const skipped = [
      join(playbooks, "a\nb.md"),
      join(wiki, "a\nb.md"),
      join(scripts, "packages", "a\nb"),
    ];
    for (const f of skipped) write(f, "left behind\n");
    const { out, d } = await exportOf(src);
    expect(names(out).filter((n) => n.includes("\n"))).toEqual([]);
    expect(warnings(d).toSorted()).toEqual(
      skipped.map((f) => `${f} 的名稱含反斜線或控制字元，匯入時不接受，沒有匯出`).toSorted(),
    );
    const dst = await importsInto(out);
    expect(readFileSync(join(dst.paths.wiki, "index.md"), "utf8")).toBe("# index\n");
  });

  test.if(LINUX)("a name that is not UTF-8, in playbooks, wiki and packages", async () => {
    const src = await sourceMachine();
    const { playbooks, wiki, scripts } = src.paths;
    const notUtf8 = (dir: string, name: string) =>
      Buffer.concat([Buffer.from(`${dir}/${name}-`), Buffer.from([0xff]), Buffer.from(".md")]);
    const dirs = [playbooks, wiki, join(scripts, "packages")];
    for (const dir of dirs) writeFileSync(notUtf8(dir, "lost"), "precious\n");
    mkdirSync(notUtf8(playbooks, "folder"));
    writeFileSync(Buffer.concat([notUtf8(playbooks, "folder"), Buffer.from("/inside.md")]), "x\n");
    const { out, d } = await exportOf(src);
    expect(names(out).filter((n) => /lost|folder/.test(n))).toEqual([]);
    expect(warnings(d).toSorted()).toEqual(
      [
        ...dirs.map((dir) => `${join(dir, "lost-\ufffd.md")} 的名稱不是 UTF-8，沒有匯出`),
        `${join(playbooks, "folder-\ufffd.md")} 的名稱不是 UTF-8，裡面的檔案都沒有匯出`,
      ].toSorted(),
    );
    const dst = await importsInto(out);
    expect(readFileSync(join(dst.paths.playbooks, "daily.md"), "utf8")).toBe(
      readFileSync(join(playbooks, "daily.md"), "utf8"),
    );
    expect(readFileSync(join(dst.paths.wiki, "index.md"), "utf8")).toBe("# index\n");
  });

  test.if(LINUX)("a failed export still names what it skipped, before the error", async () => {
    const src = machine();
    mkdirSync(src.paths.playbooks, { recursive: true });
    writeFileSync(
      Buffer.concat([
        Buffer.from(`${src.paths.playbooks}/lost-`),
        Buffer.from([0xff]),
        Buffer.from(".md"),
      ]),
      "precious\n",
    );
    const out = join(tempHome(), "tars.tar.gz");
    const { code, d } = await tars(src, "export", out);
    expect(code).toBe(1);
    expect(d.io.stderr).toEqual([
      `warning: ${join(src.paths.playbooks, "lost-\ufffd.md")} 的名稱不是 UTF-8，沒有匯出`,
      `error: ${src.paths.data} 與 ${src.paths.config} 都沒有可匯出的資料，沒有寫出 ${out}`,
    ]);
    expect(existsSync(out)).toBe(false);
  });

  test.skipIf(WINDOWS)(
    "every path in the archive passes import's check, whatever the names on disk",
    async () => {
      const src = await sourceMachine();
      const { playbooks, wiki, scripts } = src.paths;
      const odd = [
        "new\nline",
        "tab\there",
        "cr\rhere",
        "back\\slash",
        "bell\x07",
        "esc\x1b",
        "del\x7f",
        "line\u2028sep",
        "para\u2029sep",
        "中文名稱",
        "emoji😀",
        "e\u0301",
        "長".repeat(80),
        "x".repeat(250),
      ];
      for (const name of odd) {
        write(join(playbooks, `${name}.md`), "page\n");
        write(join(playbooks, name.slice(0, 200), "inside.md"), "page\n");
        write(join(wiki, `${name}.md`), "page\n");
        write(join(scripts, "packages", name), "");
      }
      const { out, d } = await exportOf(src);
      const entries = archived(out);
      const listed = (
        JSON.parse(new TextDecoder().decode(entries.get(MANIFEST))) as { files: { path: string }[] }
      ).files.map((f) => f.path);
      expect(listed.toSorted()).toEqual(names(out));
      expect(names(out).filter((n) => !isExportPath(n))).toEqual([]);
      for (const kept of ["中文名稱", "emoji😀", "e\u0301", "長".repeat(80)])
        expect(names(out)).toContain(`data/playbooks/${kept}.md`);
      expect(warnings(d).filter((w) => w.endsWith("的路徑匯入時不接受，沒有匯出")).length).toBe(
        4 * 2,
      );
      await importsInto(out);
    },
  );

  test.skipIf(WINDOWS)(
    "a script whose current points at a version name import refuses",
    async () => {
      const src = await sourceMachine();
      const lib = join(src.paths.scripts, "library");
      installSample(src.paths.scripts, "slash-version", undefined, "a\\b");
      installSample(src.paths.scripts, "newline-version", undefined, "a\nb");
      const { out, d } = await exportOf(src);
      expect(names(out).filter((n) => /slash-version|newline-version/.test(n))).toEqual([]);
      expect(warnings(d)).toEqual([
        `${join(lib, "newline-version", "current")} 指向 versions/a\nb，不是同一支腳本 versions/ 之下可匯出的版本，腳本 newline-version 沒有匯出`,
        `${join(lib, "slash-version", "current")} 指向 versions/a\\b，不是同一支腳本 versions/ 之下可匯出的版本，腳本 slash-version 沒有匯出`,
      ]);
      await importsInto(out);
    },
  );
});

describe("export beside other tars processes", () => {
  test("runs while tars serve holds agent.db, takes its WAL, and changes no source", async () => {
    const src = await sourceMachine();
    const before = tree(src.paths.data);
    const lock = await acquireLock(src.paths, new Date(), "serve");
    const writer = await openDb(src.paths);
    writer.run("PRAGMA wal_autocheckpoint=0");
    seedTurn(writer, { text: "written after the last checkpoint" });
    try {
      const { out } = await exportOf(src);
      const copy = Database.deserialize(
        archived(out).get("data/agent/agent.db") ?? new Uint8Array(),
      );
      expect((copy.query("SELECT COUNT(*) AS n FROM conversations").get() as { n: number }).n).toBe(
        2,
      );
      copy.close();
    } finally {
      writer.close();
      lock.release();
    }
    const after = tree(src.paths.data);
    for (const [f, h] of Object.entries(before))
      if (!f.startsWith("agent/")) expect([f, after[f]]).toEqual([f, h]);
  });

  test("is refused while tars wiki sync runs, and writes nothing", async () => {
    const src = await sourceMachine();
    const lock = await acquireLockAt(wikiLockSpec(src.paths), new Date());
    const out = join(tempHome(), "tars.tar.gz");
    try {
      const { code, d } = await tars(src, "export", out);
      expect(code).toBe(1);
      expect(d.io.stderr.join("\n")).toContain("另一個 tars wiki sync 正在執行");
    } finally {
      lock.release();
    }
    expect(existsSync(out)).toBe(false);
  });

  test("never overwrites an existing file", async () => {
    const src = await sourceMachine();
    const out = join(tempHome(), "tars.tar.gz");
    writeFileSync(out, "mine");
    const { code, d } = await tars(src, "export", out);
    expect(code).toBe(1);
    expect(d.io.stderr).toEqual([`error: ${out} 已存在，沒有覆寫`]);
    expect(readFileSync(out, "utf8")).toBe("mine");
  });
});

async function withStaleManifest(
  out: string,
  change: (files: Map<string, Uint8Array>) => void,
): Promise<string> {
  const files = archived(out);
  change(files);
  const path = join(tempHome(), "tampered.tar.gz");
  writeFileSync(
    path,
    await new Bun.Archive(Object.fromEntries(files), { compress: "gzip" }).bytes(),
  );
  return path;
}

async function withFreshManifest(
  out: string,
  change: (files: Map<string, Uint8Array>) => void,
  recorded: Record<string, number> = {},
) {
  const files = archived(out);
  const {
    files: _listed,
    format: _f,
    formatVersion: _v,
    ...info
  } = JSON.parse(new TextDecoder().decode(files.get(MANIFEST)));
  files.delete(MANIFEST);
  change(files);
  const path = join(tempHome(), "resealed.tar.gz");
  writeFileSync(path, await packArchive({ ...info, ...recorded }, files));
  return path;
}

function header(name: string, size: number, type: string, linkName = ""): Uint8Array {
  const h = new Uint8Array(512);
  const put = (text: string, at: number) => h.set(new TextEncoder().encode(text), at);
  put(name, 0);
  put("0000644\0", 100);
  put("0000000\0", 108);
  put("0000000\0", 116);
  put(`${size.toString(8).padStart(11, "0")}\0`, 124);
  put("00000000000\0", 136);
  put(type, 156);
  put(linkName, 157);
  put("ustar\0", 257);
  put("00", 263);
  put("        ", 148);
  const sum = h.reduce((s, b) => s + b, 0);
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return h;
}

function withEntry(out: string, extra: Uint8Array): string {
  const tar = Bun.gunzipSync(readFileSync(out));
  let off = 0;
  while (!tar.subarray(off, off + 512).every((b) => b === 0)) {
    const size = Number.parseInt(new TextDecoder().decode(tar.subarray(off + 124, off + 135)), 8);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  const path = join(tempHome(), "extra.tar.gz");
  writeFileSync(
    path,
    Bun.gzipSync(Buffer.concat([tar.subarray(0, off), extra, tar.subarray(off)])),
  );
  return path;
}

describe("import checks the whole archive first", () => {
  const refused = async (file: string, message: string) => {
    const dst = machine();
    const { code, d } = await tars(dst, "import", file);
    expect(d.io.stderr.join("\n")).toContain(message);
    expect(code).toBe(1);
    expect(tree(dst.paths.data)).toEqual({});
    expect(existsSync(dst.paths.config)).toBe(false);
  };

  test("a changed file, an extra file and a missing file", async () => {
    const { out } = await exportOf(await sourceMachine());
    await refused(
      await withStaleManifest(out, (f) =>
        f.set("data/SOUL.md", new TextEncoder().encode("changed")),
      ),
      "data/SOUL.md：sha256 不符",
    );
    await refused(
      await withStaleManifest(out, (f) => f.set("data/playbooks/extra.md", new Uint8Array())),
      "data/playbooks/extra.md：不在 manifest 裡",
    );
    await refused(
      await withStaleManifest(out, (f) => f.delete("data/MEMORY.md")),
      "data/MEMORY.md：manifest 有列，匯出檔裡沒有",
    );
  });

  test("paths an export never has, even when the manifest lists them", async () => {
    const { out } = await exportOf(await sourceMachine());
    for (const bad of [
      "/etc/passwd",
      "data/../../evil",
      "data/.hidden.md",
      "data/agent/log.jsonl",
      "data/playbooks/a\\b.md",
    ])
      await refused(
        await withFreshManifest(out, (f) => f.set(bad, new Uint8Array())),
        `${bad}：不是匯出檔會有的路徑`,
      );
  });

  test("a symlink, a hard link or a directory entry", async () => {
    const { out } = await exportOf(await sourceMachine());
    for (const [type, name] of [
      ["2", "data/playbooks/link.md"],
      ["1", "data/playbooks/hard.md"],
      ["5", "data/playbooks/dir"],
    ] as const)
      await refused(
        withEntry(out, header(name, 0, type, "/etc/passwd")),
        `匯出檔裡 ${name} 不是一般檔案（tar 類型 "${type}"），沒有匯入`,
      );
  });

  test("a cut archive: inside the gzip, inside the tar, and before the end blocks", async () => {
    const { out } = await exportOf(await sourceMachine());
    const gz = readFileSync(out);
    const short = (bytes: Uint8Array, name: string) => {
      const path = join(tempHome(), name);
      writeFileSync(path, bytes);
      return path;
    };
    await refused(short(gz.subarray(0, gz.length - 20), "cut.tar.gz"), "不是完整的 gzip 檔");
    const tar = Bun.gunzipSync(gz);
    await refused(short(Bun.gzipSync(tar.subarray(0, 1500)), "mid.tar.gz"), "匯出檔損壞");
    let end = 0;
    while (!tar.subarray(end, end + 512).every((b) => b === 0)) {
      const size = Number.parseInt(new TextDecoder().decode(tar.subarray(end + 124, end + 135)), 8);
      end += 512 + Math.ceil(size / 512) * 512;
    }
    await refused(
      short(Bun.gzipSync(tar.subarray(0, end)), "noend.tar.gz"),
      "匯出檔損壞（沒有結束區塊）",
    );
  });

  test("bytes other than zero after the end blocks", async () => {
    const { out } = await exportOf(await sourceMachine());
    const tar = Bun.gunzipSync(readFileSync(out));
    tar[tar.length - 1] = 42;
    const path = join(tempHome(), "tail.tar.gz");
    writeFileSync(path, Bun.gzipSync(tar));
    await refused(path, "匯出檔損壞（結束區塊後還有資料）");
  });
});

describe("import never overwrites", () => {
  test("refused while tars serve holds agent.db", async () => {
    const { out } = await exportOf(await sourceMachine());
    const dst = machine();
    const lock = await acquireLock(dst.paths, new Date(), "serve");
    try {
      const { code, d } = await tars(dst, "import", out);
      expect(code).toBe(1);
      expect(d.io.stderr.join("\n")).toContain("對話資料庫正由 tars serve 使用");
    } finally {
      lock.release();
    }
    expect(existsSync(dst.paths.soul)).toBe(false);
  });

  test("refused while tars wiki sync runs", async () => {
    const { out } = await exportOf(await sourceMachine());
    const dst = machine();
    const lock = await acquireLockAt(wikiLockSpec(dst.paths), new Date());
    try {
      const { code, d } = await tars(dst, "import", out);
      expect(code).toBe(1);
      expect(d.io.stderr.join("\n")).toContain("另一個 tars wiki sync 正在執行");
    } finally {
      lock.release();
    }
  });

  test("a second import lists every conflict and changes nothing", async () => {
    const { out } = await exportOf(await sourceMachine());
    const dst = machine();
    expect((await tars(dst, "import", out)).code).toBe(0);
    write(join(dst.paths.playbooks, "mine.md"), "mine");
    const d = await expectRefusedLeavingHomeAsItWas(dst, out);
    const p = dst.paths;
    expect(d.io.stderr.join("\n")).toBe(
      [
        "error: 這台電腦已經有下列資料，沒有匯入，也沒有覆蓋：",
        ...[
          p.agentDb,
          p.wikiDb,
          p.memory,
          p.soul,
          join(p.playbooks, "daily.md"),
          join(p.playbooks, "notes", "extra.md"),
          join(p.scripts, "library", "bark-push"),
          join(p.scripts, "library", "edited"),
          join(p.scripts, "packages", "anyio"),
          join(p.scripts, "packages", "httpx"),
          join(p.scripts, "secrets", "bark.json"),
          join(p.scripts, "secrets", "gmail.json"),
          join(p.wiki, "index.md"),
          join(p.wiki, "people", "王小明.md"),
          p.configFile,
          p.modelsFile,
          join(p.config, "providers.json"),
        ]
          .toSorted()
          .map((t) => `  ${t}`),
      ].join("\n"),
    );
  });

  test("a conflict on a machine with no agent directory yet creates none", async () => {
    const { out } = await exportOf(await sourceMachine());
    const dst = machine();
    write(dst.paths.soul, "mine");
    const d = await expectRefusedLeavingHomeAsItWas(dst, out);
    expect(d.io.stderr.join("\n").split("\n").slice(1)).toEqual([`  ${dst.paths.soul}`]);
    expect(existsSync(dst.paths.agent)).toBe(false);
  });

  test("a parent that is a file or a symlink is a conflict too", async () => {
    const { out } = await exportOf(await sourceMachine());
    const dst = machine();
    write(dst.paths.playbooks, "a file where the directory goes");
    linkDir(tempHome(), dst.paths.wiki);
    const d = await expectRefusedLeavingHomeAsItWas(dst, out);
    expect(d.io.stderr.join("\n").split("\n").slice(1)).toEqual([
      `  ${dst.paths.playbooks}`,
      `  ${dst.paths.wiki}`,
    ]);
  });

  test("a script directory made after the first check is refused under the locks, not merged into", async () => {
    const { out } = await exportOf(await sourceMachine());
    const dst = machine();
    const script = join(dst.paths.scripts, "library", "bark-push");
    const symlink = fsp.symlink;
    let made = false;
    const spy = spyOn(fsp, "symlink").mockImplementation(((...args: Parameters<typeof symlink>) => {
      if (!made) {
        made = true;
        write(join(script, "owner.txt"), "existing");
      }
      return symlink(...args);
    }) as typeof fsp.symlink);
    let result: Awaited<ReturnType<typeof tars>>;
    try {
      result = await tars(dst, "import", out);
    } finally {
      spy.mockRestore();
    }
    expect(made).toBe(true);
    expect(result.code).toBe(1);
    expect(result.d.io.stderr.join("\n").split("\n")).toEqual([
      "error: 這台電腦已經有下列資料，沒有匯入，也沒有覆蓋：",
      `  ${script}`,
    ]);
    expect(unfollowedTree(script)).toEqual({ "owner.txt": sha256("existing") });
    (await acquireLock(dst.paths, new Date(), "serve")).release();
    (await acquireLockAt(wikiLockSpec(dst.paths), new Date())).release();
  });

  test.skipIf(WINDOWS)(
    "a failure while staging leaves the data and config dirs as they were",
    async () => {
      const { out } = await exportOf(await sourceMachine());
      const dst = machine();
      mkdirSync(dst.paths.config, { recursive: true });
      chmodSync(dst.paths.config, 0o500);
      try {
        const { code } = await tars(dst, "import", out);
        expect(code).toBe(1);
      } finally {
        chmodSync(dst.paths.config, 0o700);
      }
      expect(Object.keys(tree(dst.paths.data)).filter((f) => !/lock\.(db|json)$/.test(f))).toEqual(
        [],
      );
      expect(readdirSync(dst.paths.config)).toEqual([]);
    },
  );
});

describe("import refuses a newer schema", () => {
  test("agent.db, Pi's tables and wiki.db", async () => {
    const { out } = await exportOf(await sourceMachine());
    for (const [path, sql, recorded, message] of [
      [
        "data/agent/agent.db",
        "UPDATE meta SET value = '999' WHERE key = 'schema_version'",
        { agentSchemaVersion: 999 },
        "對話資料庫由較新的 tars 建立",
      ],
      [
        "data/agent/agent.db",
        "CREATE TABLE IF NOT EXISTS pi_durable_schema (version INTEGER); INSERT INTO pi_durable_schema VALUES (999)",
        {},
        "Pi 資料表由較新的 tars 建立",
      ],
      [
        "data/agent/wiki.db",
        "UPDATE meta SET value = '999' WHERE key = 'schema_version'",
        { wikiSchemaVersion: 999 },
        "wiki.db 由較新的 tars 建立",
      ],
    ] as const) {
      const file = await withFreshManifest(
        out,
        (f) => {
          const db = Database.deserialize(f.get(path) ?? new Uint8Array());
          db.run(sql);
          f.set(path, db.serialize());
          db.close();
        },
        recorded,
      );
      const d = await expectRefusedLeavingHomeAsItWas(machine(), file);
      expect(d.io.stderr.join("\n")).toContain(message);
    }
  });
});

describe("import refuses names this machine's filesystem cannot hold, before writing", () => {
  const odd = [
    "data/playbooks/CON.md",
    "data/playbooks/aux",
    "data/playbooks/nul .txt",
    "data/playbooks/com1/a.md",
    "data/playbooks/console.md",
    "data/playbooks/com10.md",
    "data/playbooks/end.",
    "data/playbooks/end ",
    "data/playbooks/what?.md",
    "data/playbooks/a<b>.md",
    "data/playbooks/Daily.md",
    "data/playbooks/daily.md",
    "data/wiki/e\u0301.md",
    "data/wiki/\u00e9.md",
    "data/wiki/Notes.md",
    "data/wiki/notes.md/a.md",
    "data/playbooks/Team/a.md",
    "data/playbooks/team/b.md",
    "data/playbooks/Team/same.md",
    "data/playbooks/team/same.md",
    "data/wiki/caf\u00e9/a.md",
    "data/wiki/cafe\u0301/b.md",
  ];

  test('Windows: device names, a trailing dot or space, <>:"|?*, and case', () => {
    expect(unusableOn("win32", odd)).toEqual([
      "data/playbooks/CON.md：Windows 保留的裝置名稱",
      'data/playbooks/a<b>.md：Windows 不接受名稱裡有 < > : " | ? *',
      "data/playbooks/aux：Windows 保留的裝置名稱",
      "data/playbooks/com1/a.md：Windows 保留的裝置名稱",
      "data/playbooks/daily.md：和 data/playbooks/Daily.md 在這台電腦上是同一個名稱",
      "data/playbooks/end ：Windows 不接受結尾是點或空白的名稱",
      "data/playbooks/end.：Windows 不接受結尾是點或空白的名稱",
      "data/playbooks/nul .txt：Windows 保留的裝置名稱",
      "data/playbooks/team/：和 data/playbooks/Team/ 在這台電腦上是同一個名稱",
      'data/playbooks/what?.md：Windows 不接受名稱裡有 < > : " | ? *',
      "data/wiki/notes.md/：和 data/wiki/Notes.md 在這台電腦上是同一個名稱",
    ]);
  });

  test("macOS: case and NFC/NFD", () => {
    expect(unusableOn("darwin", odd)).toEqual([
      "data/playbooks/daily.md：和 data/playbooks/Daily.md 在這台電腦上是同一個名稱",
      "data/playbooks/team/：和 data/playbooks/Team/ 在這台電腦上是同一個名稱",
      "data/wiki/caf\u00e9/：和 data/wiki/cafe\u0301/ 在這台電腦上是同一個名稱",
      "data/wiki/notes.md/：和 data/wiki/Notes.md 在這台電腦上是同一個名稱",
      "data/wiki/\u00e9.md：和 data/wiki/e\u0301.md 在這台電腦上是同一個名稱",
    ]);
  });

  test("directories that fold together are refused at every level, files apart or not", () => {
    const apart = ["data/playbooks/Foo/a.md", "data/playbooks/foo/b.md"];
    const deep = ["data/wiki/A/b/C/x.md", "data/wiki/a/b/c/y.md", "data/wiki/a/B/z.md"];
    for (const p of ["win32", "darwin"] as const) {
      expect([p, unusableOn(p, apart)]).toEqual([
        p,
        ["data/playbooks/foo/：和 data/playbooks/Foo/ 在這台電腦上是同一個名稱"],
      ]);
      expect([p, unusableOn(p, deep)]).toEqual([
        p,
        ["data/wiki/a/：和 data/wiki/A/ 在這台電腦上是同一個名稱"],
      ]);
    }
    expect(unusableOn("linux", [...apart, ...deep])).toEqual([]);
  });

  test("Linux: none", () => {
    expect(unusableOn("linux", odd)).toEqual([]);
  });

  test("an archive from another machine is checked against this one", async () => {
    const { out } = await exportOf(await sourceMachine());
    const file = await withFreshManifest(out, (f) => {
      f.set("data/playbooks/Daily.md", new TextEncoder().encode("other\n"));
      f.set("data/playbooks/CON.md", new TextEncoder().encode("con\n"));
      f.set("data/playbooks/Team/a.md", new TextEncoder().encode("a\n"));
      f.set("data/playbooks/team/b.md", new TextEncoder().encode("b\n"));
    });
    const expected = unusableOn(process.platform, [
      "data/playbooks/CON.md",
      "data/playbooks/Daily.md",
      "data/playbooks/daily.md",
      "data/playbooks/Team/a.md",
      "data/playbooks/team/b.md",
    ]);
    expect(expected.length).toBe(LINUX ? 0 : WINDOWS ? 3 : 2);
    const dst = machine();
    if (expected.length === 0) {
      const { code, d } = await tars(dst, "import", file);
      expect([code, d.io.stderr]).toEqual([0, []]);
      return;
    }
    const d = await expectRefusedLeavingHomeAsItWas(dst, file);
    expect(d.io.stderr.join("\n")).toBe(
      [
        "error: 匯出檔裡下列路徑這台電腦寫不了，沒有匯入；請在原本的電腦改名後重新匯出：",
        ...expected.map((p) => `  ${p}`),
      ].join("\n"),
    );
  });
});

describe("import where symlinks cannot be made", () => {
  const eperm = () =>
    spyOn(fsp, "symlink").mockImplementation(() =>
      Promise.reject(Object.assign(new Error("operation not permitted"), { code: "EPERM" })),
    );

  test("an archive with scripts is refused before anything is written, naming Developer Mode", async () => {
    const { out } = await exportOf(await sourceMachine());
    const spy = eperm();
    try {
      const d = await expectRefusedLeavingHomeAsItWas(machine(), out);
      expect(d.io.stderr).toEqual([
        "error: 這台電腦不讓 tars 建立 symlink，匯入的腳本要用它指出目前的版本。Windows 請到「設定 → 系統 → 開發人員專用」開啟「開發人員模式」再匯入。沒有匯入",
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test("an archive without scripts needs none", async () => {
    const { out } = await exportOf(await sourceMachine());
    const file = await withFreshManifest(out, (f) => {
      for (const p of f.keys()) if (p.startsWith("data/scripts/library/")) f.delete(p);
    });
    const dst = machine();
    const spy = eperm();
    try {
      const { code, d } = await tars(dst, "import", file);
      expect([code, d.io.stderr]).toEqual([0, []]);
    } finally {
      spy.mockRestore();
    }
    expect(readFileSync(dst.paths.soul, "utf8")).toBe("# soul\n");
  });
});
