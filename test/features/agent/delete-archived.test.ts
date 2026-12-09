import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TarsError } from "../../../src/core/exit.ts";
import type { Env, TarsPaths } from "../../../src/core/paths.ts";
import type { Terminal } from "../../../src/core/terminal.ts";
import { CONFIG_TEMPLATE } from "../../../src/features/agent/config.ts";
import { acquireLock, MIGRATIONS } from "../../../src/features/agent/db.ts";
import { deleteCommand } from "../../../src/features/agent/delete-command.ts";
import * as store from "../../../src/features/agent/store.ts";
import { adapterFor } from "../../../src/features/agent/provider.ts";
import { openWikiDb } from "../../../src/features/wiki/db.ts";
import { run } from "../../../src/main.ts";
import { startFakeAnthropic, text, type FakeAnthropic } from "../../fakes/anthropic.ts";
import { fakeSecrets, scriptedTerminal, testDeps, TEST_NOW } from "../../helpers.ts";
import { piHome, REPO } from "./pi-fixture.ts";

const DAY = 86_400_000;
const ON = CONFIG_TEMPLATE.replace(
  /^# delete_archived_after_days = 90 .*$/m,
  "delete_archived_after_days = 30",
);

/** A data dir and a fake API; tars opens the database and the engine itself, as it would. */
interface Home {
  readonly fake: FakeAnthropic;
  readonly paths: TarsPaths;
  readonly env: Env;
}

const homes: Home[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.fake.stop();
});

function home(config: string): Home {
  const fake = startFakeAnthropic();
  const h = { fake, ...piHome(fake.url, { config }) };
  homes.push(h);
  return h;
}

type Answers = Parameters<typeof scriptedTerminal>[0];
let lastTerminal: ReturnType<typeof scriptedTerminal> | undefined;

function deps(h: Home, answers?: Answers) {
  const terminal = answers === undefined ? undefined : scriptedTerminal(answers);
  lastTerminal = terminal;
  return testDeps({
    env: h.env,
    secrets: fakeSecrets({ "llm:anthropic": "sk-test" }),
    adapterFor,
    selfCommand: [process.execPath, join(REPO, "src/main.ts")],
    signals: new EventEmitter(),
    ...(terminal === undefined ? {} : { openTerminal: (): Terminal => terminal }),
  });
}

async function tars(h: Home, args: readonly string[], answers?: Answers) {
  const d = deps(h, answers);
  const terminal = lastTerminal;
  const code = await run([...args], d);
  const asked = terminal?.transcript.join("\n") ?? "";
  return { code, out: d.io.stdout.join("\n"), err: d.io.stderr.join("\n"), asked };
}

const deleted = (h: Home) =>
  rows<{ id: string }>(
    h,
    "SELECT id FROM conversations WHERE content_deleted_at IS NOT NULL ORDER BY rowid",
  ).map((x) => x.id);

const write = <T>(h: Home, work: (db: Database) => T): T => {
  const db = new Database(h.paths.agentDb);
  try {
    return work(db);
  } finally {
    db.close();
  }
};

const TABLES = [
  "conversations",
  "turns",
  "items",
  "tool_calls",
  "approvals",
  "usage",
  "adjustments",
  "deletions",
];
/** Every row of every table: what "changes nothing" compares. */
const dump = (h: Home) =>
  write(h, (db) =>
    Object.fromEntries(TABLES.map((t) => [t, db.query(`SELECT * FROM ${t} ORDER BY rowid`).all()])),
  );
const rows = <T>(h: Home, sql: string, ...p: string[]) =>
  write(h, (db) => db.query(sql).all(...p) as T[]);

const cost = async (h: Home) => (await tars(h, ["cost", "--json"])).out;

/**
 * Conversations made by tars chat against the fake model, so each has real items and usage.
 * Each `archived` is days ago (undefined: in use). The first one also gets a tool call and its
 * approval; every message carries a marker to look for in the file after.
 */
