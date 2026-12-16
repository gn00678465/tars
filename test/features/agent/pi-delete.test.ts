// T31 and T37(a): tars chat --delete-archived with Pi's rows in agent.db.
import { Database } from "bun:sqlite";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolvePaths } from "../../../src/core/paths.ts";
import { CONFIG_TEMPLATE } from "../../../src/features/agent/config.ts";
import { openDb } from "../../../src/features/agent/db.ts";
import { deleteCommand, type DeleteTestDeps } from "../../../src/features/agent/delete-command.ts";
import { shortId } from "../../../src/features/agent/store.ts";
import { fakeSecrets, tempHome, testDeps, TEST_NOW } from "../../helpers.ts";
import {
  DAY,
  markers,
  openPi,
  piId,
  piBytes,
  piDeleteWorld,
  reopen,
  rows,
  withDb,
  type PiWorld,
} from "./pi-delete-fixture.ts";

const worlds: PiWorld[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.fake.stop();
});

async function world(): Promise<PiWorld> {
  const w = await piDeleteWorld();
  worlds.push(w);
  return w;
}

const GUARD = "Pi 資料表不是已驗證的版本";
const COPIES =
  "寫入時複製的檔案系統（btrfs、APFS）、快照與外部備份可能還留有舊資料，這個指令清不到。";
const KEPT = "知識庫已經整理進去的內容不會刪。";
const FORK = "有從它分叉出來、內容還在的對話；先刪或等那些對話到期";
const LIVE = "還有沒結束的工作；等它結束再刪";

/** Days since each conversation was archived; null: not archived. Unnamed ones keep 40. */
function archive(w: PiWorld, days: Partial<Record<"A" | "B" | "C", number | null>>) {
  withDb(w, (db) => {
    for (const [k, d] of Object.entries(days))
      db.run("UPDATE conversations SET archived_at = ? WHERE id = ?", [
        d === null ? null : TEST_NOW - (d as number) * DAY,
        w[k as "A" | "B" | "C"],
      ]);
  });
}

/** --delete-archived (or --dry-run) as tars chat runs it, with what a test injects. */
async function del(
  w: Pick<PiWorld, "env" | "paths">,
  o: { dryRun?: boolean; vacuum?: boolean } = {},
  test: DeleteTestDeps = {},
) {
  const d = testDeps({ env: w.env, secrets: fakeSecrets(), signals: new EventEmitter() });
  const c = { ...d, approveCommand: () => "", selfCommand: d.selfCommand };
  let code: number;
  let error = "";
  try {
    code = await deleteCommand({ yes: true, ...o }, c, w.paths, async () => 1e12, undefined, test);
  } catch (err) {
    code = 1;
    error = (err as Error).message;
  }
  return { code, out: d.io.stdout.join("\n"), err: d.io.stderr.join("\n"), error };
}

const snapshot = (w: PiWorld) => ({ rows: rows(w), bytes: piBytes(w), markers: markers(w) });
const deletedIds = (w: PiWorld) =>
  withDb(w, (db) =>
    (
      db
        .query("SELECT id FROM conversations WHERE content_deleted_at IS NOT NULL ORDER BY id")
        .all() as { id: string }[]
    ).map((r) => r.id),
  );

/** Row counts of one Pi conversation in each table. */
const piRowsOf = (w: PiWorld, id: number) =>
  withDb(w, (db) => {
    const n = (sql: string) => (db.query(sql).get(id) as { n: number }).n;
    return {
      conversations: n("SELECT COUNT(*) AS n FROM pi_conversations WHERE id = ?"),
      entries: n("SELECT COUNT(*) AS n FROM pi_entries WHERE conversation_id = ?"),
      tasks: n("SELECT COUNT(*) AS n FROM pi_tasks WHERE conversation_id = ?"),
      submissions: n("SELECT COUNT(*) AS n FROM pi_submissions WHERE conversation_id = ?"),
      documents: n(
        `SELECT COUNT(*) AS n FROM pi_documents WHERE (scope_kind = 'conversation' AND owner_id = ?1)
           OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id = ?1))`,
      ),
    };
  });
