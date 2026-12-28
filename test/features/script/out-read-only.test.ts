import type { Subprocess } from "bun";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gatherDossier, renderDossier } from "../../../src/features/script/dossier.ts";
import { runTrial, runWithSecret } from "../../../src/features/script/execute.ts";
import {
  evidenceDir,
  prepareOutDir,
  prepareReadOnlyOut,
} from "../../../src/features/script/out-dir.ts";
import { readEvidence } from "../../../src/features/script/pending.ts";
import { seccompHelper } from "../../../src/features/script/seccomp.ts";
import { SYSTEM_PYTHON } from "../../../src/features/script/supply.ts";
import { fakeSecrets, tempHome } from "../../helpers.ts";
import { NO_INDEX, plainScript, submitted, testToolchain } from "./gates.ts";
import { sampleScript } from "./sample.ts";

// Runs only where a real sandbox can start and run a script: the platform's sandbox applies here
// (not, say, inside another Seatbelt profile), the venv's Python and uv exist, and /tmp/claude,
// which runSandboxed refuses, is absent.
const linuxSandboxWorks = () =>
  Bun.which("bwrap") !== null &&
  Bun.which("socat") !== null &&
  Bun.spawnSync(["bwrap", "--ro-bind", "/", "/", "--unshare-user", "unshare", "-r", "true"])
    .exitCode === 0;

const sandboxApplies =
  process.platform === "darwin"
    ? Bun.which("sandbox-exec") !== null &&
      Bun.spawnSync(["sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"])
        .exitCode === 0
    : linuxSandboxWorks();
const sandboxed =
  sandboxApplies &&
  existsSync(SYSTEM_PYTHON) &&
  Bun.which("uv") !== null &&
  !existsSync("/tmp/claude");

const BODY = `
import os, sqlite3
out = os.environ["TARS_OUT"]
db = sqlite3.connect(f"file:{out}/market.db?mode=ro", uri=True)
print("read", db.execute("SELECT close FROM price").fetchall())
tries = {
    "create": lambda: open(f"{out}/new.txt", "w").write("x"),
    "append": lambda: open(f"{out}/market.db", "ab").write(b"x"),
    "remove": lambda: os.remove(f"{out}/market.db-wal"),
    "rename": lambda: os.rename(f"{out}/market.db", f"{out}/old.db"),
}
for name, write in tries.items():
    try:
        write()
        print(name, "written")
    except OSError:
        print(name, "refused")
`;

/**
 * --out with a WAL-mode market.db and a connection that stays open: SQLite removes -wal and -shm
 * when the last one closes, and mode=ro under a read-only mount cannot create them again.
 */
async function market(out: string) {
  mkdirSync(out, { recursive: true });
  const writer = Bun.spawn(
    [
      "python3",
      "-c",
      `import sqlite3, sys, time
db = sqlite3.connect(sys.argv[1])
db.execute("PRAGMA journal_mode=WAL")
db.execute("PRAGMA wal_autocheckpoint=0")
db.execute("CREATE TABLE price (close)")
db.execute("INSERT INTO price VALUES (612.5)")
db.commit()
print("ready", flush=True)
time.sleep(120)`,
      join(out, "market.db"),
    ],
    { stdout: "pipe" },
  );
  await writer.stdout.getReader().read();
  return writer;
}

const OPEN_BODY = `
import os, sqlite3
db = f"{os.environ['TARS_OUT']}/market.db"
for query in ["mode=ro", "mode=ro&immutable=1"]:
    try:
        con = sqlite3.connect(f"file:{db}?{query}", uri=True)
        print(query, con.execute("SELECT close FROM price").fetchall())
    except sqlite3.Error as e:
        print(query, e.sqlite_errorname)
`;

