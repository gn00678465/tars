import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { TarsError } from "../../../src/core/exit.ts";
import type { TarsPaths } from "../../../src/core/paths.ts";
import { openDb, openDbAsIs, type VacuumStep } from "../../../src/features/agent/db.ts";
import { spent, spentToday } from "../../../src/features/agent/ledger.ts";
import { isolatedPaths, PROVIDER } from "./db-fixture.ts";

const CHILD = join(import.meta.dir, "pi-migration-child.ts");
const DAY_NOW = new Date("2026-12-03T12:00:00Z");

const WIPE = [
  "WIPE-T29-title-live",
  "WIPE-T29-title-arch",
  ...[
    "user",
    "assistant",
    "tool_call",
    "tool_result",
    "wiki_index",
    "compaction",
    "usage",
    "error",
  ].map((k) => `WIPE-T29-item-${k}`),
  "WIPE-T29-input-a",
  "WIPE-T29-input-b",
  "WIPE-T29-fields-decided",
  "WIPE-T29-fields-pending",
  "WIPE-T29-wal",
];
const KEEP = ["KEEP-T29-note", "KEEP-T29-reason", "KEEP-T29-wal-note"];
const WAL_ONLY = ["WIPE-T29-wal", "KEEP-T29-wal-note"];

async function child(mode: string, paths: TarsPaths): Promise<number | null> {
  const p = Bun.spawn(["bun", CHILD, mode, JSON.stringify(paths)], {
    stdout: "ignore",
    stderr: "pipe",
  });
  await p.exited;
  return p.signalCode === "SIGKILL" ? 137 : p.exitCode;
}

const occurrences = (file: string, marker: string) => {
  if (!existsSync(file)) return 0;
  const buf = readFileSync(file);
  let n = 0;
  for (let i = buf.indexOf(marker); i !== -1; i = buf.indexOf(marker, i + 1)) n++;
  return n;
};
const inMain = (p: TarsPaths, m: string) => occurrences(p.agentDb, m);
const inWal = (p: TarsPaths, m: string) => occurrences(`${p.agentDb}-wal`, m);

