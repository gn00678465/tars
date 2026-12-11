import {
  beginTurn,
  findTurnByRequest,
  newId,
  readEpoch,
} from "../../../src/features/agent/store.ts";
import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TarsError } from "../../../src/core/exit.ts";
import {
  acquireLock,
  acquireLockAt,
  MIGRATIONS,
  openDb,
  openSqlite,
  readLockInfo,
} from "../../../src/features/agent/db.ts";
import { spent } from "../../../src/features/agent/ledger.ts";
import {
  agentDb,
  insertItems,
  insertToolCalls,
  isolatedPaths,
  NOW,
  PROVIDER,
  seedTurn,
} from "./db-fixture.ts";

async function refusal(promise: Promise<unknown>): Promise<TarsError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(TarsError);
    return err as TarsError;
  }
  throw new Error("expected a refusal");
}

describe("acquireLock", () => {
  test("a second holder is refused with the first holder's pid from lock.json", async () => {
    const paths = isolatedPaths();
    const first = await acquireLock(paths, NOW);
    try {
      expect(await readLockInfo(paths)).toEqual({
        pid: process.pid,
        startedAt: NOW.getTime(),
        command: "chat",
      });
      const err = await refusal(acquireLock(paths, NOW));
      expect(err.exitCode).toBe(1);
      expect(err.message).toBe(
        `對話資料庫正由 tars chat 使用（pid ${process.pid}，${NOW.toISOString()} 開始）`,
      );
    } finally {
      first.release();
    }
  });

  test("tars serve holding it is named as serve", async () => {
    const paths = isolatedPaths();
    const first = await acquireLock(paths, NOW, "serve");
    try {
      expect((await refusal(acquireLock(paths, NOW))).message).toBe(
        `對話資料庫正由 tars serve 使用（pid ${process.pid}，${NOW.toISOString()} 開始）`,
      );
    } finally {
      first.release();
    }
  });

  test("without a readable lock.json no holder is named", async () => {
    const paths = isolatedPaths();
    const first = await acquireLock(paths, NOW);
    try {
      writeFileSync(paths.agentLockInfo, "not json");
      expect((await refusal(acquireLock(paths, NOW))).message).toBe(
        "對話資料庫正由另一個 tars 行程使用",
      );
    } finally {
      first.release();
    }
  });

  test("after release the lock can be taken again", async () => {
    const paths = isolatedPaths();
    (await acquireLock(paths, NOW)).release();
    const again = await acquireLock(paths, NOW);
    again.release();
  });
});

describe("acquireLockAt", () => {
  test("two different locks do not block each other; each refuses its own second holder", async () => {
    const paths = isolatedPaths();
    const other = {
      file: join(paths.agent, "other-lock.db"),
      infoFile: join(paths.agent, "other-lock.json"),
      busy: () => "另一個 other 正在執行",
      command: "other",
    };
    const chat = await acquireLock(paths, NOW);
    const held = await acquireLockAt(other, NOW);
    try {
      expect((await refusal(acquireLockAt(other, NOW))).message).toBe("另一個 other 正在執行");
      expect((await refusal(acquireLock(paths, NOW))).message).toStartWith(
        "對話資料庫正由 tars chat 使用",
      );
      expect(await readLockInfo(paths)).toMatchObject({ command: "chat" });
    } finally {
      held.release();
      chat.release();
    }
  });
});

describe("openSqlite", () => {
  test('read-only, a database from a newer tars gives "newer" instead of throwing', async () => {
    const { paths, db } = await agentDb();
    db.run("UPDATE meta SET value = '99' WHERE key = 'schema_version'");
    db.close();
    expect(openSqlite(paths.agentDb, MIGRATIONS, { readonly: true })).toBe("newer");
    const known = openSqlite(paths.agentDb, Array<string>(99).fill(""), { readonly: true });
    expect(known).toBeInstanceOf(Database);
    (known as Database).close();
  });
});