/** A WAL-mode market.db after its last connection closed, which removes -wal and -shm. */
function closedMarket(out: string) {
  mkdirSync(out, { recursive: true });
  const made = Bun.spawnSync([
    "python3",
    "-c",
    `import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute("PRAGMA journal_mode=WAL")
db.execute("CREATE TABLE price (close)")
db.execute("INSERT INTO price VALUES (612.5)")
db.commit()
db.close()`,
    join(out, "market.db"),
  ]);
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  return out;
}

/**
 * A new script, before any data of the user's: fetch makes a WAL-mode market.db and closes it,
 * query opens it read-only the way finmind-market does after stage 20, falling back to
 * immutable=1 only when there is no -wal to skip.
 */
const NEW_SCRIPT = sampleScript({
  dependencies: [],
  tarsLines: [
    'name = "market-new"',
    'summary = "fetch writes market.db, query reads it"',
    'effects = "local-write"',
    'args = "fetch | query, with tars\'s --out"',
    'outputs = "one line"',
    'exit = { 0 = "ok" }',
  ],
  body: `
import os, sqlite3, sys
out = os.environ["TARS_OUT"]
db = f"{out}/market.db"
if sys.argv[1] == "fetch":
    con = sqlite3.connect(db)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("CREATE TABLE price (close)")
    con.execute("INSERT INTO price VALUES (612.5)")
    con.commit()
    con.close()
    print("made", [os.path.exists(f"{db}{end}") for end in ["", "-wal", "-shm"]])
else:
    try:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        rows, how = con.execute("SELECT close FROM price").fetchall(), "mode=ro"
    except sqlite3.OperationalError as e:
        wal = f"{db}-wal"
        if e.sqlite_errorname != "SQLITE_CANTOPEN" or (os.path.exists(wal) and os.path.getsize(wal) > 0):
            raise
        con = sqlite3.connect(f"file:{db}?mode=ro&immutable=1", uri=True)
        rows, how = con.execute("SELECT close FROM price").fetchall(), "immutable=1"
    print(how, rows)
`,
});