const NONE = { conversations: 0, entries: 0, tasks: 0, submissions: 0, documents: 0 };

async function piHas(w: PiWorld, id: number): Promise<boolean> {
  const pi = await openPi(w.paths, w.fake.url);
  try {
    return (await pi.harness.conversation(piId(id), ctx)) !== undefined;
  } finally {
    await pi.close();
  }
}

/** Pi rows put in by SQL: what real Pi did not make here. Ids far above what Pi hands out. */
const sql = {
  conversation: (db: Database, id: number, o: { owner?: number; parent?: [number, number] }) =>
    db.run("INSERT INTO pi_conversations (id, owner_conversation_id, record) VALUES (?, ?, ?)", [
      id,
      o.owner ?? null,
      JSON.stringify({
        id,
        ...(o.parent === undefined
          ? {}
          : { parent: { conversationId: o.parent[0], at: o.parent[1] } }),
      }),
    ]),
  task: (db: Database, id: number, conv: number, status: string) =>
    db.run(
      `INSERT INTO pi_tasks (id, conversation_id, kind, status, abort_requested, background, record)
       VALUES (?, ?, '"pi.generation"', ?, 0, 0, ?)`,
      [id, conv, status, JSON.stringify({ id, conversationId: conv })],
    ),
  entry: (db: Database, id: number, conv: number, marker: string) =>
    db.run(
      "INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, 1, ?)",
      [id, conv, JSON.stringify({ id, text: marker })],
    ),
};
const K = 100_001;
const O = 100_010;
const OK = 100_011;
const Z = 100_020;

/** A blocked: nothing changes, and the preview says why. */
async function blocked(w: PiWorld, why: string) {
  const before = snapshot(w);
  const gone = deletedIds(w);
  const r = await del(w);
  expect(r.code).toBe(0);
  expect(r.out).toContain(`${shortId(w.A)}  ALPHA title（${why}）`);
  expect(deletedIds(w)).toEqual(gone);
  expect(snapshot(w)).toEqual(before);
}

