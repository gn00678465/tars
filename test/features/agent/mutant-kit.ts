// 四支 *.mutants.ts 共用的判定：跑 bun test、讀它的計數，決定 BASE 是否可用、mutant 是 killed、
// survived、invalid 還是 accepted，並印成 mutation-run.sh 解析的固定格式。
//
// 結束碼不能單獨當證據：import 或語法錯時 bun test 也印「1 fail」並回非 0（bun 1.4.5 實測，
// 見 stages/06-m4-mcp/verify/mutation-selftest.out），-t 對不到測試時沒有計數列。所以 killed
// 要有指定測試的斷言失敗，且沒有載入錯誤。
//
// 正本在 stages/06-m4-mcp/verify/mutant-kit.ts；repo 的 test/features/agent/mutant-kit.ts 照抄。

export interface TestRun {
  readonly code: number;
  readonly pass: number;
  readonly fail: number;
  readonly ran: number;
  /** bun 的「N error」加上「Unhandled error between tests」區塊數，取大的。 */
  readonly errors: number;
  /** 「(fail) 」之後的測試名稱，去掉結尾的耗時。 */
  readonly failNames: readonly string[];
  readonly out: string;
}

export type Verdict = "killed" | "survived" | "invalid" | "accepted";

const count = (out: string, re: RegExp) => Number(re.exec(out)?.[1] ?? 0);

export function parseBunTest(code: number, out: string): TestRun {
  const unhandled = out.split("# Unhandled error between tests").length - 1;
  return {
    code,
    pass: count(out, /^\s*(\d+) pass$/m),
    fail: count(out, /^\s*(\d+) fail$/m),
    ran: count(out, /^Ran (\d+) tests? across/m),
    errors: Math.max(count(out, /^\s*(\d+) errors?$/m), unhandled),
    failNames: out
      .split("\n")
      .filter((l) => l.startsWith("(fail) "))
      .map((l) => l.slice("(fail) ".length).replace(/ \[[\d.]+m?s\]$/, "")),
    out,
  };
}

export function bunTest(repo: string, args: readonly string[]): TestRun {
  const p = Bun.spawnSync(["bun", "test", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
  return parseBunTest(p.exitCode, p.stdout.toString() + p.stderr.toString());
}

/** 沒改過的程式上，指定的測試要真的有選到、全部通過、沒有載入錯誤。回 undefined 表示可用。 */
export function baseProblem(r: TestRun): string | undefined {
  if (r.errors > 0) return `載入或執行錯誤 ${r.errors} 個`;
  if (r.ran === 0 || r.pass === 0) return "沒選到測試";
  if (r.code !== 0 || r.fail > 0) return `有 ${r.fail} 個測試失敗`;
  return undefined;
}

/**
 * `expect` 是這個 mutant 應該弄壞的測試名稱；有給時，至少一個失敗的測試要符合它。
 * `accepted` 是 runner 寫明不必抓到的理由，只在測試正常跑完且全部通過時才算數。
 */
export function verdict(r: TestRun, expect?: RegExp, accepted?: string): Verdict {
  if (r.errors > 0 || r.ran === 0) return "invalid";
  if (r.fail === 0) {
    if (r.code !== 0) return "invalid";
    return accepted === undefined ? "survived" : "accepted";
  }
  if (r.code === 0) return "invalid";
  if (expect !== undefined && !r.failNames.some((n) => expect.test(n))) return "invalid";
  return "killed";
}

const counts = (r: TestRun | undefined) =>
  r === undefined
    ? "pass=0 fail=0 ran=0 errors=0 test_exit=none"
    : `pass=${r.pass} fail=${r.fail} ran=${r.ran} errors=${r.errors} test_exit=${r.code}`;

/** key 不可含空白：它是 mutation-run.sh 以空白切開的欄位。 */
export const baseLine = (runner: string, key: string, r: TestRun) =>
  `BASE ${runner} ${key.replace(/\s+/g, "_")} ${counts(r)}`;

export const mutantLine = (runner: string, id: string, v: Verdict | "stale", r?: TestRun) =>
  `MUTANT ${runner} ${id} ${v} ${counts(r)}`;

export const summaryLine = (runner: string, total: number, ok: number) =>
  `RUNNER ${runner} mutants=${total} ok=${ok}`;