describe("openDb", () => {
  test("an empty database migrates to version 15 with every table, and nothing to wipe", async () => {
    const { db } = await agentDb();
    expect(MIGRATIONS.length).toBe(15);
    expect(db.query("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({
      value: "15",
    });
    // No conversation: Q3 records no deletion and leaves no cleanup pending.
    expect(db.query("SELECT COUNT(*) AS n FROM deletions").get()).toEqual({ n: 0 });
    expect(db.query("SELECT 1 FROM meta WHERE key = 'vacuum_pending'").get()).toBeNull();
    const tables = (
      db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
        name: string;
      }[]
    )
      .map((r) => r.name)
      .filter((n) => !n.startsWith("sqlite_"));
    expect(tables).toEqual([
      "adjustments",
      "approval_modes",
      "approvals",
      "conversations",
      "deletions",
      "items",
      "mcp_servers",
      "mcp_tool_policies",
      "meta",
      "questions",
      "tool_calls",
      "tool_texts",
      "turns",
      "usage",
    ]);
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    db.close();
  });

  /**
   * A version 1 file whose clock went back: usage 3 was written after usage 2 with an earlier
   * time. Version 1 counted by time, so after the adjustment at 200 it counted usage 2 and 4.
   */
  function v1WithSkew(journal: "DELETE" | "WAL" = "DELETE", writer: "closed" | "open" = "closed") {
    const paths = isolatedPaths();
    mkdirSync(paths.agent, { recursive: true });
    const v1 = new Database(paths.agentDb, { create: true });
    v1.exec(`PRAGMA journal_mode=${journal}`);
    v1.exec(MIGRATIONS[0] as string);
    v1.run("INSERT INTO meta (key, value) VALUES ('schema_version', '1')");
    const turn = seedTurn(v1);
    for (const [step, at, usd] of [
      [1, 100, 1],
      [2, 300, 2],
      [3, 150, 3],
      [4, 400, 4],
    ] as const)
      v1.run(
        `INSERT INTO usage (turn_id, conv_id, step, attempt, provider, model, state, reserved_usd,
           max_tokens, cost_usd, cost_source, price, at, day, month)
         VALUES (?, ?, ?, 1, 'anthropic', 'm', 'final', 1, 0, ?, 'table', '{}', ?, 'd', '2026-11')`,
        [turn.turnId, turn.convId, step, usd, at],
      );
    v1.run(
      "INSERT INTO adjustments (provider, at, month, spent_usd) VALUES ('anthropic', 200, '2026-11', 9)",
    );
    if (writer === "closed") v1.close();
    return { paths, writer: v1 };
  }
  const V1_SPENT = 9 + 2 + 4;

  test("migrating version 1 keeps the total, a clock that went back included", async () => {
    const db = await openDb(v1WithSkew().paths);
    expect(spent(db, "anthropic", PROVIDER, NOW)).toBe(V1_SPENT);
    db.close();
  });

  test.each([
    ["DELETE", "closed"],
    ["WAL", "closed"],
    ["WAL", "open"],
  ] as const)(
    "a reader of a version 1 file (%s journal, writer %s) gets the same total and cannot write",
    (journal, writer) => {
      const v1 = v1WithSkew(journal, writer);
      const db = openDb(v1.paths, { readonly: true });
      if (db === undefined) throw new Error("no database");
      try {
        expect(spent(db, "anthropic", PROVIDER, NOW)).toBe(V1_SPENT);
        expect(() => db.run("UPDATE adjustments SET spent_usd = 0")).toThrow();
      } finally {
        db.close();
        v1.writer.close();
      }
      const raw = new Database(v1.paths.agentDb, { readonly: true });
      expect(raw.query("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({
        value: "1",
      });
      expect(raw.query("SELECT spent_usd FROM adjustments").all()).toEqual([{ spent_usd: 9 }]);
      raw.close();
    },
  );

  test("version 2 to 15 adds parent_id, request_id and its index, the epoch, the deletion columns, Auto's, the run keys, Pi's columns, the MCP servers and their tools' settings, and the calls' whole texts", async () => {
    const paths = isolatedPaths();
    mkdirSync(paths.agent, { recursive: true });
    const v2 = new Database(paths.agentDb, { create: true });
    for (const sql of MIGRATIONS.slice(0, 2)) v2.exec(sql);
    v2.run("INSERT INTO meta (key, value) VALUES ('schema_version', '2')");
    seedTurn(v2);
    type Master = { type: string; name: string; sql: string | null };
    const master = (db: Database) =>
      db.query("SELECT type, name, sql FROM sqlite_master ORDER BY 1, 2").all() as Master[];
    const dump = (db: Database) =>
      ["conversations", "turns"].map((t) => db.query(`SELECT * FROM ${t} ORDER BY 1, 2`).all());
    const changed = (m: Master) =>
      m.type === "table" &&
      ["conversations", "turns", "approvals", "tool_calls", "items", "usage"].includes(m.name);
    const added = new Set([
      "turns_request_id",
      "conversations_active",
      "deletions",
      "approval_modes",
      "tool_calls_action",
      "conversations_pi",
      "items_pi",
      "mcp_servers",
      "sqlite_autoindex_mcp_servers_1",
      "sqlite_autoindex_mcp_servers_2",
      "sqlite_autoindex_mcp_servers_3",
      "questions",
      "questions_conv",
      "sqlite_autoindex_questions_1",
      "sqlite_autoindex_questions_2",
      "mcp_tool_policies",
      "sqlite_autoindex_mcp_tool_policies_1",
      "tool_texts",
      "tool_texts_conv",
      "sqlite_autoindex_tool_texts_1",
    ]);
    const before = { master: master(v2), rows: dump(v2) };
    v2.close();
    const db = await openDb(paths);
    const after = master(db);
    expect(after.filter((m) => !changed(m) && !added.has(m.name))).toEqual(
      before.master.filter((m) => !changed(m)),
    );
    const sqlOf = (ms: Master[], name: string) =>
      ms.find((m) => m.type === "table" && m.name === name)?.sql as string;
    // Version 12: a transcription's usage row has no turn.
    expect(sqlOf(after, "usage")).toBe(
      sqlOf(before.master, "usage")
        .replace("CREATE TABLE usage", 'CREATE TABLE "usage"')
        .replace("turn_id TEXT NOT NULL REFERENCES", "turn_id TEXT REFERENCES"),
    );
    const plus = (sql: string, column: string) =>
      `${sql.slice(0, sql.lastIndexOf(")"))}, ${column})`;
    const plusAll = (sql: string, ...columns: string[]) => columns.reduce(plus, sql);
    expect(sqlOf(after, "conversations")).toBe(
      plusAll(
        sqlOf(before.master, "conversations"),
        "parent_id TEXT REFERENCES conversations(id)",
        "archived_at INTEGER",
        "content_deleted_at INTEGER",
        "pi_conv_id INTEGER",
        "fork_of TEXT REFERENCES conversations(id)",
        "fork_entry INTEGER",
        "pi_projected INTEGER",
        "thinking_key TEXT",
      ),
    );
    expect(sqlOf(after, "turns")).toBe(
      plusAll(
        sqlOf(before.master, "turns"),
        "request_id TEXT",
        "pi_entry_start INTEGER",
        "pi_task_id INTEGER",
        "compaction TEXT",
      ),
    );
    // items has a table constraint, which SQLite keeps after the added columns.
    expect(sqlOf(after, "items")).toBe(
      sqlOf(before.master, "items").replace(
        "created_at INTEGER NOT NULL,",
        "created_at INTEGER NOT NULL, pi_entry INTEGER, sub INTEGER, from_conv TEXT,",
      ),
    );
    expect(sqlOf(after, "approvals")).toBe(
      plusAll(
        sqlOf(before.master, "approvals"),
        "auto_basis TEXT",
        "decided_conn TEXT",
        "signaled_at INTEGER",
        "signal_result TEXT",
      ),
    );
    expect(sqlOf(after, "tool_calls")).toBe(
      plusAll(
        sqlOf(before.master, "tool_calls"),
        "idempotency_key TEXT",
        "action_hash TEXT",
        "key_reuse TEXT CHECK (key_reuse IN ('reused', 'refused'))",
        "pi_task_id INTEGER",
      ),
    );
    for (const name of ["turns_request_id", "tool_calls_action", "conversations_pi", "items_pi"])
      expect(after.find((m) => m.name === name)?.type).toBe("index");
    // Q3: the title is wiped and the conversation is archived with its content gone.
    expect(dump(db)).toEqual(
      before.rows.map((rows, i) =>
        rows.map((r) => ({
          ...(r as object),
          ...(i === 0
            ? {
                title: "",
                parent_id: null,
                archived_at: expect.any(Number),
                content_deleted_at: expect.any(Number),
                pi_conv_id: null,
                fork_of: null,
                fork_entry: null,
                pi_projected: null,
                thinking_key: null,
              }
            : { request_id: null, pi_entry_start: null, pi_task_id: null, compaction: null }),
        })),
      ),
    );
    expect(db.query("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({
      value: "15",
    });
    expect(readEpoch(db)).toMatch(/^[0-9a-f]{32}$/);
    db.close();
  });

  test("version 7 to 10 (M5 story 3): every approval keeps its row, none is Auto's, the mode is Manual", async () => {
    const paths = isolatedPaths();
    mkdirSync(paths.agent, { recursive: true });
    const v7 = new Database(paths.agentDb, { create: true });
    // Migration 3 is a comment only, which bun:sqlite refuses to run alone.
    for (const sql of MIGRATIONS.slice(0, 7)) if (!sql.startsWith("--")) v7.exec(sql);
    v7.run("INSERT INTO meta (key, value) VALUES ('schema_version', '7')");
    v7.run(
      `INSERT INTO approvals (id, tool_call_id, conv_id, hash, fields, state, created_at, expires_at,
         decided_at, decided_via) VALUES ('a1', 'c1', 'v1', 'h', '{}', 'approved', 1, 2, 1, 'remote')`,
    );
    const before = v7.query("SELECT * FROM approvals").all();
    v7.close();
    const db = await openDb(paths);
    // Q3 wipes the approved fields; the rest of the row stays.
    expect(db.query("SELECT * FROM approvals").all()).toEqual(
      before.map((r) => ({
        ...(r as object),
        fields: "{}",
        auto_basis: null,
        decided_conn: null,
        signaled_at: null,
        signal_result: null,
      })),
    );
    expect(db.query("SELECT COUNT(*) AS n FROM approval_modes").get()).toEqual({ n: 0 });
    db.close();
  });

  test("version 8 to 10 (M5 G1): every tool call keeps its row, with no key and no action", async () => {
    const paths = isolatedPaths();
    mkdirSync(paths.agent, { recursive: true });
    const v8 = new Database(paths.agentDb, { create: true });
    for (const sql of MIGRATIONS.slice(0, 8)) if (!sql.startsWith("--")) v8.exec(sql);
    v8.run("INSERT INTO meta (key, value) VALUES ('schema_version', '8')");
    const { turnId, convId } = seedTurn(v8);
    v8.run(
      `INSERT INTO tool_calls (id, turn_id, conv_id, step, provider_call_id, name, input, state)
       VALUES ('c1', ?, ?, 1, 'p1', 'tars', '{}', 'interrupted')`,
      [turnId, convId],
    );
    const before = v8.query("SELECT * FROM tool_calls").all();
    v8.close();
    const db = await openDb(paths);
    expect(db.query("SELECT * FROM tool_calls").all()).toEqual(
      before.map((r) => ({
        ...(r as object),
        input: "{}",
        idempotency_key: null,
        action_hash: null,
        key_reuse: null,
        pi_task_id: null,
      })),
    );
    db.close();
  });

  test("version 3 to 4: an earlier conversation has no parentId", async () => {
    const paths = isolatedPaths();
    mkdirSync(paths.agent, { recursive: true });
    const v3 = new Database(paths.agentDb, { create: true });
    // Migration 3 is a comment only; the version alone makes the file version 3.
    for (const sql of MIGRATIONS.slice(0, 2)) v3.exec(sql);
    v3.run("INSERT INTO meta (key, value) VALUES ('schema_version', '3')");
    const { convId } = seedTurn(v3);
    v3.close();
    const db = await openDb(paths);
    // Version 10 wipes its content, so the row is read as it is.
    expect(
      db.query("SELECT parent_id, fork_of FROM conversations WHERE id = ?").get(convId),
    ).toEqual({ parent_id: null, fork_of: null });
    db.close();
  });

  test("T111(d) version 11 to 14: a broken reference outside usage from before the upgrade does not block it", async () => {
    const paths = isolatedPaths();
    mkdirSync(paths.agent, { recursive: true });
    const v11 = new Database(paths.agentDb, { create: true });
    for (const sql of MIGRATIONS.slice(0, 11)) if (!sql.startsWith("--")) v11.exec(sql);
    v11.run("INSERT INTO meta (key, value) VALUES ('schema_version', '11')");
    const { convId } = seedTurn(v11);
    // Foreign keys are off on this connection: an approval of a tool call that is gone.
    v11.run(
      `INSERT INTO approvals (id, tool_call_id, conv_id, hash, fields, state, created_at, expires_at)
       VALUES ('a1', 'gone', ?, 'h', '{}', 'denied', 1, 2)`,
      [convId],
    );
    const broken = v11.query("PRAGMA foreign_key_check").all();
    expect(broken).toMatchObject([{ table: "approvals", parent: "tool_calls" }]);
    v11.close();
    const db = await openDb(paths);
    expect(db.query("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({
      value: "15",
    });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual(broken);
    db.close();
  });

  test.each([
    ["approvals", "UPDATE approvals SET tool_call_id = 'gone'"],
    ["usage", "UPDATE usage SET turn_id = 'gone'"],
  ])("T111(e) an upgrade step that breaks a reference in %s is rolled back", async (_, sql) => {
    const paths = isolatedPaths();
    const current = await openDb(paths);
    const { turnId, convId } = seedTurn(current);
    insertToolCalls(current, [
      { id: "c1", turnId, convId, step: 1, providerCallId: "p1", name: "tars", input: {} },
    ]);
    current.run(
      `INSERT INTO approvals (id, tool_call_id, conv_id, hash, fields, state, created_at, expires_at)
       VALUES ('a1', 'c1', ?, 'h', '{}', 'denied', 1, 2)`,
      [convId],
    );
    current.run(
      `INSERT INTO usage (turn_id, conv_id, step, attempt, provider, model, state, reserved_usd,
         max_tokens, cost_usd, cost_source, price, at, day, month)
       VALUES (?, ?, 1, 1, 'anthropic', 'm', 'final', 0, 0, 0.1, 'provider', '{}', 1, '2026-11-19', '2026-11')`,
      [turnId, convId],
    );
    current.close();
    // Deferred, the step's broken reference is still there when the upgrade checks.
    const step = `PRAGMA defer_foreign_keys=ON;\n${sql};`;
    const err = await refusal(openSqlite(paths.agentDb, [...MIGRATIONS, step], { backup: true }));
    expect(err.message).toBe("資料庫升級後有失效的參照，升級已取消");
    const db = await openDb(paths);
    expect(db.query("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({
      value: String(MIGRATIONS.length),
    });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    db.close();
  });

  test.each([
    [
      "an open without backup (as wiki.db's) runs its upgrade past an old broken reference in usage",
      false,
    ],
    ["agent.db already at the latest version, opened with backup, keeps one too", true],
  ])("T111(d2) %s", async (_, steady) => {
    const paths = isolatedPaths();
    mkdirSync(paths.agent, { recursive: true });
    const file = steady ? paths.agentDb : join(paths.agent, "other.db");
    const migrations = steady
      ? MIGRATIONS
      : [
          `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
           CREATE TABLE turns (id TEXT PRIMARY KEY);
           CREATE TABLE usage (id INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL REFERENCES turns(id));`,
          "CREATE TABLE extra (id INTEGER PRIMARY KEY);",
        ];
    // The old file, before the open under test: at v1 for the upgrade, at the latest otherwise.
    (
      await openSqlite(file, steady ? migrations : migrations.slice(0, 1), { backup: steady })
    ).close();
    const raw = new Database(file);
    // Foreign keys are off on this connection: a usage row of a turn that is gone.
    if (steady)
      raw.run(
        `INSERT INTO usage (turn_id, conv_id, step, attempt, provider, model, state, reserved_usd,
           max_tokens, cost_usd, cost_source, price, at, day, month)
         VALUES ('gone', 'c', 1, 1, 'anthropic', 'm', 'final', 0, 0, 0.1, 'provider', '{}', 1, '2026-11-19', '2026-11')`,
      );
    else raw.run("INSERT INTO usage (turn_id) VALUES ('gone')");
    const broken = raw.query("PRAGMA foreign_key_check").all();
    expect(broken).toMatchObject([{ table: "usage", parent: "turns" }]);
    raw.close();
    const db = await openSqlite(file, migrations, steady ? { backup: true } : {});
    expect(db.query("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({
      value: String(migrations.length),
    });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual(broken);
    db.close();
  });

  /** A version 5 file with conversations, turns, items and usage, for the upgrade to 6. */
  async function v5WithData() {
    const paths = isolatedPaths();
    mkdirSync(paths.agent, { recursive: true });
    const v5 = new Database(paths.agentDb, { create: true });
    v5.exec("PRAGMA journal_mode=WAL");
    // Migration 3 is a comment only, which exec refuses.
    for (const sql of MIGRATIONS.slice(0, 5)) if (!sql.startsWith("--")) v5.exec(sql);
    v5.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '5')");
    for (const text of ["一", "二", "三"]) {
      const t = seedTurn(v5, { text });
      insertItems(v5, t.convId, t.turnId, [{ kind: "user", step: 0, body: { text } }], 1);
    }
    return { paths, v5 };
  }

  test("version 5 to 10 backs the file up first, owner-only, and keeps every count but the wiped items", async () => {
    const { paths, v5 } = await v5WithData();
    const counts = (d: Database) =>
      ["conversations", "turns", "items"].map(
        (t) => (d.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n,
      );
    const before = counts(v5);
    v5.close();
    const db = await openDb(paths);
    // Q3: the items are wiped, every other row stays, and each conversation is put away.
    expect(counts(db)).toEqual([...before.slice(0, 2), 0]);
    expect(
      db.query("SELECT COUNT(*) AS n FROM conversations WHERE archived_at IS NULL").get(),
    ).toEqual({ n: 0 });
    const backups = readdirSync(paths.agent).filter((f) => f.startsWith("agent.db.bak-v5-"));
    expect(backups).toHaveLength(1);
    const file = join(paths.agent, backups[0] as string);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // The copy is a database of the old version with the same rows.
    const copy = new Database(file, { readonly: true });
    expect(copy.query("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({
      value: "5",
    });
    expect(counts(copy)).toEqual(before);
    copy.close();
    db.close();
    // Already current: opening again makes no second copy.
    (await openDb(paths)).close();
    expect(readdirSync(paths.agent).filter((f) => f.includes(".bak-"))).toHaveLength(1);
  });

  test("a backup that cannot be written stops the upgrade and leaves the file at version 5", async () => {
    const { paths, v5 } = await v5WithData();
    v5.close();
    // The copy cannot be made, whatever the reason.
    const real = Database.prototype.run;
    const spy = spyOn(Database.prototype, "run").mockImplementation(function (
      this: Database,
      sql: string,
      ...rest: unknown[]
    ) {
      if (sql.startsWith("VACUUM INTO")) throw new Error("disk full");
      return real.call(this, sql, ...(rest as []));
    } as typeof real);
    try {
      await expect(openDb(paths)).rejects.toThrow("升級前備份資料庫失敗");
    } finally {
      spy.mockRestore();
    }
    const raw = new Database(paths.agentDb, { readonly: true });
    expect(raw.query("SELECT value FROM meta WHERE key = 'schema_version'").get()).toEqual({
      value: "5",
    });
    raw.close();
  });

  test("each new database gets its own epoch, kept across reopening", async () => {
    const a = await agentDb();
    const b = await agentDb();
    const epoch = readEpoch(a.db);
    expect(epoch).toMatch(/^[0-9a-f]{32}$/);
    expect(readEpoch(b.db)).not.toBe(epoch);
    a.db.close();
    b.db.close();
    const again = await openDb(a.paths);
    expect(readEpoch(again)).toBe(epoch);
    again.close();
  });

  test("a request_id is unique over the whole database; a second one rolls its turn back", async () => {
    const { db } = await agentDb();
    const first = seedTurn(db);
    const requestId = newId();
    beginTurn(db, {
      id: newId(),
      convId: first.convId,
      kind: "chat",
      effort: null,
      now: NOW.getTime(),
      requestId,
    });
    const other = seedTurn(db);
    const turnId = newId();
    expect(() =>
      db.transaction(() =>
        beginTurn(db, {
          id: turnId,
          convId: other.convId,
          kind: "chat",
          effort: null,
          now: NOW.getTime(),
          requestId,
        }),
      )(),
    ).toThrow(/UNIQUE/);
    expect(db.query("SELECT 1 FROM turns WHERE id = ?").get(turnId)).toBeNull();
    expect(findTurnByRequest(db, requestId)?.convId).toBe(first.convId);
    db.close();
  });

  test("reopening does not migrate again", async () => {
    const { paths, db } = await agentDb();
    db.run(
      "INSERT INTO adjustments (provider, at, month, spent_usd) VALUES ('anthropic', 1, '2026-11', 1)",
    );
    db.close();
    const again = await openDb(paths);
    expect(again.query("SELECT count(*) AS n FROM adjustments").get()).toEqual({ n: 1 });
    again.close();
  });

  const newerDb = async () => {
    const { paths, db } = await agentDb();
    db.run("UPDATE meta SET value = '99' WHERE key = 'schema_version'");
    db.close();
    return paths;
  };

  test("a database from a newer tars is refused read-only", async () => {
    const paths = await newerDb();
    expect(() => openDb(paths, { readonly: true })).toThrow("較新的 tars");
  });

  test("a database from a newer tars is refused for writing", async () => {
    const err = await refusal(openDb(await newerDb()));
    expect(err.message).toContain("較新的 tars");
  });

  test("read-only opening works while the lock is held and a writer is open", async () => {
    const { paths, db } = await agentDb();
    const lock = await acquireLock(paths, NOW);
    try {
      db.run(
        "INSERT INTO adjustments (provider, at, month, spent_usd) VALUES ('anthropic', 1, '2026-11', 2)",
      );
      const ro = openDb(paths, { readonly: true });
      expect(ro).toBeInstanceOf(Database);
      expect(ro?.query("SELECT spent_usd FROM adjustments").get()).toEqual({ spent_usd: 2 });
      ro?.close();
    } finally {
      lock.release();
      db.close();
    }
  });

  test("read-only opening of a missing database gives undefined and creates nothing", () => {
    const paths = isolatedPaths();
    expect(openDb(paths, { readonly: true })).toBeUndefined();
    expect(existsSync(paths.agentDb)).toBe(false);
    expect(existsSync(paths.agent)).toBe(false);
  });

  test("read-only opening of a database with no schema yet gives undefined", () => {
    const paths = isolatedPaths();
    mkdirSync(paths.agent, { recursive: true });
    new Database(paths.agentDb, { create: true }).close();
    expect(openDb(paths, { readonly: true })).toBeUndefined();
  });
});