describe("T31 --delete-archived with Pi's rows", () => {
  test("S1 only C: its Pi rows go, A and B stay and still answer", async () => {
    const w = await world();
    archive(w, { A: 10, B: 10 });
    const a = piRowsOf(w, w.pi.A);
    const b = piRowsOf(w, w.pi.B);
    const r = await del(w);
    expect(r.code).toBe(0);
    expect(deletedIds(w)).toEqual([w.C]);
    expect(piRowsOf(w, w.pi.C)).toEqual(NONE);
    expect(piRowsOf(w, w.pi.A)).toEqual(a);
    expect(piRowsOf(w, w.pi.B)).toEqual(b);
    expect(markers(w).CHARLIE).toBe(0);
    expect(await piHas(w, w.pi.C)).toBe(false);
    expect(await reopen(w, [w.pi.A, w.pi.B])).toEqual(["done", "done"]);
  });

  test("S2 A and C together: both go, B stays", async () => {
    const w = await world();
    archive(w, { B: 10 });
    const b = piRowsOf(w, w.pi.B);
    const r = await del(w);
    expect(r.code).toBe(0);
    expect(deletedIds(w)).toEqual([w.A, w.C].sort());
    expect(piRowsOf(w, w.pi.A)).toEqual(NONE);
    expect(piRowsOf(w, w.pi.C)).toEqual(NONE);
    expect(piRowsOf(w, w.pi.B)).toEqual(b);
    expect(markers(w)).toMatchObject({ ALPHA: 0, CHARLIE: 0 });
    expect(await reopen(w, [w.pi.B])).toEqual(["done"]);
  });

  test("S3 A alone while C has content: A is blocked as a fork source", async () => {
    const w = await world();
    archive(w, { B: 10, C: null });
    await blocked(w, FORK);
  });

  test("S3b C archived but not yet due: A is still blocked", async () => {
    const w = await world();
    archive(w, { B: 10, C: 10 });
    await blocked(w, FORK);
  });

  test("S6 a failure after Pi's rows went: everything is as before", async () => {
    const w = await world();
    archive(w, { B: 10 });
    const before = snapshot(w);
    const deletions = withDb(w, (db) => db.query("SELECT * FROM deletions").all());
    const r = await del(
      w,
      {},
      {
        hooks: {
          afterPiDelete: () => {
            throw new Error("injected");
          },
        },
      },
    );
    expect(r.code).toBe(1);
    expect(r.error).toBe("injected");
    expect(snapshot(w)).toEqual(before);
    expect(deletedIds(w)).toEqual([]);
    expect(withDb(w, (db) => db.query("SELECT * FROM deletions").all())).toEqual(deletions);
  });

  const guarded: [string, (w: PiWorld) => DeleteTestDeps][] = [
    [
      "S7 a column Pi 1.7.0 does not have",
      (w) => (withDb(w, (db) => db.run("ALTER TABLE pi_entries ADD COLUMN x TEXT")), {}),
    ],
    [
      "S8 another schema version",
      (w) => (withDb(w, (db) => db.run("UPDATE pi_durable_schema SET version = 3")), {}),
    ],
    ["S9 another installed release", () => ({ piVersion: "1.7.1" })],
    [
      "S10 a trigger on Pi's tables",
      (w) => (
        withDb(w, (db) =>
          db.run("CREATE TRIGGER t_pi AFTER DELETE ON pi_entries BEGIN SELECT 1; END"),
        ),
        {}
      ),
    ],
  ];
  for (const [name, change] of guarded)
    test(`${name}: --dry-run and the deletion both refuse, nothing changes`, async () => {
      const w = await world();
      archive(w, { B: 10 });
      const deps = change(w);
      const before = snapshot(w);
      for (const o of [{ dryRun: true }, {}]) {
        const r = await del(w, o, deps);
        expect(r.code).toBe(1);
        expect(r.error).toContain(`${GUARD}（`);
        expect(r.error).toContain("沒有刪除任何內容");
      }
      expect(snapshot(w)).toEqual(before);
      expect(deletedIds(w)).toEqual([]);
    });

  test("live: a task of A's not ended blocks A", async () => {
    const w = await world();
    await withoutC(w);
    withDb(w, (db) =>
      db.run(
        "UPDATE pi_tasks SET status = 'running' WHERE id = (SELECT MIN(id) FROM pi_tasks WHERE conversation_id = ?)",
        [w.pi.A],
      ),
    );
    await blocked(w, LIVE);
  });

  test("owner-live: a conversation A owns with a running task blocks A", async () => {
    const w = await world();
    await withoutC(w);
    withDb(w, (db) => {
      sql.conversation(db, K, { owner: w.pi.A });
      sql.task(db, K + 1, K, "running");
    });
    await blocked(w, LIVE);
  });

  test("owner-dead: a conversation A owns goes with A", async () => {
    const w = await world();
    archive(w, { B: 10 });
    withDb(w, (db) => {
      sql.conversation(db, K, { owner: w.pi.A });
      sql.task(db, K + 1, K, "terminal");
      sql.entry(db, K + 2, K, "KILO");
    });
    const r = await del(w);
    expect(r.code).toBe(0);
    expect(deletedIds(w)).toEqual([w.A, w.C].sort());
    expect(piRowsOf(w, K)).toEqual(NONE);
    expect(markers(w, ["KILO"]).KILO).toBe(0);
    expect(await reopen(w, [w.pi.B])).toEqual(["done"]);
  });

  test("orphan: a fork of A that tars never linked goes with A", async () => {
    const w = await world();
    archive(w, { B: 10 });
    withDb(w, (db) => sql.conversation(db, O, { parent: [w.pi.A, w.forkEntry] }));
    const r = await del(w);
    expect(r.code).toBe(0);
    expect(deletedIds(w)).toEqual([w.A, w.C].sort());
    expect(piRowsOf(w, O)).toEqual(NONE);
    expect(dangling(w)).toEqual([]);
  });

  test("orphan-owner: what the orphan owns goes too", async () => {
    const w = await world();
    archive(w, { B: 10 });
    withDb(w, (db) => {
      sql.conversation(db, O, { parent: [w.pi.A, w.forkEntry] });
      sql.conversation(db, OK, { owner: O });
      sql.task(db, OK + 100, OK, "terminal");
      sql.entry(db, OK + 101, OK, "OSCAR");
    });
    const r = await del(w);
    expect(r.code).toBe(0);
    expect(deletedIds(w)).toEqual([w.A, w.C].sort());
    expect(piRowsOf(w, O)).toEqual(NONE);
    expect(piRowsOf(w, OK)).toEqual(NONE);
    expect(markers(w, ["OSCAR"]).OSCAR).toBe(0);
  });

  test("orphan-owner-live: a running task under the orphan blocks A", async () => {
    const w = await world();
    await withoutC(w);
    withDb(w, (db) => {
      sql.conversation(db, O, { parent: [w.pi.A, w.forkEntry] });
      sql.conversation(db, OK, { owner: O });
      sql.task(db, OK + 100, OK, "running");
    });
    await blocked(w, LIVE);
  });

  test("mismatch: tars says C forks from B, Pi says from A: refused", async () => {
    const w = await world();
    archive(w, { B: 10 });
    withDb(w, (db) => db.run("UPDATE conversations SET fork_of = ? WHERE id = ?", [w.B, w.C]));
    const before = snapshot(w);
    const r = await del(w);
    expect(r.code).toBe(1);
    expect(r.error).toContain("分叉的紀錄在 tars 與 Pi 兩邊不一致");
    expect(r.error).toContain(w.C);
    expect(snapshot(w)).toEqual(before);
  });

  test("mismatch-pi: a Pi fork of A with entries but no tars link: refused", async () => {
    const w = await world();
    archive(w, { B: 10 });
    withDb(w, (db) => {
      sql.conversation(db, Z, { parent: [w.pi.A, w.forkEntry] });
      sql.entry(db, Z + 1, Z, "ZULU");
    });
    const before = snapshot(w);
    const r = await del(w);
    expect(r.code).toBe(1);
    expect(r.error).toContain(`Pi 對話 ${Z}`);
    expect(snapshot(w)).toEqual(before);
  });

  test("late-dangling: a fork that appears after the plan fails the check before commit", async () => {
    const w = await world();
    archive(w, { B: 10 });
    const before = snapshot(w);
    const r = await del(
      w,
      {},
      {
        hooks: {
          afterPlan: (db) => sql.conversation(db, Z, { parent: [w.pi.A, w.forkEntry] }),
        },
      },
    );
    expect(r.code).toBe(1);
    expect(r.error).toContain("刪除前的檢查沒有通過");
    expect(snapshot(w)).toEqual(before);
    expect(deletedIds(w)).toEqual([]);
  });

  test("task-docs: documents of A's tasks and their revisions go", async () => {
    const w = await world();
    archive(w, { B: 10 });
    withDb(w, (db) => {
      const task = (
        db
          .query(
            "SELECT MIN(id) AS id FROM pi_tasks WHERE conversation_id = ? AND kind = '\"pi.tool\"'",
          )
          .get(w.pi.A) as { id: number }
      ).id;
      expect(task).toBeNumber();
      db.run(
        `INSERT INTO pi_documents (id, kind, family, key_value, scope_kind, owner_id, created_at, record)
         VALUES (?, '"x.doc"', 0, 'k', 'task', ?, 0, ?)`,
        [Z, task, JSON.stringify({ text: "TASKDOC" })],
      );
      db.run(
        `INSERT INTO pi_document_revisions (document_id, seq, kind, version, content)
         VALUES (?, 1, 'base', 1, ?)`,
        [Z, JSON.stringify({ text: "TASKDOC" })],
      );
    });
    const r = await del(w);
    expect(r.code).toBe(0);
    withDb(w, (db) => {
      expect(db.query("SELECT COUNT(*) AS n FROM pi_documents WHERE id = ?").get(Z)).toEqual({
        n: 0,
      });
      expect(
        db.query("SELECT COUNT(*) AS n FROM pi_document_revisions WHERE document_id = ?").get(Z),
      ).toEqual({ n: 0 });
    });
    expect(piRowsOf(w, w.pi.A)).toEqual(NONE);
    expect(markers(w, ["TASKDOC"]).TASKDOC).toBe(0);
  });

  test("scope: B's rows are not touched when A and C go", async () => {
    const w = await world();
    archive(w, { B: 10 });
    const b = piRowsOf(w, w.pi.B);
    expect(b.entries).toBeGreaterThan(0);
    expect((await del(w)).code).toBe(0);
    expect(piRowsOf(w, w.pi.B)).toEqual(b);
    expect(markers(w).BRAVO).toBeGreaterThan(0);
  });

  test("bytes: the record counts tars's and Pi's bytes, and items counts Pi's entries", async () => {
    const w = await world();
    archive(w, { B: 10 });
    const expected = withDb(w, (db) => {
      let bytes = 0;
      let items = 0;
      const one = (sql: string, ...p: (string | number)[]) =>
        (db.query(sql).get(...p) as { n: number | null }).n ?? 0;
      for (const [tars, pi] of [
        [w.A, w.pi.A],
        [w.C, w.pi.C],
      ] as const) {
        bytes +=
          one("SELECT SUM(length(CAST(body AS BLOB))) AS n FROM items WHERE conv_id = ?", tars) +
          one(
            "SELECT SUM(length(CAST(input AS BLOB))) AS n FROM tool_calls WHERE conv_id = ?",
            tars,
          ) +
          one(
            "SELECT SUM(length(CAST(fields AS BLOB))) AS n FROM approvals WHERE conv_id = ?",
            tars,
          ) +
          one("SELECT length(CAST(title AS BLOB)) AS n FROM conversations WHERE id = ?", tars);
        for (const t of ["pi_entries", "pi_tasks", "pi_submissions"])
          bytes += one(
            `SELECT SUM(length(CAST(record AS BLOB))) AS n FROM ${t} WHERE conversation_id = ?`,
            pi,
          );
        bytes += one(
          "SELECT length(CAST(record AS BLOB)) AS n FROM pi_conversations WHERE id = ?",
          pi,
        );
        const docs = `SELECT id FROM pi_documents WHERE (scope_kind = 'conversation' AND owner_id = ?1)
          OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id = ?1))`;
        bytes += one(
          `SELECT SUM(length(CAST(record AS BLOB))) AS n FROM pi_documents WHERE id IN (${docs})`,
          pi,
        );
        bytes += one(
          `SELECT SUM(length(CAST(content AS BLOB))) AS n FROM pi_document_revisions WHERE document_id IN (${docs})`,
          pi,
        );
        items +=
          one("SELECT COUNT(*) AS n FROM items WHERE conv_id = ?", tars) +
          one("SELECT COUNT(*) AS n FROM pi_entries WHERE conversation_id = ?", pi);
      }
      return { bytes, items };
    });
    expect((await del(w)).code).toBe(0);
    expect(
      withDb(w, (db) => db.query("SELECT bytes, items FROM deletions ORDER BY rowid DESC").get()),
    ).toEqual(expected);
  });

  test("no-vacuum: C's text is gone from the file and the WAL without the rewrite", async () => {
    const w = await world();
    archive(w, { A: 10, B: 10 });
    const r = await del(w, { vacuum: false });
    expect(r.code).toBe(0);
    expect(deletedIds(w)).toEqual([w.C]);
    expect(markers(w).CHARLIE).toBe(0);
  });

  test("no-pi: without Pi's tables it deletes as before; a Pi link without them is refused", async () => {
    const home = tempHome();
    const env = {
      HOME: home,
      TARS_DATA_DIR: join(home, "data"),
      XDG_CONFIG_HOME: join(home, "config"),
    };
    const paths = resolvePaths(env);
    mkdirSync(paths.config, { recursive: true });
    writeFileSync(
      paths.configFile,
      CONFIG_TEMPLATE.replace(
        /^# delete_archived_after_days = 90 .*$/m,
        "delete_archived_after_days = 30",
      ),
    );
    const db = await openDb(paths);
    const conv = (id: string, pi: number | null) =>
      db.run(
        `INSERT INTO conversations (id, title, provider, model, effort, created_at, updated_at, archived_at, pi_conv_id)
         VALUES (?, 'NOPI title', 'anthropic', 'm', 'low', 0, 0, ?, ?)`,
        [id, TEST_NOW - 40 * DAY, pi],
      );
    conv("conv-nopi-0001", null);
    db.close();
    const ok = await del({ env, paths });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("刪除了 1 個對話的內容");
    const again = new Database(paths.agentDb);
    again.run(
      `INSERT INTO conversations (id, title, provider, model, effort, created_at, updated_at, archived_at, pi_conv_id)
       VALUES ('conv-nopi-0002', 't', 'anthropic', 'm', 'low', 0, 0, ?, 5)`,
      [TEST_NOW - 40 * DAY],
    );
    again.close();
    for (const o of [{ dryRun: true }, {}]) {
      const r = await del({ env, paths }, o);
      expect(r.code).toBe(1);
      expect(r.error).toContain(`${GUARD}（有對話連到 Pi，卻沒有 Pi 的資料表）`);
    }
  });

  test("text: the preview and the end say what this cannot reach and what the knowledge base keeps", async () => {
    const w = await world();
    archive(w, { A: 10, B: 10 });
    const dry = await del(w, { dryRun: true });
    expect(dry.out).toContain(COPIES);
    expect(dry.out).toContain(KEPT);
    expect(dry.out).not.toContain("知識庫不動");
    const r = await del(w);
    expect(r.out).toContain(KEPT);
    expect(r.out.split(COPIES).length - 1).toBe(2);
    expect(r.out.trimEnd().endsWith(COPIES)).toBe(true);
  });
});