describe.skipIf(!sandboxed)("--out read-only in the real sandbox", async () => {
  const home = tempHome();
  const data = join(home, "data");
  const scriptsDir = join(data, "scripts");
  const writers: Subprocess[] = [];
  afterAll(() => writers.forEach((w) => w.kill()));
  const marketIn = async (name: string) => {
    const out = join(data, "workspace", "out", name);
    writers.push(await market(out));
    return out;
  };
  const toolchain = testToolchain();
  const sub = await submitted(scriptsDir, plainScript("market-read", BODY));
  const ctx = {
    secrets: fakeSecrets(),
    scriptsDir,
    google: { auth: "http://127.0.0.1:9", token: "http://127.0.0.1:9", timeoutMs: 1000 },
    toolchain,
    host: {
      realHome: toolchain.realHome,
      data,
      config: join(data, "config"),
      bins: [],
      // as runtime.ts does: the seccomp helper exists only for Linux
      seccomp: process.platform === "linux" ? await seccompHelper(data, []) : undefined,
    },
    hosts: async () => ({ file: join(data, "config.toml"), hosts: {} }),
  };
  const runOnce = (out: string, outReadOnly: boolean) =>
    runWithSecret(
      sub.dir,
      sub.meta,
      { args: [], timeoutMs: 60_000, outDir: out, ...(outReadOnly ? { outReadOnly } : {}) },
      ctx,
    );

  test("read-only: the WAL database reads with mode=ro, and every write fails", async () => {
    const out = await marketIn("read-only");
    const before = readdirSync(out).toSorted();
    const run = await runOnce(out, true);
    expect(run.stderr).toBe("");
    expect(run.stdout.trim().split("\n")).toEqual([
      "read [(612.5,)]",
      "create refused",
      "append refused",
      "remove refused",
      "rename refused",
    ]);
    expect(run.exit).toBe(0);
    expect(readdirSync(out).toSorted()).toEqual(before);
    expect(before).toEqual(["market.db", "market.db-shm", "market.db-wal"]);
  });

  test("without it, as a person's approval runs, the same script writes --out", async () => {
    const out = await marketIn("writable");
    const run = await runOnce(out, false);
    expect(run.stdout).toContain("read [(612.5,)]");
    expect(run.stdout).toContain("create written");
    expect(readdirSync(out)).toContain("new.txt");
  });

  test("a trial with --out read-only meets what tars chat's listed run meets: once -wal and -shm are gone, mode=ro cannot open the WAL database and immutable=1 reads it", async () => {
    const out = closedMarket(join(data, "workspace", "out", "closed"));
    expect(readdirSync(out)).toEqual(["market.db"]);
    const trialed = await submitted(scriptsDir, plainScript("market-open", OPEN_BODY));
    const run = await runTrial(
      trialed,
      { args: [], timeoutMs: 60_000, outDir: out, outReadOnly: true, outPath: "out/closed" },
      { host: ctx.host, toolchain, now: new Date() },
    );
    expect(run.stderr).toBe("");
    expect(run.stdout.trim().split("\n")).toEqual([
      "mode=ro SQLITE_CANTOPEN",
      "mode=ro&immutable=1 [(612.5,)]",
    ]);
    expect(readdirSync(out)).toEqual(["market.db"]);
    expect((await readEvidence(trialed)).trials.map((t) => [t.outReadOnly, t.outPath])).toEqual([
      [true, "out/closed"],
    ]);
  });

  test("a new script with no data yet: a writable trial makes its WAL database in .evidence/<name>, and a read-only trial of that same directory reads it", async () => {
    const trialed = await submitted(scriptsDir, NEW_SCRIPT);
    const rules = {
      cwd: home,
      launchDir: home,
      realHome: toolchain.realHome,
      data,
      config: join(data, "config"),
      bins: [],
    };
    const at = (second: number) => ({
      host: ctx.host,
      toolchain,
      now: new Date(Date.UTC(2026, 11, 10, 0, 0, second)),
    });
    const own = await prepareOutDir(evidenceDir(data, "market-new"), rules);
    const made = await runTrial(
      trialed,
      { args: ["fetch"], timeoutMs: 60_000, outDir: own },
      at(0),
    );
    expect([made.exit, made.stdout.trim(), made.stderr]).toEqual([
      0,
      "made [True, False, False]",
      "",
    ]);
    const mounted = await prepareReadOnlyOut(".evidence/market-new", rules, "market-new");
    expect(mounted).toEqual({
      outDir: own,
      outReadOnly: true,
      outPath: ".evidence/market-new",
      outEmpty: false,
    });
    const read = await runTrial(trialed, { args: ["query"], timeoutMs: 60_000, ...mounted }, at(1));
    expect([read.exit, read.stdout.trim(), read.stderr]).toEqual([0, "immutable=1 [(612.5,)]", ""]);
    expect(readdirSync(own)).toEqual(["market.db"]);
    expect(
      (await readEvidence(trialed)).trials.map((t) => [
        t.outReadOnly,
        t.outPath,
        t.outEmpty,
        t.writerExit,
      ]),
    ).toEqual([
      [false, undefined, undefined, undefined],
      [true, ".evidence/market-new", false, 0],
    ]);
    const shown = renderDossier(await gatherDossier(scriptsDir, trialed, NO_INDEX), new Date());
    expect(shown).toContain(
      "  out: read-only workspace/.evidence/market-new, written by a trial that exited 0, mounted as tars chat mounts a listed subcommand's --out",
    );
    expect(shown).not.toContain("!! no read-only trial");
    expect(shown).not.toContain("!! read-only trials read no data");
  });

  test.each([
    ["nothing", "market-quiet", "none", "query", true, "no data yet"],
    ["a dotfile", "market-lock", "dotfile", "query", false, "no data yet"],
    ["a dangling link", "market-link", "symlink", "query", false, "no data yet"],
    ["an empty schema", "market-schema", "schema", "query", false, "rows []"],
    ["a dotfile, read with --help", "market-help", "dotfile", "--help", false, "usage"],
  ] as const)(
    "when the writable trial left %s and failed for want of a key, a reader that exits 0 on that .evidence leaves the warning",
    async (_, name, leave, read, empty, stdout) => {
      const trialed = await submitted(
        scriptsDir,
        sampleScript({
          dependencies: [],
          tarsLines: [
            `name = "${name}"`,
            'summary = "fetch needs a key it never gets in a trial; query reads what fetch wrote"',
            'effects = "local-write"',
            'args = "fetch <leave> | query, with tars\'s --out"',
            'outputs = "one line"',
            'exit = { 0 = "ok", 3 = "no key" }',
          ],
          body: `
import os, sqlite3, sys
out = os.environ["TARS_OUT"]
db = os.path.join(out, "market.db")
if sys.argv[1] == "--help":
    print("usage: fetch <leave> | query")
elif sys.argv[1] == "fetch":
    if sys.argv[2] == "dotfile":
        open(os.path.join(out, ".lock"), "w").close()
    elif sys.argv[2] == "symlink":
        os.symlink("/nonexistent", os.path.join(out, ".cache"))
    elif sys.argv[2] == "schema":
        con = sqlite3.connect(db)
        con.execute("CREATE TABLE IF NOT EXISTS price (close)")
        con.commit()
        con.close()
    sys.exit(3)
elif os.path.exists(db):
    con = sqlite3.connect(f"file:{db}?mode=ro&immutable=1", uri=True)
    print("rows", con.execute("SELECT close FROM price").fetchall())
else:
    print("no data yet")
`,
        }),
      );
      const rules = {
        cwd: home,
        launchDir: home,
        realHome: toolchain.realHome,
        data,
        config: join(data, "config"),
        bins: [],
      };
      const at = (second: number) => ({
        host: ctx.host,
        toolchain,
        now: new Date(Date.UTC(2026, 11, 10, 0, 0, second)),
      });
      const own = await prepareOutDir(evidenceDir(data, name), rules);
      const made = await runTrial(
        trialed,
        { args: ["fetch", leave], timeoutMs: 60_000, outDir: own },
        at(0),
      );
      expect(made.exit).toBe(3);
      const mounted = await prepareReadOnlyOut(`.evidence/${name}`, rules, name);
      expect(mounted.outEmpty).toBe(empty);
      const got = await runTrial(trialed, { args: [read], timeoutMs: 60_000, ...mounted }, at(1));
      expect([got.exit, got.stdout.trim()]).toEqual([0, expect.stringContaining(stdout)]);
      expect((await readEvidence(trialed)).trials.at(-1)?.writerExit).toBe(3);
      const shown = renderDossier(await gatherDossier(scriptsDir, trialed, NO_INDEX), new Date());
      expect(shown).toContain("!! read-only trials read no data");
      expect(shown).toContain(
        `  out: read-only workspace/.evidence/${name}${empty ? ", empty when the trial started" : ""}, written by a trial that exited 3,`,
      );
    },
  );
});

describe("--read-only-out notes whether the directory held anything when the trial started", () => {
  test.each([
    ["an empty directory", [], true],
    ["a directory with a file", ["market.db"], false],
  ] as const)("%s", async (_, files, empty) => {
    const data = join(tempHome(), "data");
    const dir = join(data, "workspace", "out", "market");
    mkdirSync(dir, { recursive: true });
    for (const file of files) writeFileSync(join(dir, file), "");
    const rules = {
      cwd: data,
      launchDir: data,
      realHome: tempHome(),
      data,
      config: join(data, "config"),
      bins: [],
    };
    expect(await prepareReadOnlyOut("out/market", rules, "probe")).toEqual({
      outDir: dir,
      outReadOnly: true,
      outPath: "out/market",
      outEmpty: empty,
    });
  });
});