async function world(archived: readonly (number | undefined)[], config = ON) {
  const h = home(config);
  for (const [i] of archived.entries()) {
    h.fake.reply(text(`reply MARKER-REPLY-${i} ${"r".repeat(2000)}`));
    const r = await tars(h, ["chat", "--message", `MARKER-ASK-${i} ${"q".repeat(2000)}`]);
    expect(r.code).toBe(0);
  }
  const ids = rows<{ id: string }>(h, "SELECT id FROM conversations ORDER BY rowid").map(
    (r) => r.id,
  );
  write(h, (db) => {
    ids.forEach((id, i) => {
      const days = archived[i];
      if (days !== undefined)
        db.run("UPDATE conversations SET archived_at = ? WHERE id = ?", [
          TEST_NOW - days * DAY,
          id,
        ]);
    });
    const id = ids[0] as string;
    const turn = (db.query("SELECT id FROM turns WHERE conv_id = ?").get(id) as { id: string }).id;
    db.run(
      `INSERT INTO tool_calls (id, turn_id, conv_id, step, provider_call_id, name, input, state, started_at, ended_at)
       VALUES ('tc-1', ?, ?, 1, 'toolu_1', 'tars', '{"argv":["script","run","MARKER-TOOL"]}', 'completed', 5, 6)`,
      [turn, id],
    );
    db.run(
      `INSERT INTO approvals (id, tool_call_id, conv_id, hash, fields, state, created_at, expires_at, decided_at, decided_via)
       VALUES ('ap-1', 'tc-1', ?, 'hash-1', '{"script":"MARKER-FIELDS"}', 'approved', 5, 600, 6, 'tty')`,
      [id],
    );
  });
  await synced(h);
  return { h, ids };
}

/** The knowledge base has read every turn there is. */
function synced(h: Home, upto?: number) {
  const max =
    upto ?? rows<{ n: number }>(h, "SELECT COALESCE(MAX(rowid), 0) AS n FROM turns")[0]?.n ?? 0;
  return openWikiDb(h.paths).then((wiki) => {
    wiki.run(
      "INSERT INTO cursors (name, value) VALUES ('scan', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
      [max],
    );
    wiki.close();
  });
}

const fileText = (h: Home) =>
  [h.paths.agentDb, `${h.paths.agentDb}-wal`]
    .filter((f) => existsSync(f))
    .map((f) => readFileSync(f).toString("latin1"))
    .join("");

