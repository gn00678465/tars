// Broken versions of M5's code (X1-X44), each a patch its tests must catch. Not part of
// bun run check (it runs a test file once per version, minutes in all):
//
//   bun test/features/agent/m5.mutants.ts            every version
//   bun test/features/agent/m5.mutants.ts X3 X10     only these
//
// As mcp.mutants.ts: each patch replaces text that must occur exactly once, a patch that no
// longer applies is reported as stale, and each version runs only its own tests, which must pass
// on the committed code first; mutant-kit.ts judges the counts. Only code bun test reaches: the
// web page's behaviour is the vitest suite's.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { baseLine, baseProblem, bunTest, mutantLine, summaryLine, verdict } from "./mutant-kit.ts";

const RUNNER = "m5";
const REPO = join(import.meta.dirname, "../../..");

const GATE = "src/features/agent/core/gate.ts";
const GRANTS = "src/features/agent/core/grants.ts";
const ENGINE = "src/features/agent/core/engine.ts";
const PLUGIN = "src/features/agent/core/mcp-plugin.ts";
const APPROVALS = "src/features/agent/approvals.ts";
const QUESTIONS = "src/features/agent/questions.ts";
const QUESTION = "src/features/agent/question.ts";
const LAYERS = "src/features/agent/layers.ts";
const TARS_TOOL = "src/features/agent/tars-tool.ts";
const LEDGER = "src/features/agent/ledger.ts";
const METADATA = "src/features/script/metadata.ts";
const DOSSIER = "src/features/script/dossier.ts";
const DISPATCH = "src/features/serve/dispatch.ts";
const WIRE = "src/features/serve/wire.ts";
const VOICE = "src/features/serve/voice.ts";
const CLIENT = "packages/protocol/src/client.ts";

const ACCESS_T = "test/features/agent/m5-access.test.ts";
const MCP_ACCESS_T = "test/features/mcp/m5-access.test.ts";
const QUESTION_T = "test/features/agent/m5-question.test.ts";
const CLASSIFY_T = "test/features/agent/dangerous-classify.test.ts";
const META_T = "test/features/script/dangerous.test.ts";
const SERVE_T = "test/features/serve/dispatch.test.ts";
const WIRE_T = "test/features/serve/m5-wire.test.ts";
const VOICE_T = "test/features/serve/voice.test.ts";
const USAGE_T = "test/features/agent/voice-usage.test.ts";
const PROTOCOL_T = "packages/protocol/test/m5.test.ts";

type Patch = readonly [file: string, from: string, to: string];

interface Mutant {
  readonly id: string;
  readonly name: string;
  readonly patch: readonly Patch[];
  readonly test: string;
  /** -t: a regex over the test names. */
  readonly only: string;
}

/** The gate's first auto block: a conversation's rule, then its full access. */
const RULE_BLOCK =
  '      t.frontend.via === "remote" &&\n      fields.dangerous !== true\n    ) {\n      const rule';

