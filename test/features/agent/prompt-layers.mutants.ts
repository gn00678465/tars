// Broken versions of M3's prompt layers (P1-P33), each a patch its tests must catch. Not part of
// bun run check (it runs a test file once per version, minutes in all):
//
//   bun test/features/agent/prompt-layers.mutants.ts            every version
//   bun test/features/agent/prompt-layers.mutants.ts P3 P10     only these
//
// Each patch replaces text that must occur exactly once; a patch that no longer applies is
// reported as stale, not as caught. Each version runs only its own tests (a file and a name
// pattern), which must pass on the committed code first. The files are restored after each
// version, also on Ctrl-C. It refuses to run with uncommitted changes in a file it patches.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "../../..");
const PROMPT = "src/features/agent/prompt.ts";
const LAYERS = "src/features/agent/layers.ts";
const TARS_TOOL = "src/features/agent/tars-tool.ts";
const BOOT = "src/features/session/boot.ts";
const ENGINE = "src/features/agent/core/engine.ts";
const EXT = "src/features/agent/core/extension.ts";
const PROJECT = "src/features/agent/core/project.ts";
const CACHE = "src/features/agent/core/cache-point.ts";
const LEARN = "tars-skills/tars-mode/playbooks/learn.md";
const CASES = "test/eval/cases.ts";

const T = "test/features/agent/";
const LAYERED = `${T}prompt-layers.test.ts`;
const PURE = `${T}layers.test.ts`;
const SPECS = `${T}tool-specs.test.ts`;
const POINT = `${T}cache-point.test.ts`;
const DOCS = `${T}m3-docs.test.ts`;
const OPENROUTER = `${T}openrouter-cache.test.ts`;
const EVAL = "test/eval/eval.test.ts";

type Patch = readonly [file: string, from: string, to: string];

interface Mutant {
  readonly id: string;
  readonly name: string;
  readonly patch: readonly Patch[];
  readonly test: string;
  /** bun test's -t: a regex over the test names. */
  readonly only: string;
}

const TIME_PUSH = '  blocks.push(["time", tarsTime(p.receivedAt, p.timeZone)]);\n';
const BASE = "      base: knownFrom(current?.view.entries ?? []),";