/** What must stay, read by SQL. */
function facts(db: Database) {
  const all = (sql: string) => db.query(sql).all();
  return {
    keep: {
      notes: all("SELECT note FROM adjustments ORDER BY id"),
      reasons: all("SELECT id, reason FROM turns ORDER BY id"),
    },
    spentToday: spentToday(db, "anthropic", DAY_NOW),
    spent: spent(db, "anthropic", PROVIDER, DAY_NOW),
    counts: ["conversations", "turns", "usage", "approvals", "tool_calls"].map(
      (t) => (db.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n,
    ),
    cost: (db.query("SELECT SUM(cost_usd) AS s FROM usage").get() as { s: number }).s,
    adjustments: all("SELECT * FROM adjustments ORDER BY id"),
    modes: all("SELECT * FROM approval_modes ORDER BY id"),
    oldDeletions: all("SELECT * FROM deletions WHERE days <> 0 ORDER BY id"),
  };
}

/** The v9 fixture, its WAL-only rows uncommitted to the main file, and its facts before. */
async function v9() {
  const paths = isolatedPaths();
  expect(await child("fixture", paths)).toBe(137);
  for (const m of [...WIPE, ...KEEP]) expect(inMain(paths, m) + inWal(paths, m)).toBeGreaterThan(0);
  for (const m of [...WAL_ONLY, "WIPE-T29-wal"]) {
    expect(inMain(paths, m)).toBe(0);
    expect(inWal(paths, m)).toBeGreaterThan(0);
  }
  // A read-only reader neither checkpoints nor writes.
  const ro = new Database(paths.agentDb, { readonly: true });
  const before = {
    facts: facts(ro),
    items: (ro.query("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n,
    epoch: (ro.query("SELECT value FROM meta WHERE key = 'epoch'").get() as { value: string })
      .value,
    gone: ro
      .query("SELECT archived_at, content_deleted_at FROM conversations WHERE id = 'gone'")
      .get(),
  };
  ro.close();
  expect(inWal(paths, "WIPE-T29-wal")).toBeGreaterThan(0);
  expect(before.facts.spentToday).toBe(0.375);
  return { paths, before };
}

type Before = Awaited<ReturnType<typeof v9>>["before"];

const backups = (p: TarsPaths) => readdirSync(p.agent).filter((f) => f.includes(".bak-"));

/** Every assertion that holds once the upgrade and its cleanup are done. */
function assertUpgraded(paths: TarsPaths, db: Database, before: Before) {
  for (const m of WIPE) {
    expect({ m, main: inMain(paths, m), wal: inWal(paths, m) }).toEqual({ m, main: 0, wal: 0 });
  }
  expect(db.query("SELECT 1 FROM meta WHERE key = 'vacuum_pending'").get()).toBeNull();
  expect(facts(db)).toEqual(before.facts);
  expect(db.query("SELECT COUNT(*) AS n FROM items").get()).toEqual({ n: 0 });
  expect(db.query("SELECT DISTINCT input FROM tool_calls").all()).toEqual([{ input: "{}" }]);
  expect(db.query("SELECT DISTINCT fields FROM approvals").all()).toEqual([{ fields: "{}" }]);
  expect(db.query("SELECT DISTINCT title FROM conversations").all()).toEqual([{ title: "" }]);
  expect(
    db
      .query(
        "SELECT COUNT(*) AS n FROM conversations WHERE content_deleted_at IS NULL OR archived_at IS NULL",
      )
      .get(),
  ).toEqual({ n: 0 });
  expect(
    db.query("SELECT archived_at, content_deleted_at FROM conversations WHERE id = 'gone'").get(),
  ).toEqual(before.gone);
  const wiped = db.query("SELECT * FROM deletions WHERE days = 0").all() as {
    conv_ids: string;
    items: number;
  }[];
  expect(wiped).toHaveLength(1);
  expect(JSON.parse((wiped[0] as { conv_ids: string }).conv_ids).sort()).toEqual(["arch", "live"]);
  expect(wiped[0]?.items).toBe(before.items);
  expect(db.query("SELECT value FROM meta WHERE key = 'epoch'").get()).not.toEqual({
    value: before.epoch,
  });
}

describe("T29 migration v10 and the Q3 wipe", () => {
  test("T29 v9 to v10: backup with everything, WIPE gone from the file and the WAL, KEEP and the spend unchanged", async () => {
    const { paths, before } = await v9();
    const notices: string[] = [];
    const db = await openDb(paths, { notice: (l) => notices.push(l) });
    // The backup: owner-only, a consistent copy that holds the WAL-only rows too.
    const [backup] = backups(paths);
    expect(backups(paths)).toHaveLength(1);
    const file = join(paths.agent, backup as string);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    for (const m of [...WIPE, ...KEEP]) expect(occurrences(file, m)).toBeGreaterThan(0);
    expect(notices).toEqual([`已升級對話資料庫：舊對話的內容已清除，花費紀錄保留。備份在 ${file}`]);
    // Checked while the connection is still open.
    assertUpgraded(paths, db, before);
    db.close();
    // Opening again: no second record, no second backup, still the latest version.
    const again = await openDb(paths, { notice: (l) => notices.push(l) });
    expect(again.query("SELECT COUNT(*) AS n FROM deletions WHERE days = 0").get()).toEqual({
      n: 1,
    });
    expect(again.query("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({
      value: "13",
    });
    expect(backups(paths)).toHaveLength(1);
    expect(notices).toHaveLength(1);
    again.close();
  });

  test("T14a the day's and the period's spend are the same before and after the upgrade", async () => {
    const { paths, before } = await v9();
    const db = await openDb(paths);
    expect(spentToday(db, "anthropic", DAY_NOW)).toBe(before.facts.spentToday);
    expect(spent(db, "anthropic", PROVIDER, DAY_NOW)).toBe(before.facts.spent);
    db.close();
  });
});

describe("T29b the wipe committed, its cleanup not", () => {
  const killedAfterCommit = async () => {
    const v = await v9();
    expect(await child("crash", v.paths)).toBe(137);
    return v;
  };

  test("T29b(a) killed after the commit: the marker and the WIPE bytes stay until the next writable open cleans up", async () => {
    const { paths, before } = await killedAfterCommit();
    const ro = new Database(paths.agentDb, { readonly: true });
    expect(ro.query("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({
      value: "13",
    });
    expect(ro.query("SELECT value FROM meta WHERE key = 'vacuum_pending'").get()).toEqual({
      value: "10",
    });
    expect(ro.query("SELECT COUNT(*) AS n FROM items").get()).toEqual({ n: 0 });
    ro.close();
    // The window is real: the old bytes are still in the file or its WAL.
    expect(WIPE.some((m) => inMain(paths, m) + inWal(paths, m) > 0)).toBe(true);
    const db = await openDb(paths);
    assertUpgraded(paths, db, before);
    expect(backups(paths)).toHaveLength(1);
    db.close();
  });

  test("T29b(b) each cleanup step failing refuses to open and keeps the marker; then it finishes", async () => {
    const { paths, before } = await killedAfterCommit();
    for (const fail of ["checkpoint1", "vacuum", "checkpoint2", "clear"] as VacuumStep[]) {
      let opened: Database | undefined;
      const err = await openDb(paths, {
        hooks: {
          beforeVacuumStep: (step) => {
            if (step === fail) throw new Error(`injected at ${step}`);
          },
        },
      }).then(
        (db) => {
          opened = db;
          return undefined;
        },
        (e: unknown) => e,
      );
      opened?.close();
      expect(err).toBeInstanceOf(TarsError);
      expect((err as Error).message).toContain("清除舊內容的殘留失敗");
      expect((err as Error).message).toContain(`injected at ${fail}`);
      const ro = new Database(paths.agentDb, { readonly: true });
      expect(ro.query("SELECT value FROM meta WHERE key = 'vacuum_pending'").get()).toEqual({
        value: "10",
      });
      expect(facts(ro).keep).toEqual(before.facts.keep);
      expect(facts(ro).spentToday).toBe(before.facts.spentToday);
      ro.close();
    }
    const db = await openDb(paths);
    assertUpgraded(paths, db, before);
    db.close();
  });

  test("T29b(c) a reader holding a v9 snapshot blocks the checkpoint: refused, then done once it ends", async () => {
    const { paths, before } = await v9();
    const reader = new Database(paths.agentDb);
    reader.exec("BEGIN");
    reader.query("SELECT COUNT(*) FROM items").get();
    const err = await openDb(paths).then(
      (db) => {
        db.close();
        return undefined;
      },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TarsError);
    expect((err as Error).message).toContain("busy 1");
    const ro = new Database(paths.agentDb, { readonly: true });
    expect(ro.query("SELECT value FROM meta WHERE key = 'vacuum_pending'").get()).toEqual({
      value: "10",
    });
    ro.close();
    reader.exec("COMMIT");
    reader.close();
    const db = await openDb(paths);
    assertUpgraded(paths, db, before);
    db.close();
    // The checkpoint waits out busy_timeout (5 s) for the reader before it reports busy.
  }, 20_000);

  test("T29b(d) read-only and cost adjust's opening leave the pending cleanup alone", async () => {
    const { paths } = await killedAfterCommit();
    const size = () => [statSync(paths.agentDb).size, readFileSync(paths.agentDb).toString("hex")];
    const was = size();
    const ro = openDb(paths, { readonly: true });
    expect(ro?.query("SELECT value FROM meta WHERE key = 'vacuum_pending'").get()).toEqual({
      value: "10",
    });
    ro?.close();
    const asIs = await openDbAsIs(paths);
    expect(asIs.query("SELECT value FROM meta WHERE key = 'vacuum_pending'").get()).toEqual({
      value: "10",
    });
    expect(size()).toEqual(was);
    asIs.close();
  });
});