describe("T37 conversations whose content is gone", () => {
  test("(a) after C goes, and after A and C both went, the next deletions plan and run", async () => {
    const w = await world();
    archive(w, { A: 10, B: 10 });
    expect((await del(w)).code).toBe(0);
    expect(deletedIds(w)).toEqual([w.C]);
    archive(w, { A: 40 });
    const dryA = await del(w, { dryRun: true });
    expect(dryA.code).toBe(0);
    expect(dryA.out).toContain(`${shortId(w.A)}  ALPHA title`);
    expect((await del(w)).code).toBe(0);
    expect(deletedIds(w)).toEqual([w.A, w.C].sort());
    archive(w, { B: 40 });
    const dryB = await del(w, { dryRun: true });
    expect(dryB.code).toBe(0);
    expect(dryB.out).toContain(`將刪除 1 個對話的內容`);
    expect((await del(w)).code).toBe(0);
    expect(deletedIds(w)).toEqual([w.A, w.B, w.C].sort());
    expect(markers(w)).toEqual({ ALPHA: 0, BRAVO: 0, CHARLIE: 0 });
  });
});

/** C deleted by the command itself, so A's only reason left is the one a test gives it. */
async function withoutC(w: PiWorld) {
  archive(w, { A: 10, B: 10 });
  expect((await del(w)).code).toBe(0);
  expect(deletedIds(w)).toEqual([w.C]);
  // A run that deletes nothing rewrites the file without secure_delete, which leaves copies of
  // live text in the pages' unused space; one such run first, so the blocked run's is a no-op.
  expect((await del(w)).code).toBe(0);
  archive(w, { A: 40 });
}

/** Pi conversations whose parent or owner is gone. */
const dangling = (w: PiWorld) =>
  withDb(w, (db) =>
    db
      .query(
        `SELECT c.id FROM pi_conversations c WHERE
           (json_extract(c.record, '$.parent.conversationId') IS NOT NULL AND NOT EXISTS
             (SELECT 1 FROM pi_conversations p WHERE p.id = json_extract(c.record, '$.parent.conversationId')))
           OR (c.owner_conversation_id IS NOT NULL AND NOT EXISTS
             (SELECT 1 FROM pi_conversations o WHERE o.id = c.owner_conversation_id))`,
      )
      .all(),
  );
