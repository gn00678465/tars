// Broken versions of tars chat --delete-archived, each a patch the tests must catch. Not part of
// bun run check (it runs the tests once per version, minutes in all):
//
//   bun test/features/agent/delete-archived.mutants.ts          every version
//   bun test/features/agent/delete-archived.mutants.ts A E F3   only these
//
// Each patch replaces text that must occur exactly once; a patch that no longer applies is
// reported as stale, not as caught; mutant-kit.ts judges the counts. The files are restored after
// each version, also on Ctrl-C.
// It refuses to run with uncommitted changes in a file it patches.
//
// Upgrade checklist for Pi's rows (P1-P20; tars deletes them by SQL, for one checked release):
// - On every Pi upgrade, rerun the real-Pi part of T31 (pi-delete.test.ts) and update the three
//   constants: VERIFIED_PI_VERSION, PI_SCHEMA_VERSION (pi-version.ts) and PI_FINGERPRINT (store.ts).
// - When Pi ships a deletion API, use it instead of the SQL and keep the fork block. The order is
//   then: a tars transaction settles the list; holding the lock, open the Harness and call the API;
//   another tars transaction writes the marks and the deletions row. After a crash in between, a
//   run that sees harness.conversation(id) return undefined does only the tars step.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { baseLine, baseProblem, bunTest, mutantLine, summaryLine, verdict } from "./mutant-kit.ts";

const RUNNER = "delete-archived";
const REPO = join(import.meta.dirname, "../../..");
const STORE = "src/features/agent/store.ts";
const COMMAND = "src/features/agent/delete-command.ts";
const SYNC = "src/features/wiki/sync.ts";
const SERVE = "src/features/serve/wiki.ts";
const TESTS = [
  "test/features/agent/delete-archived.test.ts",
  "test/features/agent/archive.test.ts",
  "test/features/agent/db.test.ts",
  "test/features/agent/pi-delete.test.ts",
];

interface Mutant {
  readonly id: string;
  readonly name: string;
  readonly file: string;
  readonly patch: readonly (readonly [from: string, to: string])[];
  /** Why the tests need not catch it; absent: they must. */
  readonly accepted?: string;
  readonly tests?: readonly string[];
}

