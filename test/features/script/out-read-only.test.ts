import type { Subprocess } from "bun";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runWithSecret } from "../../../src/features/script/execute.ts";
import { seccompHelper } from "../../../src/features/script/seccomp.ts";
import { fakeSecrets, tempHome } from "../../helpers.ts";
import { plainScript, submitted, testToolchain } from "./gates.ts";

const sandboxed =
  Bun.which("bwrap") !== null &&
  Bun.which("socat") !== null &&
  Bun.spawnSync(["bwrap", "--ro-bind", "/", "/", "true"]).exitCode === 0;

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
      seccomp: await seccompHelper(data, []),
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
});