describe("tars chat --delete-archived", () => {
  test("without the setting it is off: says how to turn it on and changes nothing", async () => {
    const { h } = await world([40], CONFIG_TEMPLATE);
    const before = dump(h);
    const r = await tars(h, ["chat", "--delete-archived", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("刪除封存對話沒有開啟");
    expect(r.out).toContain("delete_archived_after_days");
    expect(dump(h)).toEqual(before);
  });

  test("--dry-run lists what would go, with rows and bytes, changes nothing, and works while tars serve runs", async () => {
    const { h, ids } = await world([40, 31, 10, undefined]);
    await synced(h);
    const before = dump(h);
    const lock = await acquireLock(h.paths, new Date(TEST_NOW), "serve");
    try {
      const r = await tars(h, ["chat", "--delete-archived", "--dry-run"]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("將刪除 2 個對話的內容（封存早於 30 天前）");
      expect(r.out).toContain(`${(ids[0] as string).slice(-8)}`);
      expect(r.out).toMatch(/訊息 \d+、工具呼叫 1、核准 1，約 [\d.]+ KB/);
      expect(r.out).not.toContain((ids[2] as string).slice(-8));
      expect(r.out).toContain("刪除後會重寫整個檔（VACUUM）");
    } finally {
      lock.release();
    }
    expect(dump(h)).toEqual(before);
  });

  test("it clears the content and keeps the spend, the turns and the audit of each approval", async () => {
    const { h, ids } = await world([40, 31, 10]);
    const [a, b, c] = ids as [string, string, string];
    const spendBefore = await cost(h);
    const before = dump(h);
    const piEntries = rows<{ n: number }>(
      h,
      "SELECT COUNT(*) AS n FROM pi_entries WHERE conversation_id IN (SELECT pi_conv_id FROM conversations WHERE id IN (?, ?))",
      a,
      b,
    )[0]?.n as number;
    expect(piEntries).toBeGreaterThan(0);
    const r = await tars(h, ["chat", "--delete-archived", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("刪除了 2 個對話的內容");
    expect(r.out).not.toContain("知識庫從未同步過");
    const after = dump(h);

    // Spend: tars cost (the caps' state too) and every usage and adjustment row are as before.
    expect(await cost(h)).toBe(spendBefore);
    expect(after.usage).toEqual(before.usage);
    expect(after.adjustments).toEqual(before.adjustments);
    expect(after.turns).toEqual(before.turns);
    // Content: gone for the two archived over 30 days, kept for the third.
    expect(rows(h, "SELECT conv_id FROM items WHERE conv_id IN (?, ?)", a, b)).toEqual([]);
    expect(rows(h, "SELECT 1 FROM items WHERE conv_id = ?", c).length).toBeGreaterThan(0);
    expect(
      rows(h, "SELECT id, title, content_deleted_at AS d FROM conversations ORDER BY rowid"),
    ).toEqual([
      { id: a, title: "", d: TEST_NOW },
      { id: b, title: "", d: TEST_NOW },
      { id: c, title: expect.stringContaining("MARKER-ASK-2") as unknown as string, d: null },
    ]);
    // The approval and the tool call keep their row, hash, state and times; only the text goes.
    expect(rows(h, "SELECT * FROM approvals")).toEqual([
      {
        ...((before.approvals ?? [])[0] as object),
        fields: "{}",
      },
    ]);
    expect(rows(h, "SELECT * FROM tool_calls")).toEqual([
      { ...((before.tool_calls ?? [])[0] as object), input: "{}" },
    ]);
    // The record: when, the days, which, how much; no title or text.
    const [log] = rows<Record<string, unknown>>(h, "SELECT * FROM deletions");
    expect(log).toMatchObject({
      at: TEST_NOW,
      days: 30,
      conv_ids: JSON.stringify([a, b]),
      tool_calls: 1,
      approvals: 1,
    });
    // Contract 13: the tars items and the Pi entries of the deleted conversations.
    expect(log?.items).toBe(
      (before.items as { conv_id: string }[]).filter((i) => i.conv_id !== c).length + piEntries,
    );
    // Not left in the file's free pages or the WAL.
    const file = fileText(h);
    for (const m of ["MARKER-ASK-0", "MARKER-REPLY-1", "MARKER-TOOL", "MARKER-FIELDS"])
      expect(file).not.toContain(m);
    expect(file).toContain("MARKER-ASK-2");
  });

  test("a cleared conversation leaves the lists and cannot be opened, unarchived or resumed", async () => {
    const { h, ids } = await world([40]);
    expect((await tars(h, ["chat", "--delete-archived", "--yes"])).code).toBe(0);
    expect((await tars(h, ["chat", "--list", "--archived"])).out).toBe("");
    const short = (ids[0] as string).slice(-8);
    for (const args of [
      ["--unarchive", short],
      ["--resume", short],
    ]) {
      const r = await tars(h, ["chat", ...args]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("的內容已在 2026-11-19 刪除");
    }
  });

  test("a conversation kept keeps its tool input and approved fields: the clearing is per conversation", async () => {
    const { h, ids } = await world([40, 10, undefined]);
    write(h, (db) =>
      ids.slice(1).forEach((id, i) => {
        const turn = (db.query("SELECT id FROM turns WHERE conv_id = ?").get(id) as { id: string })
          .id;
        db.run(
          `INSERT INTO tool_calls (id, turn_id, conv_id, step, provider_call_id, name, input, state, started_at, ended_at)
           VALUES (?, ?, ?, 1, ?, 'tars', '{"argv":["KEPT-TOOL"]}', 'completed', 5, 6)`,
          [`tc-k${i}`, turn, id, `toolu_k${i}`],
        );
        db.run(
          `INSERT INTO approvals (id, tool_call_id, conv_id, hash, fields, state, created_at, expires_at, decided_at, decided_via)
           VALUES (?, ?, ?, 'hash-k', '{"script":"KEPT-FIELDS"}', 'approved', 5, 600, 6, 'tty')`,
          [`ap-k${i}`, `tc-k${i}`, id],
        );
      }),
    );
    expect((await tars(h, ["chat", "--delete-archived", "--yes"])).code).toBe(0);
    expect(deleted(h)).toEqual([ids[0] as string]);
    expect(rows(h, "SELECT conv_id, input FROM tool_calls ORDER BY rowid")).toEqual([
      { conv_id: ids[0], input: "{}" },
      { conv_id: ids[1], input: '{"argv":["KEPT-TOOL"]}' },
      { conv_id: ids[2], input: '{"argv":["KEPT-TOOL"]}' },
    ]);
    expect(rows(h, "SELECT conv_id, fields FROM approvals ORDER BY rowid")).toEqual([
      { conv_id: ids[0], fields: "{}" },
      { conv_id: ids[1], fields: '{"script":"KEPT-FIELDS"}' },
      { conv_id: ids[2], fields: '{"script":"KEPT-FIELDS"}' },
    ]);
  });

  test("a running turn or a pending approval holds a conversation back, and says which", async () => {
    const { h, ids } = await world([40, 40, 40]);
    write(h, (db) => {
      db.run(
        "UPDATE turns SET state = 'running' WHERE rowid = (SELECT MAX(rowid) FROM turns WHERE conv_id = ?)",
        [ids[1] as string],
      );
      db.run("UPDATE approvals SET state = 'pending', decided_at = NULL, decided_via = NULL");
    });
    const r = await tars(h, ["chat", "--delete-archived", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("略過 2 個");
    expect(r.out).toContain("有進行中的回合");
    expect(r.out).toContain("有待核准項目");
    expect(deleted(h)).toEqual([ids[2] as string]);
  });

  test("a turn the knowledge base set aside to read later holds its conversation back", async () => {
    const { h, ids } = await world([40, 39]);
    const [turn] = rows<{ rowid: number }>(
      h,
      "SELECT rowid FROM turns WHERE conv_id = ?",
      ids[1] as string,
    );
    const wiki = await openWikiDb(h.paths);
    wiki.run("INSERT INTO waiting_turns (turn_rowid) VALUES (?)", [turn?.rowid as number]);
    wiki.close();
    const r = await tars(h, ["chat", "--delete-archived", "--yes"]);
    expect(r.out).toContain("知識庫還沒同步完");
    expect(deleted(h)).toEqual([ids[0] as string]);
  });

  test("a cleared conversation cannot be got by id either (the local end opens it this way)", async () => {
    const { h, ids } = await world([40]);
    expect((await tars(h, ["chat", "--delete-archived", "--yes"])).code).toBe(0);
    write(h, (db) =>
      expect(() => store.getConversation(db, ids[0] as string)).toThrow("的內容已在"),
    );
  });

  test("a parent with an unarchived continuation stays; with an archived one it goes", async () => {
    const { h, ids } = await world([40, 40, undefined, 35]);
    const [parent, other, child, archivedChild] = ids as [string, string, string, string];
    write(h, (db) => {
      db.run("UPDATE conversations SET parent_id = ? WHERE id = ?", [parent, child]);
      db.run("UPDATE conversations SET parent_id = ? WHERE id = ?", [other, archivedChild]);
    });
    const r = await tars(h, ["chat", "--delete-archived", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("略過 1 個");
    expect(r.out).toContain("有未封存的接續對話");
    const cleared = rows<{ id: string }>(
      h,
      "SELECT id FROM conversations WHERE content_deleted_at IS NOT NULL ORDER BY rowid",
    ).map((x) => x.id);
    expect(cleared).toEqual([other, archivedChild]);
  });

  test("a second run changes nothing: no row, no record", async () => {
    const { h } = await world([40, 31]);
    expect((await tars(h, ["chat", "--delete-archived", "--yes"])).code).toBe(0);
    const once = dump(h);
    const r = await tars(h, ["chat", "--delete-archived", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("沒有可以刪除的對話");
    expect(dump(h)).toEqual(once);
  });

  test("a failure part way leaves every conversation whole; the next run does all of it", async () => {
    const { h, ids } = await world([40, 39, 38]);
    // The second conversation's items refuse to go: the error comes after the first is cleared.
    write(h, (db) =>
      db.run(
        `CREATE TRIGGER boom BEFORE DELETE ON items WHEN old.conv_id = '${ids[1]}'
         BEGIN SELECT RAISE(ABORT, 'injected'); END`,
      ),
    );
    const before = dump(h);
    // The error leaves run() as it leaves the process: uncaught, exit code non-zero.
    await expect(tars(h, ["chat", "--delete-archived", "--yes"])).rejects.toThrow("injected");
    expect(dump(h)).toEqual(before);
    write(h, (db) => db.run("DROP TRIGGER boom"));
    expect((await tars(h, ["chat", "--delete-archived", "--yes"])).code).toBe(0);
    expect(rows(h, "SELECT 1 FROM conversations WHERE content_deleted_at IS NULL")).toEqual([]);
    expect(rows(h, "SELECT 1 FROM deletions")).toHaveLength(1);
  });

  test("another writer holds the lock: refused before the question, nothing deleted", async () => {
    const { h } = await world([40]);
    const before = dump(h);
    for (const holder of ["serve", "chat"] as const) {
      const lock = await acquireLock(h.paths, new Date(TEST_NOW), holder);
      try {
        const r = await tars(h, ["chat", "--delete-archived", "--yes"]);
        expect(r.code).toBe(1);
        expect(r.err).toContain(`對話資料庫正由 tars ${holder} 使用`);
      } finally {
        lock.release();
      }
    }
    expect(dump(h)).toEqual(before);
  });

  test("two processes at once: never both delete; each other one is refused or finds nothing; a later run finishes", async () => {
    const { h } = await world([40, 31]);
    const spawn = () =>
      Bun.spawn(
        [process.execPath, join(REPO, "src/main.ts"), "chat", "--delete-archived", "--yes"],
        {
          env: h.env,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
    const [p, q] = [spawn(), spawn()];
    const done = await Promise.all(
      [p, q].map(async (x) => ({
        code: await x.exited,
        out: await new Response(x.stdout).text(),
        err: await new Response(x.stderr).text(),
      })),
    );
    // Started at the same instant, both can lose the lock (it does not wait): that is safe too.
    const deleted = done.filter((d) => d.code === 0 && d.out.includes("刪除了 2 個對話的內容"));
    // A third ending (a busy database, another error) fails below: say what each process did.
    try {
      expect(deleted.length).toBeLessThanOrEqual(1);
      for (const d of done.filter((x) => !deleted.includes(x)))
        expect(
          (d.code === 1 && d.err.includes("對話資料庫正由 tars")) ||
            (d.code === 0 && d.out.includes("沒有可以刪除的對話")),
        ).toBe(true);
      expect(rows(h, "SELECT 1 FROM deletions")).toHaveLength(deleted.length);
    } catch (e) {
      console.error(
        "two processes at once:",
        JSON.stringify(
          { done, deletions: rows(h, "SELECT 1 FROM deletions").length },
          undefined,
          2,
        ),
      );
      throw e;
    }
    expect((await tars(h, ["chat", "--delete-archived", "--yes"])).code).toBe(0);
    expect(rows(h, "SELECT 1 FROM deletions")).toHaveLength(1);
    expect(rows(h, "SELECT 1 FROM conversations WHERE content_deleted_at IS NULL")).toEqual([]);
  });

  test("the knowledge base holds back what it has still to read, and says so", async () => {
    const { h, ids } = await world([40, 39, 38]);
    const turns = rows<{ rowid: number; conv: string }>(
      h,
      "SELECT rowid, conv_id AS conv FROM turns ORDER BY rowid",
    );
    // Scanned up to the second conversation; the second's turn has a source not yet extracted.
    await synced(h, turns[1]?.rowid);
    const wiki = await openWikiDb(h.paths);
    wiki.run(
      "INSERT INTO sources (turn_id, conv_id, turn_rowid, day, state) SELECT ?, ?, ?, '2026-10-01', 'pending'",
      ["t-x", ids[1] as string, 999],
    );
    wiki.close();
    const r = await tars(h, ["chat", "--delete-archived", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("略過 2 個");
    expect(r.out).toContain("知識庫還沒同步完；先執行 tars wiki sync");
    expect(
      rows<{ id: string }>(
        h,
        "SELECT id FROM conversations WHERE content_deleted_at IS NOT NULL",
      ).map((x) => x.id),
    ).toEqual([ids[0] as string]);
  });

  test("without a wiki.db, or one never synced, nothing waits for the knowledge base", async () => {
    const { rmSync } = await import("node:fs");
    const gone = (h: Home) =>
      ["", "-wal", "-shm"].forEach((x) => rmSync(`${h.paths.wikiDb}${x}`, { force: true }));
    const NEVER = "知識庫從未同步過；這些對話日後同步時進不了知識庫。";
    const a = await world([40]);
    gone(a.h);
    const noWiki = await tars(a.h, ["chat", "--delete-archived", "--yes"]);
    expect(noWiki.out).toContain("刪除了 1 個對話的內容");
    expect(noWiki.out).not.toContain(NEVER);
    expect(deleted(a.h)).toEqual(a.ids);
    // A wiki.db that sync made but never filled: no cursor, no source.
    const b = await world([40]);
    gone(b.h);
    (await openWikiDb(b.h.paths)).close();
    // Said in the preview and on the question, only in this case.
    expect((await tars(b.h, ["chat", "--delete-archived", "--dry-run"])).out).toContain(NEVER);
    const never = await tars(b.h, ["chat", "--delete-archived"], ["yes"]);
    expect(never.asked).toContain(NEVER);
    expect(never.out).toContain("刪除了 1 個對話的內容");
    expect(deleted(b.h)).toEqual(b.ids);
  });

  test("a wiki.db a later tars made holds every one back, and says to update", async () => {
    const { h } = await world([40]);
    const wiki = new Database(h.paths.wikiDb);
    wiki.run("UPDATE meta SET value = '999' WHERE key = 'schema_version'");
    wiki.close();
    const before = dump(h);
    const r = await tars(h, ["chat", "--delete-archived", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("wiki.db 比這個 tars 新");
    expect(dump(h)).toEqual(before);
  });

  test("only what was confirmed goes: one that became deletable while the question waited stays", async () => {
    const { h, ids } = await world([40, 39]);
    const turns = rows<{ rowid: number }>(h, "SELECT rowid FROM turns ORDER BY rowid");
    // The knowledge base has read the first conversation only: the second is held back.
    await synced(h, turns[0]?.rowid);
    const r = await tars(
      h,
      ["chat", "--delete-archived"],
      [
        // While the question waits, tars wiki sync finishes in another terminal.
        async () => {
          await synced(h);
          return "yes";
        },
      ],
    );
    expect(r.code).toBe(0);
    expect(r.asked).toContain("將刪除 1 個對話的內容");
    expect(r.asked).toContain("略過 1 個");
    expect(r.out).toContain("刪除了 1 個對話的內容");
    expect(r.out).toContain("確認之後有 1 個變成可以刪，這次沒有刪");
    expect(deleted(h)).toEqual([ids[0] as string]);
    // The next run shows it and takes it.
    const next = await tars(h, ["chat", "--delete-archived", "--yes"]);
    expect(next.out).toContain("刪除了 1 個對話的內容");
    expect(deleted(h)).toEqual(ids);
  });

  test("one confirmed that cannot go any more when the answer comes stays", async () => {
    const { h, ids } = await world([40, 39]);
    const r = await tars(
      h,
      ["chat", "--delete-archived"],
      [
        // While the question waits, a turn starts in the second conversation.
        async () => {
          write(h, (db) =>
            db.run(
              "UPDATE turns SET state = 'running' WHERE rowid = (SELECT MAX(rowid) FROM turns WHERE conv_id = ?)",
              [ids[1] as string],
            ),
          );
          return "yes";
        },
      ],
    );
    expect(r.code).toBe(0);
    expect(r.asked).toContain("將刪除 2 個對話的內容");
    expect(r.out).toContain("刪除了 1 個對話的內容");
    expect(r.out).toContain("確認之後有 1 個變成不能刪");
    expect(deleted(h)).toEqual([ids[0] as string]);
  });

  test("every confirmed one blocked when the answer comes: it says none went, not that 0 did", async () => {
    const { h, ids } = await world([40]);
    const r = await tars(
      h,
      ["chat", "--delete-archived"],
      [
        async () => {
          write(h, (db) =>
            db.run("UPDATE turns SET state = 'running' WHERE conv_id = ?", [ids[0] as string]),
          );
          return "yes";
        },
      ],
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain("這次沒有刪任何對話");
    expect(r.out).not.toContain("刪除了 0 個");
    expect(deleted(h)).toEqual([]);
    expect(rows(h, "SELECT 1 FROM deletions")).toEqual([]);
  });

  test("asks on the terminal; no leaves everything; no terminal and no --yes stops", async () => {
    const { h } = await world([40]);
    const before = dump(h);
    const no = await tars(h, ["chat", "--delete-archived"], ["no"]);
    expect(no.code).toBe(1);
    expect(no.err).toContain("沒有確認，什麼都沒有刪");
    const d = deps(h);
    const code = await run(["chat", "--delete-archived"], {
      ...d,
      openTerminal: () => {
        throw new TarsError("沒有控制終端");
      },
    });
    expect(code).toBe(1);
    expect(d.io.stderr.join("\n")).toContain("--yes");
    expect(dump(h)).toEqual(before);
    const yes = await tars(h, ["chat", "--delete-archived"], ["yes"]);
    expect(yes.code).toBe(0);
    expect(rows(h, "SELECT 1 FROM deletions")).toHaveLength(1);
  });

  test.each([
    [["--delete-archived", "--archive-older-than", "30"]],
    [["--no-vacuum"]],
    [["--vacuum"]],
    [["--delete-archived", "--yes", "--dry-run"]],
    [["--delete-archived", "--resume", "abcd"]],
  ])("chat %p is a usage error", async (args) => {
    const { h } = await world([40]);
    expect((await tars(h, ["chat", ...args])).code).toBe(2);
  });
});

/** An older copy of a deleted text left in the file's free pages, as edits and page moves leave. */
function oldCopy(h: Home) {
  write(h, (db) => {
    db.exec("PRAGMA secure_delete=OFF");
    db.exec("CREATE TABLE scratch (x TEXT)");
    db.run("INSERT INTO scratch VALUES (?)", [`MARKER-OLD-COPY ${"o".repeat(20_000)}`]);
    db.exec("DROP TABLE scratch");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  });
  expect(fileText(h)).toContain("MARKER-OLD-COPY");
}

test("by default the rewrite takes older copies out of the free space; --no-vacuum leaves them and says so", async () => {
  const kept = await world([40]);
  oldCopy(kept.h);
  const r = await tars(kept.h, ["chat", "--delete-archived", "--yes", "--no-vacuum"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("以前留下的舊副本仍可能在檔案的空閒空間裡");
  expect(r.out).toContain("請不加 --no-vacuum 再執行一次");
  expect(fileText(kept.h)).toContain("MARKER-OLD-COPY");
  // What this run freed is zeroed even without the rewrite (secure_delete).
  for (const m of ["MARKER-ASK-0", "MARKER-REPLY-0", "MARKER-TOOL", "MARKER-FIELDS"])
    expect(fileText(kept.h)).not.toContain(m);

  const gone = await world([40]);
  oldCopy(gone.h);
  const d = await tars(gone.h, ["chat", "--delete-archived", "--yes"]);
  expect(d.code).toBe(0);
  expect(d.out).toContain("VACUUM：重寫資料庫");
  expect(fileText(gone.h)).not.toContain("MARKER-OLD-COPY");
});

test("another connection reading: the deletion commits, but it warns, exits 1, and a later run cleans up", async () => {
  const { h } = await world([40]);
  const reader = new Database(h.paths.agentDb, { readonly: true });
  try {
    reader.exec("BEGIN");
    reader.query("SELECT COUNT(*) FROM items").get();
    const r = await tars(h, ["chat", "--delete-archived", "--yes", "--no-vacuum"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("刪除了 1 個對話的內容");
    expect(r.err).toContain("被刪的內容還留在 WAL 與資料庫檔裡");
    expect(fileText(h)).toContain("MARKER-ASK-0");
    // With the rewrite too, while the reader stays: nothing left to delete, and still not done.
    const busy = await tars(h, ["chat", "--delete-archived", "--yes"]);
    expect(busy.code).toBe(1);
    // Nothing was deleted this time: it does not say so.
    expect(busy.err).toContain("清理沒有完成：以前刪除的內容可能還留在 WAL 與資料庫檔裡");
    expect(busy.err).not.toContain("刪除已經提交");
    expect(fileText(h)).toContain("MARKER-ASK-0");
    reader.exec("COMMIT");
  } finally {
    reader.close();
  }
  const again = await tars(h, ["chat", "--delete-archived", "--yes"]);
  expect(again.code).toBe(0);
  expect(again.out).toContain("沒有可以刪除的對話");
  expect(again.out).toContain("VACUUM：重寫資料庫");
  expect(fileText(h)).not.toContain("MARKER-ASK-0");
  expect(rows(h, "SELECT 1 FROM deletions")).toHaveLength(1);
  // The checkpoint waits the database's busy_timeout (5 s) for the reader before it gives up.
}, 30_000);

test("upgrade backups still hold the text: listed before and after, never deleted; an upgrade says it makes one", async () => {
  const { h } = await world([40]);
  // The database as version 6 left it: the next writer upgrades it and backs it up first.
  write(h, (db) => {
    // Version 10's fork_of is a foreign key, which DROP COLUMN refuses: the table is rebuilt as
    // version 6 made it.
    const v6 = new Database(":memory:");
    for (const sql of MIGRATIONS.slice(0, 6)) if (!sql.startsWith("--")) v6.exec(sql);
    const schema = (
      v6.query("SELECT sql FROM sqlite_master WHERE name = 'conversations'").get() as {
        sql: string;
      }
    ).sql;
    const columns = (v6.query("PRAGMA table_info(conversations)").all() as { name: string }[])
      .map((c) => c.name)
      .join(", ");
    v6.close();
    db.exec("PRAGMA foreign_keys=OFF");
    // Version 6 had no Pi tables; tars chat made them.
    const piTables = db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pi\\_%' ESCAPE '\\'",
      )
      .all() as { name: string }[];
    for (const { name } of piTables) db.exec(`DROP TABLE ${name}`);
    db.exec("DROP INDEX conversations_pi");
    db.exec("DROP INDEX conversations_active");
    db.exec(schema.replace("CREATE TABLE conversations", "CREATE TABLE conversations_v6"));
    db.exec(`INSERT INTO conversations_v6 SELECT ${columns} FROM conversations`);
    db.exec("DROP TABLE conversations");
    db.exec("ALTER TABLE conversations_v6 RENAME TO conversations");
    db.exec(
      "CREATE INDEX conversations_active ON conversations (updated_at DESC) WHERE archived_at IS NULL",
    );
    db.exec("DROP INDEX items_pi");
    for (const [table, column] of [
      ["items", "pi_entry"],
      ["items", "sub"],
      ["items", "from_conv"],
      ["turns", "pi_entry_start"],
      ["turns", "pi_task_id"],
      ["turns", "compaction"],
      ["tool_calls", "pi_task_id"],
      ["approvals", "decided_conn"],
      ["approvals", "signaled_at"],
      ["approvals", "signal_result"],
    ])
      db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    db.exec("DROP TABLE deletions");
    db.exec("ALTER TABLE approvals DROP COLUMN auto_basis");
    db.exec("DROP TABLE approval_modes");
    db.exec("DROP INDEX tool_calls_action");
    db.exec("ALTER TABLE tool_calls DROP COLUMN idempotency_key");
    db.exec("ALTER TABLE tool_calls DROP COLUMN action_hash");
    db.exec("ALTER TABLE tool_calls DROP COLUMN key_reuse");
    db.exec("DROP TABLE tool_texts");
    db.exec("DROP TABLE mcp_tool_policies");
    db.exec("DROP TABLE mcp_servers");
    db.exec("DROP TABLE questions");
    db.run("UPDATE meta SET value = '6' WHERE key = 'schema_version'");
  });
  const dry = await tars(h, ["chat", "--delete-archived", "--dry-run"]);
  expect(dry.code).toBe(0);
  expect(dry.out).toContain("實際執行時會先升級資料庫");
  expect(dry.out).not.toContain("份升級備份");
  const r = await tars(h, ["chat", "--delete-archived", "--yes"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("這次開啟時升級了資料庫");
  const { readdirSync } = await import("node:fs");
  const dir = join(h.paths.agentDb, "..");
  const backups = readdirSync(dir).filter((f) => f.startsWith("agent.db.bak-v6-"));
  expect(backups).toHaveLength(1);
  const backup = join(dir, backups[0] as string);
  // Listed in the preview and again at the end, with what it holds and what to do.
  expect(r.out.split(backup)).toHaveLength(3);
  expect(r.out).toContain("仍含已刪的內容；這個指令不會刪它們，確認不需要後請自行刪除");
  expect(readFileSync(backup).toString("latin1")).toContain("MARKER-ASK-0");
  expect(fileText(h)).not.toContain("MARKER-ASK-0");
  // A dry run lists them too.
  expect((await tars(h, ["chat", "--delete-archived", "--dry-run"])).out).toContain(backup);
});

describe("VACUUM, the default", () => {
  const ctx = (h: Home, answers?: readonly string[]) => {
    const d = deps(h, answers);
    return { d, ctx: { ...d, approveCommand: () => "", selfCommand: d.selfCommand } };
  };

  test("not enough free space: refused before anything is deleted, and says how much it needs", async () => {
    const { h } = await world([40]);
    const before = dump(h);
    const { d, ctx: c } = ctx(h);
    await expect(deleteCommand({ yes: true }, c, h.paths, async () => 1024)).rejects.toThrow(
      /VACUUM）的空間不夠.*什麼都沒有刪/,
    );
    expect(d.io.stdout.join("\n")).toMatch(/需要 [\d.]+ MB，可用 1\.0 KB/);
    expect(dump(h)).toEqual(before);
  });

  test("the rewrite fails: the deletion stays, exit 1, and it says the old content can still be in the free space", async () => {
    const { h } = await world([40]);
    const { ctx: c } = ctx(h);
    const err = await deleteCommand(
      { yes: true },
      c,
      h.paths,
      async () => 1e12,
      () => {
        throw new Error("disk I/O error");
      },
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TarsError);
    // main prints it on stderr and exits with this code.
    expect((err as TarsError).exitCode).toBe(1);
    expect((err as TarsError).message).toMatch(
      /VACUUM 失敗：disk I\/O error。刪除已經提交，但檔案沒有重寫：以前刪除的內容仍可能留在檔案的空閒空間裡/,
    );
    expect(deleted(h)).toHaveLength(1);
  });

  test("with room: the content goes and the file shrinks; --dry-run shows the room it needs", async () => {
    const { h } = await world([40, 40, 40, 40]);
    const dry = ctx(h);
    expect(await deleteCommand({ dryRun: true }, dry.ctx, h.paths, async () => 1e12)).toBe(0);
    expect(dry.d.io.stdout.join("\n")).toContain("刪除後會重寫整個檔（VACUUM）");
    // Measured with the WAL folded in, so the content counts where it is.
    const size = () => {
      write(h, (db) => db.exec("PRAGMA wal_checkpoint(TRUNCATE)"));
      return readFileSync(h.paths.agentDb).length;
    };
    const before = size();
    const { d, ctx: c } = ctx(h);
    expect(await deleteCommand({ yes: true }, c, h.paths, async () => 1e12)).toBe(0);
    expect(d.io.stdout.join("\n")).toMatch(/資料庫 [\d.]+ KB → [\d.]+ KB/);
    expect(size()).toBeLessThan(before);
    // Nothing left to delete: it still rewrites, and changes no row.
    const once = dump(h);
    expect(await deleteCommand({ yes: true }, ctx(h).ctx, h.paths, async () => 1e12)).toBe(0);
    expect(dump(h)).toEqual(once);
  });
});

test("the config rejects a delete_archived_after_days that is not a whole number of 1 or more", async () => {
  const h = home(
    CONFIG_TEMPLATE.replace(
      /^# delete_archived_after_days = 90 .*$/m,
      "delete_archived_after_days = 0",
    ),
  );
  const r = await tars(h, ["chat", "--delete-archived", "--dry-run"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("delete_archived_after_days must be a whole number, 1 or more");
  writeFileSync(h.paths.configFile, ON);
  expect((await tars(h, ["chat", "--delete-archived", "--dry-run"])).code).toBe(0);
});