const MUTANTS: readonly Mutant[] = [
  // The implementer's 16 (M10 is now the right behaviour: fix 5).
  {
    id: "M1",
    name: "連 usage 一起刪",
    file: STORE,
    patch: [
      [
        '        db.run("DELETE FROM items WHERE conv_id = ?", [conv.id]);\n',
        '        db.run("DELETE FROM items WHERE conv_id = ?", [conv.id]);\n        db.run("DELETE FROM usage WHERE conv_id = ?", [conv.id]);\n',
      ],
    ],
  },
  {
    id: "M2",
    name: "有未封存子對話的父對話照刪",
    file: STORE,
    patch: [[' ?? (child.get(conv.id) !== null ? "child" : undefined);', ";"]],
  },
  {
    id: "M3",
    name: "不拿鎖",
    file: COMMAND,
    patch: [
      [
        '  return withWriteDb(ctx, paths, "--delete-archived", async (db) => {',
        '  const { openDb } = await import("./db.ts");\n  const nolock = async <T>(work: (db: Database) => Promise<T>) => { const db = await openDb(paths); try { return await work(db); } finally { db.close(); } };\n  return nolock(async (db) => {',
      ],
    ],
  },
  {
    id: "M4",
    name: "核准整列刪掉（稽核也沒了）",
    file: STORE,
    patch: [
      [
        "        db.run(`UPDATE approvals SET fields = ${CLEARED} WHERE conv_id = ?`, [conv.id]);",
        '        db.run("DELETE FROM approvals WHERE conv_id = ?", [conv.id]);',
      ],
    ],
  },
  {
    id: "M5",
    name: "核准的雜湊也清掉",
    file: STORE,
    patch: [
      [
        "        db.run(`UPDATE approvals SET fields = ${CLEARED} WHERE conv_id = ?`, [conv.id]);",
        "        db.run(`UPDATE approvals SET fields = ${CLEARED}, hash = '' WHERE conv_id = ?`, [conv.id]);",
      ],
    ],
  },
  {
    id: "M6",
    name: "工具呼叫整列刪掉",
    file: STORE,
    patch: [
      [
        "        db.run(`UPDATE tool_calls SET input = ${CLEARED} WHERE conv_id = ?`, [conv.id]);",
        '        db.run("DELETE FROM approvals WHERE conv_id = ?", [conv.id]);\n        db.run("DELETE FROM tool_calls WHERE conv_id = ?", [conv.id]);',
      ],
    ],
  },
  {
    id: "M7",
    name: "重跑時已清除的也再處理",
    file: STORE,
    patch: [
      [
        "archived_at IS NOT NULL AND archived_at < ?${withContent(db)}",
        "archived_at IS NOT NULL AND archived_at < ?",
      ],
    ],
  },
  {
    id: "M8",
    name: "不在一個交易裡",
    file: STORE,
    patch: [
      ["  return db\n    .transaction((): DeleteDone => {", "  return ((): DeleteDone => {"],
      [
        "      return p;\n    })\n    .immediate();\n}\n\n/** A full id",
        "      return p;\n    })();\n}\n\n/** A full id",
      ],
    ],
  },
  {
    id: "M9",
    name: "不看知識庫的同步進度",
    file: COMMAND,
    patch: [
      [
        '      return new Map([...unsyncedConversations(wiki, agent, ids)].map((id) => [id, "wiki"]));',
        "      return new Map();",
      ],
    ],
  },
  {
    id: "M11",
    name: "不開 secure_delete",
    file: STORE,
    patch: [['  db.exec("PRAGMA secure_delete=ON");\n', ""]],
  },
  {
    id: "M12",
    name: "重寫前不檢查空間",
    file: COMMAND,
    patch: [["    if (r?.short !== undefined) {", "    if (false) {"]],
  },
  {
    id: "M13",
    name: "不寫刪除紀錄",
    file: STORE,
    patch: [
      [
        "      db.run(\n        `INSERT INTO deletions",
        "      if (false) db.run(\n        `INSERT INTO deletions",
      ],
    ],
  },
  {
    id: "M14",
    name: "標題不清",
    file: STORE,
    patch: [
      [
        "\"UPDATE conversations SET title = '', content_deleted_at = ? WHERE id = ?\"",
        '"UPDATE conversations SET content_deleted_at = ? WHERE id = ?"',
      ],
    ],
  },
  {
    id: "M15",
    name: "--dry-run 也刪",
    file: COMMAND,
    patch: [["  if (o.dryRun === true) {", "  if (o.dryRun === true && false) {"]],
  },
  {
    id: "M16",
    name: "用最後更新時間而不是封存時間",
    file: STORE,
    patch: [
      [
        "archived_at IS NOT NULL AND archived_at < ?${",
        "archived_at IS NOT NULL AND updated_at < ?${",
      ],
    ],
  },

  // The reviewer's 14 (s5_review.md, finding 5); G is M11 and P is M14, kept under their names.
  {
    id: "A",
    name: "不檢查進行中的回合與待核准",
    file: STORE,
    patch: [["archiveBlocker(db, conv.id) ?? (child", "(child"]],
  },
  {
    id: "B1",
    name: "核准欄位清空不限定對話",
    file: STORE,
    patch: [
      [
        "UPDATE approvals SET fields = ${CLEARED} WHERE conv_id = ?`, [conv.id]",
        "UPDATE approvals SET fields = ${CLEARED}`, []",
      ],
    ],
  },
  {
    id: "B2",
    name: "工具輸入清空不限定對話",
    file: STORE,
    patch: [
      [
        "UPDATE tool_calls SET input = ${CLEARED} WHERE conv_id = ?`, [conv.id]",
        "UPDATE tool_calls SET input = ${CLEARED}`, []",
      ],
    ],
  },
  {
    id: "C",
    name: "知識庫的略過條件不看 waiting_turns",
    file: SYNC,
    patch: [
      ["(t) => t.rowid > cursor || waiting.get(t.rowid) !== null,", "(t) => t.rowid > cursor,"],
    ],
  },
  {
    id: "D",
    name: "知識庫的略過條件不看 pending 來源",
    file: SYNC,
    patch: [["        pending.get(id, MAX_ATTEMPTS) !== null ||\n", ""]],
  },
  {
    id: "E",
    name: "交易內不重算名單（用確認時的名單）",
    file: COMMAND,
    patch: [
      [
        "        plan(db),\n        ctx.now().getTime(),",
        "        () => p,\n        ctx.now().getTime(),",
      ],
    ],
  },
  {
    id: "F",
    name: "邊界 archived_at < cutoff 改成 <=",
    file: STORE,
    patch: [
      [
        "archived_at IS NOT NULL AND archived_at < ?${",
        "archived_at IS NOT NULL AND archived_at <= ?${",
      ],
    ],
    accepted: "只差恰好在截止那一毫秒封存的對話；天數本來就是近似的期限，任一邊都對，測試不必釘住",
  },
  {
    id: "G",
    name: "不開 secure_delete（同 M11）",
    file: STORE,
    patch: [['  db.exec("PRAGMA secure_delete=ON");\n', ""]],
  },
  {
    id: "H",
    name: "刪完不做 wal_checkpoint",
    file: COMMAND,
    patch: [
      [
        "    if (!checkpoint(db)) {\n      ctx.io.err(readers(deletedNow));\n      return EXIT.failure;\n    }\n    if (r === undefined) {",
        "    if (r === undefined) {",
      ],
    ],
  },
  {
    id: "I",
    name: "wiki.db 較新時不擋",
    file: COMMAND,
    patch: [
      [
        '    if (wiki === "newer") return new Map(ids.map((id) => [id, "wiki_unread"] as const));',
        '    if (wiki === "newer") return new Map();',
      ],
    ],
  },
  {
    id: "L",
    name: "getConversation 不擋已刪除的對話",
    file: STORE,
    patch: [
      [
        "  return usable(row);\n}\n\nconst hasColumn",
        "  return toConversation(row);\n}\n\nconst hasColumn",
      ],
    ],
  },
  {
    id: "N",
    name: "清單不濾掉已刪除的",
    file: STORE,
    patch: [["  const left = withContent(db);", '  const left = "";']],
  },
  {
    id: "O",
    name: "已放棄的來源也算未同步",
    file: SYNC,
    patch: [
      [
        "AND state = 'pending' AND attempts < ? LIMIT 1",
        "AND state = 'pending' AND attempts < ? + 1000 LIMIT 1",
      ],
    ],
    accepted:
      "只會多略過、不會多刪：放棄的來源永遠讀不完，它的對話就永遠不刪；要不要這樣是擁有者的取捨，不是錯",
  },
  {
    id: "P",
    name: "標題不清（同 M14）",
    file: STORE,
    patch: [
      [
        "\"UPDATE conversations SET title = '', content_deleted_at = ? WHERE id = ?\"",
        '"UPDATE conversations SET content_deleted_at = ? WHERE id = ?"',
      ],
    ],
  },

  // The re-review's X12 (s5_rereview.md).
  {
    id: "X12",
    name: "VACUUM 失敗當成功",
    file: COMMAND,
    patch: [
      [
        "      throw new TarsError(\n        `VACUUM 失敗",
        "      if (false) throw new TarsError(\n        `VACUUM 失敗",
      ],
    ],
  },

  {
    id: "X13",
    name: "知識庫從未同步過時不提示",
    file: COMMAND,
    patch: [['      ...(neverSynced ? ["知識庫從未同步過', '      ...(false ? ["知識庫從未同步過']],
  },

  // One for each fix after the review (m5_s5_fix_brief.md, 1 to 6).
  {
    id: "F1",
    name: "交易內不取與確認名單的交集",
    file: STORE,
    patch: [["      const mine = plan(confirmed);", "      const mine = plan();"]],
  },
  {
    id: "F2",
    name: "不列升級備份",
    file: COMMAND,
    patch: [["  if (files.length === 0) return [];", "  return [];"]],
  },
  {
    id: "F3",
    name: "預設不重寫（要 --vacuum 才做）",
    file: COMMAND,
    patch: [
      [
        "  const r = o.vacuum === false ? undefined : await room(ctx, paths, free);",
        "  const r = o.vacuum !== true ? undefined : await room(ctx, paths, free);",
      ],
    ],
  },
  {
    id: "F4",
    name: "不檢查 wal_checkpoint 的結果",
    file: COMMAND,
    patch: [["  return r.busy === 0 && r.log === r.checkpointed;", "  return r !== undefined;"]],
  },
  {
    id: "F5",
    name: "沒有 wiki.db 也全部略過",
    file: COMMAND,
    patch: [
      [
        "    if (wiki === undefined) return new Map();",
        '    if (wiki === undefined) return new Map(ids.map((id) => [id, "wiki_unread"] as const));',
      ],
    ],
  },
  {
    id: "F6",
    name: "來源面板不標已刪除",
    file: SERVE,
    patch: [["    ...(deleted ? { deleted: true } : {}),\n", ""]],
    tests: ["test/features/serve/wiki.test.ts"],
  },

  // Pi's rows in the deletion (契約 13), each caught by a T31 or T37(a) case.
  {
    id: "P1",
    name: "不呼叫 piGuard",
    file: STORE,
    patch: [["  const pi = piGuard(db, check);", "  const pi = hasPiTables(db);"]],
  },
  {
    id: "P2",
    name: "piGuard 不看 schema 版本",
    file: STORE,
    patch: [["  if (v !== check.schemaVersion) throw refuse(", "  if (false) throw refuse("]],
  },
  {
    id: "P3",
    name: "piGuard 不看指紋",
    file: STORE,
    patch: [["  if (fp !== PI_FINGERPRINT) throw refuse(", "  if (false) throw refuse("]],
  },
  {
    id: "P4",
    name: "拿掉 fork 擋下",
    file: STORE,
    patch: [
      [
        '      if ((piForks.all(ids(set)) as { id: number }[]).some((r) => !going.has(r.id))) return "fork";\n',
        "",
      ],
      [
        '    if ((tarsForks?.all(id) as { id: string }[] | undefined)?.some((r) => !take.has(r.id)))\n      return "fork";\n',
        "",
      ],
    ],
  },
  {
    id: "P5",
    name: "fork 只看未封存的分叉",
    file: STORE,
    patch: [
      [
        '"SELECT id FROM conversations WHERE fork_of = ? AND content_deleted_at IS NULL"',
        '"SELECT id FROM conversations WHERE fork_of = ? AND content_deleted_at IS NULL AND archived_at IS NULL"',
      ],
      [
        ".some((r) => !going.has(r.id))) return",
        ".some((r) => !going.has(r.id) && !linked.has(r.id))) return",
      ],
    ],
  },
  {
    id: "P6",
    name: "拿掉 pi_live 擋下",
    file: STORE,
    patch: [['      return "pi_live";', "      return undefined;"]],
  },
  {
    id: "P7",
    name: "漏刪 pi_tasks",
    file: STORE,
    patch: [["  db.run(`DELETE FROM pi_tasks WHERE conversation_id IN ${IN}`, [s]);\n", ""]],
  },
  {
    id: "P8",
    name: "漏刪 pi_document_revisions",
    file: STORE,
    patch: [
      [
        "  db.run(`DELETE FROM pi_document_revisions WHERE document_id IN (${PI_DOCS})`, [s, s]);\n",
        "",
      ],
    ],
  },
  {
    id: "P9",
    name: "漏刪任務範圍的 pi_documents",
    file: STORE,
    patch: [
      [
        "  db.run(`DELETE FROM pi_documents WHERE id IN (${PI_DOCS})`, [s, s]);",
        "  db.run(`DELETE FROM pi_documents WHERE scope_kind = 'conversation' AND owner_id IN ${IN}`, [s]);",
      ],
    ],
  },
  {
    id: "P10",
    name: "DELETE FROM pi_entries 不限定對話",
    file: STORE,
    patch: [
      [
        "  db.run(`DELETE FROM pi_entries WHERE conversation_id IN ${IN}`, [s]);",
        '  db.run("DELETE FROM pi_entries");',
      ],
    ],
  },
  {
    id: "P11",
    name: "Pi 的刪除搬到交易外",
    file: STORE,
    patch: [
      [
        "      const piDeleted = piSet.length === 0 ? 0 : deletePiRows(db, piSet);",
        '      db.exec("COMMIT");\n      const piDeleted = piSet.length === 0 ? 0 : deletePiRows(db, piSet);\n      db.exec("BEGIN IMMEDIATE");',
      ],
    ],
  },
  {
    id: "P12",
    name: "拿掉提交前抽查",
    file: STORE,
    patch: [["      if (hasPiTables(db)) auditPi(db, piDeleted, piSet.length);\n", ""]],
  },
  {
    id: "P13",
    name: "不收 owner_conversation_id 的子對話",
    file: STORE,
    patch: [["      ...(owned.all(ids(set)) as { id: number }[]),\n", ""]],
  },
  {
    id: "P14",
    name: "bytes 不含 Pi",
    file: STORE,
    patch: [
      [" + Buffer.byteLength(conv.title) + piRows.bytes,", " + Buffer.byteLength(conv.title),"],
    ],
  },
  {
    id: "P15",
    name: "拿掉雙來源比對",
    file: STORE,
    patch: [["  if (pi) checkForks(db, linked);\n", ""]],
  },
  {
    id: "P16",
    name: "pi_live 只看候選自己的 Pi 對話",
    file: STORE,
    patch: [
      ["(live.get(ids(set), ids(set))", "(live.get(ids(set.slice(0, 1)), ids(set.slice(0, 1)))"],
    ],
  },
  {
    id: "P17",
    name: "不把孤兒分叉加進集合",
    file: STORE,
    patch: [
      [
        "      ...(forks.all(ids(set)) as { id: number }[]).filter((r) => !linked.has(r.id)),\n",
        "",
      ],
    ],
  },
  {
    id: "P18",
    name: "預覽拿掉寫入時複製的檔案系統那句",
    file: COMMAND,
    patch: [["      COPIES_KEPT,\n", ""]],
  },
  {
    id: "P19",
    name: "雙來源比對不排除 content_deleted_at 有值的對話",
    file: STORE,
    patch: [
      [
        "       WHERE pi_conv_id IS NOT NULL AND content_deleted_at IS NULL`,",
        "       WHERE pi_conv_id IS NOT NULL`,",
      ],
    ],
  },
  {
    id: "P20",
    name: "展開只做一輪",
    file: STORE,
    patch: [
      [
        "  for (let grew = true; grew;) {\n    grew = false;",
        "  for (let grew = true, round = 0; grew && round < 1; round++) {\n    grew = false;",
      ],
    ],
  },
];

