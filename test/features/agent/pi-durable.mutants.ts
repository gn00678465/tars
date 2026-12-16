// Broken versions of the Pi Durable engine (M1-M40), each a patch its tests must catch. Not part
// of bun run check (it runs a test file once per version, minutes in all):
//
//   bun test/features/agent/pi-durable.mutants.ts            every version
//   bun test/features/agent/pi-durable.mutants.ts M3 M10     only these
//
// Each patch replaces text that must occur exactly once; a patch that no longer applies is
// reported as stale, not as caught. Each version runs only its own tests (a file and a name
// pattern), which must pass on the committed code first; mutant-kit.ts judges the counts. The
// files are restored after each version, also on Ctrl-C. It refuses to run with uncommitted changes in a file it patches.
//
// T1, T2 and T17 are e2e; M10, M17 and M3 stand on the unit tests that watch the same thing
// (requests and tool runs after a restart, the card a restart expires), and M29 on dispatch's
// unit test of hello's pending (T2r).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { baseLine, baseProblem, bunTest, mutantLine, summaryLine, verdict } from "./mutant-kit.ts";

const RUNNER = "pi-durable";
const REPO = join(import.meta.dirname, "../../..");
const GUARD = "src/features/agent/core/guard.ts";
const HARNESS = "src/features/agent/core/harness.ts";
const EXT = "src/features/agent/core/extension.ts";
const ENGINE = "src/features/agent/core/engine.ts";
const GATE = "src/features/agent/core/gate.ts";
const PROJECT = "src/features/agent/core/project.ts";
const APPROVALS = "src/features/agent/approvals.ts";
const STORE = "src/features/agent/store.ts";
const DB = "src/features/agent/db.ts";
const RECONCILE = "src/features/agent/reconcile.ts";
const REMOTE = "src/features/serve/remote-frontend.ts";
const DISPATCH = "src/features/serve/dispatch.ts";

const T = "test/features/agent/";
const TURN = `${T}pi-turn.test.ts`;
const APPROVAL = `${T}pi-approval.test.ts`;
const COMPACTION = `${T}pi-compaction.test.ts`;
const PROJECTION = `${T}pi-project.test.ts`;
const CRASH = `${T}pi-crash.test.ts`;
const START = `${T}pi-start.test.ts`;
const FORK = `${T}pi-fork.test.ts`;
const MIGRATION = `${T}pi-migration.test.ts`;
const STORAGE = `${T}pi-storage.test.ts`;
const SERVE = "test/features/serve/dispatch.test.ts";

type Patch = readonly [file: string, from: string, to: string];

interface Mutant {
  readonly id: string;
  readonly name: string;
  readonly patch: readonly Patch[];
  readonly test: string;
  /** bun test's -t: a regex over the test names. */
  readonly only: string;
}