const MUTANTS: readonly Mutant[] = [
  {
    id: "P1",
    name: "時間進系統提示詞",
    patch: [
      [
        ENGINE,
        "      sys = buildSystem(boot);",
        "      sys = buildSystem(boot).map((b, i) =>\n        i === 0 ? { ...b, text: `${b.text}\\n${deps.now().toISOString()}` } : b,\n      );",
      ],
    ],
    test: LAYERED,
    only: "T40\\(b\\)",
  },
  {
    id: "P2",
    name: "buildSystem 把 MEMORY.md 加回去",
    patch: [
      [
        PROMPT,
        "    { text: composeBootBlock(soul), cache: true },",
        '    { text: boot.files.map((f) => composeBootBlock(f)).join(""), cache: true },',
      ],
    ],
    test: LAYERED,
    only: "T40\\(c\\)|T51\\(d\\)",
  },
  {
    id: "P3",
    name: "status 與 owner 對調",
    patch: [
      [
        LAYERS,
        '  blocks.push(["owner", owner]);\n  blocks.push(["status", tarsStatus({ via: p.via, mode: p.mode })]);',
        '  blocks.push(["status", tarsStatus({ via: p.via, mode: p.mode })]);\n  blocks.push(["owner", owner]);',
      ],
    ],
    test: LAYERED,
    only: "T42",
  },
  {
    id: "P4",
    name: "time 放到 owner 前面",
    patch: [
      [LAYERS, `${TIME_PUSH}  const data`, "  const data"],
      [LAYERS, '  blocks.push(["owner", owner]);', `${TIME_PUSH}  blocks.push(["owner", owner]);`],
    ],
    test: LAYERED,
    only: "T42",
  },
  {
    id: "P5",
    name: "擁有者文字不跳脫",
    patch: [[LAYERS, "  const owner = escapeTarsTags(p.text);", "  const owner = p.text;"]],
    test: LAYERED,
    only: "T47",
  },
  {
    id: "P6",
    name: "escapeTarsTags 不跳脫 </tars-",
    patch: [[BOOT, "/<(\\s*\\/?\\s*tars-)/gi", "/<(\\s*tars-)/gi"]],
    test: LAYERED,
    only: "T47",
  },
  {
    id: "P7",
    name: "工具結果不跳脫",
    patch: [[EXT, "    const sent = escapeTarsTags(raw);", "    const sent = raw;"]],
    test: LAYERED,
    only: "T48\\(a\\)",
  },
  {
    id: "P8",
    name: "withContextBreakpoint 不加斷點",
    patch: [
      [
        CACHE,
        "  const placed = marks(payload, []);",
        "  if (payload !== null) return undefined;\n  const placed = marks(payload, []);",
      ],
    ],
    test: LAYERED,
    only: "T43",
  },
  {
    id: "P9",
    name: "斷點加在第一則 user 的最後一個區塊",
    patch: [
      [
        CACHE,
        "    (copy.messages[i] as { content: Obj[] }).content[j] = {\n      ...(m.content[j] as Obj),",
        "    const k = m.content.length - 1;\n    (copy.messages[i] as { content: Obj[] }).content[k] = {\n      ...(m.content[k] as Obj),",
      ],
    ],
    test: POINT,
    only: "T44",
  },
  {
    id: "P10",
    name: "沒有 cache_control 時也加",
    patch: [
      [
        CACHE,
        "  if (placed.length === 0 || placed.length >= MAX_MARKS) return undefined;",
        "  if (placed.length >= MAX_MARKS) return undefined;",
      ],
    ],
    test: POINT,
    only: "T44",
  },
  {
    id: "P11",
    name: "thinkingKey 加回 toolResultBytes",
    patch: [
      [
        ENGINE,
        '      compactionId: view.head === undefined ? "" : String(view.head),',
        '      compactionId: `${view.head === undefined ? "" : String(view.head)}:${s.limits.tool_result_bytes}`,',
      ],
    ],
    test: LAYERED,
    only: "T50",
  },
  {
    id: "P12",
    name: "拿掉 outputLimits",
    patch: [[EXT, "      outputLimits: OUTPUT_LIMITS,\n", ""]],
    test: LAYERED,
    only: "T48\\(c\\)",
  },
  {
    id: "P13",
    name: "afterTool 不截斷",
    patch: [
      [
        EXT,
        "      limit === undefined ? { text: sent, truncated: false } : clipForModel(sent, limit, captured);",
        "      { text: sent, truncated: false };",
      ],
    ],
    test: LAYERED,
    only: "T48\\(b\\)",
  },
  {
    id: "P14",
    name: "工具時間不 memo",
    patch: [
      [
        EXT,
        "    const at = await api.memo<number>(TOOL_DONE_MEMO, now(), ctx);",
        "    const at = now();",
      ],
    ],
    test: LAYERED,
    only: "T49",
  },
  {
    id: "P15",
    name: "時間用主機的時區",
    patch: [
      [
        LAYERS,
        "    timeZone,\n    year:",
        "    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,\n    year:",
      ],
    ],
    test: LAYERED,
    only: "T45",
  },
  {
    id: "P16",
    name: "星期用 getUTCDay 算",
    patch: [
      [
        LAYERS,
        '    weekday: WEEKDAY[part("weekday")] ?? part("weekday"),',
        '    weekday: Object.values(WEEKDAY)[at.getUTCDay()] ?? "",',
      ],
    ],
    test: PURE,
    only: "T45 past midnight",
  },
  {
    id: "P17",
    name: "投影的 user 取最後一個區塊",
    patch: [
      [
        PROJECT,
        '              text: d.ownerText ?? at("owner", bs.at(-1)) ?? "",',
        '              text: bs.at(-1)?.text ?? "",',
      ],
    ],
    test: LAYERED,
    only: "T54\\(a\\)|T47",
  },
  {
    id: "P18",
    name: "tool_result 投影不去掉時間區塊",
    patch: [
      [
        PROJECT,
        "          const kept = details.toolDone === true ? own.slice(0, -1) : own;",
        "          const kept = own;",
      ],
    ],
    test: LAYERED,
    only: "T48\\(e\\)",
  },
  {
    id: "P19",
    name: "基準找不到時也不放 <tars-context>",
    patch: [
      [
        ENGINE,
        BASE,
        "      base:\n        knownFrom(current?.view.entries ?? []) ??\n        (current === undefined ? undefined : { skills, memorySha256: memory.sha256 }),",
      ],
    ],
    test: LAYERED,
    only: "T53\\(a\\)",
  },
  {
    id: "P20",
    name: "每回合都放 <tars-context>",
    patch: [
      [
        LAYERS,
        '  if (p.base === undefined) blocks.push(["context",',
        '  if (p.base === undefined || p.text !== "") blocks.push(["context",',
      ],
    ],
    test: LAYERED,
    only: "T42|T51\\(a\\)",
  },
  {
    id: "P21",
    name: "<tars-change> 沒有 MEMORY.md 段",
    patch: [
      [
        LAYERS,
        "  if (memory.sha256 !== base.memorySha256)\n    parts.push(",
        "  if (memory.sha256 !== base.memorySha256 && parts === undefined)\n    parts.push(",
      ],
    ],
    test: LAYERED,
    only: "T52",
  },
  {
    id: "P22",
    name: "終端也讀 approvals.mode",
    patch: [
      [
        ENGINE,
        '      mode: frontend.via === "remote" && approvals.mode(db) === "auto" ? "Auto" : "Manual",',
        '      mode: approvals.mode(db) === "auto" ? "Auto" : "Manual",',
      ],
    ],
    test: LAYERED,
    only: "T46",
  },
  {
    id: "P23",
    name: "learn.md 步驟 1 改回 tars ingest",
    patch: [
      [
        LEARN,
        "1. 使用者給了教材時，逐份轉成 Markdown 再讀，沒有給教材就跳過：",
        "1. 使用者給了教材時，逐份執行 `tars ingest <路徑或網址> --save`，沒有給教材就跳過：",
      ],
    ],
    test: DOCS,
    only: "T57",
  },
  {
    id: "P24",
    name: "SUBCOMMANDS 刪掉 wiki status",
    patch: [
      [
        TARS_TOOL,
        '  {\n    head: "wiki status",\n    usage: "wiki status",\n    classify: (rest) =>\n      rest.length === 0 ? allow(["wiki", "status"]) : refuse("wiki status 不接受參數"),\n  },\n',
        "",
      ],
    ],
    test: SPECS,
    only: "T41\\(a\\)|T41\\(b\\)|T41\\(e\\)",
  },
  {
    id: "P25",
    name: "captured 也用「完整輸出共 N 位元組」",
    patch: [
      [
        LAYERS,
        "  if (!captured) return clipToolResult(text, limit);",
        "  return clipToolResult(text, limit);",
      ],
    ],
    test: LAYERED,
    only: "T48\\(f\\)",
  },
  {
    id: "P26",
    name: "captured 但沒超過上限時不加註記",
    patch: [
      [
        LAYERS,
        "  if (!captured) return clipToolResult(text, limit);",
        "  if (!captured || utf8Bytes(text) <= limit) return clipToolResult(text, limit);",
      ],
    ],
    test: LAYERED,
    only: "T48\\(g\\)",
  },
  {
    id: "P27",
    name: "投影不看 toolDone，一律去掉最後一個區塊",
    patch: [
      [
        PROJECT,
        "          const kept = details.toolDone === true ? own.slice(0, -1) : own;",
        "          const kept = own.slice(0, -1);",
      ],
    ],
    test: LAYERED,
    only: "T54\\(b\\)|T54\\(c\\)",
  },
  {
    id: "P28",
    name: "投影不用 viewText",
    patch: [
      [
        PROJECT,
        '          const text = details.viewText ?? texts(kept).join("\\n");',
        '          const text = texts(kept).join("\\n");',
      ],
    ],
    test: LAYERED,
    only: "T48\\(i\\)",
  },
  {
    id: "P29",
    name: "viewText 改成把模型那份反解",
    patch: [
      [
        EXT,
        "        ...(view === undefined ? {} : { viewText: view }),",
        '        ...(clip.text.includes("&lt;") ? { viewText: clip.text.replaceAll("&lt;", "<") } : {}),',
      ],
    ],
    test: LAYERED,
    only: "T48\\(i\\)",
  },
  {
    id: "P30",
    name: "分叉的基準從來源最新的 view 讀",
    patch: [
      [
        ENGINE,
        BASE,
        "      base: knownFrom(\n        (fork === undefined ? current : await context(fork.source.piConvId))?.view.entries ?? [],\n      ),",
      ],
    ],
    test: LAYERED,
    only: "T55\\(c\\)",
  },
  {
    id: "P31",
    name: "F7 拿掉 writes-dinner 檢查",
    patch: [
      [
        CASES,
        '        (o) =>\n          adds(o).some(\n            (r) =>\n              r.status === "done" &&\n              Number(flag(r, "amount")) === 190 &&',
        '        (o) =>\n          o !== undefined ||\n          adds(o).some(\n            (r) =>\n              r.status === "done" &&\n              Number(flag(r, "amount")) === 190 &&',
      ],
    ],
    test: EVAL,
    only: "T59 F7",
  },
  {
    id: "P32",
    name: "斷點只給 anthropic-messages",
    patch: [
      [
        EXT,
        "          const p = withContextBreakpoint(req.payload);",
        '          const p =\n            req.model.api === "anthropic-messages" ? withContextBreakpoint(req.payload) : undefined;',
      ],
    ],
    test: OPENROUTER,
    only: "T61\\(a\\)",
  },
  {
    id: "P33",
    name: "learn.md 叫 file_read 讀 out/",
    patch: [
      [
        LEARN,
        "自建入口（網頁、`tars chat`）用 `file_read`，路徑用腳本回報的絕對路徑，不寫 `out/…`：`file_read` 把相對路徑接在 skills 目錄後面，會找錯地方。",
        "自建入口（網頁、`tars chat`）用 `file_read` 讀 `out/learn-<主題>/…`，路徑用腳本回報的絕對路徑。",
      ],
    ],
    test: DOCS,
    only: "T57",
  },
];