const runTests = (m: Pick<Mutant, "tests">) => bunTest(REPO, [...TESTS, ...(m.tests ?? [])]);

const only = process.argv.slice(2);
const chosen = MUTANTS.filter((m) => only.length === 0 || only.includes(m.id));
const files = [...new Set(chosen.map((m) => m.file))];
const git = Bun.spawnSync(["git", "status", "--porcelain", "--", ...files], { cwd: REPO });
const dirty = git.stdout.toString().trim();
if (dirty !== "") {
  console.error(`先提交或還原這些檔案再跑（跑完會還原成提交的內容）：\n${dirty}`);
  process.exit(2);
}
const original = new Map(files.map((f) => [f, readFileSync(join(REPO, f), "utf8")]));
const restore = () => original.forEach((text, f) => writeFileSync(join(REPO, f), text));
process.on("SIGINT", () => {
  restore();
  process.exit(130);
});

// Every set of test files must load and pass on the committed code.
let broken = false;
for (const key of new Set(chosen.map((m) => (m.tests ?? []).join("\0")))) {
  const tests = key === "" ? [] : key.split("\0");
  const r = runTests({ tests });
  console.log(baseLine(RUNNER, ["tests", ...tests].join("+"), r));
  const problem = baseProblem(r);
  if (problem !== undefined) {
    console.error(
      `沒改過的程式上 ${[...TESTS, ...tests].join(" ")}：${problem}\n${r.out.slice(-2000)}`,
    );
    broken = true;
  }
}

let ok = 0;
for (const m of broken ? [] : chosen) {
  let patched = original.get(m.file) as string;
  let stale = "";
  for (const [from, to] of m.patch) {
    const n = patched.split(from).length - 1;
    if (n !== 1) stale = `patch 對到 ${n} 處`;
    else patched = patched.replace(from, () => to);
  }
  if (stale !== "") {
    console.log(`${mutantLine(RUNNER, m.id, "stale")} (${stale})`);
    continue;
  }
  try {
    writeFileSync(join(REPO, m.file), patched);
    const r = runTests(m);
    const v = verdict(r, undefined, m.accepted);
    if (v === "killed" || v === "accepted") ok += 1;
    console.log(mutantLine(RUNNER, m.id, v, r));
  } finally {
    restore();
  }
}
if (!broken) console.log(summaryLine(RUNNER, chosen.length, ok));
process.exitCode = !broken && ok === chosen.length ? 0 : 1;