const MUTANTS: readonly Mutant[] = [
  {
    id: "M1",
    name: "guardApi 拿掉預算檢查",
    patch: [
      [
        GUARD,
        "        const r = reserve({\n          other,",
        "        const r = { ok: true as const, capped: false, maxTokens: maxOutput, inputUsd: 0 } ?? reserve({\n          other,",
      ],
    ],
    test: TURN,
    only: "T12",
  },
  {
    id: "M2a",
    name: "Pi 的 retry 打開",
    // enabled alone does nothing while maxRetries is 0 (pi-durable generation.js: enabled && attempt <= maxRetries).
    patch: [
      [
        HARNESS,
        "retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 }",
        "retry: { enabled: true, maxRetries: 2, baseDelayMs: 0 }",
      ],
    ],
    test: TURN,
    only: "T15",
  },
  {
    id: "M2b",
    name: "stream.maxRetries 改 2",
    patch: [[HARNESS, "stream: { maxRetries: 0,", "stream: { maxRetries: 2,"]],
    test: TURN,
    only: "T15",
  },
  {
    id: "M3",
    name: "tars 工具加 replay: safe",
    patch: [
      [
        EXT,
        '      ...spec("tars"),\n      executionMode: "sequential",',
        '      ...spec("tars"),\n      executionMode: "sequential",\n      replay: "safe",',
      ],
    ],
    test: CRASH,
    only: "T18",
  },
  {
    id: "M4",
    name: "engine.decide 跳過 CAS 直接 signal",
    patch: [
      [
        ENGINE,
        '    if (out.kind !== "ok") return out;\n    const r = approvals.get(db, d.approvalId);',
        '    if (out.kind === "not_found") return out;\n    const forced = d.decision === "approved" ? "approved" : "denied";\n    db.run("UPDATE approvals SET state = ?, signaled_at = NULL WHERE id = ?", [forced, d.approvalId]);\n    const r = approvals.get(db, d.approvalId);',
      ],
      [
        ENGINE,
        // M5: answer() ends the same way; the log line is decide's own.
        '    log.log("approval", { approval: d.approvalId, state: out.state });\n    await outbox.flush();\n    return out;\n  }',
        '    log.log("approval", { approval: d.approvalId, state: out.state });\n    await outbox.flush();\n    return { kind: "ok", state: forced } as approvals.DecideOutcome;\n  }',
      ],
    ],
    test: SERVE,
    only: "T4 ",
  },
  {
    id: "M5",
    name: "ack 移到 CAS 之前",
    patch: [
      [
        REMOTE,
        "  await hub.notifier.idle();\n  const out = await engine.decide({",
        '  await hub.notifier.idle();\n  hub.send(conn, message(hub, "ack", {}, re));\n  const out = await engine.decide({',
      ],
    ],
    test: SERVE,
    only: "T6 ",
  },
  {
    id: "M6",
    name: "sections 加含 deps.now() 的文字",
    patch: [
      [
        EXT,
        "section(key, () => host.system()[i]?.text, { tag: false })",
        'section(key, () => `${host.system()[i]?.text ?? ""} ${now()}`, { tag: false })',
      ],
    ],
    test: TURN,
    only: "T21\\(a\\)",
  },
  {
    id: "M7",
    name: "分叉點改成來源對話的最後一個 entry",
    patch: [
      [
        ENGINE,
        "f.entry === undefined ? replies.at(-1) :",
        "f.entry === undefined ? src.view.entries.at(-1) :",
      ],
    ],
    test: FORK,
    only: "T24",
  },
  {
    id: "M8",
    name: "拿掉錯誤本文去金鑰",
    patch: [
      [
        GUARD,
        "export function redact(text: string, key: string | undefined): string {\n",
        'export function redact(text: string, key: string | undefined): string {\n  if (text !== "\\0") return text;\n',
      ],
    ],
    test: TURN,
    only: "T19",
  },
  {
    id: "M9",
    name: "核准列拿掉 ON CONFLICT",
    patch: [
      [
        APPROVALS,
        "VALUES (?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT (tool_call_id) DO NOTHING`",
        "VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`",
      ],
    ],
    test: APPROVAL,
    only: "T9",
  },
  {
    id: "M10",
    name: "start() 跳過中止，直接 resume()",
    patch: [
      [
        ENGINE,
        "    for (const sub of left.submissions) await H().abortSubmission(sub.id, BG, sub.conversationId);\n    for (const task of left.tasks) await H().abortTask(task.record.id, BG);\n",
        "",
      ],
    ],
    test: CRASH,
    only: "T18|T23",
  },
  {
    id: "M11",
    name: "flushSignals 例外時直接寫 signaled_at",
    patch: [
      [
        GATE,
        "        const n = (failures.get(row.id) ?? 0) + 1;",
        '        approvals.markSignaled(db, row.id, o.deps.now().getTime(), "failed");\n        const n = (failures.get(row.id) ?? 0) + 1;',
      ],
    ],
    test: APPROVAL,
    only: "T8\\(a\\)",
  },
  {
    id: "M12",
    name: '分叉點條件改回 stopReason !== "toolUse"',
    patch: [
      [
        ENGINE,
        '?.stopReason === "stop" &&\n        store.forkable(',
        '?.stopReason !== "toolUse" &&\n        store.forkable(',
      ],
    ],
    test: FORK,
    only: "T26",
  },
  {
    id: "M13",
    name: "gate 的 sleep 拿掉 until",
    // M5: a question card sleeps the same way; this is the approval's.
    patch: [
      [
        GATE,
        "{ sleep: { until: record.expiresAt, signals: [ApprovalWake",
        "{ sleep: { signals: [ApprovalWake",
      ],
    ],
    test: APPROVAL,
    only: "T11",
  },
  {
    id: "M14",
    name: "Q3 清除連 usage 一起刪",
    patch: [
      [
        DB,
        "DELETE FROM items;\nUPDATE tool_calls",
        "DELETE FROM items;\nDELETE FROM usage;\nUPDATE tool_calls",
      ],
    ],
    test: MIGRATION,
    only: "T14a|T29 ",
  },
  {
    id: "M15",
    name: "預留拆成兩個交易",
    patch: [
      [
        GUARD,
        "    const reserved = db\n      .transaction(() => {\n        if (attempt === 1) step = store.requestSteps(db, t.turnId) + 1;\n        const r = reserve({",
        "    const read = db.transaction(() =>\n      reserve({",
      ],
      [
        GUARD,
        "        });\n        if (!r.ok) return r;\n        const usageId = insertReserved(db, {",
        "        }),\n    )();\n    const reserved = db\n      .transaction(() => {\n        if (attempt === 1) step = store.requestSteps(db, t.turnId) + 1;\n        const r = read;\n        if (!r.ok) return r;\n        const usageId = insertReserved(db, {",
      ],
    ],
    test: TURN,
    only: "T13",
  },
  {
    id: "M16",
    name: "拿掉 PRAGMA secure_delete=ON",
    patch: [[HARNESS, '    await raw.exec("PRAGMA secure_delete=ON");\n', ""]],
    test: STORAGE,
    only: "T33a",
  },
  {
    id: "M17",
    name: "reconcile 不把 pending 改 expired",
    patch: [
      [
        RECONCILE,
        // M5: questions expire the same way; this is the approvals' statement.
        "UPDATE approvals SET state = 'expired', decided_at = ?, decided_via = 'restart'\n       WHERE state = 'pending'`",
        "UPDATE approvals SET state = 'expired', decided_at = ?, decided_via = 'restart'\n       WHERE 0`",
      ],
    ],
    test: CRASH,
    only: "T18 a pending approval",
  },
  {
    id: "M18",
    name: "投影的 ON CONFLICT DO NOTHING 拿掉",
    patch: [
      [
        PROJECT,
        "         ON CONFLICT (conv_id, pi_entry, sub) WHERE pi_entry IS NOT NULL DO NOTHING\n",
        "",
      ],
    ],
    test: PROJECTION,
    only: "T28\\(b\\)",
  },
  {
    id: "M19",
    name: "拿掉 thinking 清理",
    patch: [
      [GUARD, "? stripThinking(context.messages, !t.keyChanged, model)", "? [...context.messages]"],
    ],
    test: TURN,
    only: "T21\\(d\\)",
  },
  {
    id: "M20",
    name: "回合建立不檢查 request_id 衝突",
    patch: [
      [
        STORE,
        '"UPDATE turns SET request_id = ? WHERE id = ?"',
        '"UPDATE OR IGNORE turns SET request_id = ? WHERE id = ?"',
      ],
    ],
    test: TURN,
    only: "T22",
  },
  {
    id: "M21",
    name: "items_pi 的鍵與投影的衝突鍵拿掉 sub",
    patch: [
      [
        DB,
        "CREATE UNIQUE INDEX items_pi ON items (conv_id, pi_entry, sub) WHERE",
        "CREATE UNIQUE INDEX items_pi ON items (conv_id, pi_entry) WHERE",
      ],
      [
        PROJECT,
        "ON CONFLICT (conv_id, pi_entry, sub) WHERE",
        "ON CONFLICT (conv_id, pi_entry) WHERE",
      ],
    ],
    test: PROJECTION,
    only: "T28\\(a\\)",
  },
  {
    id: "M22",
    name: "輸入的 entry 改成 tars.wiki-index",
    patch: [[ENGINE, 'entry: { kind: "tars.user",', 'entry: { kind: "tars.wiki-index",']],
    test: TURN,
    only: "T34",
  },
  {
    id: "M23",
    name: "歸屬改成投影當下 running 的回合",
    patch: [
      [
        PROJECT,
        "          : turns.findLast((t) => t.start <= id);",
        "          : (turns.find(\n              (t) =>\n                t.id ===\n                (\n                  db\n                    .query(\"SELECT id FROM turns WHERE conv_id = ? AND state = 'running'\")\n                    .get(convId) as { id: string } | null\n                )?.id,\n            ) ?? turns.findLast((t) => t.start <= id));",
      ],
    ],
    test: PROJECTION,
    only: "T35\\(a\\)",
  },
  {
    id: "M24",
    name: "投影不檢查 running 回合起點未記",
    patch: [[PROJECT, "    if (unplaced !== null) return [];\n", ""]],
    test: PROJECTION,
    only: "T35\\(d\\)",
  },
  {
    id: "M25",
    name: "copyForkHistory 不換 firstKeptSeq",
    patch: [
      [PROJECT, "firstKeptSeq: seqOf.get(b.firstKeptSeq) ?? 0", "firstKeptSeq: b.firstKeptSeq"],
    ],
    test: FORK,
    only: "T36",
  },
  {
    id: "M26",
    name: "start() 等待逾時後不隔離",
    patch: [
      [
        ENGINE,
        "    for (const c of await leftovers()) quarantine.add(c);",
        "    for (const c of await leftovers()) void c;",
      ],
    ],
    test: START,
    only: "T38\\(a\\)",
  },
  {
    id: "M27",
    name: "openPiStorage 的 await raw.exec 改 void",
    patch: [
      [
        HARNESS,
        '    await raw.exec("PRAGMA secure_delete=ON");',
        '    void raw.exec("PRAGMA secure_delete=ON");',
      ],
    ],
    test: STORAGE,
    only: "T33b",
  },
  {
    id: "M28",
    name: "ApprovalBus 送之前就設 done",
    patch: [
      [
        GATE,
        '    c.state = "sending";\n    c.attempts++;',
        '    c.state = "done";\n    c.attempts++;',
      ],
      [GATE, '      c.state = "idle";\n      const cancel', "      const cancel"],
    ],
    test: APPROVAL,
    only: "T10b",
  },
  {
    id: "M29",
    name: "hello 忽略 pending",
    // M5: hello's pending goes through reportPending, shared with pending.check.
    patch: [
      [
        DISPATCH,
        "this.reportPending(conn, m.p.pending ?? []);",
        "this.reportPending(conn, [] as string[]);",
      ],
    ],
    test: SERVE,
    only: "hello's pending",
  },
  {
    id: "M30",
    name: "finishTurn 不檢查 state='running'",
    patch: [
      [
        STORE,
        "\"UPDATE turns SET state = ?, reason = ?, ended_at = ? WHERE id = ? AND state = 'running'\"",
        '"UPDATE turns SET state = ?, reason = ?, ended_at = ? WHERE id = ?"',
      ],
    ],
    test: PROJECTION,
    only: "T39\\(b\\)",
  },
  {
    id: "M31",
    name: "start() 的投影不排除 content_deleted_at",
    patch: [
      [
        STORE,
        "       WHERE content_deleted_at IS NULL AND pi_conv_id IS NOT NULL ORDER BY created_at, id`",
        "       WHERE pi_conv_id IS NOT NULL ORDER BY created_at, id`",
      ],
      [
        PROJECT,
        "WHERE id = ? AND content_deleted_at IS NULL AND pi_conv_id IS NOT NULL`",
        "WHERE id = ? AND pi_conv_id IS NOT NULL`",
      ],
    ],
    test: START,
    only: "T37\\(b\\)",
  },
  {
    id: "M32",
    name: "工具呼叫結束時恢復寫 tool_result item",
    patch: [
      [
        STORE,
        "     WHERE id = ? AND state IN ${OPEN_STATES}`,\n    [state, now, id],\n  );\n}",
        "     WHERE id = ? AND state IN ${OPEN_STATES}`,\n    [state, now, id],\n  );\n  db.run(\n    `INSERT INTO items (conv_id, seq, turn_id, step, kind, body, created_at)\n     SELECT conv_id, (SELECT COALESCE(MAX(seq), 0) + 1 FROM items i WHERE i.conv_id = c.conv_id),\n       turn_id, step, 'tool_result', json_object('callId', id, 'status', state, 'text', ''), ?\n     FROM tool_calls c WHERE id = ?`,\n    [now, id],\n  );\n}",
      ],
    ],
    test: CRASH,
    only: "T39\\(c\\)",
  },
  {
    id: "M33",
    name: "投影的衝突目標拿掉 WHERE pi_entry IS NOT NULL",
    patch: [
      [
        PROJECT,
        "ON CONFLICT (conv_id, pi_entry, sub) WHERE pi_entry IS NOT NULL DO NOTHING",
        "ON CONFLICT (conv_id, pi_entry, sub) DO NOTHING",
      ],
    ],
    test: PROJECTION,
    only: "T28\\(a\\)",
  },
  {
    id: "M34",
    name: "vacuum_pending 改在 migration 提交後才寫",
    patch: [
      [
        DB,
        "INSERT INTO meta (key, value) SELECT 'vacuum_pending', '10'\nWHERE",
        "SELECT 'vacuum_pending', '10'\nWHERE",
      ],
      [
        DB,
        "  opts.hooks?.afterMigrationCommit?.();\n",
        "  opts.hooks?.afterMigrationCommit?.();\n  if (crossed.length > 0)\n    db.run(\"INSERT OR IGNORE INTO meta (key, value) VALUES ('vacuum_pending', '10')\");\n",
      ],
    ],
    test: MIGRATION,
    only: "T29b\\(a\\)",
  },
  {
    id: "M35",
    name: "finishPendingVacuum 不看 checkpoint 的 busy／log",
    patch: [
      [
        DB,
        "    if (r.busy !== 0 || r.log !== 0)\n      throw",
        "    if (r === undefined)\n      throw",
      ],
    ],
    test: MIGRATION,
    only: "T29b\\(c\\)",
  },
  {
    id: "M36a",
    name: "pi_task_id 改在 Pi 的壓縮任務結束後才寫",
    // T16b(2) kills the child inside the task, before waitForTask returns: the restart finds no
    // turn bound to Pi's task and leaves the summary unprojected.
    patch: [
      [
        STORE,
        "`UPDATE turns SET pi_task_id = ?, compaction = ?\n           WHERE id = ? AND (pi_task_id IS NULL OR pi_task_id = ?)`",
        "`UPDATE turns SET compaction = ?2\n           WHERE id = ?3 AND ?1 = ?4`",
      ],
      [
        ENGINE,
        "      await H().waitForTask(taskId, BG);\n",
        '      await H().waitForTask(taskId, BG);\n      db.run("UPDATE turns SET pi_task_id = ? WHERE id = ?", [Number(taskId), turnId]);\n',
      ],
    ],
    test: COMPACTION,
    only: "T16b\\(2\\)",
  },
  {
    id: "M36b",
    name: "pi_task_id 改在 compact() 回來後才寫",
    // compact() resolves before Pi runs the hook, so no kill point separates this write from the
    // hook's; an empty range, which still gets a Pi task, shows it.
    patch: [
      [
        STORE,
        "`UPDATE turns SET pi_task_id = ?, compaction = ?\n           WHERE id = ? AND (pi_task_id IS NULL OR pi_task_id = ?)`",
        "`UPDATE turns SET compaction = ?2\n           WHERE id = ?3 AND ?1 = ?4`",
      ],
      [
        ENGINE,
        '      const taskId = await current.conv.compact(o.focus, BG);\n      await opts.faults?.("compact");',
        '      const taskId = await current.conv.compact(o.focus, BG);\n      db.run("UPDATE turns SET pi_task_id = ? WHERE id = ?", [Number(taskId), turnId]);\n      await opts.faults?.("compact");',
      ],
    ],
    test: COMPACTION,
    only: "T16 nothing to compact",
  },
  {
    id: "M37",
    name: "beforeCompact 找不到回合時丟例外",
    patch: [
      [
        EXT,
        '      if (!bound) {\n        deps.log.log("compaction_unattributed", { piConv: Number(api.conversationId) });\n        return { kind: "decline" };\n      }',
        '      if (!bound) throw new Error("no compaction turn");',
      ],
      [
        EXT,
        '      deps.log.log("compaction_unattributed", {\n        errorName: err instanceof Error ? err.name : "unknown",\n      });\n      return { kind: "decline" };',
        "      throw err;",
      ],
    ],
    test: COMPACTION,
    only: "T16b\\(4\\)",
  },
  {
    id: "M38",
    name: "投影拿掉「起點 entry 自己必須是起點」",
    patch: [
      [
        PROJECT,
        "        const turn = starts\n          ? turns.find((t) => t.start === id)\n          : turns.findLast((t) => t.start <= id);",
        "        const turn = turns.findLast((t) => t.start <= id);",
      ],
    ],
    test: COMPACTION,
    only: "T16b\\(5\\)",
  },
  {
    id: "M39",
    name: "start() 第 9 步不排除隔離名單",
    patch: [
      [
        ENGINE,
        "    writeMissingTurnErrors(db, { except: quarantine }, now());",
        "    writeMissingTurnErrors(db, { except: new Set<string>() }, now());",
      ],
    ],
    test: START,
    only: "T38\\(a\\)\\(c\\)",
  },
  {
    id: "M40",
    name: "ApprovalBus 第 3 次失敗就 given_up",
    patch: [[GATE, "const NOTIFY_ATTEMPTS = 4;", "const NOTIFY_ATTEMPTS = 3;"]],
    test: APPROVAL,
    only: "T10b\\(b\\)",
  },
];