function sh(cmd: readonly string[]): { code: number; out: string } {
  const p = Bun.spawnSync([...cmd], { cwd: REPO, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
}

const runTests = (m: Pick<Mutant, "test" | "only">) => sh(["bun", "test", m.test, "-t", m.only]);
const ran = (out: string) => Number(/Ran (\d+) tests?/.exec(out)?.[1] ?? 0);

const only = process.argv.slice(2);
const chosen = MUTANTS.filter((m) => only.length === 0 || only.includes(m.id));
const files = [...new Set(chosen.flatMap((m) => m.patch.map(([f]) => f)))];
const dirty = sh(["git", "status", "--porcelain", "--", ...files]).out.trim();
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
for (const key of new Set(chosen.map((m) => `${m.test}\0${m.only}`))) {
  const [test, pattern] = key.split("\0") as [string, string];
  const base = runTests({ test, only: pattern });
  if (base.code !== 0 || ran(base.out) === 0) {
    console.error(
      `沒改過的程式上 ${test} -t ${pattern} 沒過或沒選到測試，先修好：\n${base.out.slice(-2000)}`,
    );
    process.exit(1);
  }
}

let missed = 0;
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
  let line: string;
  if (stale !== "") line = `${m.id} stale test_exit=none (${stale})`;
  else {
    try {
      patched.forEach((text, f) => {
        if (text !== original.get(f)) writeFileSync(join(REPO, f), text);
      });
      const r = runTests(m);
      const failed = r.out.split("\n").find((l) => l.startsWith("(fail)"));
      line =
        r.code !== 0
          ? `${m.id} killed test_exit=${r.code} (${failed?.replace(/^\(fail\) /, "").slice(0, 80) ?? "沒有 (fail) 行"})`
          : `${m.id} survived test_exit=${r.code}`;
    } finally {
      restore();
    }
  }
  if (!line.includes(" killed ")) missed += 1;
  console.log(line);
}
console.log(missed === 0 ? "全部 killed" : `${missed} 個沒抓到或 patch 過期`);
process.exitCode = missed === 0 ? 0 : 1;