export const MUTANTS: readonly Mutant[] = [
  {
    id: "X1",
    name: "全面放行不檢查 dangerous",
    patch: [[GATE, RULE_BLOCK, '      t.frontend.via === "remote"\n    ) {\n      const rule']],
    test: ACCESS_T,
    only: "T100\\(b\\)",
  },
  {
    id: "X2",
    name: "全面放行不檢查 reused",
    patch: [[GATE, `      !reused &&\n${RULE_BLOCK}`, RULE_BLOCK]],
    test: ACCESS_T,
    only: "T100\\(c\\)",
  },
  {
    id: "X3",
    name: '全面放行不檢查 via === "remote"',
    patch: [[GATE, RULE_BLOCK, "      fields.dangerous !== true\n    ) {\n      const rule"]],
    test: ACCESS_T,
    only: "T100\\(f\\)",
  },
  {
    id: "X4",
    name: "grants.full 不看 convId",
    patch: [
      [
        GRANTS,
        "    full: (convId: string) => convs.get(convId)?.full === true,",
        "    full: (_convId: string) => [...convs.values()].some((c) => c.full),",
      ],
    ],
    test: ACCESS_T,
    only: "T100\\(g\\)",
  },
  {
    id: "X5",
    name: "MCP 分支在 grants.full 時放行 not_read_only",
    patch: [
      [
        GATE,
        "        if (decision.fields.reasons.length === 0) return undefined;",
        '        if (\n          decision.fields.reasons.length === 0 ||\n          (host.grants.full(conv) && decision.fields.reasons.every((r) => r === "not_read_only"))\n        )\n          return undefined;',
      ],
    ],
    test: MCP_ACCESS_T,
    only: "T101",
  },
  {
    id: "X6",
    name: "腳本規則的比對不看 version",
    patch: [[GRANTS, "          r.version === fields.version &&\n", ""]],
    test: ACCESS_T,
    only: "T102\\(c\\)",
  },
  {
    id: "X7",
    name: "腳本規則的比對不看 sub",
    patch: [[GRANTS, "          r.sub === sub,", "          true,"]],
    test: ACCESS_T,
    only: "T102\\(b\\)",
  },
  {
    id: "X8",
    name: "engine.decide 在 decideOnce 之前就加規則",
    patch: [
      [
        ENGINE,
        "        rule = { convId: r.convId, rule: next };\n      }",
        "        rule = { convId: r.convId, rule: next };\n        grants.addRule(r.convId, next);\n        ruled = r.convId;\n      }",
      ],
    ],
    test: ACCESS_T,
    only: "T104\\(b\\)",
  },
  {
    id: "X9",
    name: "eligible 不看 dangerous",
    patch: [
      [
        APPROVALS,
        "  return f.dangerous !== true && toolCallKey(db, r.toolCallId)?.reused !== true;",
        "  return toolCallKey(db, r.toolCallId)?.reused !== true;",
      ],
    ],
    test: ACCESS_T,
    only: "T102\\(e\\)",
  },
  {
    id: "X10",
    name: "eligible 不看 reused",
    patch: [
      [
        APPROVALS,
        "  return f.dangerous !== true && toolCallKey(db, r.toolCallId)?.reused !== true;",
        "  return f.dangerous !== true;",
      ],
    ],
    test: ACCESS_T,
    only: "T102\\(f\\)",
  },
  {
    id: "X11",
    name: "MCP 規則的比對不看 toolsSha256",
    patch: [[GRANTS, "          r.toolsSha256 === fields.toolsSha256,", "          true,"]],
    test: MCP_ACCESS_T,
    only: "T103\\(e\\)",
  },
  {
    id: "X12",
    name: "MCP 的 eligible 接受含 destructive 的 reasons",
    patch: [
      [
        APPROVALS,
        '  if (f.action === "mcp_call") return mcpConversationOk(db, r.convId, f);',
        '  if (f.action === "mcp_call") return !mcpResend(db, r.convId, f);',
      ],
    ],
    test: MCP_ACCESS_T,
    only: "T103\\(d\\)",
  },
  {
    id: "X13",
    name: "revoke 回 true 但不刪除",
    patch: [
      [
        GRANTS,
        "      } else if (!c.rules.delete(ruleId)) return false;",
        "      } else if (!c.rules.has(ruleId)) return false;",
      ],
    ],
    test: ACCESS_T,
    only: "T102\\(h\\)",
  },
  {
    id: "X14",
    name: "全面放行寫 decided_via='remote'",
    patch: [
      [
        GATE,
        "            ? FULL_ACCESS\n            : undefined;\n      if (basis !== undefined) {\n        approvals.createAuto(db, { toolCallId: id, convId: conv, fields, basis, now });",
        "            ? FULL_ACCESS\n            : undefined;\n      if (basis !== undefined) {\n        approvals.createAuto(db, { toolCallId: id, convId: conv, fields, basis, now });\n        if (basis === FULL_ACCESS)\n          db.run(\"UPDATE approvals SET decided_via = 'remote' WHERE tool_call_id = ?\", [id]);",
      ],
    ],
    test: ACCESS_T,
    only: "T100\\(i\\)",
  },
  {
    id: "X15",
    name: "-- 後沒有字時當成不危險",
    patch: [
      [
        TARS_TOOL,
        '  return sub === undefined || sub.startsWith("-") || listed.includes(sub);',
        '  return sub !== undefined && (sub.startsWith("-") || listed.includes(sub));',
      ],
    ],
    test: CLASSIFY_T,
    only: "T99\\(c\\)",
  },
  {
    id: "X16",
    name: "metadata 不驗證 dangerous 的元素型別",
    patch: [
      [
        METADATA,
        '  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {',
        "  if (!Array.isArray(value)) {",
      ],
    ],
    test: META_T,
    only: "T98\\(b\\)",
  },
  {
    id: "X17",
    name: "dossier 不印 dangerous",
    patch: [
      [
        DOSSIER,
        '    meta.dangerous.length === 0\n      ? "dangerous: (none)"\n      : `dangerous: ${inline(meta.dangerous.join(", "))} (always asks, even in full access)`,\n',
        "",
      ],
    ],
    test: META_T,
    only: "T98\\(c\\)",
  },
  {
    id: "X18",
    name: "Auto 的 basisFor 路徑不檢查 dangerous",
    patch: [
      [
        GATE,
        '      fields.dangerous !== true &&\n      approvals.mode(db) === "auto"',
        '      approvals.mode(db) === "auto"',
      ],
    ],
    test: ACCESS_T,
    only: "T100\\(k\\)",
  },
  {
    id: "X19",
    name: "tarsStatus 不寫 Full access",
    patch: [
      [LAYERS, "`核准模式：${s.mode}`", '`核准模式：${s.mode === "Auto" ? "Auto" : "Manual"}`'],
    ],
    test: ACCESS_T,
    only: "T106",
  },
  {
    id: "X20",
    name: "ask_owner 排在 MCP 工具之後",
    patch: [
      [
        PLUGIN,
        "export const MODEL_TOOL_SPECS: readonly ToolSpec[] = [...TOOL_SPECS, ...MCP_TOOL_SPECS];",
        'export const MODEL_TOOL_SPECS: readonly ToolSpec[] = [\n  ...TOOL_SPECS.filter((t) => t.name !== "ask_owner"),\n  ...MCP_TOOL_SPECS,\n  ...TOOL_SPECS.filter((t) => t.name === "ask_owner"),\n];',
      ],
    ],
    test: QUESTION_T,
    only: "T107\\(a\\)",
  },
  {
    id: "X21",
    name: "tty 不擋 ask_owner",
    patch: [
      [
        GATE,
        '      if (t.frontend.via !== "remote") return blocked(TEXT.questionTty, "refused", "not_offered");\n',
        "",
      ],
    ],
    test: QUESTION_T,
    only: "T107\\(d\\)",
  },
  {
    id: "X22",
    name: "answer 的 CAS 拿掉 state='pending'",
    patch: [
      [
        QUESTIONS,
        "         WHERE id = ? AND state = 'pending' AND expires_at > ?`,",
        "         WHERE id = ? AND expires_at > ?`,",
      ],
    ],
    test: QUESTION_T,
    only: "T109\\(f\\)",
  },
  {
    id: "X23",
    name: "不檢查 choice 索引的上限",
    patch: [
      [QUESTION, "    return a.choices.every((c) => c < q.options.length);", "    return true;"],
    ],
    test: QUESTION_T,
    only: "T109\\(g\\)",
  },
  {
    id: "X24",
    name: "提問的 waitOn 不看 expires_at",
    patch: [
      [
        GATE,
        "{ sleep: { until: record.expiresAt, signals: [QuestionWake",
        "{ sleep: { signals: [QuestionWake",
      ],
    ],
    test: QUESTION_T,
    only: "T109\\(e\\)",
  },
  {
    id: "X25",
    name: "cancelConversation 不處理 questions",
    patch: [
      [
        ENGINE,
        "          const qs = questions.cancelConversation(db, convId, at);",
        "          const qs = [] as questions.QuestionRecord[];",
      ],
    ],
    test: QUESTION_T,
    only: "T109\\(h\\)",
  },
  {
    id: "X26",
    name: "結果文字漏掉自填",
    patch: [
      [
        QUESTION,
        '    else if (a.kind === "text") lines.push(`   自填：${a.text}`);',
        '    else if (a.kind === "text") lines.push("   自填：");',
      ],
    ],
    test: QUESTION_T,
    only: "T109\\(c\\)",
  },
  {
    id: "X27",
    name: "conv.access 只送給發出請求的連線",
    patch: [
      [
        DISPATCH,
        '    d.engine.onAccessChange((conv) =>\n      broadcast(d.hub, () => message(d.hub, "conv.access", this.accessOf(conv))),\n    );',
        "    d.engine.onAccessChange((conv) => void conv);",
      ],
      [
        DISPATCH,
        "        const out = this.d.engine.setFullAccess(m.conv, m.p.full);\n",
        '        const out = this.d.engine.setFullAccess(m.conv, m.p.full);\n        if (out === "ok")\n          this.d.hub.send(conn, message(this.d.hub, "conv.access", this.accessOf(m.conv)));\n',
      ],
    ],
    test: SERVE_T,
    only: "T105\\(a\\)",
  },
  {
    id: "X28",
    name: "turn.submit 的 refine 允許 conv 加 fullAccess",
    patch: [
      [
        CLIENT,
        "    (m) => m.conv === undefined || m.p.fullAccess === undefined,",
        "    (m) => true || m.conv === undefined || m.p.fullAccess === undefined,",
      ],
    ],
    test: PROTOCOL_T,
    only: "T112 turn.submit.fullAccess",
  },
  {
    id: "X29",
    name: "封存不清 grants",
    patch: [[DISPATCH, "      this.d.engine.clearAccess(m.conv);\n", ""]],
    test: SERVE_T,
    only: "T105\\(g\\)",
  },
  {
    id: "X30",
    name: "同一條連線的第二個轉寫不回 busy",
    patch: [
      [
        DISPATCH,
        '    if (this.voices.has(conn)) return this.reply(conn, "nack", "busy", m.id);\n',
        "",
      ],
    ],
    test: SERVE_T,
    only: "T130\\(f\\)",
  },
  {
    id: "X31",
    name: "limitReached 不算 turn_id IS NULL 的列",
    patch: [
      [
        LEDGER,
        '  sum(db, "provider = ? AND day = ?", provider, utcDay(now));',
        '  sum(db, "provider = ? AND day = ? AND turn_id IS NOT NULL", provider, utcDay(now));',
      ],
    ],
    test: USAGE_T,
    only: "T130\\(d\\)",
  },
  {
    id: "X32",
    name: "轉寫成功後不結算（留下 reserved）",
    patch: [
      [
        VOICE,
        '  const costUsd = settle({\n    kind: "final",',
        '  const costUsd = ((_: unknown) => 0)({\n    kind: "final",',
      ],
    ],
    test: VOICE_T,
    only: "T130\\(a\\)\\(b\\)",
  },
  {
    id: "X33",
    name: "serve/wire.ts 不帶 autoAction",
    patch: [
      [
        WIRE,
        "        ...((action) => (action === undefined ? {} : { autoAction: action }))(",
        "        ...((_action) => ({}))(",
      ],
    ],
    test: WIRE_T,
    only: "T120\\(a\\)",
  },
  {
    id: "X34",
    name: "wire item 不帶 at",
    patch: [
      [
        WIRE,
        "  const base = { seq: item.seq, turn: item.turnId, ...(at === undefined ? {} : { at }) };",
        "  const base = { seq: item.seq, turn: item.turnId, ...(at === undefined ? {} : {}) };",
      ],
    ],
    test: SERVE_T,
    only: "T114",
  },
  {
    id: "X35",
    name: "status 不帶 timeZone",
    patch: [[DISPATCH, "      timeZone: this.d.engine.timeZone.slice(0, 64),\n", ""]],
    test: SERVE_T,
    only: "T114",
  },
  {
    id: "X36",
    name: "提問的 outbox 不 flush（答案寫入後不送 signal）",
    patch: [
      [
        ENGINE,
        '    log.log("question", { state: "answered" });\n    await outbox.flush();\n',
        '    log.log("question", { state: "answered" });\n',
      ],
    ],
    test: QUESTION_T,
    only: "T109\\(a\\)\\(i\\)",
  },
  {
    id: "X37",
    name: "分叉加 fullAccess 時把 grants 設在來源對話",
    patch: [
      [
        ENGINE,
        "      grants.setFull(convId, true);",
        "      grants.setFull(fork?.source.id ?? convId, true);",
      ],
    ],
    test: SERVE_T,
    only: "T105\\(f\\)",
  },
  {
    id: "X38",
    name: "全面放行的判斷移到預算檢查之前",
    patch: [
      [
        GATE,
        '      return blocked(`${REFUSAL_TEXT}\\n原因：${first.reason}`, "refused", "not_offered");\n    }\n',
        '      return blocked(`${REFUSAL_TEXT}\\n原因：${first.reason}`, "refused", "not_offered");\n    }\n    if (\n      first.kind === "approve" &&\n      t.frontend.via === "remote" &&\n      first.fields.dangerous !== true &&\n      host.grants.full(conv)\n    ) {\n      approvals.createAuto(db, {\n        toolCallId: id,\n        convId: conv,\n        fields: first.fields,\n        basis: FULL_ACCESS,\n        now: deps.now().getTime(),\n      });\n      return undefined;\n    }\n',
      ],
    ],
    test: ACCESS_T,
    only: "T100\\(e\\)",
  },
  {
    id: "X39",
    name: "run() 的 free 不看危險子指令",
    patch: [
      [
        TARS_TOOL,
        '  if (free && !dangerous) return { kind: "allow", canonicalArgv, timeoutMs };',
        '  if (free) return { kind: "allow", canonicalArgv, timeoutMs };',
      ],
    ],
    test: CLASSIFY_T,
    only: "T99\\(f\\)",
  },
  {
    id: "X40",
    name: "MCP 的此對話皆允許不檢查 mcpResend",
    patch: [
      [
        APPROVALS,
        '  fields.reasons[0] === "not_read_only" &&\n  !mcpResend(db, convId, fields);',
        '  fields.reasons[0] === "not_read_only";',
      ],
    ],
    test: MCP_ACCESS_T,
    only: "T103\\(f\\)",
  },
  {
    id: "X41",
    name: "settleReserved 的 UPDATE 加上 AND turn_id IS NOT NULL",
    patch: [
      [
        LEDGER,
        "\"UPDATE usage SET state = 'estimated', cost_source = 'estimate' WHERE state = 'reserved'\"",
        "\"UPDATE usage SET state = 'estimated', cost_source = 'estimate' WHERE state = 'reserved' AND turn_id IS NOT NULL\"",
      ],
    ],
    test: USAGE_T,
    only: "T130\\(i\\)",
  },
  {
    id: "X42",
    name: "engine.decide 不檢查 MAX_CONVERSATION_ALLOWS",
    patch: [
      [
        ENGINE,
        "          grants.existing(r.convId, next) === undefined &&\n          grants.rules(r.convId).length >= MAX_CONVERSATION_ALLOWS",
        "          grants.existing(r.convId, next) === undefined &&\n          grants.rules(r.convId).length < 0",
      ],
    ],
    test: ACCESS_T,
    only: "T104\\(e\\)",
  },
  {
    id: "X43",
    name: "語音的預算檢查與寫入 reserved 之間插入 await",
    // The same checks and the same caps, only no longer in the insert's transaction.
    // One replacement per file, applied and undone together (the only mutant with two): the
    // function split in three (the checks outside the transaction, a wait, the insert inside
    // one), and its caller awaiting it so the types hold.
    patch: [
      [
        LEDGER,
        `export function reserveVoice(
  db: Database,
  v: {
    provider: Provider;
    cfg: ProviderConfig;
    now: Date;
    reserveUsd: number;
    other: OtherSpend;
    /** "" for a page on a new conversation: no conversation exists yet. */
    convId: string;
    model: string;
    durationMs: number;
  },
): { ok: true; usageId: number } | { ok: false; reason: "budget_stopped" | "daily_cap" } {
  return db
    .transaction(() => {
      const period = spent(db, v.provider, v.cfg, v.now) + v.other.period;
      if (period + v.reserveUsd > v.cfg.quota_usd * v.cfg.stop_ratio)
        return { ok: false as const, reason: "budget_stopped" as const };
      if (spentToday(db, v.provider, v.now) + v.other.today + v.reserveUsd > v.cfg.daily_cap_usd)
        return { ok: false as const, reason: "daily_cap" as const };
      const row = db`,
        `export async function reserveVoice(
  db: Database,
  v: {
    provider: Provider;
    cfg: ProviderConfig;
    now: Date;
    reserveUsd: number;
    other: OtherSpend;
    /** "" for a page on a new conversation: no conversation exists yet. */
    convId: string;
    model: string;
    durationMs: number;
  },
): Promise<{ ok: true; usageId: number } | { ok: false; reason: "budget_stopped" | "daily_cap" }> {
  {
      const period = spent(db, v.provider, v.cfg, v.now) + v.other.period;
      if (period + v.reserveUsd > v.cfg.quota_usd * v.cfg.stop_ratio)
        return { ok: false as const, reason: "budget_stopped" as const };
      if (spentToday(db, v.provider, v.now) + v.other.today + v.reserveUsd > v.cfg.daily_cap_usd)
        return { ok: false as const, reason: "daily_cap" as const };
  }
  await Bun.sleep(20);
  return db
    .transaction(() => {
      const row = db`,
      ],
      [
        VOICE,
        "    const r = reserveVoice(deps.db, {",
        "    const r = await reserveVoice(deps.db, {",
      ],
    ],
    test: SERVE_T,
    only: "T130\\(j\\)",
  },
  {
    id: "X44",
    name: "pending.check 只回 ack，不呼叫 reportPending",
    patch: [[DISPATCH, "        this.reportPending(conn, m.p.ids);\n", ""]],
    test: SERVE_T,
    only: "T113\\(e\\)",
  },
];

const runTests = (m: Pick<Mutant, "test" | "only">) => bunTest(REPO, [m.test, "-t", m.only]);

function main() {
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
  if (broken) {
    process.exitCode = 1;
    return;
  }

  let killed = 0;
  for (const m of chosen) {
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
  console.log(summaryLine(RUNNER, chosen.length, killed));
  process.exitCode = killed === chosen.length ? 0 : 1;
}

if (import.meta.main) main();