const runTests = (m: Pick<Mutant, "test" | "only">) => bunTest(REPO, [m.test, "-t", m.only]);

const only = process.argv.slice(2);
const chosen = MUTANTS.filter((m) => only.length === 0 || only.includes(m.id));
const files = [...new Set(chosen.flatMap((m) => m.patch.map(([f]) => f)))];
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

// Every pattern must select at least one test, and pass, on the committed code.
let broken = false;
for (const key of new Set(chosen.map((m) => `${m.test}\0${m.only}`))) {
  const [test, pattern] = key.split("\0") as [string, string];
  const r = runTests({ test, only: pattern });
  console.log(baseLine(RUNNER, `${test}:${pattern}`, r));
  const problem = baseProblem(r);
  if (problem !== undefined) {
    console.error(`沒改過的程式上 ${test} -t ${pattern}：${problem}\n${r.out.slice(-2000)}`);
    broken = true;
  }
}

let killed = 0;
for (const m of broken ? [] : chosen) {
  const patched = new Map(original);
  let stale = "";
  for (const [file, from, to] of m.patch) {
    const text = patched.get(file) as string;
    const n = text.split(from).length - 1;
    if (n !== 1) stale = `${file} 對到 ${n} 處`;
    else
      patched.set(
        file,
        text.replace(from, () => to),
      );
  }
  if (stale !== "") {
    console.log(`${mutantLine(RUNNER, m.id, "stale")} (${stale})`);
    continue;
  }
  try {
    patched.forEach((text, f) => {
      if (text !== original.get(f)) writeFileSync(join(REPO, f), text);
    });
    const r = runTests(m);
    const v = verdict(r, new RegExp(m.only));
    if (v === "killed") killed += 1;
    console.log(mutantLine(RUNNER, m.id, v, r));
  } finally {
    restore();
  }
}
if (!broken) console.log(summaryLine(RUNNER, chosen.length, killed));
process.exitCode = !broken && killed === chosen.length ? 0 : 1;
