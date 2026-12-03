// A process of its own for pi-migration.test.ts, so a SIGKILL is a real one:
//   bun pi-migration-child.ts fixture <paths-json>   v9 database with markers, the last rows only in the WAL
//   bun pi-migration-child.ts crash <paths-json>     upgrade, killed right after the migration commits
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import type { TarsPaths } from "../../../src/core/paths.ts";
import { MIGRATIONS, openDb } from "../../../src/features/agent/db.ts";

export const DAY = "2026-12-03";
const [mode, json] = process.argv.slice(2) as [string, string];
const paths = JSON.parse(json) as TarsPaths;

function fixture(): never {
  mkdirSync(paths.agent, { recursive: true });
  const db = new Database(paths.agentDb, { create: true });
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA foreign_keys=ON");
  db.transaction(() => {
    for (const sql of MIGRATIONS.slice(0, 9))
      if (sql.replace(/--.*$/gm, "").trim() !== "") db.exec(sql);
    db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '9')");
  })();
  const conv = (id: string, archived: number | null, deleted: number | null, title: string) =>
    db.run(
      `INSERT INTO conversations (id, title, provider, model, effort, created_at, updated_at,
         archived_at, content_deleted_at) VALUES (?, ?, 'anthropic', 'm', 'low', 0, 0, ?, ?)`,
      [id, title, archived, deleted],
    );
  conv("live", null, null, "WIPE-T29-title-live");
  conv("arch", 5, null, "WIPE-T29-title-arch");
  conv("gone", 3, 4, "");
  for (const [t, c] of [
    ["t1", "live"],
    ["t2", "arch"],
    ["t3", "gone"],
  ])
    db.run(
      "INSERT INTO turns (id, conv_id, kind, state, reason, started_at) VALUES (?, ?, 'chat', 'failed', 'KEEP-T29-reason', 0)",
      [t as string, c as string],
    );
  let seq = 0;
  for (const kind of [
    "user",
    "assistant",
    "tool_call",
    "tool_result",
    "wiki_index",
    "compaction",
    "usage",
    "error",
  ])
    db.run(
      "INSERT INTO items (conv_id, seq, turn_id, step, kind, body, created_at) VALUES ('live', ?, 't1', 1, ?, ?, 0)",
      [++seq, kind, JSON.stringify({ text: `WIPE-T29-item-${kind}` })],
    );
  const call = (id: string, turn: string, conv: string, marker: string, state: string) =>
    db.run(
      `INSERT INTO tool_calls (id, turn_id, conv_id, step, provider_call_id, name, input, state)
       VALUES (?, ?, ?, 1, 'p', 'tars', ?, ?)`,
      [id, turn, conv, JSON.stringify({ argv: [marker] }), state],
    );
  call("k1", "t1", "live", "WIPE-T29-input-a", "done");
  call("k2", "t2", "arch", "WIPE-T29-input-b", "pending_approval");
  const approval = (id: string, call: string, conv: string, marker: string, state: string) =>
    db.run(
      `INSERT INTO approvals (id, tool_call_id, conv_id, hash, fields, state, created_at, expires_at)
       VALUES (?, ?, ?, 'h', ?, ?, 0, 1)`,
      [id, call, conv, JSON.stringify({ x: marker }), state],
    );
  approval("a1", "k1", "live", "WIPE-T29-fields-decided", "approved");
  approval("a2", "k2", "arch", "WIPE-T29-fields-pending", "pending");
  const usage = (turn: string, conv: string, step: number, day: string, cost: number) =>
    db.run(
      `INSERT INTO usage (turn_id, conv_id, step, attempt, provider, model, state, reserved_usd,
         max_tokens, cost_usd, cost_source, price, at, day, month)
       VALUES (?, ?, ?, 1, 'anthropic', 'm', 'final', 0, 0, ?, 'table', '{}', ?, ?, ?)`,
      [turn, conv, step, cost, Date.parse(`${day}T01:00:00Z`), day, day.slice(0, 7)],
    );
  usage("t1", "live", 1, DAY, 0.25);
  usage("t2", "arch", 1, "2026-12-02", 0.5);
  db.run(
    "INSERT INTO adjustments (provider, at, month, spent_usd, note) VALUES ('anthropic', 0, '2026-12', 1.5, 'KEEP-T29-note')",
  );
  db.run("INSERT INTO approval_modes (at, mode, via) VALUES (0, 'auto', 'tty')");
  db.run(
    `INSERT INTO deletions (at, days, conv_ids, items, tool_calls, approvals, bytes)
     VALUES (1, 30, '["gone"]', 2, 0, 0, 10)`,
  );
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  // These rows only reach the WAL: no automatic checkpoint, and the connection is never closed.
  db.exec("PRAGMA wal_autocheckpoint=0");
  db.run(
    "INSERT INTO items (conv_id, seq, turn_id, step, kind, body, created_at) VALUES ('arch', 1, 't2', 1, 'user', ?, 0)",
    [JSON.stringify({ text: "WIPE-T29-wal" })],
  );
  usage("t2", "arch", 2, DAY, 0.125);
  db.run(
    "INSERT INTO adjustments (provider, at, month, spent_usd, note) VALUES ('anthropic', 1, '2026-12', 0, 'KEEP-T29-wal-note')",
  );
  process.kill(process.pid, "SIGKILL");
  throw new Error("unreachable");
}

if (mode === "fixture") fixture();
else if (mode === "crash")
  await openDb(paths, {
    hooks: { afterMigrationCommit: () => process.kill(process.pid, "SIGKILL") },
  });
else throw new Error(`unknown mode ${mode}`);
